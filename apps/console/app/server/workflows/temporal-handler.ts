import type { AccessCheck } from '@adhar/auth/server'
import { permissionDenied } from '../k8s/access.ts'
import type { K8sIdentity } from '../k8s/gateway.ts'
import { type BearerResult, bearerOf } from './bearer.ts'
import { isNamespace, lintCheck, matchTemporalRoute, TEMPORAL_NS_LABEL, temporalCheckFor, temporalNamespaceOf, type TemporalRoute } from './temporal-authz.ts'
import { type HistoryHub, readHistoryPage, sseViewer } from './temporal-history.ts'
import {
  buildVisibilityQuery,
  type CloseFailure,
  closeFailureOf,
  countOf,
  parseRunFilters,
  type RunFilters,
  type RunSummary,
  runSummary,
  scheduleSummary,
  TemporalError,
  type TemporalReader,
} from './temporal.ts'

/**
 * `/api/workflows/temporal/*` — Temporal reads for the console and the CLI
 * (design 0029 §8.9). Reads only: every action on a durable run is a Kubernetes
 * request object created through the gateway as the user.
 *
 *   GET  /capabilities                                    signed in
 *   GET  /:ns/:scope/runs?status&type&definition&submitter&since&awaiting&pageToken   list durableruns
 *   GET  /:ns/:scope/runs/count?…                         list durableruns
 *   GET  /:ns/:scope/runs/:wid[/:rid]                     get durableruns
 *   GET  /:ns/:scope/runs/:wid/:rid/history[?follow=1]    get durableruns (follow = SSE, shared upstream poll)
 *   GET  /:ns/:scope/runs/:wid/:rid/query/:name           get durableruns (allow-listed names)
 *   GET  /:ns/schedules[/:id]                             list durableworkflows
 *   GET  /:ns/:scope/task-queues/:name?type=workflow|activity   get durableruns
 *   GET  /:ns/:scope/failures?type&taskQueue&since        list durableruns (Failed/TimedOut/Terminated runs + each close event)
 *   GET  /:ns/workers/:name/metrics                       get durableruns (fixed PromQL on the worker's own PodMonitor job)
 *   POST /lint                                            create durableworkflows in the body's namespace
 *   GET  /engine                                          workflowsAdmin
 *
 * `:rid` may be `-` for the latest run of an id. Order in every route: path
 * validated → signed in (session, else a CLI bearer, `bearer.ts`) → ONE SSAR as
 * the user → `:ns` carries `adhar.io/temporal-namespace` (else 404) → `tns`
 * from `:ns` + `:scope` → the user's exchanged token → Temporal.
 */

export interface PromSample {
  metric?: Record<string, string>
  value?: [number, string]
}

export interface TemporalDeps {
  /** The session's identity (null when signed out). */
  identity(req: Request): Promise<K8sIdentity | null>
  /** A CLI bearer, verified (`bearer.ts`); null when the verifier is unavailable. */
  verifyBearer(token: string): Promise<BearerResult | null>
  authorize(req: Request, check: AccessCheck, id: K8sIdentity): Promise<{ allowed: boolean; degraded: boolean }>
  /** Many SSARs at once as the user (the capabilities' namespace list). */
  checkMany(id: K8sIdentity, checks: AccessCheck[]): Promise<boolean[]>
  /** Kubernetes namespaces labelled `adhar.io/temporal-namespace` (the console's own read, cached); null = could not tell. */
  temporalNamespaces(): Promise<Set<string> | null>
  /** Is `workflows.adhar.io/v1alpha1 durableruns` served? (discovery, as the user) */
  durableServed(id: K8sIdentity): Promise<boolean>
  reader(): TemporalReader | null
  /** Query names declared by the namespace's DurableWorkers (`status.catalog.workflowTypes[].queries`), read as the user. */
  declaredQueries(id: K8sIdentity, namespace: string): Promise<Set<string>>
  /** The interpreter lint server, without any credential; null = not deployed. */
  lint(body: { namespace: string; manifest: unknown }): Promise<{ valid: boolean; message?: string; diagnostics?: unknown[] } | null>
  prom(expr: string, req: Request): Promise<PromSample[]>
  hub: HistoryHub
  log(entry: Record<string, unknown>): void
  now(): number
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
const fail = (status: number, error: string, detail: string) => json({ error, detail }, status)

/** The query names every canvas run answers (the interpreter's own). */
export const CANVAS_QUERIES: readonly string[] = ['adhar.state']

/** Fixed engine PromQL (INV-T12) — each expression is one the package's own alerts already evaluate (rules.yaml). */
export const TEMPORAL_ENGINE_QUERIES = {
  servicesUp: 'sum(up{namespace="adhar-system", service=~"temporal-(frontend|internal-frontend|history|matching|worker)-headless"})',
  historyShards: 'sum(numshards_gauge{namespace="adhar-system", service_name="history"})',
  persistenceErrorsPerSecond: 'sum(rate(persistence_error_with_type{namespace="adhar-system"}[5m]))',
} as const

export interface TemporalCapabilities {
  installed: boolean
  version?: string
  reachable: boolean
  identity: 'user' | 'none'
  /** Approximated: a namespace labelled for Temporal has its interpreter composed with it. */
  interpreter: boolean
  /** Kubernetes namespaces the CALLER can view runs in (never ListNamespaces). */
  namespaces: string[]
  archival: boolean
}

const CAPS_TTL_MS = 60_000
const capsCache = new Map<string, { at: number; caps: TemporalCapabilities }>()

/** Test seam. */
export function resetTemporalCapabilitiesCache(): void {
  capsCache.clear()
}

async function resolveCaller(req: Request, deps: TemporalDeps): Promise<{ id: K8sIdentity; via: 'session' | 'bearer' } | { error: Response }> {
  const session = await deps.identity(req)
  if (session) return { id: session, via: 'session' }
  const token = bearerOf(req)
  if (!token) return { error: fail(401, 'unauthenticated', 'Sign in to continue.') }
  const v = await deps.verifyBearer(token)
  if (!v) return { error: fail(503, 'auth_not_configured', 'Bearer tokens cannot be verified: sign-in is not configured.') }
  if (!v.ok) return { error: fail(401, 'invalid_bearer', v.detail) }
  return { id: v.id, via: 'bearer' }
}

export async function handleTemporal(req: Request, subpath: string, deps: TemporalDeps): Promise<Response> {
  try {
    return await handle(req, subpath, deps)
  } catch (e) {
    if (e instanceof TemporalError) return fail(e.status, e.code, e.message)
    if (e instanceof SyntaxError) return fail(400, 'invalid_json', 'The request body is not valid JSON.')
    throw e
  }
}

async function handle(req: Request, subpath: string, deps: TemporalDeps): Promise<Response> {
  const url = new URL(req.url)
  const m = matchTemporalRoute(req.method, subpath)
  if ('error' in m) return fail(m.error === 'not_found' ? 404 : m.error === 'method_not_allowed' ? 405 : 400, m.error, m.detail)
  const route = m.route
  const caller = await resolveCaller(req, deps)
  if ('error' in caller) return caller.error
  const { id } = caller

  if (route.op === 't.capabilities') return json(await capabilities(deps, id))

  let lintBody: { namespace: string; manifest: unknown } | undefined
  let check: AccessCheck | null = temporalCheckFor(route)
  if (route.op === 't.lint') {
    const text = await req.text()
    const b = (text.trim() ? JSON.parse(text) : {}) as { namespace?: unknown; manifest?: unknown }
    if (!isNamespace(typeof b.namespace === 'string' ? b.namespace : undefined)) return fail(400, 'invalid', 'lint needs the namespace the DurableWorkflow will live in.')
    if (!b.manifest || typeof b.manifest !== 'object') return fail(400, 'invalid', 'lint needs a manifest object.')
    lintBody = { namespace: b.namespace as string, manifest: b.manifest }
    check = lintCheck(lintBody.namespace)
  }
  if (check) {
    const d = await deps.authorize(req, check, id)
    if (!d.allowed) {
      deps.log({ user: id.user.username ?? id.user.id, op: route.op, ...('namespace' in route ? { namespace: route.namespace } : {}), outcome: 'denied', via: caller.via })
      return permissionDenied(check, d.degraded)
    }
  }

  if (route.op === 't.lint') {
    const r = await deps.lint(lintBody!)
    if (!r) return fail(503, 'lint_unavailable', 'The interpreter lint service is not deployed on this cluster (TEMPORAL_LINT_URL).')
    return json(r)
  }
  if (route.op === 't.engine') return json(await engine(deps, req))
  if (route.op === 't.worker.metrics') {
    // Prometheus only, but still only where Temporal is enabled (and after the SSAR, like every route).
    const labelled = await deps.temporalNamespaces()
    if (!labelled) return fail(503, 'temporal_namespaces_unknown', 'The console could not read which namespaces have Temporal enabled.')
    if (!labelled.has(route.namespace)) return fail(404, 'not_found', `Temporal is not enabled for namespace ${route.namespace}.`)
    return json(await workerMetrics(deps, req, route.namespace, route.worker))
  }

  const reader = deps.reader()
  if (!reader) return fail(503, 'temporal_not_configured', 'This console is not configured for Temporal (TEMPORAL_HTTP_URL).')
  // Only namespaces the TemporalNamespace composition labelled have Temporal
  // namespaces at all; anything else is a 404 AFTER the SSAR, so the check does
  // not reveal which namespaces exist.
  const labelled = await deps.temporalNamespaces()
  if (!labelled) return fail(503, 'temporal_namespaces_unknown', 'The console could not read which namespaces have Temporal enabled.')
  if (!labelled.has(route.namespace)) return fail(404, 'not_found', `Temporal is not enabled for namespace ${route.namespace}.`)

  switch (route.op) {
    case 't.runs.list':
    case 't.runs.count': {
      const f = parseRunFilters(url.searchParams, route.scope)
      if (!f.ok) return fail(400, 'invalid', f.detail)
      const tns = temporalNamespaceOf(route.namespace, route.scope)
      const query = buildVisibilityQuery(f.value)
      if (route.op === 't.runs.count') return json(countOf(await reader.countWorkflows(id, tns, query)))
      const pageToken = url.searchParams.get('pageToken') ?? undefined
      if (pageToken && !/^[A-Za-z0-9+/=_-]{1,4096}$/.test(pageToken)) return fail(400, 'invalid', 'pageToken is not valid.')
      const pageSize = Number(url.searchParams.get('pageSize') ?? '') || undefined
      // Temporal's page as the browser reads it, plus `runs`: the summary the CLI lists.
      const page = (await reader.listWorkflows(id, tns, { query, pageSize, pageToken })) as { executions?: unknown[]; nextPageToken?: string } | null
      return json({ ...page, runs: (page?.executions ?? []).map(runSummary).filter((r): r is RunSummary => r !== null) })
    }
    case 't.failures': {
      const f = parseRunFilters(url.searchParams, route.scope)
      if (!f.ok) return fail(400, 'invalid', f.detail)
      if (f.value.status) return fail(400, 'invalid', 'failures selects Failed, TimedOut and Terminated runs itself; it takes no status.')
      return json(await failures(deps, reader, id, temporalNamespaceOf(route.namespace, route.scope), f.value))
    }
    case 't.run.get':
      return json(await reader.describeWorkflow(id, temporalNamespaceOf(route.namespace, route.scope), route.workflowId, route.runId))
    case 't.run.history':
      return await history(req, url, deps, reader, id, route, caller.via)
    case 't.run.query': {
      const allowed = route.scope === 'canvas' ? new Set(CANVAS_QUERIES) : await deps.declaredQueries(id, route.namespace)
      if (!allowed.has(route.query)) return fail(404, 'query_not_declared', `No workflow type here declares a query named ${route.query}.`)
      return json(await reader.queryWorkflow(id, temporalNamespaceOf(route.namespace, route.scope), route.workflowId, route.runId, route.query))
    }
    case 't.taskqueue.get': {
      const type = url.searchParams.get('type') === 'activity' ? 'activity' : 'workflow'
      return json(await reader.describeTaskQueue(id, temporalNamespaceOf(route.namespace, route.scope), route.taskQueue, type))
    }
    case 't.schedules.list': {
      const pageToken = url.searchParams.get('pageToken') ?? undefined
      if (pageToken && !/^[A-Za-z0-9+/=_-]{1,4096}$/.test(pageToken)) return fail(400, 'invalid', 'pageToken is not valid.')
      const page = (await reader.listSchedules(id, temporalNamespaceOf(route.namespace, 'canvas'), { pageToken })) as { schedules?: unknown[]; nextPageToken?: string } | null
      return json({ ...page, schedules: (page?.schedules ?? []).map(scheduleSummary) })
    }
    case 't.schedule.get':
      return json(await reader.describeSchedule(id, temporalNamespaceOf(route.namespace, 'canvas'), route.scheduleId))
  }
  return fail(404, 'not_found', 'Unknown Temporal endpoint.')
}

/* ─────────────────────────── capabilities ─────────────────────────── */

async function capabilities(deps: TemporalDeps, id: K8sIdentity): Promise<TemporalCapabilities> {
  const key = id.user.id
  const hit = capsCache.get(key)
  if (hit && deps.now() - hit.at < CAPS_TTL_MS) return hit.caps
  const reader = deps.reader()
  const none: TemporalCapabilities = { installed: false, reachable: false, identity: 'none', interpreter: false, namespaces: [], archival: false }
  if (!reader || !(await deps.durableServed(id).catch(() => false))) {
    capsCache.set(key, { at: deps.now(), caps: none })
    return none
  }
  let version: string | undefined
  let reachable = false
  try {
    // GetSystemInfo is always authorised (F-3): it proves the exchange works.
    const info = (await reader.systemInfo(id)) as { serverVersion?: string }
    version = typeof info?.serverVersion === 'string' ? info.serverVersion : undefined
    reachable = true
  } catch {
    // reported as unreachable
  }
  const labelled = [...((await deps.temporalNamespaces().catch(() => null)) ?? [])].sort()
  const allowed = labelled.length
    ? await deps.checkMany(id, labelled.map((namespace) => ({ verb: 'list', group: 'workflows.adhar.io', resource: 'durableruns', namespace }))).catch(() => labelled.map(() => false))
    : []
  const namespaces = labelled.filter((_, i) => allowed[i])
  const caps: TemporalCapabilities = {
    installed: true,
    ...(version ? { version } : {}),
    reachable,
    identity: reachable ? 'user' : 'none',
    interpreter: namespaces.length > 0,
    namespaces,
    archival: (Deno.env.get('TEMPORAL_ARCHIVAL_READS') ?? '') === 'true',
  }
  capsCache.set(key, { at: deps.now(), caps })
  return caps
}

/* ─────────────────────────── history ─────────────────────────── */

const MAX_ONE_SHOT_PAGES = 20

async function history(req: Request, url: URL, deps: TemporalDeps, reader: TemporalReader, id: K8sIdentity, route: Extract<TemporalRoute, { op: 't.run.history' }>, via: 'session' | 'bearer'): Promise<Response> {
  const tns = temporalNamespaceOf(route.namespace, route.scope)
  // A concrete run id: the stream key, and a describe as THIS user first.
  const described = (await reader.describeWorkflow(id, tns, route.workflowId, route.runId)) as { workflowExecutionInfo?: { execution?: { runId?: string } } }
  const runId = route.runId ?? described?.workflowExecutionInfo?.execution?.runId
  if (!runId) return fail(404, 'not_found', `No run of ${route.workflowId}.`)
  const follow = url.searchParams.get('follow') === '1' || url.searchParams.get('follow') === 'true'
  if (!follow) {
    const events: unknown[] = []
    // The CLI pages with `?pageToken` (bff.go History); the browser reads from the start.
    let token: string | undefined = url.searchParams.get('pageToken') ?? undefined
    if (token && !/^[A-Za-z0-9+/=_-]{1,4096}$/.test(token)) return fail(400, 'invalid', 'pageToken is not valid.')
    for (let i = 0; i < MAX_ONE_SHOT_PAGES; i++) {
      const page = readHistoryPage(await reader.history(id, tns, route.workflowId, runId, { pageToken: token }))
      events.push(...page.events)
      token = page.nextPageToken
      if (!token) break
    }
    return json({ runId, events, ...(token ? { nextPageToken: token, truncated: true } : {}) })
  }
  const check = temporalCheckFor(route)!
  return sseViewer({
    id,
    signal: req.signal,
    // Re-checked every 60 s: the SSAR and a describe, both as this viewer.
    authorize: async () => {
      const d = await deps.authorize(req, check, id)
      if (!d.allowed) return false
      try {
        await reader.describeWorkflow(id, tns, route.workflowId, runId)
        return true
      } catch {
        return false
      }
    },
    join: (viewer) => deps.hub.subscribe({ tns, workflowId: route.workflowId, runId }, viewer),
    // A CLI bearer reads one `data:` per event (bff.go readSSE); the browser's EventSource reads batches.
    framing: via === 'bearer' ? 'event' : 'batch',
  })
}

/** The hub's upstream: one page, long-polling, as the subscriber chosen to poll. */
export function historyStreamDeps(reader: () => TemporalReader | null) {
  return (key: { tns: string; workflowId: string; runId: string }) => ({
    page: async (id: K8sIdentity, pageToken: string | undefined, signal: AbortSignal) => {
      const r = reader()
      if (!r) throw new TemporalError(503, 'temporal_not_configured', 'Temporal is not configured.')
      return readHistoryPage(await r.history(id, key.tns, key.workflowId, key.runId, { pageToken, wait: true }, signal))
    },
    now: Date.now,
    every: (fn: () => void, ms: number) => {
      const h = setInterval(fn, ms)
      return () => clearInterval(h)
    },
    sleep: (ms: number, signal: AbortSignal) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms)
        signal.addEventListener('abort', () => {
          clearTimeout(t)
          resolve()
        }, { once: true })
      }),
  })
}

/* ─────────────────────────── failures ─────────────────────────── */

/** At most this many failed runs are read per request (one close-event read each). */
export const MAX_FAILURE_RUNS = 50
const FAILURE_WINDOW_MS = 7 * 86_400_000
const FAILURE_READS_AT_ONCE = 8

export interface FailedRun extends RunSummary {
  /** How it ended, from its close event; null when that read failed (then `error` says why). */
  close: CloseFailure | null
  error?: string
}

/**
 * The runs that ended badly (Failed, TimedOut, Terminated) in a window — seven
 * days unless `since` says otherwise — each with its close event alone
 * (`historyEventFilterType=CLOSE_EVENT`), read as the user. Grouping by cause
 * is the browser's (`worker-detail-model.ts`): this only reads.
 */
async function failures(deps: TemporalDeps, reader: TemporalReader, id: K8sIdentity, tns: string, f: RunFilters) {
  const since = f.since ?? new Date(deps.now() - FAILURE_WINDOW_MS).toISOString()
  const query = buildVisibilityQuery({ ...f, since, outcome: 'failed' })
  const page = (await reader.listWorkflows(id, tns, { query, pageSize: MAX_FAILURE_RUNS })) as { executions?: unknown[]; nextPageToken?: string } | null
  const runs = (page?.executions ?? []).map(runSummary).filter((r): r is RunSummary => r !== null).slice(0, MAX_FAILURE_RUNS)
  const out: FailedRun[] = new Array(runs.length)
  let next = 0
  const work = async () => {
    while (next < runs.length) {
      const i = next++
      const r = runs[i]
      try {
        const h = readHistoryPage(await reader.history(id, tns, r.workflowId, r.runId, { closeOnly: true }))
        out[i] = { ...r, close: closeFailureOf(h.events.at(-1)) }
      } catch (e) {
        if (e instanceof TemporalError && e.status === 403) throw e
        out[i] = { ...r, close: null, error: e instanceof Error ? e.message.slice(0, 300) : 'unreadable' }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(FAILURE_READS_AT_ONCE, runs.length) }, work))
  return { since, runs: out, ...(page?.nextPageToken ? { truncated: true } : {}) }
}

/* ─────────────────────────── a worker's metrics ─────────────────────────── */

/**
 * Fixed PromQL for one DurableWorker (INV-T12): its pods are scraped by the
 * PodMonitor the DurableWorker composition makes, whose job is
 * `<ns>/<worker>-temporal` (the scorecard's `durable_worker_metrics` reads the
 * same job). `namespace` and `worker` are DNS-1123 labels, checked by the
 * router, so nothing a caller sends can change the expression's shape.
 */
export function workerMetricQueries(namespace: string, worker: string): Record<string, string> {
  if (!isNamespace(namespace) || !isNamespace(worker)) throw new Error('not a DNS-1123 label')
  const sel = `namespace="${namespace}", job="${namespace}/${worker}-temporal"`
  return {
    targets: `count(up{${sel}})`,
    targetsUp: `sum(up{${sel}})`,
    workflowScheduleToStartP95: `histogram_quantile(0.95, sum by (le) (rate(temporal_workflow_task_schedule_to_start_latency_seconds_bucket{${sel}}[10m])))`,
    activityScheduleToStartP95: `histogram_quantile(0.95, sum by (le) (rate(temporal_activity_schedule_to_start_latency_seconds_bucket{${sel}}[10m])))`,
  }
}

async function workerMetrics(deps: TemporalDeps, req: Request, namespace: string, worker: string): Promise<Record<string, number | null>> {
  const out: Record<string, number | null> = {}
  await Promise.all(Object.entries(workerMetricQueries(namespace, worker)).map(async ([k, expr]) => {
    try {
      const v = Number((await deps.prom(expr, req))[0]?.value?.[1])
      out[k] = Number.isFinite(v) ? v : null
    } catch {
      out[k] = null
    }
  }))
  return out
}

/* ─────────────────────────── engine ─────────────────────────── */

async function engine(deps: TemporalDeps, req: Request): Promise<Record<string, number | null>> {
  const out: Record<string, number | null> = {}
  await Promise.all(Object.entries(TEMPORAL_ENGINE_QUERIES).map(async ([k, expr]) => {
    try {
      const v = Number((await deps.prom(expr, req))[0]?.value?.[1])
      out[k] = Number.isFinite(v) ? v : null
    } catch {
      out[k] = null
    }
  }))
  return out
}

/** For the namespace label (the real dep reads it with the console's ServiceAccount). */
export { TEMPORAL_NS_LABEL }
