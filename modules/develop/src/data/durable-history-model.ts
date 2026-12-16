/**
 * A durable run's Temporal history, read for the worker page (design 0029
 * §8.7): the event list, a timeline of what ran, and a REPLAY — the run's
 * state as it stood after any one event, so a person can step through how a
 * run got where it is. Pure: `durable-history-model_test.ts`.
 *
 * The events come from the BFF (`/api/workflows/temporal/:ns/code/runs/…/
 * history`, one read for a closed run, the shared SSE stream for a live one),
 * in Temporal's JSON: enums spelt in full (`EVENT_TYPE_ACTIVITY_TASK_SCHEDULED`),
 * attributes under `<camelType>EventAttributes`, payloads as base64 with an
 * encoding. Only `json/plain` payloads are decoded (there is no codec server).
 */

export interface HistoryEvent {
  id: number
  time?: string
  /** PascalCase, `EVENT_TYPE_` dropped: `ActivityTaskScheduled`. */
  type: string
  attrs: Record<string, unknown>
  /** Who the server authenticated for the request that produced it (principal propagation). */
  principal?: string
}

/** `EVENT_TYPE_ACTIVITY_TASK_SCHEDULED` | `ActivityTaskScheduled` → `ActivityTaskScheduled`. */
export function eventTypeOf(raw: unknown): string {
  if (typeof raw !== 'string' || !raw) return 'Unspecified'
  const s = raw.replace(/^EVENT_TYPE_/, '')
  if (!s.includes('_') && s !== s.toUpperCase()) return s.charAt(0).toUpperCase() + s.slice(1)
  return s.toLowerCase().split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('')
}

export function readEvent(raw: unknown): HistoryEvent | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = Number(r.eventId)
  if (!Number.isFinite(id) || id <= 0) return null
  const key = Object.keys(r).find((k) => k.endsWith('EventAttributes'))
  const attrs = (key && r[key] && typeof r[key] === 'object' ? r[key] : {}) as Record<string, unknown>
  const p = r.principal as { name?: unknown } | undefined
  return {
    id,
    ...(typeof r.eventTime === 'string' ? { time: r.eventTime } : {}),
    type: eventTypeOf(r.eventType),
    attrs,
    ...(typeof p?.name === 'string' && p.name ? { principal: p.name } : {}),
  }
}

/** Raw events → sorted, de-duplicated by id (a live stream may resend). */
export function readEvents(raw: readonly unknown[]): HistoryEvent[] {
  const byId = new Map<number, HistoryEvent>()
  for (const r of raw) {
    const e = readEvent(r)
    if (e) byId.set(e.id, e)
  }
  return [...byId.values()].sort((a, b) => a.id - b.id)
}

/** Merge a batch into the list (a snapshot replaces, a delta appends). */
export function mergeEvents(prev: readonly HistoryEvent[], batch: readonly HistoryEvent[], snapshot: boolean): HistoryEvent[] {
  if (snapshot) return [...batch]
  const seen = new Set(prev.map((e) => e.id))
  const add = batch.filter((e) => !seen.has(e.id))
  return add.length ? [...prev, ...add].sort((a, b) => a.id - b.id) : [...prev]
}

/* ─────────────────────────── payloads ─────────────────────────── */

function b64text(s: string): string | null {
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)))
  } catch {
    return null
  }
}

/** A Payload's value when it is `json/plain`; `undefined` for anything else (binary, a codec's). */
export function decodePayload(p: unknown): unknown {
  if (p === null || typeof p !== 'object') return undefined
  const o = p as { metadata?: Record<string, unknown>; data?: unknown }
  if (!o.metadata || typeof o.metadata.encoding !== 'string') return undefined
  if (b64text(o.metadata.encoding) !== 'json/plain') return undefined
  if (typeof o.data !== 'string') return null
  const text = b64text(o.data)
  if (text === null) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** `{payloads: […]}` → decoded values. */
export function decodePayloads(p: unknown): unknown[] {
  const arr = (p && typeof p === 'object' ? (p as { payloads?: unknown }).payloads : undefined) ?? []
  return Array.isArray(arr) ? arr.map(decodePayload) : []
}

/* ─────────────────────────── reading attributes ─────────────────────────── */

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
const num = (v: unknown): number | undefined => {
  const n = Number(v)
  return v !== undefined && v !== null && v !== '' && Number.isFinite(n) ? n : undefined
}
const nameOf = (v: unknown): string | undefined => str((v as { name?: unknown } | undefined)?.name)
const failureMessage = (f: unknown): string | undefined => {
  let cur = f as { message?: unknown; cause?: unknown } | undefined
  let msg: string | undefined
  for (let i = 0; cur && i < 6; i++) {
    msg = str(cur.message) ?? msg
    cur = cur.cause as typeof cur
  }
  return msg
}
/** `WORKFLOW_TASK_FAILED_CAUSE_NON_DETERMINISTIC_ERROR` → `NonDeterministicError`. */
const pascal = (raw: unknown, prefix: RegExp): string | undefined => {
  const s = str(raw)?.replace(prefix, '')
  return s ? eventTypeOf(s) : undefined
}

/** The run's start: its type, queue and input (for "Start again with the same input"). */
export interface RunStart {
  type?: string
  taskQueue?: string
  /** The first argument, decoded; absent when it is not JSON. */
  input?: Record<string, unknown>
  /** The start carried an argument this page cannot read (not json/plain, or not an object). */
  opaqueInput: boolean
  identity?: string
}

export function runStart(events: readonly HistoryEvent[]): RunStart | null {
  const e = events.find((x) => x.type === 'WorkflowExecutionStarted')
  if (!e) return null
  const args = decodePayloads(e.attrs.input)
  const first = args[0]
  const input = first && typeof first === 'object' && !Array.isArray(first) ? first as Record<string, unknown> : undefined
  const tq = (e.attrs.taskQueue as { name?: unknown } | undefined)?.name
  return {
    ...(nameOf(e.attrs.workflowType) ? { type: nameOf(e.attrs.workflowType) } : {}),
    ...(str(tq) ? { taskQueue: str(tq) } : {}),
    ...(input ? { input } : {}),
    opaqueInput: Array.isArray((e.attrs.input as { payloads?: unknown } | undefined)?.payloads) &&
      (e.attrs.input as { payloads: unknown[] }).payloads.length > 0 && !input,
    ...(str(e.attrs.identity) ? { identity: str(e.attrs.identity) } : {}),
  }
}

/** One line per event for the History list. */
export function eventSummary(e: HistoryEvent): string {
  const a = e.attrs
  switch (e.type) {
    case 'WorkflowExecutionStarted':
      return `started ${nameOf(a.workflowType) ?? ''} on ${str((a.taskQueue as { name?: unknown } | undefined)?.name) ?? '?'}`.trim()
    case 'ActivityTaskScheduled':
      return `${nameOf(a.activityType) ?? 'activity'} scheduled (id ${str(a.activityId) ?? '?'})`
    case 'ActivityTaskStarted':
      return `attempt ${num(a.attempt) ?? 1}${str(a.identity) ? ` on ${str(a.identity)}` : ''}`
    case 'ActivityTaskFailed':
    case 'WorkflowExecutionFailed':
    case 'WorkflowTaskFailed':
      return failureMessage(a.failure) ?? pascal(a.cause, /^WORKFLOW_TASK_FAILED_CAUSE_/) ?? 'failed'
    case 'ActivityTaskTimedOut':
      return failureMessage(a.failure) ?? 'timed out'
    case 'TimerStarted':
      return `timer ${str(a.timerId) ?? ''} for ${str(a.startToFireTimeout) ?? '?'}`.trim()
    case 'TimerFired':
      return `timer ${str(a.timerId) ?? ''} fired`.trim()
    case 'WorkflowExecutionSignaled':
      return `signal ${str(a.signalName) ?? '?'}${str(a.identity) ? ` from ${str(a.identity)}` : ''}`
    case 'WorkflowExecutionUpdateAccepted':
      return `update ${str((a.acceptedRequest as { input?: { name?: unknown } } | undefined)?.input?.name) ?? '?'} accepted`
    case 'WorkflowExecutionUpdateCompleted':
      return 'update completed'
    case 'StartChildWorkflowExecutionInitiated':
      return `child ${nameOf(a.workflowType) ?? ''} ${str(a.workflowId) ?? ''}`.trim()
    case 'WorkflowExecutionCancelRequested':
      return `cancel requested${str(a.cause) ? `: ${str(a.cause)}` : ''}${str(a.identity) ? ` by ${str(a.identity)}` : ''}`
    case 'WorkflowExecutionTerminated':
      return `terminated${str(a.reason) ? `: ${str(a.reason)}` : ''}`
    case 'WorkflowExecutionTimedOut':
      return 'the run timed out'
    case 'WorkflowExecutionCompleted':
      return 'completed'
    case 'WorkflowExecutionCanceled':
      return 'canceled'
    case 'WorkflowExecutionContinuedAsNew':
      return `continued as new${str(a.newExecutionRunId) ? ` (${str(a.newExecutionRunId)})` : ''}`
    case 'MarkerRecorded':
      return `marker ${str(a.markerName) ?? ''}`.trim()
    default:
      return ''
  }
}

/* ─────────────────────────── timeline ─────────────────────────── */

export type RowStatus = 'running' | 'ok' | 'failed' | 'timeout' | 'canceled' | 'point'

export interface TimelineRow {
  key: string
  kind: 'activity' | 'timer' | 'child' | 'signal' | 'update' | 'workflow-task-failure' | 'cancel-request'
  label: string
  /** Event ids: where the row starts and (when closed) where it ends. */
  startId: number
  endId?: number
  start?: string
  end?: string
  status: RowStatus
  attempt?: number
  detail?: string
}

const CLOSE_ACTIVITY: Record<string, RowStatus> = {
  ActivityTaskCompleted: 'ok',
  ActivityTaskFailed: 'failed',
  ActivityTaskTimedOut: 'timeout',
  ActivityTaskCanceled: 'canceled',
}
const CLOSE_CHILD: Record<string, RowStatus> = {
  ChildWorkflowExecutionCompleted: 'ok',
  ChildWorkflowExecutionFailed: 'failed',
  ChildWorkflowExecutionTimedOut: 'timeout',
  ChildWorkflowExecutionCanceled: 'canceled',
  ChildWorkflowExecutionTerminated: 'failed',
  StartChildWorkflowExecutionFailed: 'failed',
}

/**
 * What ran, as rows: activities from scheduled to closed (the attempt that
 * closed it), timers, child workflows, and the points where something arrived
 * from outside — signals, updates, a cancel request — or a workflow task failed
 * (a non-determinism or a bug in workflow code).
 */
export function timelineRows(events: readonly HistoryEvent[]): TimelineRow[] {
  const rows: TimelineRow[] = []
  const bySched = new Map<number, TimelineRow>()
  const timers = new Map<string, TimelineRow>()
  const children = new Map<number, TimelineRow>()
  const updates = new Map<string, TimelineRow>()
  for (const e of events) {
    const a = e.attrs
    if (e.type === 'ActivityTaskScheduled') {
      const r: TimelineRow = { key: `a${e.id}`, kind: 'activity', label: nameOf(a.activityType) ?? 'activity', startId: e.id, start: e.time, status: 'running' }
      bySched.set(e.id, r)
      rows.push(r)
    } else if (e.type === 'ActivityTaskStarted') {
      const r = bySched.get(num(a.scheduledEventId) ?? -1)
      if (r) r.attempt = num(a.attempt) ?? r.attempt
    } else if (e.type in CLOSE_ACTIVITY) {
      const r = bySched.get(num(a.scheduledEventId) ?? -1)
      if (r) {
        Object.assign(r, {
          status: CLOSE_ACTIVITY[e.type],
          endId: e.id,
          end: e.time,
          ...(e.type !== 'ActivityTaskCompleted' && failureMessage(a.failure) ? { detail: failureMessage(a.failure) } : {}),
        })
      }
    } else if (e.type === 'TimerStarted') {
      const r: TimelineRow = {
        key: `t${e.id}`,
        kind: 'timer',
        label: `timer ${str(a.timerId) ?? ''} (${str(a.startToFireTimeout) ?? '?'})`.trim(),
        startId: e.id,
        start: e.time,
        status: 'running',
      }
      timers.set(str(a.timerId) ?? String(e.id), r)
      rows.push(r)
    } else if (e.type === 'TimerFired' || e.type === 'TimerCanceled') {
      const r = timers.get(str(a.timerId) ?? '')
      if (r) Object.assign(r, { status: e.type === 'TimerFired' ? 'ok' : 'canceled', endId: e.id, end: e.time })
    } else if (e.type === 'StartChildWorkflowExecutionInitiated') {
      const r: TimelineRow = {
        key: `c${e.id}`,
        kind: 'child',
        label: `child ${nameOf(a.workflowType) ?? ''}`.trim(),
        startId: e.id,
        start: e.time,
        status: 'running',
        ...(str(a.workflowId) ? { detail: str(a.workflowId) } : {}),
      }
      children.set(e.id, r)
      rows.push(r)
    } else if (e.type in CLOSE_CHILD) {
      const r = children.get(num(a.initiatedEventId) ?? -1)
      if (r) Object.assign(r, { status: CLOSE_CHILD[e.type], endId: e.id, end: e.time })
    } else if (e.type === 'WorkflowExecutionSignaled') {
      rows.push({
        key: `s${e.id}`,
        kind: 'signal',
        label: `signal ${str(a.signalName) ?? '?'}`,
        startId: e.id,
        start: e.time,
        status: 'point',
        ...(str(a.identity) ? { detail: `from ${str(a.identity)}` } : {}),
      })
    } else if (e.type === 'WorkflowExecutionUpdateAccepted') {
      const req = a.acceptedRequest as { meta?: { updateId?: unknown }; input?: { name?: unknown } } | undefined
      const r: TimelineRow = {
        key: `u${e.id}`,
        kind: 'update',
        label: `update ${str(req?.input?.name) ?? '?'}`,
        startId: e.id,
        start: e.time,
        status: 'running',
      }
      updates.set(str(req?.meta?.updateId) ?? String(e.id), r)
      rows.push(r)
    } else if (e.type === 'WorkflowExecutionUpdateCompleted') {
      const id = str((a.meta as { updateId?: unknown } | undefined)?.updateId) ?? ''
      const r = updates.get(id)
      const failed = Boolean((a.outcome as { failure?: unknown } | undefined)?.failure)
      if (r) Object.assign(r, { status: failed ? 'failed' : 'ok', endId: e.id, end: e.time })
    } else if (e.type === 'WorkflowTaskFailed') {
      rows.push({
        key: `w${e.id}`,
        kind: 'workflow-task-failure',
        label: `workflow task failed${pascal(a.cause, /^WORKFLOW_TASK_FAILED_CAUSE_/) ? `: ${pascal(a.cause, /^WORKFLOW_TASK_FAILED_CAUSE_/)}` : ''}`,
        startId: e.id,
        start: e.time,
        status: 'failed',
        ...(failureMessage(a.failure) ? { detail: failureMessage(a.failure) } : {}),
      })
    } else if (e.type === 'WorkflowExecutionCancelRequested') {
      rows.push({
        key: `x${e.id}`,
        kind: 'cancel-request',
        label: 'cancel requested',
        startId: e.id,
        start: e.time,
        status: 'point',
        ...(str(a.cause) ? { detail: str(a.cause) } : {}),
      })
    }
  }
  return rows
}

/** Where a bar sits on a 0..1 axis between the run's first and last event times. */
export function barSpan(row: Pick<TimelineRow, 'start' | 'end'>, from: number, to: number): { left: number; width: number } {
  const span = Math.max(1, to - from)
  const s = Date.parse(row.start ?? '')
  const e = Date.parse(row.end ?? '')
  const start = Number.isFinite(s) ? s : from
  const end = Number.isFinite(e) ? e : to
  const left = Math.min(1, Math.max(0, (start - from) / span))
  return { left, width: Math.max(0, Math.min(1 - left, (end - start) / span)) }
}

/* ─────────────────────────── replay ─────────────────────────── */

export type RunPhase = 'Running' | 'Completed' | 'Failed' | 'TimedOut' | 'Canceled' | 'Terminated' | 'ContinuedAsNew'

const CLOSING: Record<string, RunPhase> = {
  WorkflowExecutionCompleted: 'Completed',
  WorkflowExecutionFailed: 'Failed',
  WorkflowExecutionTimedOut: 'TimedOut',
  WorkflowExecutionCanceled: 'Canceled',
  WorkflowExecutionTerminated: 'Terminated',
  WorkflowExecutionContinuedAsNew: 'ContinuedAsNew',
}

export interface ReplayState {
  /** The event the state is taken after. */
  at: number
  index: number
  time?: string
  event?: HistoryEvent
  phase: RunPhase
  /** Activities scheduled and not closed, with the attempt they were on. */
  openActivities: Array<{ label: string; since?: string; attempt?: number; started: boolean }>
  openTimers: string[]
  openChildren: string[]
  completedActivities: number
  failedActivities: number
  /** Activity retries seen so far (attempts beyond the first). */
  retries: number
  signals: Array<{ name: string; at?: string }>
  updates: Array<{ name: string; done: boolean }>
  workflowTaskFailures: number
  cancelRequested: boolean
  /** Why it closed, once it has. */
  closedWith?: string
}

/**
 * The run's state after event `at` (an event id; clamped to the history) —
 * applying the history from the start, which is what a worker does when it
 * replays the run. Stepping `at` through the events is the replay view.
 */
export function replayAt(events: readonly HistoryEvent[], at: number): ReplayState {
  const upto = events.filter((e) => e.id <= at)
  const acts = new Map<number, { label: string; since?: string; attempt?: number; started: boolean }>()
  const timers = new Map<string, string>()
  const kids = new Map<number, string>()
  const updates = new Map<string, { name: string; done: boolean }>()
  const s: ReplayState = {
    at: upto.at(-1)?.id ?? 0,
    index: upto.length - 1,
    phase: 'Running',
    openActivities: [],
    openTimers: [],
    openChildren: [],
    completedActivities: 0,
    failedActivities: 0,
    retries: 0,
    signals: [],
    updates: [],
    workflowTaskFailures: 0,
    cancelRequested: false,
  }
  for (const e of upto) {
    const a = e.attrs
    switch (e.type) {
      case 'ActivityTaskScheduled':
        acts.set(e.id, { label: nameOf(a.activityType) ?? 'activity', since: e.time, started: false })
        break
      case 'ActivityTaskStarted': {
        const act = acts.get(num(a.scheduledEventId) ?? -1)
        if (act) {
          act.started = true
          act.attempt = num(a.attempt) ?? 1
          if ((act.attempt ?? 1) > 1) s.retries += (act.attempt ?? 1) - 1
        }
        break
      }
      case 'ActivityTaskCompleted':
      case 'ActivityTaskFailed':
      case 'ActivityTaskTimedOut':
      case 'ActivityTaskCanceled':
        if (acts.delete(num(a.scheduledEventId) ?? -1)) {
          if (e.type === 'ActivityTaskCompleted') s.completedActivities++
          else if (e.type !== 'ActivityTaskCanceled') s.failedActivities++
        }
        break
      case 'TimerStarted':
        timers.set(str(a.timerId) ?? String(e.id), `${str(a.timerId) ?? 'timer'} (${str(a.startToFireTimeout) ?? '?'})`)
        break
      case 'TimerFired':
      case 'TimerCanceled':
        timers.delete(str(a.timerId) ?? '')
        break
      case 'StartChildWorkflowExecutionInitiated':
        kids.set(e.id, `${nameOf(a.workflowType) ?? 'child'} ${str(a.workflowId) ?? ''}`.trim())
        break
      case 'WorkflowExecutionSignaled':
        s.signals.push({ name: str(a.signalName) ?? '?', ...(e.time ? { at: e.time } : {}) })
        break
      case 'WorkflowExecutionUpdateAccepted': {
        const req = a.acceptedRequest as { meta?: { updateId?: unknown }; input?: { name?: unknown } } | undefined
        updates.set(str(req?.meta?.updateId) ?? String(e.id), { name: str(req?.input?.name) ?? '?', done: false })
        break
      }
      case 'WorkflowExecutionUpdateCompleted': {
        const u = updates.get(str((a.meta as { updateId?: unknown } | undefined)?.updateId) ?? '')
        if (u) u.done = true
        break
      }
      case 'WorkflowTaskFailed':
        s.workflowTaskFailures++
        break
      case 'WorkflowExecutionCancelRequested':
        s.cancelRequested = true
        break
      default:
        if (e.type in CLOSE_CHILD) kids.delete(num(a.initiatedEventId) ?? -1)
        if (e.type in CLOSING) {
          s.phase = CLOSING[e.type]
          const why = e.type === 'WorkflowExecutionTerminated' ? str(a.reason) : failureMessage(a.failure)
          if (why) s.closedWith = why
        }
    }
  }
  const last = upto.at(-1)
  if (last) {
    s.event = last
    if (last.time) s.time = last.time
  }
  s.openActivities = [...acts.values()]
  s.openTimers = [...timers.values()]
  s.openChildren = [...kids.values()]
  s.updates = [...updates.values()]
  return s
}

/**
 * The workflow task a reset "to this point" would use: the last
 * WorkflowTaskCompleted at or before `at` (Temporal resets to the end of a
 * workflow task; the interpreter passes this id as `spec.reset.eventId`).
 */
export function resetPointAtOrBefore(events: readonly HistoryEvent[], at: number): number | undefined {
  let found: number | undefined
  for (const e of events) {
    if (e.id > at) break
    if (e.type === 'WorkflowTaskCompleted') found = e.id
  }
  return found
}

/** The run's phase as its history says (the last closing event, else Running). */
export function phaseOf(events: readonly HistoryEvent[]): RunPhase {
  for (let i = events.length - 1; i >= 0; i--) if (events[i].type in CLOSING) return CLOSING[events[i].type]
  return 'Running'
}
