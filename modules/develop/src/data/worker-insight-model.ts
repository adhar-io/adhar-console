/**
 * Develop → Durable workers, what the list and the worker's page make of the
 * data beyond the core model (`workers-model.ts`, `worker-detail-model.ts`):
 * list filters and counts, links to the pages around a worker, a run's facts,
 * pending activities and outcome, the worker Deployment's configuration (names
 * and references only — never a value), and its Kubernetes events.
 * No React, no requests: `worker-insight-model_test.ts`.
 */
import { decodePayloads, type HistoryEvent } from './durable-history-model.ts'
import type { WorkerGroup, WorkerHealth } from './workers-model.ts'

/* ─────────────────────────── the list ─────────────────────────── */

/** A group's state on the list: its worst environment, or `undeployed` when it has none. */
export type GroupState = WorkerHealth | 'undeployed'

const WORST: WorkerHealth[] = ['not-ready', 'pending', 'deleting', 'ready']

export function groupState(g: Pick<WorkerGroup, 'cells' | 'pendingApp'>): GroupState {
  if (!g.cells.length) return 'undeployed'
  return WORST.find((h) => g.cells.some((c) => c.worker.health === h)) ?? 'ready'
}

export const GROUP_STATE_LABEL: Record<GroupState, string> = {
  ready: 'Ready',
  'not-ready': 'Not ready',
  pending: 'Provisioning',
  deleting: 'Deleting',
  undeployed: 'Not deployed',
}

export interface ListFilter {
  /** Free text: application, project, task queue, workflow type, namespace. */
  q?: string
  /** Groups with at least one environment in this state (`undeployed`: none at all). */
  state?: string
  project?: string
  env?: string
}

const has = (hay: string | undefined, needle: string) => (hay ?? '').toLowerCase().includes(needle)

export function filterGroups(groups: readonly WorkerGroup[], f: ListFilter): WorkerGroup[] {
  const q = (f.q ?? '').trim().toLowerCase()
  return groups.filter((g) => {
    if (f.project && (g.project ?? '') !== f.project) return false
    if (f.env && !g.cells.some((c) => c.env === f.env)) return false
    if (f.state) {
      if (f.state === 'undeployed' ? g.cells.length > 0 : !g.cells.some((c) => c.worker.health === f.state)) return false
    }
    if (!q) return true
    return has(g.application, q) || has(g.project, q) ||
      g.cells.some((c) => has(c.worker.taskQueue, q) || has(c.worker.namespace, q) || has(c.worker.name, q) || c.worker.types.some((t) => has(t.name, q)))
  })
}

export interface ListCounts {
  workers: number
  environments: number
  ready: number
  pending: number
  notReady: number
  undeployed: number
}

/** Counts for the tiles: groups by state (a group counts once, under each state one of its environments is in). */
export function listCounts(groups: readonly WorkerGroup[]): ListCounts {
  const any = (h: WorkerHealth) => groups.filter((g) => g.cells.some((c) => c.worker.health === h)).length
  return {
    workers: groups.length,
    environments: groups.reduce((n, g) => n + g.cells.length, 0),
    ready: any('ready'),
    pending: any('pending'),
    notReady: any('not-ready'),
    undeployed: groups.filter((g) => !g.cells.length).length,
  }
}

/** The first reason a group is not healthy, for the row's second line. */
export function groupIssue(g: Pick<WorkerGroup, 'cells'>): string | undefined {
  const c = g.cells.find((x) => x.worker.health === 'not-ready' && x.worker.message) ?? g.cells.find((x) => x.worker.health !== 'ready' && x.worker.message)
  return c ? `${c.env}: ${c.worker.message}` : undefined
}

/* ─────────────────────────── links ─────────────────────────── */

/** `https://gitea…/shop/orders.git` → `{ owner: 'shop', name: 'orders' }`. */
export function repoOfUrl(url: string | undefined): { owner: string; name: string } | null {
  if (!url) return null
  const path = url.replace(/^[a-z+]+:\/\/[^/]+\//i, '').replace(/^git@[^:]+:/, '').replace(/\.git$/, '').replace(/\/+$/, '')
  const parts = path.split('/').filter(Boolean)
  if (parts.length < 2) return null
  return { owner: parts[parts.length - 2], name: parts[parts.length - 1] }
}

const escLogql = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
const escRegex = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The worker's pods' logs in Discover (`?section=logs&q=<logql>`). */
export function workerLogsHref(o: { namespace: string; application: string }): string {
  const q = `{namespace="${escLogql(o.namespace)}", pod=~"${escLogql(escRegex(o.application))}-.*"}`
  return `/discover?section=logs&q=${encodeURIComponent(q)}&range=1h`
}

/** The application in Delivery Flow (`app=<project>/<application>`); none without a project. */
export function workerFlowHref(o: { project?: string; application: string }): string | undefined {
  return o.project ? `/deliver?section=flow&app=${encodeURIComponent(`${o.project}/${o.application}`)}` : undefined
}

/** The application's repository in Develop, by its address (`owner/name`, or the bare name in the home organisation). */
export function workerRepoHref(repoUrl: string | undefined, home: string): { href: string; label: string } | undefined {
  const r = repoOfUrl(repoUrl)
  if (!r) return undefined
  const address = !home || r.owner.toLowerCase() === home.toLowerCase() ? r.name : `${r.owner}/${r.name}`
  return { href: `/develop?section=repos&repo=${encodeURIComponent(address)}`, label: `${r.owner}/${r.name}` }
}

/* ─────────────────────────── time ─────────────────────────── */

export const RANGES = [
  ['', 'Any time'],
  ['1h', 'Last hour'],
  ['24h', 'Last 24 hours'],
  ['7d', 'Last 7 days'],
  ['30d', 'Last 30 days'],
] as const

const RANGE_MS: Record<string, number> = { '1h': 3_600_000, '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000 }

/** The `since` a range means, floored to the minute so a query key does not change every render. */
export function sinceOf(range: string, now: number): string | undefined {
  const ms = RANGE_MS[range]
  if (!ms) return undefined
  return new Date(Math.floor((now - ms) / 60_000) * 60_000).toISOString()
}

/** `1 h 4 min`, `12 s`, `340 ms`: how long something took. */
export function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min${s % 60 ? ` ${s % 60} s` : ''}`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h} h${m % 60 ? ` ${m % 60} min` : ''}`
  return `${Math.floor(h / 24)} d${h % 24 ? ` ${h % 24} h` : ''}`
}

/** How long a run took, or has been running. */
export function runDuration(r: { start?: string; close?: string }, now: number): number | undefined {
  const a = Date.parse(r.start ?? '')
  if (!Number.isFinite(a)) return undefined
  const b = r.close ? Date.parse(r.close) : now
  return Number.isFinite(b) && b >= a ? b - a : undefined
}

/* ─────────────────────────── one run ─────────────────────────── */

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
const num = (v: unknown): number | undefined => {
  const n = Number(v)
  return v !== undefined && v !== null && v !== '' && Number.isFinite(n) ? n : undefined
}
const nameOf = (v: unknown): string | undefined => str((v as { name?: unknown } | undefined)?.name)

export interface RunFacts {
  start?: string
  close?: string
  historyLength?: number
  taskQueue?: string
  /** The run this one continued from or was reset from. */
  parent?: string
}

/** What DescribeWorkflowExecution says about the run itself. */
export function runFacts(raw: unknown): RunFacts {
  const info = ((raw ?? {}) as { workflowExecutionInfo?: Record<string, unknown> }).workflowExecutionInfo ?? {}
  const tq = info.taskQueue
  const parent = (info.parentExecution as { workflowId?: unknown } | undefined)?.workflowId
  return {
    ...(str(info.startTime) ? { start: str(info.startTime) } : {}),
    ...(str(info.closeTime) ? { close: str(info.closeTime) } : {}),
    ...(num(info.historyLength) !== undefined ? { historyLength: num(info.historyLength) } : {}),
    ...(str(tq) ?? nameOf(tq) ? { taskQueue: str(tq) ?? nameOf(tq) } : {}),
    ...(str(parent) ? { parent: str(parent) } : {}),
  }
}

export interface PendingActivity {
  id: string
  type: string
  /** `Scheduled`, `Started`, `CancelRequested`. */
  state: string
  attempt: number
  maxAttempts?: number
  lastFailure?: string
  lastHeartbeat?: string
  scheduled?: string
}

const failureMessage = (f: unknown): string | undefined => {
  let cur = f as { message?: unknown; cause?: unknown } | undefined
  let msg: string | undefined
  for (let i = 0; cur && i < 6; i++) {
    msg = str(cur.message) ?? msg
    cur = cur.cause as typeof cur
  }
  return msg
}

const pascal = (v: string) => v.toLowerCase().split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('')

/** The activities Temporal holds open for the run right now (`pendingActivities` of a describe). */
export function pendingActivities(raw: unknown): PendingActivity[] {
  const list = ((raw ?? {}) as { pendingActivities?: unknown }).pendingActivities
  if (!Array.isArray(list)) return []
  return list.flatMap((x): PendingActivity[] => {
    const o = (x ?? {}) as Record<string, unknown>
    const id = str(o.activityId)
    if (!id) return []
    const state = str(o.state)?.replace(/^PENDING_ACTIVITY_STATE_/, '')
    return [{
      id,
      type: nameOf(o.activityType) ?? 'activity',
      state: state ? pascal(state) : 'Scheduled',
      attempt: num(o.attempt) ?? 1,
      ...(num(o.maximumAttempts) ? { maxAttempts: num(o.maximumAttempts) } : {}),
      ...(failureMessage(o.lastFailure) ? { lastFailure: failureMessage(o.lastFailure) } : {}),
      ...(str(o.lastHeartbeatTime) ? { lastHeartbeat: str(o.lastHeartbeatTime) } : {}),
      ...(str(o.scheduledTime) ? { scheduled: str(o.scheduledTime) } : {}),
    }]
  })
}

export interface FailureStep {
  message: string
  type?: string
  nonRetryable?: boolean
  /** Where it happened, when the failure says: an activity, a child workflow, a timeout. */
  source?: string
}

/** A failure and its causes, outermost first. */
export function failureChain(f: unknown): FailureStep[] {
  const out: FailureStep[] = []
  let cur = f as Record<string, unknown> | undefined
  for (let i = 0; cur && typeof cur === 'object' && i < 8; i++) {
    const app = cur.applicationFailureInfo as { type?: unknown; nonRetryable?: unknown } | undefined
    const act = cur.activityFailureInfo as { activityType?: unknown } | undefined
    const child = cur.childWorkflowExecutionFailureInfo as { workflowType?: unknown } | undefined
    const timeout = cur.timeoutFailureInfo as { timeoutType?: unknown } | undefined
    const source = nameOf(act?.activityType)
      ? `activity ${nameOf(act?.activityType)}`
      : nameOf(child?.workflowType)
      ? `child workflow ${nameOf(child?.workflowType)}`
      : str(timeout?.timeoutType)
      ? `${pascal(str(timeout?.timeoutType)!.replace(/^TIMEOUT_TYPE_/, ''))} timeout`
      : undefined
    if (str(cur.message) || source) {
      out.push({
        message: str(cur.message) ?? source ?? 'failed',
        ...(str(app?.type) ? { type: str(app?.type) } : {}),
        ...(app?.nonRetryable === true ? { nonRetryable: true } : {}),
        ...(source ? { source } : {}),
      })
    }
    cur = cur.cause as Record<string, unknown> | undefined
  }
  return out
}

export interface RunOutcome {
  kind: 'completed' | 'failed' | 'timed-out' | 'terminated' | 'canceled' | 'continued'
  /** The decoded result (json/plain), when it completed with one. */
  result?: unknown
  /** The run completed with a result this page cannot read. */
  opaqueResult?: boolean
  failure?: FailureStep[]
  /** Terminate's reason, or who asked. */
  detail?: string
  at?: string
}

/** How the run ended, from its closing event; `null` while it is open or the close is not in the history read. */
export function runOutcome(events: readonly HistoryEvent[]): RunOutcome | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    const at = e.time ? { at: e.time } : {}
    switch (e.type) {
      case 'WorkflowExecutionCompleted': {
        const payloads = (e.attrs.result as { payloads?: unknown[] } | undefined)?.payloads
        const values = decodePayloads(e.attrs.result)
        const readable = values.length > 0 && values.every((v) => v !== undefined)
        return {
          kind: 'completed',
          ...(readable ? { result: values.length === 1 ? values[0] : values } : {}),
          ...(Array.isArray(payloads) && payloads.length > 0 && !readable ? { opaqueResult: true } : {}),
          ...at,
        }
      }
      case 'WorkflowExecutionFailed':
        return { kind: 'failed', failure: failureChain(e.attrs.failure), ...at }
      case 'WorkflowExecutionTimedOut':
        return { kind: 'timed-out', ...at }
      case 'WorkflowExecutionTerminated':
        return { kind: 'terminated', ...(str(e.attrs.reason) ?? str(e.attrs.identity) ? { detail: str(e.attrs.reason) ?? `by ${str(e.attrs.identity)}` } : {}), ...at }
      case 'WorkflowExecutionCanceled':
        return { kind: 'canceled', ...at }
      case 'WorkflowExecutionContinuedAsNew':
        return { kind: 'continued', ...(str(e.attrs.newExecutionRunId) ? { detail: str(e.attrs.newExecutionRunId) } : {}), ...at }
    }
  }
  return null
}

export const isFailureEvent = (e: Pick<HistoryEvent, 'type'>) => /Failed|TimedOut|Terminated|Canceled/.test(e.type)

/** The History list narrowed: by text (event type, summary, id) and to failures only. */
export function filterHistory<E extends HistoryEvent>(events: readonly E[], o: { q?: string; failures?: boolean; summary(e: E): string }): E[] {
  const q = (o.q ?? '').trim().toLowerCase()
  return events.filter((e) => {
    if (o.failures && !isFailureEvent(e)) return false
    if (!q) return true
    return e.type.toLowerCase().includes(q) || String(e.id) === q || o.summary(e).toLowerCase().includes(q)
  })
}

/* ─────────────────────────── the worker's Deployment ─────────────────────────── */

interface EnvVar {
  name?: string
  value?: string
  valueFrom?: {
    secretKeyRef?: { name?: string; key?: string }
    configMapKeyRef?: { name?: string; key?: string }
    fieldRef?: { fieldPath?: string }
    resourceFieldRef?: { resource?: string }
  }
}

interface ContainerLike {
  name?: string
  image?: string
  env?: EnvVar[]
  envFrom?: Array<{ secretRef?: { name?: string }; configMapRef?: { name?: string }; prefix?: string }>
  resources?: { requests?: Record<string, string>; limits?: Record<string, string> }
}

export interface DeploymentDetail {
  metadata: { name: string; namespace?: string; generation?: number; creationTimestamp?: string }
  spec?: { replicas?: number; strategy?: { type?: string }; template?: { spec?: { serviceAccountName?: string; containers?: ContainerLike[] } } }
  status?: {
    replicas?: number
    readyReplicas?: number
    updatedReplicas?: number
    availableReplicas?: number
    unavailableReplicas?: number
    observedGeneration?: number
    conditions?: Array<{ type?: string; status?: string; reason?: string; message?: string; lastTransitionTime?: string }>
  }
}

export interface EnvRef {
  name: string
  /** Where the value comes from. A literal's value is never carried: a spec can hold a pasted credential. */
  source: 'secret' | 'configmap' | 'field' | 'resource' | 'literal'
  /** `<secret>/<key>`, `<configmap>/<key>`, the field path; nothing for a literal. */
  ref?: string
}

export interface ContainerConfig {
  name: string
  image?: string
  env: EnvRef[]
  /** Whole Secrets and ConfigMaps mounted as environment (`envFrom`). */
  envFrom: Array<{ kind: 'secret' | 'configmap'; name: string; prefix?: string }>
  requests?: string
  limits?: string
}

const resourceLine = (r: Record<string, string> | undefined) => {
  const parts = Object.entries(r ?? {}).map(([k, v]) => `${k} ${v}`)
  return parts.length ? parts.join(' · ') : undefined
}

/** One container's configuration: what it is told, and where each value comes from — references, never values. */
export function containerConfig(c: ContainerLike): ContainerConfig {
  const env = (c.env ?? []).flatMap((e): EnvRef[] => {
    if (!e?.name) return []
    const f = e.valueFrom
    if (f?.secretKeyRef?.name) return [{ name: e.name, source: 'secret', ref: `${f.secretKeyRef.name}/${f.secretKeyRef.key ?? ''}` }]
    if (f?.configMapKeyRef?.name) return [{ name: e.name, source: 'configmap', ref: `${f.configMapKeyRef.name}/${f.configMapKeyRef.key ?? ''}` }]
    if (f?.fieldRef?.fieldPath) return [{ name: e.name, source: 'field', ref: f.fieldRef.fieldPath }]
    if (f?.resourceFieldRef?.resource) return [{ name: e.name, source: 'resource', ref: f.resourceFieldRef.resource }]
    return [{ name: e.name, source: 'literal' }]
  })
  const envFrom = (c.envFrom ?? []).flatMap((s): ContainerConfig['envFrom'] => {
    if (s?.secretRef?.name) return [{ kind: 'secret', name: s.secretRef.name, ...(s.prefix ? { prefix: s.prefix } : {}) }]
    if (s?.configMapRef?.name) return [{ kind: 'configmap', name: s.configMapRef.name, ...(s.prefix ? { prefix: s.prefix } : {}) }]
    return []
  })
  return {
    name: c.name ?? 'container',
    ...(c.image ? { image: c.image } : {}),
    env,
    envFrom,
    ...(resourceLine(c.resources?.requests) ? { requests: resourceLine(c.resources?.requests) } : {}),
    ...(resourceLine(c.resources?.limits) ? { limits: resourceLine(c.resources?.limits) } : {}),
  }
}

export interface RolloutView {
  desired: number
  ready: number
  updated: number
  available: number
  /** `complete`, `progressing` (a rollout is under way), `degraded` (fewer ready than wanted and not progressing), `scaled-to-zero`. */
  state: 'complete' | 'progressing' | 'degraded' | 'scaled-to-zero'
  message?: string
}

export function rolloutOf(d: DeploymentDetail): RolloutView {
  const desired = d.spec?.replicas ?? d.status?.replicas ?? 0
  const ready = d.status?.readyReplicas ?? 0
  const updated = d.status?.updatedReplicas ?? 0
  const available = d.status?.availableReplicas ?? 0
  const stale = (d.status?.observedGeneration ?? 0) < (d.metadata.generation ?? 0)
  const failed = d.status?.conditions?.find((c) => c.type === 'Progressing' && c.status === 'False')
  const state: RolloutView['state'] = desired === 0
    ? 'scaled-to-zero'
    : failed
    ? 'degraded'
    : stale || updated < desired || (d.status?.replicas ?? desired) > updated
    ? 'progressing'
    : ready < desired
    ? 'degraded'
    : 'complete'
  const message = failed?.message ?? (state === 'degraded' ? d.status?.conditions?.find((c) => c.type === 'Available' && c.status === 'False')?.message : undefined)
  return { desired, ready, updated, available, state, ...(message ? { message } : {}) }
}

/* ─────────────────────────── events ─────────────────────────── */

export interface EventIn {
  metadata: { name: string; uid?: string }
  type?: string
  reason?: string
  message?: string
  count?: number
  lastTimestamp?: string
  eventTime?: string
  firstTimestamp?: string
  involvedObject?: { kind?: string; name?: string }
}

export interface WorkerEvent {
  key: string
  warning: boolean
  reason: string
  message: string
  object: string
  count: number
  at?: string
}

/**
 * The namespace's events that are about the worker: its DurableWorker, its
 * Deployment, and the ReplicaSets and Pods named after the application.
 * Warnings first, then newest.
 */
export function workerEvents(events: readonly EventIn[], o: { application: string; name: string }): WorkerEvent[] {
  const mine = (n: string) => n === o.application || n === o.name || n.startsWith(`${o.application}-`) || n.startsWith(`${o.name}-`)
  return events
    .filter((e) => mine(e.involvedObject?.name ?? ''))
    .map((e): WorkerEvent => ({
      key: e.metadata.uid ?? e.metadata.name,
      warning: e.type === 'Warning',
      reason: e.reason ?? '',
      message: e.message ?? '',
      object: `${e.involvedObject?.kind ?? ''}/${e.involvedObject?.name ?? ''}`,
      count: typeof e.count === 'number' && e.count > 0 ? e.count : 1,
      ...(e.lastTimestamp ?? e.eventTime ?? e.firstTimestamp ? { at: e.lastTimestamp ?? e.eventTime ?? e.firstTimestamp } : {}),
    }))
    .sort((a, b) => Number(b.warning) - Number(a.warning) || (b.at ?? '').localeCompare(a.at ?? ''))
}

/* ─────────────────────────── starting a run ─────────────────────────── */

/**
 * The input a person typed for a new run: empty means none; otherwise it must
 * be a JSON object (a DurableRun's `spec.input` is one).
 */
export function parseRunInput(text: string): { ok: true; input?: Record<string, unknown> } | { ok: false; error: string } {
  const t = text.trim()
  if (!t) return { ok: true }
  let v: unknown
  try {
    v = JSON.parse(t)
  } catch (e) {
    return { ok: false, error: `Not JSON: ${e instanceof Error ? e.message : String(e)}` }
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: 'The input is a JSON object, like {"orderId": "A-1"}.' }
  return { ok: true, input: v as Record<string, unknown> }
}

/** A starting point for a type's input: its declared required and known properties, empty. */
export function inputSkeleton(schema: unknown): string {
  const s = (schema ?? {}) as { properties?: Record<string, { type?: string; default?: unknown; enum?: unknown[] }> }
  const props = s.properties
  if (!props || typeof props !== 'object' || !Object.keys(props).length) return ''
  const out: Record<string, unknown> = {}
  for (const [k, p] of Object.entries(props)) {
    out[k] = p?.default !== undefined
      ? p.default
      : Array.isArray(p?.enum) && p.enum.length
      ? p.enum[0]
      : p?.type === 'number' || p?.type === 'integer'
      ? 0
      : p?.type === 'boolean'
      ? false
      : p?.type === 'array'
      ? []
      : p?.type === 'object'
      ? {}
      : ''
  }
  return JSON.stringify(out, null, 2)
}
