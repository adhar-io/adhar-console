import { getDiscovery, getServerAuthConfig } from '@adhar/auth/server'
import type { K8sIdentity } from '../k8s/gateway.ts'

/**
 * The BFF's Temporal client (design 0029 §4.4, §8.9; D-11, INV-T1). READS ONLY.
 *
 * Every call carries ONE credential: the signed-in user's own token, exchanged
 * at Keycloak (RFC 8693 standard token exchange, `audience=temporal`,
 * `scope=temporal`) for a token whose only audience is Temporal. There is no
 * service fallback and no other way to obtain a bearer in this module: when the
 * exchange fails the call fails. The session token itself is never forwarded —
 * it is also the user's kube-apiserver credential (`gateway.ts`), and Temporal
 * has no business holding that.
 *
 * Writes do not exist here. A person acts on a durable run by creating a
 * Kubernetes request object (DurableRun / DurableApproval / DurableRunAction)
 * through the gateway, as themselves; the namespace's interpreter is the only
 * writer of `<ns>.adhar`. `READ_ENDPOINTS` is the allow-list every request is
 * checked against, and `temporal_test.ts` fails the build if a mutating method
 * or path appears.
 *
 * Paths are the frontend's HTTP API (grpc-gateway, `/api/v1` prefix), checked
 * against go.temporal.io/api v1.64.3 `workflowservice/v1/service.pb.gw.go`.
 */

/* ─────────────────────────── configuration ─────────────────────────── */

export interface TemporalConfig {
  /** `https://temporal-frontend.adhar-system.svc.cluster.local:7243` (the descriptor's `httpAddress`). */
  baseUrl: string
  /** PEM of the frontend's CA (`adhar-temporal-ca` mount, `ca.crt` only). */
  caFile?: string
}

/** Default mount of the frontend CA (Secret `temporal-frontend-ca`, key `ca.crt`). */
export const DEFAULT_CA_FILE = '/etc/adhar/temporal-ca/ca.crt'

export function temporalConfig(): TemporalConfig | null {
  const baseUrl = (Deno.env.get('TEMPORAL_HTTP_URL') ?? '').trim().replace(/\/+$/, '')
  if (!baseUrl) return null
  return { baseUrl, caFile: Deno.env.get('TEMPORAL_CA_FILE') ?? DEFAULT_CA_FILE }
}

/* ─────────────────────────── the read allow-list ─────────────────────────── */

/**
 * The ONLY upstream calls this module makes. GET everywhere, plus the one POST
 * Temporal classifies as a read (`QueryWorkflow`, `common/api/metadata.go`).
 * Never: any mutating API, `ListNamespaces`, `GetClusterInfo`,
 * `GetSearchAttributes`, the operator service.
 */
export const READ_ENDPOINTS: ReadonlyArray<{ name: string; method: 'GET' | 'POST'; path: RegExp }> = [
  { name: 'GetSystemInfo', method: 'GET', path: /^\/api\/v1\/system-info$/ },
  { name: 'ListWorkflowExecutions', method: 'GET', path: /^\/api\/v1\/namespaces\/[^/]+\/workflows$/ },
  { name: 'CountWorkflowExecutions', method: 'GET', path: /^\/api\/v1\/namespaces\/[^/]+\/workflow-count$/ },
  { name: 'DescribeWorkflowExecution', method: 'GET', path: /^\/api\/v1\/namespaces\/[^/]+\/workflows\/[^/]+$/ },
  { name: 'GetWorkflowExecutionHistory', method: 'GET', path: /^\/api\/v1\/namespaces\/[^/]+\/workflows\/[^/]+\/history$/ },
  { name: 'QueryWorkflow', method: 'POST', path: /^\/api\/v1\/namespaces\/[^/]+\/workflows\/[^/]+\/query\/[^/]+$/ },
  { name: 'DescribeTaskQueue', method: 'GET', path: /^\/api\/v1\/namespaces\/[^/]+\/task-queues\/[^/]+$/ },
  { name: 'ListSchedules', method: 'GET', path: /^\/api\/v1\/namespaces\/[^/]+\/schedules$/ },
  { name: 'DescribeSchedule', method: 'GET', path: /^\/api\/v1\/namespaces\/[^/]+\/schedules\/[^/]+$/ },
]

/** Is `method path` one of the read endpoints? (`path` without the query string.) */
export function isReadEndpoint(method: string, path: string): boolean {
  return READ_ENDPOINTS.some((e) => e.method === method.toUpperCase() && e.path.test(path))
}

/* ─────────────────────────── errors ─────────────────────────── */

export class TemporalError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = 'TemporalError'
  }
}

/* ─────────────────────────── token exchange ─────────────────────────── */

export interface ExchangedToken {
  token: string
  /** Seconds from now, as Keycloak reported it. */
  expiresIn: number
}

/** RFC 8693 at Keycloak: subject = the caller's OWN token. */
export type Exchanger = (subjectToken: string) => Promise<ExchangedToken>

export const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange'
export const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token'
export const TEMPORAL_AUDIENCE = 'temporal'

/** The form body of the exchange (exported for the tests: it never names another subject). */
export function exchangeForm(subjectToken: string, client: { id: string; secret: string }): URLSearchParams {
  return new URLSearchParams({
    grant_type: TOKEN_EXCHANGE_GRANT,
    client_id: client.id,
    client_secret: client.secret,
    subject_token: subjectToken,
    subject_token_type: ACCESS_TOKEN_TYPE,
    requested_token_type: ACCESS_TOKEN_TYPE,
    audience: TEMPORAL_AUDIENCE,
    scope: TEMPORAL_AUDIENCE,
  })
}

/** The console's own confidential client exchanges (it is the requester; F-19). */
export const keycloakExchanger: Exchanger = async (subjectToken) => {
  const cfg = getServerAuthConfig()
  if (!cfg) throw new TemporalError(503, 'auth_not_configured', 'Sign-in is not configured on this console, so no Temporal token can be obtained.')
  const { token_endpoint } = await getDiscovery(cfg)
  const res = await fetch(token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: exchangeForm(subjectToken, { id: cfg.clientId, secret: cfg.clientSecret }),
    signal: AbortSignal.timeout(10_000),
  })
  const text = await res.text()
  if (!res.ok) {
    // 400 invalid_request/invalid_client from Keycloak means the realm is not
    // set up for the exchange (token exchange off on adhar-console, or the
    // `temporal` scope missing) — the platform's gap, not the user's.
    const status = res.status === 401 || res.status === 403 ? 403 : 503
    throw new TemporalError(status, 'token_exchange_failed', `Keycloak refused the Temporal token exchange (HTTP ${res.status}): ${text.slice(0, 200)}`)
  }
  const body = JSON.parse(text) as { access_token?: string; expires_in?: number }
  if (!body.access_token) throw new TemporalError(503, 'token_exchange_failed', 'Keycloak answered the Temporal token exchange without a token.')
  return { token: body.access_token, expiresIn: Number(body.expires_in ?? 60) }
}

/** At most this long per session (D-11), and never past the token's own expiry. */
export const EXCHANGE_TTL_MS = 60_000
const EXCHANGE_SKEW_MS = 10_000
const EXCHANGE_CACHE_MAX = 5_000

async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * A per-session cache of exchanged tokens, keyed by a hash of the SUBJECT
 * token: a cached entry can only ever be returned to the holder of the token it
 * was exchanged from.
 */
export class ExchangeCache {
  private entries = new Map<string, { token: string; until: number }>()
  constructor(private readonly exchange: Exchanger, private readonly now: () => number = Date.now) {}

  async bearerFor(subjectToken: string): Promise<string> {
    if (!subjectToken) throw new TemporalError(401, 'unauthenticated', 'Sign in to continue.')
    const key = await sha256(subjectToken)
    const hit = this.entries.get(key)
    const t = this.now()
    if (hit && hit.until > t) return hit.token
    const ex = await this.exchange(subjectToken)
    const until = t + Math.min(EXCHANGE_TTL_MS, Math.max(0, ex.expiresIn * 1000 - EXCHANGE_SKEW_MS))
    if (this.entries.size >= EXCHANGE_CACHE_MAX) {
      for (const [k, v] of this.entries) if (v.until <= t) this.entries.delete(k)
      if (this.entries.size >= EXCHANGE_CACHE_MAX) this.entries.delete(this.entries.keys().next().value as string)
    }
    this.entries.set(key, { token: ex.token, until })
    return ex.token
  }

  clear(): void {
    this.entries.clear()
  }
}

/* ─────────────────────────── visibility queries ─────────────────────────── */

/** Temporal's execution statuses, as the visibility query names them. */
export const EXECUTION_STATUSES = ['Running', 'Completed', 'Failed', 'Canceled', 'Terminated', 'ContinuedAsNew', 'TimedOut'] as const
export type ExecutionStatus = typeof EXECUTION_STATUSES[number]

export type Scope = 'canvas' | 'code'

export interface RunFilters {
  status?: ExecutionStatus
  /** WorkflowType (code-first types; `adhar.Interpreter` for canvas runs). */
  type?: string
  /** AdharDefinition — the DurableWorkflow's name (canvas scope only). */
  definition?: string
  /** AdharSubmitter — the API server username of whoever started it. */
  submitter?: string
  /** StartTime >= this RFC 3339 instant. */
  since?: string
  /** Only runs waiting on an approval (AdharAwaiting IS NOT NULL; canvas scope only). */
  awaiting?: boolean
  /** TaskQueue — the queue a code-first run was started on (a DurableWorker's queue). */
  taskQueue?: string
  /** `failed`: the runs that ended badly — Failed, TimedOut or Terminated (a worker's failure analysis). */
  outcome?: 'failed'
}

/** The closed statuses `outcome=failed` selects. Canceled is a person's choice, not a failure. */
export const FAILED_STATUSES: readonly ExecutionStatus[] = ['Failed', 'TimedOut', 'Terminated']

const TYPE_RE = /^[A-Za-z0-9_.:-]{1,200}$/
const NAME_RE = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/
const USER_RE = /^[A-Za-z0-9_.@:+-]{1,256}$/
/** Task queue names: the same closed alphabet the route's path segment allows. */
const QUEUE_RE = /^[A-Za-z0-9_.:@+-]{1,255}$/
const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/

export type Parsed<T> = { ok: true; value: T } | { ok: false; detail: string }

/**
 * The run filters from a request's query string. Only the allow-listed keys are
 * read; every value is checked against a closed alphabet BEFORE it goes near a
 * query, so a quote or an operator can never reach Temporal. There is no
 * free-text query parameter at all.
 */
/** The CLI's `--since` window (`2h`, `7d`; cmd/workflow list.go) as milliseconds. */
const WINDOW_RE = /^(\d{1,6})(s|m|h|d|w)$/
const WINDOW_MS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }
/** `adhar workflow list --status` falls back to the Argo phase flag; those names map onto Temporal's. */
const STATUS_ALIASES: Record<string, ExecutionStatus> = { Succeeded: 'Completed', Error: 'Failed' }

export function parseRunFilters(q: URLSearchParams, scope: Scope, now: number = Date.now()): Parsed<RunFilters> {
  const out: RunFilters = {}
  const rawStatus = q.get('status')
  const status = rawStatus ? STATUS_ALIASES[rawStatus] ?? rawStatus : rawStatus
  if (status) {
    if (!(EXECUTION_STATUSES as readonly string[]).includes(status)) return { ok: false, detail: `status must be one of ${EXECUTION_STATUSES.join(', ')}.` }
    out.status = status as ExecutionStatus
  }
  const type = q.get('type')
  if (type) {
    if (!TYPE_RE.test(type)) return { ok: false, detail: 'type is not a workflow type name.' }
    out.type = type
  }
  const definition = q.get('definition')
  if (definition) {
    if (scope !== 'canvas') return { ok: false, detail: 'definition filters canvas runs only.' }
    if (!NAME_RE.test(definition)) return { ok: false, detail: 'definition is not a DurableWorkflow name.' }
    out.definition = definition
  }
  const submitter = q.get('submitter')
  if (submitter) {
    if (!USER_RE.test(submitter)) return { ok: false, detail: 'submitter is not a user name.' }
    out.submitter = submitter
  }
  const since = q.get('since')
  if (since) {
    const w = WINDOW_RE.exec(since)
    if (w) out.since = new Date(now - Number(w[1]) * WINDOW_MS[w[2]]).toISOString()
    else if (!RFC3339_RE.test(since) || Number.isNaN(Date.parse(since))) return { ok: false, detail: 'since must be an RFC 3339 time or a window like 2h or 7d.' }
    else out.since = new Date(Date.parse(since)).toISOString()
  }
  const awaiting = q.get('awaiting')
  if (awaiting === 'true' || awaiting === '1') {
    if (scope !== 'canvas') return { ok: false, detail: 'awaiting filters canvas runs only.' }
    out.awaiting = true
  }
  const taskQueue = q.get('taskQueue')
  if (taskQueue) {
    if (!QUEUE_RE.test(taskQueue)) return { ok: false, detail: 'taskQueue is not a task queue name.' }
    out.taskQueue = taskQueue
  }
  const outcome = q.get('outcome')
  if (outcome) {
    if (outcome !== 'failed') return { ok: false, detail: 'outcome must be failed.' }
    if (out.status) return { ok: false, detail: 'outcome and status cannot be combined.' }
    out.outcome = 'failed'
  }
  return { ok: true, value: out }
}

/** The visibility query, built ONLY from validated filters (never forwarded). */
export function buildVisibilityQuery(f: RunFilters): string {
  const clauses: string[] = []
  // Each value has already passed a closed alphabet without quotes; quoting is
  // belt and braces.
  const lit = (v: string) => `'${v.replace(/['\\]/g, '')}'`
  if (f.status) clauses.push(`ExecutionStatus = ${lit(f.status)}`)
  if (f.type) clauses.push(`WorkflowType = ${lit(f.type)}`)
  if (f.definition) clauses.push(`AdharDefinition = ${lit(f.definition)}`)
  if (f.submitter) clauses.push(`AdharSubmitter = ${lit(f.submitter)}`)
  if (f.since) clauses.push(`StartTime >= ${lit(f.since)}`)
  if (f.awaiting) clauses.push('AdharAwaiting IS NOT NULL')
  if (f.taskQueue) clauses.push(`TaskQueue = ${lit(f.taskQueue)}`)
  if (f.outcome === 'failed') clauses.push(`(${FAILED_STATUSES.map((st) => `ExecutionStatus = ${lit(st)}`).join(' OR ')})`)
  return clauses.join(' AND ')
}

/* ─────────────────────────── the reader ─────────────────────────── */

export const MAX_PAGE_SIZE = 100

/**
 * `closeOnly` asks for the closing event alone (HISTORY_EVENT_FILTER_TYPE_CLOSE_EVENT):
 * one small read per run for the failure analysis, never the whole history.
 */
export type HistoryWait = { pageToken?: string; wait?: boolean; skipArchival?: boolean; closeOnly?: boolean }

/** Task queue kinds DescribeTaskQueue (DEFAULT mode) answers for. */
export type TaskQueueType = 'workflow' | 'activity'

/**
 * The reader. Its method names are the read RPCs; `temporal_test.ts` asserts
 * that this set stays a subset of `READ_ENDPOINTS`.
 */
export interface TemporalReader {
  systemInfo(id: K8sIdentity): Promise<unknown>
  listWorkflows(id: K8sIdentity, tns: string, o: { query: string; pageSize?: number; pageToken?: string }): Promise<unknown>
  countWorkflows(id: K8sIdentity, tns: string, query: string): Promise<unknown>
  describeWorkflow(id: K8sIdentity, tns: string, wid: string, rid?: string): Promise<unknown>
  history(id: K8sIdentity, tns: string, wid: string, rid: string | undefined, o?: HistoryWait, signal?: AbortSignal): Promise<unknown>
  queryWorkflow(id: K8sIdentity, tns: string, wid: string, rid: string | undefined, name: string): Promise<unknown>
  describeTaskQueue(id: K8sIdentity, tns: string, name: string, type: TaskQueueType): Promise<unknown>
  listSchedules(id: K8sIdentity, tns: string, o?: { pageSize?: number; pageToken?: string }): Promise<unknown>
  describeSchedule(id: K8sIdentity, tns: string, scheduleId: string): Promise<unknown>
}

export interface ReaderDeps {
  config: TemporalConfig
  /** The caller's exchanged bearer — `ExchangeCache.bearerFor(id.token)`. */
  bearer(id: K8sIdentity): Promise<string>
  fetch(url: string, init: RequestInit): Promise<Response>
}

const enc = encodeURIComponent

/** Upstream errors in the console's words. A PermissionDenied is never retried as anyone else. */
export async function temporalErrorOf(res: Response, what: string): Promise<TemporalError> {
  let message = ''
  try {
    const t = await res.text()
    message = (JSON.parse(t) as { message?: string }).message ?? t
  } catch {
    // body unreadable
  }
  message = message.slice(0, 300)
  switch (res.status) {
    case 400:
      return new TemporalError(400, 'invalid', message || `${what} was refused as invalid.`)
    case 401:
    case 403:
      return new TemporalError(403, 'temporal_forbidden', "Your account has no access to this project's Temporal namespace.")
    case 404:
      return new TemporalError(404, 'not_found', message || `${what}: not found.`)
    case 409:
      return new TemporalError(409, 'conflict', message || `${what}: conflict.`)
    case 503:
    case 504:
      return new TemporalError(503, 'temporal_unavailable', `Temporal did not answer ${what}${message ? `: ${message}` : ''}.`)
    default:
      return new TemporalError(502, 'upstream_error', `Temporal answered HTTP ${res.status} for ${what}${message ? `: ${message}` : ''}.`)
  }
}

export function createTemporalReader(deps: ReaderDeps): TemporalReader {
  async function call(id: K8sIdentity, method: 'GET' | 'POST', path: string, what: string, opts: { query?: URLSearchParams; body?: unknown; signal?: AbortSignal } = {}): Promise<unknown> {
    if (!isReadEndpoint(method, path)) throw new Error(`temporal.ts refuses ${method} ${path}: not a read endpoint`)
    const bearer = await deps.bearer(id)
    const q = opts.query?.toString()
    let res: Response
    try {
      res = await deps.fetch(`${deps.config.baseUrl}${path}${q ? `?${q}` : ''}`, {
        method,
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${bearer}`,
          ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        signal: opts.signal ?? AbortSignal.timeout(30_000),
      })
    } catch (e) {
      if ((e as Error)?.name === 'AbortError' && opts.signal?.aborted) throw e
      throw new TemporalError(503, 'temporal_unavailable', `Temporal is unreachable (${(e as Error)?.message ?? e}).`)
    }
    if (!res.ok) throw await temporalErrorOf(res, what)
    return await res.json()
  }
  const ns = (tns: string) => `/api/v1/namespaces/${enc(tns)}`
  const page = (n?: number) => String(Math.max(1, Math.min(MAX_PAGE_SIZE, n ?? MAX_PAGE_SIZE)))
  const runQ = (rid?: string) => {
    const q = new URLSearchParams()
    if (rid) q.set('execution.runId', rid)
    return q
  }
  return {
    systemInfo: (id) => call(id, 'GET', '/api/v1/system-info', 'system info'),
    listWorkflows: (id, tns, o) => {
      const q = new URLSearchParams({ pageSize: page(o.pageSize) })
      if (o.query) q.set('query', o.query)
      if (o.pageToken) q.set('nextPageToken', o.pageToken)
      return call(id, 'GET', `${ns(tns)}/workflows`, 'the run list', { query: q })
    },
    countWorkflows: (id, tns, query) => call(id, 'GET', `${ns(tns)}/workflow-count`, 'the run count', { query: new URLSearchParams(query ? { query } : {}) }),
    describeWorkflow: (id, tns, wid, rid) => call(id, 'GET', `${ns(tns)}/workflows/${enc(wid)}`, `run ${wid}`, { query: runQ(rid) }),
    history: (id, tns, wid, rid, o = {}, signal) => {
      const q = runQ(rid)
      if (o.pageToken) q.set('nextPageToken', o.pageToken)
      if (o.wait) q.set('waitNewEvent', 'true')
      if (o.skipArchival) q.set('skipArchival', 'true')
      if (o.closeOnly) q.set('historyEventFilterType', 'HISTORY_EVENT_FILTER_TYPE_CLOSE_EVENT')
      return call(id, 'GET', `${ns(tns)}/workflows/${enc(wid)}/history`, `the history of ${wid}`, { query: q, signal })
    },
    queryWorkflow: (id, tns, wid, rid, name) =>
      call(id, 'POST', `${ns(tns)}/workflows/${enc(wid)}/query/${enc(name)}`, `query ${name} on ${wid}`, {
        body: { execution: { workflowId: wid, ...(rid ? { runId: rid } : {}) }, query: { queryType: name } },
      }),
    // V-18: `report_pollers` is deprecated together with ENHANCED mode
    // (go.temporal.io/api v1.64.3). DEFAULT mode returns `pollers` always and
    // `reportStats=true` adds `stats` (backlog count and age, add/dispatch rates).
    describeTaskQueue: (id, tns, name, type) =>
      call(id, 'GET', `${ns(tns)}/task-queues/${enc(name)}`, `task queue ${name}`, {
        query: new URLSearchParams({ taskQueueType: type === 'activity' ? 'TASK_QUEUE_TYPE_ACTIVITY' : 'TASK_QUEUE_TYPE_WORKFLOW', reportStats: 'true' }),
      }),
    listSchedules: (id, tns, o = {}) => {
      const q = new URLSearchParams({ maximumPageSize: page(o.pageSize) })
      if (o.pageToken) q.set('nextPageToken', o.pageToken)
      return call(id, 'GET', `${ns(tns)}/schedules`, 'the schedules', { query: q })
    },
    describeSchedule: (id, tns, scheduleId) => call(id, 'GET', `${ns(tns)}/schedules/${enc(scheduleId)}`, `schedule ${scheduleId}`),
  }
}

/* ─────────────────────────── the real wiring ─────────────────────────── */

interface HttpClientLike {
  close(): void
}
const denoNs = globalThis as unknown as { Deno?: { createHttpClient(opts: { caCerts?: string[] }): HttpClientLike } }

/** A missing CA is looked for again after this; a present one is re-read for rotation after `CA_REREAD_MS`. */
export const CA_RETRY_MS = 30_000
export const CA_REREAD_MS = 10 * 60_000

/**
 * The TLS client for the frontend's CA file. The console's mount of that CA is
 * OPTIONAL (it starts on clusters without Temporal, and the kubelet fills the
 * volume when the package is enabled later), so a missing file is NOT cached:
 * it is looked for again every `CA_RETRY_MS`. Caching its absence left a
 * console that started before Temporal failing every read with "unknown
 * authority" until someone restarted it. A present CA is re-read every
 * `CA_REREAD_MS` and the client replaced only when the PEM changed.
 */
export function caClientCache(deps: {
  read(file: string): Promise<string>
  create(pem: string): HttpClientLike
  now(): number
}): (caFile: string | undefined) => Promise<HttpClientLike | undefined> {
  let cur: { file: string; pem?: string; client?: HttpClientLike; at: number } | null = null
  return async (caFile) => {
    if (!caFile) return undefined
    if (cur?.file === caFile && deps.now() - cur.at < (cur.client ? CA_REREAD_MS : CA_RETRY_MS)) return cur.client
    let pem: string | undefined
    try {
      pem = (await deps.read(caFile)).trim() || undefined
    } catch {
      // Not mounted (yet): the system trust store decides, and refuses a private CA.
    }
    // Unchanged, or unreadable for a moment after it was read: keep the client in use.
    if (cur?.file === caFile && cur.client && (!pem || pem === cur.pem)) {
      cur.at = deps.now()
      return cur.client
    }
    if (cur?.client) cur.client.close()
    cur = { file: caFile, ...(pem ? { pem, client: deps.create(pem) } : {}), at: deps.now() }
    return cur.client
  }
}

const clientFor = caClientCache({
  read: (file) => Deno.readTextFile(file),
  create: (pem) => denoNs.Deno!.createHttpClient({ caCerts: [pem] }),
  now: Date.now,
})

const exchangeCache = new ExchangeCache(keycloakExchanger)

/** The process's reader, or null when TEMPORAL_HTTP_URL is not configured. */
export function realTemporalReader(): TemporalReader | null {
  const config = temporalConfig()
  if (!config) return null
  return createTemporalReader({
    config,
    bearer: (id) => exchangeCache.bearerFor(id.token),
    fetch: async (url, init) => {
      const client = await clientFor(config.caFile)
      return fetch(url, { ...init, ...(client ? { client } : {}) } as RequestInit)
    },
  })
}

/* ─────────── the CLI's shapes (adhar platform/workflows/bff.go) ─────────── */

/** The fields of a WorkflowExecutionInfo the CLI lists (`TemporalRun` in bff.go). */
export interface RunSummary {
  workflowId: string
  runId: string
  type: string
  status: string
  startTime?: string
  closeTime?: string
  definition?: string
  submitter?: string
  provenance?: string
  awaiting?: string[]
  taskQueue?: string
}

const SUMMARY_STATUSES = ['Running', 'Completed', 'Failed', 'Canceled', 'Terminated', 'ContinuedAsNew', 'TimedOut']

/** `WORKFLOW_EXECUTION_STATUS_TIMED_OUT` | `3` | `TimedOut` → `TimedOut`. */
export function summaryStatus(raw: unknown): string {
  if (typeof raw === 'number') return SUMMARY_STATUSES[raw - 1] ?? 'Unknown'
  if (typeof raw !== 'string') return 'Unknown'
  const s = raw.replace(/^WORKFLOW_EXECUTION_STATUS_/, '')
  const pascal = s.includes('_') || s === s.toUpperCase() ? s.toLowerCase().split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('') : s
  const fixed = pascal === 'Cancelled' ? 'Canceled' : pascal
  return SUMMARY_STATUSES.includes(fixed) ? fixed : 'Unknown'
}

function b64text(s: string): string | null {
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)))
  } catch {
    return null
  }
}

/** A search attribute Payload's value, when it is `json/plain` (anything else is not shown). */
export function payloadValue(p: unknown): unknown {
  if (p === null || typeof p !== 'object') return p ?? undefined
  const o = p as { metadata?: Record<string, unknown>; data?: unknown }
  if (!o.metadata || typeof o.metadata !== 'object') return p
  if (typeof o.metadata.encoding !== 'string' || b64text(o.metadata.encoding) !== 'json/plain' || typeof o.data !== 'string') return undefined
  const text = b64text(o.data)
  if (text === null) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const strings = (v: unknown): string[] => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

export function runSummary(raw: unknown): RunSummary | null {
  const e = (raw && typeof raw === 'object' ? raw : {}) as {
    execution?: { workflowId?: string; runId?: string }
    type?: { name?: string }
    status?: unknown
    startTime?: string
    closeTime?: string
    taskQueue?: string
    searchAttributes?: { indexedFields?: Record<string, unknown> }
  }
  const workflowId = e.execution?.workflowId
  const runId = e.execution?.runId
  if (!workflowId || !runId) return null
  const f = e.searchAttributes?.indexedFields ?? {}
  const one = (k: string) => strings(payloadValue(f[k])).join(', ') || undefined
  const awaiting = strings(payloadValue(f.AdharAwaiting))
  const out: RunSummary = { workflowId, runId, type: e.type?.name ?? '', status: summaryStatus(e.status) }
  if (e.startTime) out.startTime = e.startTime
  if (e.closeTime) out.closeTime = e.closeTime
  for (const [k, attr] of [['definition', 'AdharDefinition'], ['submitter', 'AdharSubmitter'], ['provenance', 'AdharProvenance']] as const) {
    const v = one(attr)
    if (v) out[k] = v
  }
  if (awaiting.length) out.awaiting = awaiting
  if (e.taskQueue) out.taskQueue = e.taskQueue
  return out
}

/**
 * A ListSchedules entry with the three fields the CLI prints lifted to the
 * top (`paused`, `nextActionTime`, `recentAction`); Temporal's own fields
 * stay, so the browser reads what it always read.
 */
export function scheduleSummary(raw: unknown): Record<string, unknown> {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown> & { info?: { paused?: boolean; futureActionTimes?: string[]; recentActions?: unknown[] } }
  const recent = s.info?.recentActions ?? []
  return {
    ...s,
    paused: s.info?.paused === true,
    ...(s.info?.futureActionTimes?.[0] ? { nextActionTime: s.info.futureActionTimes[0] } : {}),
    ...(recent.length ? { recentAction: recent[recent.length - 1] } : {}),
  }
}

/** Temporal's int64 count arrives as a JSON string; the CLI decodes a number. */
export function countOf(raw: unknown): { count: number } {
  const n = Number((raw as { count?: unknown } | null)?.count ?? 0)
  return { count: Number.isFinite(n) ? n : 0 }
}

/* ─────────────────────────── failure analysis ─────────────────────────── */

/** One link of a Temporal Failure's cause chain, without its stack trace or payloads. */
export interface FailureLink {
  /** `application` | `timeout` | `activity` | `child` | `canceled` | `terminated` | `server` | `reset` | `nexus` | `unknown`. */
  kind: string
  message: string
  /** ApplicationFailure type (the exception class, or the type the code chose). */
  type?: string
  nonRetryable?: boolean
  /** `StartToClose`, `ScheduleToClose`, `Heartbeat`, `ScheduleToStart`. */
  timeoutType?: string
  /** The activity type an activity failure wraps. */
  activity?: string
  /** The child workflow type a child failure wraps. */
  childWorkflow?: string
}

/** How a closed run ended, read from its close event alone. */
export interface CloseFailure {
  /** `WorkflowExecutionFailed` | `WorkflowExecutionTimedOut` | `WorkflowExecutionTerminated` | … */
  eventType: string
  time?: string
  /** Outermost first, at most `MAX_CAUSE_DEPTH` links. */
  chain: FailureLink[]
  retryState?: string
  /** Terminate: the identity that asked (the interpreter, naming the person in it) and the reason. */
  terminatedBy?: string
  reason?: string
}

export const MAX_CAUSE_DEPTH = 6
const MAX_MESSAGE = 500

const pascalOf = (raw: unknown, prefix: RegExp): string | undefined => {
  if (typeof raw !== 'string' || !raw) return undefined
  const s = raw.replace(prefix, '')
  if (!s.includes('_') && s !== s.toUpperCase()) return s.charAt(0).toUpperCase() + s.slice(1)
  return s.toLowerCase().split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('')
}

type RawFailure = {
  message?: string
  cause?: RawFailure
  applicationFailureInfo?: { type?: string; nonRetryable?: boolean }
  timeoutFailureInfo?: { timeoutType?: string }
  activityFailureInfo?: { activityType?: { name?: string } }
  childWorkflowExecutionFailureInfo?: { workflowType?: { name?: string } }
  canceledFailureInfo?: unknown
  terminatedFailureInfo?: unknown
  serverFailureInfo?: { nonRetryable?: boolean }
  resetWorkflowFailureInfo?: unknown
  nexusOperationExecutionFailureInfo?: unknown
}

/** A Failure's cause chain, outermost first. Stack traces and encoded details are never copied. */
export function failureChain(raw: unknown): FailureLink[] {
  const out: FailureLink[] = []
  let f = raw && typeof raw === 'object' ? raw as RawFailure : undefined
  while (f && out.length < MAX_CAUSE_DEPTH) {
    const message = typeof f.message === 'string' ? f.message.slice(0, MAX_MESSAGE) : ''
    const link: FailureLink = f.applicationFailureInfo
      ? { kind: 'application', message, ...(f.applicationFailureInfo.type ? { type: String(f.applicationFailureInfo.type).slice(0, 200) } : {}), ...(f.applicationFailureInfo.nonRetryable ? { nonRetryable: true } : {}) }
      : f.timeoutFailureInfo
      ? { kind: 'timeout', message, ...(pascalOf(f.timeoutFailureInfo.timeoutType, /^TIMEOUT_TYPE_/) ? { timeoutType: pascalOf(f.timeoutFailureInfo.timeoutType, /^TIMEOUT_TYPE_/) } : {}) }
      : f.activityFailureInfo
      ? { kind: 'activity', message, ...(f.activityFailureInfo.activityType?.name ? { activity: f.activityFailureInfo.activityType.name } : {}) }
      : f.childWorkflowExecutionFailureInfo
      ? { kind: 'child', message, ...(f.childWorkflowExecutionFailureInfo.workflowType?.name ? { childWorkflow: f.childWorkflowExecutionFailureInfo.workflowType.name } : {}) }
      : f.canceledFailureInfo
      ? { kind: 'canceled', message }
      : f.terminatedFailureInfo
      ? { kind: 'terminated', message }
      : f.serverFailureInfo
      ? { kind: 'server', message, ...(f.serverFailureInfo.nonRetryable ? { nonRetryable: true } : {}) }
      : f.resetWorkflowFailureInfo
      ? { kind: 'reset', message }
      : f.nexusOperationExecutionFailureInfo
      ? { kind: 'nexus', message }
      : { kind: 'unknown', message }
    out.push(link)
    f = f.cause && typeof f.cause === 'object' ? f.cause : undefined
  }
  return out
}

/** The close event (`historyEventFilterType=CLOSE_EVENT`, one event) → how the run ended. */
export function closeFailureOf(rawEvent: unknown): CloseFailure | null {
  if (!rawEvent || typeof rawEvent !== 'object') return null
  const e = rawEvent as Record<string, unknown>
  const eventType = pascalOf(e.eventType, /^EVENT_TYPE_/)
  if (!eventType) return null
  const time = typeof e.eventTime === 'string' ? e.eventTime : undefined
  const attrs = (key: string) => (e[key] && typeof e[key] === 'object' ? e[key] : {}) as Record<string, unknown>
  const retryState = (a: Record<string, unknown>) => pascalOf(a.retryState, /^RETRY_STATE_/)
  const base = { eventType, ...(time ? { time } : {}) }
  switch (eventType) {
    case 'WorkflowExecutionFailed': {
      const a = attrs('workflowExecutionFailedEventAttributes')
      const rs = retryState(a)
      return { ...base, chain: failureChain(a.failure), ...(rs ? { retryState: rs } : {}) }
    }
    case 'WorkflowExecutionTimedOut': {
      const a = attrs('workflowExecutionTimedOutEventAttributes')
      const rs = retryState(a)
      return { ...base, chain: [{ kind: 'timeout', message: 'The run exceeded its execution or run timeout', timeoutType: 'Workflow' }], ...(rs ? { retryState: rs } : {}) }
    }
    case 'WorkflowExecutionTerminated': {
      const a = attrs('workflowExecutionTerminatedEventAttributes')
      const reason = typeof a.reason === 'string' ? a.reason.slice(0, MAX_MESSAGE) : undefined
      const by = typeof a.identity === 'string' ? a.identity.slice(0, 300) : undefined
      return { ...base, chain: [{ kind: 'terminated', message: reason || 'Terminated' }], ...(by ? { terminatedBy: by } : {}), ...(reason ? { reason } : {}) }
    }
    default:
      return { ...base, chain: [] }
  }
}
