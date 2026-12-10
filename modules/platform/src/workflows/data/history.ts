import type { StatusKind } from '@adhar/shell-ui'
import { dependsEdges, type RunGraph, type RunGraphEdge, type RunGraphNode, type RunNodeKind } from './nodes.ts'
import { decodePayload, decodePayloads } from './temporal.ts'

/**
 * Temporal history → what the run view draws (design 0029 §8.7): the event
 * list grouped by command, timeline rows, and graph node states mapped by
 * ACTIVITY ID — the interpreter names every activity by its node path,
 * `<dag>/<task>[<item>]#<loop>@<userAttempt>` (§7.4), so live and closed runs
 * map the same way. Pure: tested in `history_test.ts`.
 */

export interface HistoryEvent {
  id: number
  time?: string
  /** PascalCase, `EVENT_TYPE_` dropped: `ActivityTaskScheduled`. */
  type: string
  attrs: Record<string, unknown>
  /** Who the server authenticated for the request that produced it (principal propagation, F-6). */
  principal?: { type: string; name: string }
}

/** `EVENT_TYPE_ACTIVITY_TASK_SCHEDULED` | `ActivityTaskScheduled` → `ActivityTaskScheduled`. */
export function eventTypeOf(raw: unknown): string {
  if (typeof raw !== 'string') return 'Unspecified'
  const s = raw.replace(/^EVENT_TYPE_/, '')
  if (!s.includes('_') && s !== s.toUpperCase()) return s.charAt(0).toUpperCase() + s.slice(1)
  return s.toLowerCase().split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('')
}

export function readEvent(raw: unknown): HistoryEvent | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = Number(r.eventId)
  if (!Number.isFinite(id) || id <= 0) return null
  const attrKey = Object.keys(r).find((k) => k.endsWith('EventAttributes'))
  const attrs = (attrKey && r[attrKey] && typeof r[attrKey] === 'object' ? r[attrKey] : {}) as Record<string, unknown>
  const p = r.principal as { type?: string; name?: string } | undefined
  return {
    id,
    ...(typeof r.eventTime === 'string' ? { time: r.eventTime } : {}),
    type: eventTypeOf(r.eventType),
    attrs,
    ...(p?.name ? { principal: { type: p.type ?? '', name: p.name } } : {}),
  }
}

export function readEvents(raw: readonly unknown[]): HistoryEvent[] {
  return raw.map(readEvent).filter((e): e is HistoryEvent => e !== null).sort((a, b) => a.id - b.id)
}

/* ─────────────────────────── activity ids ─────────────────────────── */

export interface NodePath {
  /** `<dag>/<task>` — the graph node. */
  path: string
  task: string
  item?: number
  loop?: number
  userAttempt: number
  compensate: boolean
}

/** Parse an interpreter activity id; null for anything else (the start activity, a code worker's own ids). */
export function parseActivityId(id: string): NodePath | null {
  const m = /^(.+?)(?:\[(\d+)\])?(?:#(\d+))?(~compensate)?@(\d+)$/.exec(id)
  if (!m) return null
  const path = m[1]
  const task = path.split('/').pop() ?? path
  if (!task) return null
  return {
    path,
    task,
    ...(m[2] !== undefined ? { item: Number(m[2]) } : {}),
    ...(m[3] !== undefined ? { loop: Number(m[3]) } : {}),
    userAttempt: Number(m[5]),
    compensate: m[4] !== undefined,
  }
}

/* ─────────────────────────── activities ─────────────────────────── */

export type ActivityOutcome = 'Scheduled' | 'Running' | 'Completed' | 'Failed' | 'TimedOut' | 'Canceled'

export interface ActivityRow {
  scheduledEventId: number
  activityId: string
  activityType: string
  node: NodePath | null
  scheduledAt?: string
  startedAt?: string
  closedAt?: string
  outcome: ActivityOutcome
  /** Temporal's own attempt (retries of the SAME user attempt). */
  attempt: number
  failure?: string
  result?: unknown
}

const failureText = (a: Record<string, unknown>): string | undefined => {
  const f = a.failure as { message?: string; cause?: { message?: string } } | undefined
  return f?.message || f?.cause?.message || undefined
}

export function activityRows(events: readonly HistoryEvent[]): ActivityRow[] {
  const rows = new Map<number, ActivityRow>()
  for (const e of events) {
    const a = e.attrs
    if (e.type === 'ActivityTaskScheduled') {
      const activityId = String(a.activityId ?? '')
      rows.set(e.id, {
        scheduledEventId: e.id,
        activityId,
        activityType: String((a.activityType as { name?: string } | undefined)?.name ?? ''),
        node: parseActivityId(activityId),
        scheduledAt: e.time,
        outcome: 'Scheduled',
        attempt: 1,
      })
      continue
    }
    const sid = Number(a.scheduledEventId)
    const row = rows.get(sid)
    if (!row) continue
    switch (e.type) {
      case 'ActivityTaskStarted':
        row.startedAt = e.time
        row.outcome = 'Running'
        row.attempt = Number(a.attempt ?? 1) || 1
        if (failureText(a)) row.failure = failureText(a)
        break
      case 'ActivityTaskCompleted': {
        row.closedAt = e.time
        row.outcome = 'Completed'
        const vals = decodePayloads(a.result)
        if (vals.length) row.result = vals.length === 1 ? vals[0] : vals
        break
      }
      case 'ActivityTaskFailed':
        row.closedAt = e.time
        row.outcome = 'Failed'
        row.failure = failureText(a)
        break
      case 'ActivityTaskTimedOut':
        row.closedAt = e.time
        row.outcome = 'TimedOut'
        row.failure = failureText(a) ?? 'timed out'
        break
      case 'ActivityTaskCanceled':
        row.closedAt = e.time
        row.outcome = 'Canceled'
        break
    }
  }
  return [...rows.values()]
}

/** The start activity's result: the frozen snapshot, parameters and submitter (§7.5). */
export interface StartSnapshot {
  name?: string
  specHash?: string
  spec?: { entrypoint?: string; onExit?: string; templates?: Array<{ name?: string; dag?: { tasks?: Array<Record<string, unknown>> }; container?: unknown; script?: unknown; http?: unknown; suspend?: unknown; signal?: unknown; resource?: unknown }> }
  parameters?: Record<string, string>
  submitter?: string
  provenance?: string
}

export function startSnapshot(events: readonly HistoryEvent[]): StartSnapshot | null {
  const start = activityRows(events).find((r) => r.activityType === 'adhar.start' && r.outcome === 'Completed')
  const res = start?.result as { snapshot?: { name?: string; specHash?: string; spec?: StartSnapshot['spec'] }; parameters?: Record<string, string>; submitter?: string; provenance?: string } | undefined
  if (!res?.snapshot) return null
  return { name: res.snapshot.name, specHash: res.snapshot.specHash, spec: res.snapshot.spec, parameters: res.parameters, submitter: res.submitter, provenance: res.provenance }
}

/* ─────────────────────────── node states ─────────────────────────── */

export interface NodeState {
  phase: 'Pending' | 'Running' | 'Succeeded' | 'Failed' | 'Canceled' | 'Compensated'
  startedAt?: string
  finishedAt?: string
  /** User attempts started (retryStrategy, counted by the workflow). */
  attempts: number
  message?: string
  fanOut?: { total: number; succeeded: number; failed: number; running: number }
  compensation?: ActivityOutcome
}

/**
 * Task name → state, from the step activities. A task's phase is its LAST
 * user attempt's (fan-out items counted separately); compensation activities
 * (`~compensate`) mark the task they undo.
 */
export function nodeStates(events: readonly HistoryEvent[]): Map<string, NodeState> {
  const out = new Map<string, NodeState>()
  const byTask = new Map<string, ActivityRow[]>()
  for (const r of activityRows(events)) {
    if (!r.node) continue
    const list = byTask.get(r.node.task) ?? []
    list.push(r)
    byTask.set(r.node.task, list)
  }
  for (const [task, rows] of byTask) {
    const main = rows.filter((r) => !r.node!.compensate)
    const comp = rows.filter((r) => r.node!.compensate).pop()
    const items = new Map<number, ActivityRow>()
    for (const r of main) {
      const k = r.node!.item ?? -1
      const cur = items.get(k)
      if (!cur || r.node!.userAttempt >= cur.node!.userAttempt) items.set(k, r)
    }
    const last = [...items.values()]
    const phaseOf = (r: ActivityRow): NodeState['phase'] =>
      r.outcome === 'Completed' ? 'Succeeded' : r.outcome === 'Failed' || r.outcome === 'TimedOut' ? 'Failed' : r.outcome === 'Canceled' ? 'Canceled' : 'Running'
    const phases = last.map(phaseOf)
    let phase: NodeState['phase'] = !last.length ? 'Pending' : phases.includes('Running') ? 'Running' : phases.includes('Failed') ? 'Failed' : phases.includes('Canceled') ? 'Canceled' : 'Succeeded'
    if (comp && comp.outcome === 'Completed') phase = 'Compensated'
    const starts = main.map((r) => r.startedAt ?? r.scheduledAt).filter(Boolean).sort() as string[]
    const ends = last.map((r) => r.closedAt).filter(Boolean).sort() as string[]
    const failed = last.find((r) => r.failure)
    const keyed = last.some((r) => r.node!.item !== undefined)
    out.set(task, {
      phase,
      ...(starts[0] ? { startedAt: starts[0] } : {}),
      ...(phase !== 'Running' && ends.length ? { finishedAt: ends[ends.length - 1] } : {}),
      attempts: Math.max(0, ...main.map((r) => r.node!.userAttempt)) + 1,
      ...(failed?.failure ? { message: failed.failure } : {}),
      ...(keyed ? { fanOut: { total: last.length, succeeded: phases.filter((p) => p === 'Succeeded').length, failed: phases.filter((p) => p === 'Failed').length, running: phases.filter((p) => p === 'Running').length } } : {}),
      ...(comp ? { compensation: comp.outcome } : {}),
    })
  }
  return out
}

/* ─────────────────────────── the graph ─────────────────────────── */

const STATUS: Record<NodeState['phase'], StatusKind> = {
  Pending: 'unknown',
  Running: 'progressing',
  Succeeded: 'healthy',
  Failed: 'failed',
  Canceled: 'paused',
  Compensated: 'paused',
}

function kindOf(t: NonNullable<NonNullable<StartSnapshot['spec']>['templates']>[number] | undefined, task: Record<string, unknown>): RunNodeKind {
  if (task.workflow || task.workflowRef) return 'template'
  if (!t) return 'template'
  if (t.container) return 'container'
  if (t.script) return 'script'
  if (t.resource) return 'resource'
  if (t.http) return 'http'
  if (t.suspend || t.signal) return 'suspend'
  if (t.dag) return 'group'
  return 'template'
}

/**
 * The run graph of an interpreter run: the SNAPSHOT's entrypoint DAG (what the
 * run actually executes, not today's definition), coloured by node states.
 * `awaiting` = nodes `adhar.state` reports as waiting for an approval.
 */
export function durableRunGraph(snap: StartSnapshot | null, states: Map<string, NodeState>, awaiting: ReadonlySet<string> = new Set()): RunGraph {
  const templates = snap?.spec?.templates ?? []
  const entry = templates.find((t) => t.name === snap?.spec?.entrypoint)
  const tasks = (entry?.dag?.tasks ?? []).filter((t) => typeof t.name === 'string') as Array<Record<string, unknown> & { name: string }>
  if (!tasks.length) {
    // No snapshot (a code-first run, or history still loading): the states alone, flat.
    const nodes: RunGraphNode[] = [...states].map(([id, s]) => node(id, 'template', s, awaiting.has(id)))
    return { nodes, edges: [], source: nodes.length ? 'status' : 'empty', shape: 'flat' }
  }
  const names = new Set(tasks.map((t) => t.name))
  const nodes: RunGraphNode[] = tasks.map((t) => {
    const tmpl = templates.find((x) => x.name === t.template)
    const n = node(t.name, kindOf(tmpl, t), states.get(t.name), awaiting.has(t.name))
    if (typeof t.when === 'string') n.when = t.when
    if (t.compensate) n.subtitle = `${n.subtitle ?? ''}${n.subtitle ? ' · ' : ''}compensates`
    return n
  })
  const edges: RunGraphEdge[] = []
  for (const t of tasks) {
    for (const d of dependsEdges(t as never, names)) {
      const src = states.get(d.source)?.phase
      const dst = states.get(t.name)?.phase
      const state: RunGraphEdge['state'] = dst ? 'done' : src === 'Running' ? 'active' : src === 'Failed' ? 'broken' : 'ahead'
      edges.push({ id: `${d.source}->${t.name}`, source: d.source, target: t.name, condition: d.condition, state })
    }
  }
  return { nodes, edges, source: 'template', shape: 'dag' }
}

function node(id: string, kind: RunNodeKind, s: NodeState | undefined, awaitingApproval: boolean): RunGraphNode {
  return {
    id,
    label: id,
    kind: awaitingApproval ? 'approval' : kind,
    ...(s ? { phase: s.phase } : {}),
    status: awaitingApproval ? 'paused' : s ? STATUS[s.phase] : 'unknown',
    dim: !s || s.phase === 'Pending',
    ...(s?.message ? { message: s.message } : {}),
    ...(s?.startedAt ? { startedAt: s.startedAt } : {}),
    ...(s?.finishedAt ? { finishedAt: s.finishedAt } : {}),
    ...(s && s.attempts > 1 ? { attempts: s.attempts } : {}),
    ...(s?.fanOut ? { fanOut: s.fanOut } : {}),
    ...(s?.compensation ? { subtitle: s.compensation === 'Completed' ? 'compensated' : `compensation ${s.compensation.toLowerCase()}` } : {}),
    awaitingApproval,
    lane: 'main',
  }
}

/* ─────────────────────────── timeline and grouping ─────────────────────────── */

export interface TimelineRow {
  id: string
  label: string
  kind: 'activity' | 'timer' | 'child' | 'signal' | 'update'
  node?: string
  start?: string
  end?: string
  status: 'running' | 'ok' | 'failed' | 'canceled'
  detail?: string
}

export function timelineRows(events: readonly HistoryEvent[]): TimelineRow[] {
  const rows: TimelineRow[] = activityRows(events).filter((r) => r.activityType !== 'adhar.start').map((r) => ({
    id: `a${r.scheduledEventId}`,
    label: r.node ? `${r.node.task}${r.node.item !== undefined ? `[${r.node.item}]` : ''}${r.node.compensate ? ' (compensate)' : ''} · attempt ${r.node.userAttempt + 1}` : r.activityId || r.activityType,
    kind: 'activity' as const,
    ...(r.node ? { node: r.node.task } : {}),
    start: r.startedAt ?? r.scheduledAt,
    ...(r.closedAt ? { end: r.closedAt } : {}),
    status: r.outcome === 'Completed' ? 'ok' as const : r.outcome === 'Failed' || r.outcome === 'TimedOut' ? 'failed' as const : r.outcome === 'Canceled' ? 'canceled' as const : 'running' as const,
    ...(r.failure ? { detail: r.failure } : {}),
  }))
  const timers = new Map<string, TimelineRow>()
  const children = new Map<number, TimelineRow>()
  for (const e of events) {
    const a = e.attrs
    if (e.type === 'TimerStarted') timers.set(String(a.timerId), { id: `t${e.id}`, label: `timer ${String(a.timerId)}`, kind: 'timer', start: e.time, status: 'running' })
    else if (e.type === 'TimerFired' || e.type === 'TimerCanceled') {
      const t = timers.get(String(a.timerId))
      if (t) Object.assign(t, { end: e.time, status: e.type === 'TimerFired' ? 'ok' : 'canceled' })
    } else if (e.type === 'StartChildWorkflowExecutionInitiated') {
      children.set(e.id, { id: `c${e.id}`, label: `child ${String(a.workflowId ?? '')}`, kind: 'child', start: e.time, status: 'running' })
    } else if (/^ChildWorkflowExecution(Completed|Failed|Canceled|TimedOut|Terminated)$/.test(e.type)) {
      const c = children.get(Number(a.initiatedEventId))
      if (c) Object.assign(c, { end: e.time, status: e.type.endsWith('Completed') ? 'ok' : e.type.endsWith('Canceled') ? 'canceled' : 'failed' })
    } else if (e.type === 'WorkflowExecutionSignaled') {
      rows.push({ id: `s${e.id}`, label: `signal ${String(a.signalName ?? '')}`, kind: 'signal', start: e.time, end: e.time, status: 'ok' })
    } else if (e.type === 'WorkflowExecutionUpdateAccepted' || e.type === 'WorkflowExecutionUpdateCompleted') {
      const name = String((a.acceptedRequest as { input?: { name?: string } } | undefined)?.input?.name ?? 'update')
      if (e.type === 'WorkflowExecutionUpdateAccepted') rows.push({ id: `u${e.id}`, label: name === 'adhar.decide' ? 'approval decided' : name, kind: 'update', start: e.time, end: e.time, status: 'ok' })
    }
  }
  return [...rows, ...timers.values(), ...children.values()].sort((a, b) => (a.start ?? '').localeCompare(b.start ?? ''))
}

export interface EventGroup {
  /** The first event of the group. */
  id: number
  title: string
  tone: 'ok' | 'failed' | 'running' | 'neutral'
  events: HistoryEvent[]
}

/**
 * The History tab's grouping: an activity's scheduled/started/closed events as
 * one group (by `scheduledEventId`), a timer's and a child's likewise, every
 * other event on its own.
 */
export function groupEvents(events: readonly HistoryEvent[]): EventGroup[] {
  const groups: EventGroup[] = []
  const byScheduled = new Map<number, EventGroup>()
  const timers = new Map<string, EventGroup>()
  const tone = (t: string): EventGroup['tone'] => /Failed|TimedOut|Terminated/.test(t) ? 'failed' : /Completed|Fired/.test(t) ? 'ok' : /Started|Scheduled|Initiated/.test(t) ? 'running' : 'neutral'
  for (const e of events) {
    const a = e.attrs
    const sid = Number(a.scheduledEventId ?? a.initiatedEventId)
    if (e.type === 'ActivityTaskScheduled' || e.type === 'StartChildWorkflowExecutionInitiated') {
      const g: EventGroup = { id: e.id, title: e.type === 'ActivityTaskScheduled' ? `Activity ${String(a.activityId ?? '')}` : `Child ${String(a.workflowId ?? '')}`, tone: 'running', events: [e] }
      groups.push(g)
      byScheduled.set(e.id, g)
    } else if (Number.isFinite(sid) && byScheduled.has(sid) && /^(ActivityTask|ChildWorkflowExecution)/.test(e.type)) {
      const g = byScheduled.get(sid)!
      g.events.push(e)
      g.tone = tone(e.type)
    } else if (e.type === 'TimerStarted') {
      const g: EventGroup = { id: e.id, title: `Timer ${String(a.timerId ?? '')}`, tone: 'running', events: [e] }
      groups.push(g)
      timers.set(String(a.timerId), g)
    } else if ((e.type === 'TimerFired' || e.type === 'TimerCanceled') && timers.has(String(a.timerId))) {
      const g = timers.get(String(a.timerId))!
      g.events.push(e)
      g.tone = e.type === 'TimerFired' ? 'ok' : 'neutral'
    } else {
      groups.push({ id: e.id, title: e.type, tone: tone(e.type), events: [e] })
    }
  }
  return groups
}

/** An event's payload-bearing attributes, decoded where they are JSON (no codec server, §8.7). */
export function decodedAttrs(e: HistoryEvent): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(e.attrs)) {
    if (v && typeof v === 'object' && Array.isArray((v as { payloads?: unknown }).payloads)) {
      const vals = decodePayloads(v)
      out[k] = vals.length === 1 ? vals[0] : vals
    } else if (v && typeof v === 'object' && 'metadata' in (v as object) && 'data' in (v as object)) {
      out[k] = decodePayload(v)
    } else {
      out[k] = v
    }
  }
  return out
}
