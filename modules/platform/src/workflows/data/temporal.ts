import { bff, WorkflowsApiError } from './api.ts'

/**
 * Temporal, the reads (design 0029 §8.3, §8.7–§8.9). Everything goes through the
 * BFF (`/api/workflows/temporal/*`), which asks the authorization question as
 * the user and calls Temporal with the user's exchanged token. There is no
 * write here: actions are request objects (`requests.ts`).
 *
 * Temporal's JSON (grpc-gateway / protojson) spells enums in full
 * (`WORKFLOW_EXECUTION_STATUS_RUNNING`) and search attributes as Payloads
 * (`{metadata:{encoding:<b64>}, data:<b64>}`); both are read here, shorthand
 * forms included, so nothing above this file sees either.
 */

export type TemporalScope = 'canvas' | 'code'

export type TemporalStatus = 'Running' | 'Completed' | 'Failed' | 'Canceled' | 'Terminated' | 'ContinuedAsNew' | 'TimedOut' | 'Unknown'

const STATUSES: TemporalStatus[] = ['Running', 'Completed', 'Failed', 'Canceled', 'Terminated', 'ContinuedAsNew', 'TimedOut']

/** `WORKFLOW_EXECUTION_STATUS_CONTINUED_AS_NEW` | `ContinuedAsNew` | `3` … → `ContinuedAsNew`. */
export function readStatus(raw: unknown): TemporalStatus {
  if (typeof raw === 'number') return (['Unknown', ...STATUSES] as TemporalStatus[])[raw] ?? 'Unknown'
  if (typeof raw !== 'string') return 'Unknown'
  const s = raw.replace(/^WORKFLOW_EXECUTION_STATUS_/, '')
  const pascal = s.includes('_') || s === s.toUpperCase()
    ? s.toLowerCase().split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('')
    : s
  const fixed = pascal === 'Cancelled' ? 'Canceled' : pascal
  return (STATUSES as string[]).includes(fixed) ? fixed as TemporalStatus : 'Unknown'
}

function b64decode(s: string): string {
  try {
    const bin = atob(s)
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))
  } catch {
    return ''
  }
}

/**
 * A Payload's value when it is JSON (`json/plain`), else `undefined` — payloads
 * in any other encoding (binary, a codec's) are not shown (no codec server, §8.7).
 */
export function decodePayload(p: unknown): unknown {
  if (p === null || typeof p !== 'object') return p ?? undefined
  const o = p as { metadata?: Record<string, unknown>; data?: unknown }
  if (!o.metadata || typeof o.metadata !== 'object') return p // shorthand: already the value
  const enc = typeof o.metadata.encoding === 'string' ? b64decode(o.metadata.encoding) : ''
  if (enc !== 'json/plain') return undefined
  if (typeof o.data !== 'string') return null
  try {
    return JSON.parse(b64decode(o.data))
  } catch {
    return undefined
  }
}

/** `{payloads:[…]}` → the decoded values (undefined for non-JSON ones). */
export function decodePayloads(p: unknown): unknown[] {
  const arr = (p && typeof p === 'object' ? (p as { payloads?: unknown[] }).payloads : undefined) ?? []
  return Array.isArray(arr) ? arr.map(decodePayload) : []
}

/** A search attribute's string value(s), decoded. */
function attr(fields: Record<string, unknown> | undefined, name: string): string | undefined {
  const v = decodePayload(fields?.[name])
  if (typeof v === 'string') return v
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v.join(', ')
  return undefined
}

export interface TemporalRun {
  /** The KUBERNETES namespace (URLs never carry a Temporal one). */
  namespace: string
  scope: TemporalScope
  workflowId: string
  runId: string
  type: string
  status: TemporalStatus
  startTime?: string
  closeTime?: string
  taskQueue?: string
  historyLength?: number
  /** AdharDefinition — the DurableWorkflow a canvas run executes. */
  definition?: string
  submitter?: string
  /** AdharAwaiting — nodes waiting for an approval. */
  awaiting?: string
  application?: string
  environment?: string
  parent?: { workflowId: string; runId?: string }
}

type ExecInfo = {
  execution?: { workflowId?: string; runId?: string }
  type?: { name?: string }
  status?: unknown
  startTime?: string
  closeTime?: string
  taskQueue?: string
  historyLength?: string | number
  searchAttributes?: { indexedFields?: Record<string, unknown> }
  parentExecution?: { workflowId?: string; runId?: string }
}

export function readExecution(raw: unknown, namespace: string, scope: TemporalScope): TemporalRun | null {
  const e = (raw && typeof raw === 'object' ? raw : {}) as ExecInfo
  const workflowId = e.execution?.workflowId
  const runId = e.execution?.runId
  if (!workflowId || !runId) return null
  const f = e.searchAttributes?.indexedFields
  const hl = Number(e.historyLength)
  return {
    namespace,
    scope,
    workflowId,
    runId,
    type: e.type?.name ?? '',
    status: readStatus(e.status),
    ...(e.startTime ? { startTime: e.startTime } : {}),
    ...(e.closeTime ? { closeTime: e.closeTime } : {}),
    ...(e.taskQueue ? { taskQueue: e.taskQueue } : {}),
    ...(Number.isFinite(hl) && hl > 0 ? { historyLength: hl } : {}),
    ...(attr(f, 'AdharDefinition') ? { definition: attr(f, 'AdharDefinition') } : {}),
    ...(attr(f, 'AdharSubmitter') ? { submitter: attr(f, 'AdharSubmitter') } : {}),
    ...(attr(f, 'AdharAwaiting') ? { awaiting: attr(f, 'AdharAwaiting') } : {}),
    ...(attr(f, 'AdharApplication') ? { application: attr(f, 'AdharApplication') } : {}),
    ...(attr(f, 'AdharEnvironment') ? { environment: attr(f, 'AdharEnvironment') } : {}),
    ...(e.parentExecution?.workflowId ? { parent: { workflowId: e.parentExecution.workflowId, ...(e.parentExecution.runId ? { runId: e.parentExecution.runId } : {}) } } : {}),
  }
}

export const isClosed = (r: Pick<TemporalRun, 'status'>) => r.status !== 'Running'

/* ─────────────────────────── run references ─────────────────────────── */

export interface TemporalRunRef {
  engine: 'temporal'
  namespace: string
  scope: TemporalScope
  workflowId: string
  runId?: string
}

/** `temporal:<k8s-ns>/<canvas|code>/<urlenc wid>[/<runId>]` (§8.1). */
export function formatTemporalRef(r: Omit<TemporalRunRef, 'engine'>): string {
  return `temporal:${r.namespace}/${r.scope}/${encodeURIComponent(r.workflowId)}${r.runId ? `/${r.runId}` : ''}`
}

export function parseTemporalRef(ref: string): TemporalRunRef | undefined {
  if (!ref.startsWith('temporal:')) return undefined
  const parts = ref.slice('temporal:'.length).split('/')
  if (parts.length < 3 || parts.length > 4) return undefined
  const [namespace, scope, wid, runId] = parts
  if (!/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(namespace)) return undefined
  if (scope !== 'canvas' && scope !== 'code') return undefined
  let workflowId: string
  try {
    workflowId = decodeURIComponent(wid)
  } catch {
    return undefined
  }
  if (!workflowId) return undefined
  if (runId !== undefined && !/^[0-9a-fA-F-]{8,64}$/.test(runId)) return undefined
  return { engine: 'temporal', namespace, scope, workflowId, ...(runId ? { runId } : {}) }
}

/* ─────────────────────────── capabilities ─────────────────────────── */

export interface TemporalCapabilities {
  installed: boolean
  version?: string
  reachable: boolean
  identity: 'user' | 'none'
  interpreter: boolean
  namespaces: string[]
  archival: boolean
}

export function readTemporalCapabilities(raw: unknown): TemporalCapabilities {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<TemporalCapabilities>
  return {
    installed: r.installed === true,
    ...(typeof r.version === 'string' ? { version: r.version } : {}),
    reachable: r.reachable === true,
    // Never 'service' (INV-T1): anything else reads as none.
    identity: r.identity === 'user' ? 'user' : 'none',
    interpreter: r.interpreter === true,
    namespaces: Array.isArray(r.namespaces) ? r.namespaces.filter((s): s is string => typeof s === 'string') : [],
    archival: r.archival === true,
  }
}

export async function getTemporalCapabilities(): Promise<TemporalCapabilities> {
  return readTemporalCapabilities(await bff<unknown>('GET', '/temporal/capabilities'))
}

/* ─────────────────────────── reads ─────────────────────────── */

const enc = encodeURIComponent
const base = (namespace: string, scope: TemporalScope) => `/temporal/${enc(namespace)}/${scope}`
const runBase = (r: Omit<TemporalRunRef, 'engine'>) => `${base(r.namespace, r.scope)}/runs/${enc(r.workflowId)}/${r.runId ?? '-'}`

export interface TemporalRunFilters {
  status?: Exclude<TemporalStatus, 'Unknown'>
  type?: string
  definition?: string
  submitter?: string
  since?: string
  awaiting?: boolean
}

export function filterQuery(f: TemporalRunFilters, pageToken?: string): URLSearchParams {
  const q = new URLSearchParams()
  if (f.status) q.set('status', f.status)
  if (f.type) q.set('type', f.type)
  if (f.definition) q.set('definition', f.definition)
  if (f.submitter) q.set('submitter', f.submitter)
  if (f.since) q.set('since', f.since)
  if (f.awaiting) q.set('awaiting', 'true')
  if (pageToken) q.set('pageToken', pageToken)
  return q
}

export async function listTemporalRuns(namespace: string, scope: TemporalScope, f: TemporalRunFilters = {}, pageToken?: string): Promise<{ items: TemporalRun[]; nextPageToken?: string }> {
  const raw = await bff<{ executions?: unknown[]; nextPageToken?: string }>('GET', `${base(namespace, scope)}/runs`, { query: filterQuery(f, pageToken) })
  const items = (raw?.executions ?? []).map((e) => readExecution(e, namespace, scope)).filter((r): r is TemporalRun => r !== null)
  return { items, ...(raw?.nextPageToken ? { nextPageToken: raw.nextPageToken } : {}) }
}

export async function countTemporalRuns(namespace: string, scope: TemporalScope, f: TemporalRunFilters = {}): Promise<number> {
  const raw = await bff<{ count?: string | number }>('GET', `${base(namespace, scope)}/runs/count`, { query: filterQuery(f) })
  const n = Number(raw?.count ?? 0)
  return Number.isFinite(n) ? n : 0
}

export interface TemporalRunDetail {
  run: TemporalRun
  /** DescribeWorkflowExecution as Temporal answered it (the YAML tab shows it). */
  raw: unknown
  pendingActivities: Array<{ activityId: string; type: string; attempt: number; state: string; lastFailure?: string }>
  pendingChildren: Array<{ workflowId: string; runId?: string; type: string }>
}

export async function describeTemporalRun(ref: Omit<TemporalRunRef, 'engine'>): Promise<TemporalRunDetail | null> {
  const raw = await bff<{ workflowExecutionInfo?: unknown; pendingActivities?: unknown[]; pendingChildren?: unknown[] }>('GET', runBase(ref))
  const run = readExecution(raw?.workflowExecutionInfo, ref.namespace, ref.scope)
  if (!run) return null
  const acts = (raw?.pendingActivities ?? []) as Array<{ activityId?: string; activityType?: { name?: string }; attempt?: number; state?: string; lastFailure?: { message?: string } }>
  const kids = (raw?.pendingChildren ?? []) as Array<{ workflowId?: string; runId?: string; workflowTypeName?: string }>
  return {
    run,
    raw,
    pendingActivities: acts.map((a) => ({
      activityId: a.activityId ?? '',
      type: a.activityType?.name ?? '',
      attempt: Number(a.attempt ?? 1),
      state: String(a.state ?? '').replace(/^PENDING_ACTIVITY_STATE_/, ''),
      ...(a.lastFailure?.message ? { lastFailure: a.lastFailure.message } : {}),
    })),
    pendingChildren: kids.filter((k) => k.workflowId).map((k) => ({ workflowId: k.workflowId!, ...(k.runId ? { runId: k.runId } : {}), type: k.workflowTypeName ?? '' })),
  }
}

/** The whole history of a run, once (closed runs, the CLI shape). */
export async function getTemporalHistory(ref: Omit<TemporalRunRef, 'engine'>): Promise<{ runId: string; events: unknown[]; truncated: boolean }> {
  const raw = await bff<{ runId?: string; events?: unknown[]; truncated?: boolean }>('GET', `${runBase(ref)}/history`)
  return { runId: raw?.runId ?? ref.runId ?? '', events: raw?.events ?? [], truncated: raw?.truncated === true }
}

/** The URL of the live history stream (SSE). The browser's EventSource sends the session cookie. */
export function historyStreamUrl(ref: Omit<TemporalRunRef, 'engine'> & { runId: string }): string {
  return `/api/workflows${runBase(ref)}/history?follow=1`
}

export async function queryTemporalRun(ref: Omit<TemporalRunRef, 'engine'>, name: string): Promise<unknown> {
  const raw = await bff<{ queryResult?: unknown; queryRejected?: { status?: unknown } }>('GET', `${runBase(ref)}/query/${enc(name)}`)
  if (raw?.queryRejected) return { rejected: true, status: readStatus(raw.queryRejected.status) }
  const values = decodePayloads(raw?.queryResult)
  return values.length === 1 ? values[0] : values
}

export interface TaskQueueInfo {
  pollers: Array<{ identity: string; lastAccessTime?: string; ratePerSecond?: number }>
  backlog?: number
  backlogAge?: string
  addRate?: number
  dispatchRate?: number
}

export async function describeTaskQueue(namespace: string, scope: TemporalScope, name: string, type: 'workflow' | 'activity' = 'workflow'): Promise<TaskQueueInfo> {
  const raw = await bff<{ pollers?: Array<{ identity?: string; lastAccessTime?: string; ratePerSecond?: number }>; stats?: { approximateBacklogCount?: string | number; approximateBacklogAge?: string; tasksAddRate?: number; tasksDispatchRate?: number } }>(
    'GET',
    `${base(namespace, scope)}/task-queues/${enc(name)}`,
    { query: new URLSearchParams({ type }) },
  )
  const s = raw?.stats
  return {
    pollers: (raw?.pollers ?? []).map((p) => ({ identity: p.identity ?? '', ...(p.lastAccessTime ? { lastAccessTime: p.lastAccessTime } : {}), ...(typeof p.ratePerSecond === 'number' ? { ratePerSecond: p.ratePerSecond } : {}) })),
    ...(s?.approximateBacklogCount !== undefined ? { backlog: Number(s.approximateBacklogCount) } : {}),
    ...(s?.approximateBacklogAge ? { backlogAge: s.approximateBacklogAge } : {}),
    ...(typeof s?.tasksAddRate === 'number' ? { addRate: s.tasksAddRate } : {}),
    ...(typeof s?.tasksDispatchRate === 'number' ? { dispatchRate: s.tasksDispatchRate } : {}),
  }
}

/* ─────────────────────────── schedules (read-only, §8.8) ─────────────────────────── */

export interface TemporalSchedule {
  namespace: string
  scheduleId: string
  /** The definition it starts (`adhar-<definition>-<schedule>`), when the id follows the convention. */
  definition?: string
  paused: boolean
  /** Calendar / interval specs in Temporal's JSON. */
  spec: unknown
  futureActionTimes: string[]
  /** Oldest first, as Temporal lists them. */
  recentActions: Array<{ scheduleTime?: string; actualTime?: string; workflowId?: string; runId?: string }>
  notes?: string
}

/** The interpreter writes the definition's spec hash into the schedule's note (durable/schedules.go `scheduleNoteKey`). */
export const SCHEDULE_NOTE_PREFIX = 'adhar.io/spec-hash='

/** The spec hash a schedule was rendered from, when its note carries one. */
export function scheduleSpecHash(s: Pick<TemporalSchedule, 'notes'>): string | undefined {
  const n = s.notes?.trim()
  return n?.startsWith(SCHEDULE_NOTE_PREFIX) && n.length > SCHEDULE_NOTE_PREFIX.length ? n.slice(SCHEDULE_NOTE_PREFIX.length) : undefined
}

/** `adhar-<definition>-<schedule>` → the definition; the schedule name is the last segment. */
export function definitionOfSchedule(id: string): string | undefined {
  const m = /^adhar-(.+)-[^-]+$/.exec(id)
  return m ? m[1] : undefined
}

export function readScheduleEntry(raw: unknown, namespace: string): TemporalSchedule | null {
  const e = (raw && typeof raw === 'object' ? raw : {}) as {
    scheduleId?: string
    info?: { spec?: unknown; paused?: boolean; notes?: string; futureActionTimes?: string[]; recentActions?: Array<{ scheduleTime?: string; actualTime?: string; startWorkflowResult?: { workflowId?: string; runId?: string } }> }
  }
  if (!e.scheduleId) return null
  const def = definitionOfSchedule(e.scheduleId)
  return {
    namespace,
    scheduleId: e.scheduleId,
    ...(def ? { definition: def } : {}),
    paused: e.info?.paused === true,
    spec: e.info?.spec ?? null,
    futureActionTimes: e.info?.futureActionTimes ?? [],
    recentActions: (e.info?.recentActions ?? []).map((a) => ({
      ...(a.scheduleTime ? { scheduleTime: a.scheduleTime } : {}),
      ...(a.actualTime ? { actualTime: a.actualTime } : {}),
      ...(a.startWorkflowResult?.workflowId ? { workflowId: a.startWorkflowResult.workflowId } : {}),
      ...(a.startWorkflowResult?.runId ? { runId: a.startWorkflowResult.runId } : {}),
    })),
    ...(e.info?.notes ? { notes: e.info.notes } : {}),
  }
}

/** Pages of ListSchedules read for one namespace before the rest is left out (Temporal pages at 1000). */
export const MAX_SCHEDULE_PAGES = 5

/**
 * The Temporal server's own schedules in `<ns>.adhar` (`GET /:ns/schedules`,
 * as the user: the BFF asks `list durableworkflows` in `:ns` first). Every
 * page up to MAX_SCHEDULE_PAGES; `truncated` when more were left.
 */
export async function listTemporalSchedules(namespace: string): Promise<TemporalSchedule[] & { truncated?: boolean }> {
  const out: TemporalSchedule[] & { truncated?: boolean } = []
  let pageToken: string | undefined
  for (let i = 0; i < MAX_SCHEDULE_PAGES; i++) {
    const raw = await bff<{ schedules?: unknown[]; nextPageToken?: string }>('GET', `/temporal/${enc(namespace)}/schedules`, pageToken ? { query: new URLSearchParams({ pageToken }) } : {})
    out.push(...(raw?.schedules ?? []).map((s) => readScheduleEntry(s, namespace)).filter((s): s is TemporalSchedule => s !== null))
    pageToken = raw?.nextPageToken || undefined
    if (!pageToken) return out
  }
  out.truncated = true
  return out
}

/* ─────────────────────────── level C for a DurableWorkflow (§7.7) ─────────────────────────── */

/** What the interpreter's lint endpoint said; `unavailable` when this cluster does not run it. */
export interface DurableLintAnswer {
  valid: boolean
  message?: string
  unavailable?: boolean
}

/**
 * `POST /api/workflows/temporal/lint`: the BFF asks `create durableworkflows` in
 * `namespace` as the person, then forwards to adhar-interpreter-lint, which runs
 * the interpreter's own Validate with CEL compiled for real. A cluster without
 * that service answers 503 `lint_unavailable`: that is no verdict, and level A
 * (the same rules, in the browser) has already spoken, so it is reported as
 * unavailable rather than as a refusal.
 */
export async function lintDurable(body: { namespace: string; manifest: Record<string, unknown> }, cluster?: string): Promise<DurableLintAnswer> {
  try {
    const r = await bff<{ valid?: boolean; message?: string }>('POST', '/temporal/lint', { body, cluster })
    return { valid: r.valid === true, ...(r.message ? { message: r.message } : {}) }
  } catch (e) {
    if (e instanceof WorkflowsApiError && e.status === 503 && e.code === 'lint_unavailable') return { valid: true, unavailable: true }
    throw e
  }
}
