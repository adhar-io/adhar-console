import { env } from '@adhar/utils'
import type { K8sIdentity } from '../k8s/gateway.ts'
import type { ToolDef } from './provider.ts'
import { getTool, type ToolDef as BackendDef } from '../tool-registry.ts'
import { observabilityTenant, type ScopeContext, scopeToolRequest } from '../tool-scope.ts'
import { legacyTenant, withTenant } from '../observability-tenant.ts'
import { visibleNamespaces } from '../graph/access.ts'
import { allNamespaceNames, namespaceOrgs } from '../tenancy/namespace-orgs.ts'
import { isPlatformAdmin } from '../tenancy/org-access.ts'
import {
  autoStep,
  compactLabels,
  DNS_NAME,
  esc,
  fit,
  flattenStreams,
  type LokiStream,
  num,
  parseTime,
  podRegex,
  type PromMatrixSeries,
  type PromVectorSample,
  resolveRange,
  summariseMatrix,
  summariseTrace,
  summariseVector,
} from './tools-observe-shape.ts'

/**
 * Observability tools — metrics, logs, traces, alerts, silences and cost — so
 * the SRE and FinOps agents can answer from telemetry instead of guessing from
 * object status.
 *
 * ---------------------------------------------------------------------------
 * SCOPE: EXACTLY WHAT THE CONSOLE'S OWN PROXY ALLOWS THE CALLER
 * ---------------------------------------------------------------------------
 * These backends are reached with the console's credential (or none), so the
 * backend itself cannot tell one organisation's member from another. The UI
 * proxy (proxy.ts) solves that with two layers, and every read here goes
 * through the same two — the same functions, not a re-implementation:
 *
 *   1. `scopeToolRequest` (tool-scope.ts) for anyone who is not platform
 *      staff: PromQL / LogQL must name only namespaces the caller can list
 *      pods in (asked of the apiserver AS the caller), active alerts are
 *      filtered to those namespaces, OpenCost is namespace-aggregated and
 *      filtered, and Tempo, Grafana's Alertmanager and anything else without a
 *      per-organisation view are refused. A refusal comes back as
 *      `{error, denied: true, hint}` — never as an empty result.
 *   2. `observabilityTenant` for Loki / Mimir / Tempo: a member reads their
 *      own organisation's tenant; platform staff the federated list. No
 *      organisation → refused.
 *
 * The one place this module composes a query itself is
 * `workload_golden_signals`: its PromQL is built here from a namespace that
 * is checked against the caller's visible namespaces FIRST, and every query
 * aggregates to a single number (no source labels survive), so it may use the
 * mesh's `destination_namespace` labels the generic gate does not recognise.
 *
 * ---------------------------------------------------------------------------
 * SIZE
 * ---------------------------------------------------------------------------
 * Telemetry is unbounded; the model's context is not. Ranges are clamped,
 * steps are raised so a series has at most a couple of hundred points, series
 * are summarised (min/max/avg/last + a dozen samples), lines and spans are
 * capped, and `fit` halves any list that still overflows — always saying so.
 */

/** Who is asking. Structurally the same as git-tools' `GitCaller`, so the run loop can pass `opts.source`. */
export interface ObserveCaller {
  staff: boolean
  orgSlug: string | null
}

/** The I/O this module does — replaced in tests. */
export interface ObserveDeps {
  tool(name: string): BackendDef | undefined
  fetch(url: string, init: RequestInit): Promise<Response>
  /** Namespaces `identity` may list pods in (asked of the apiserver as them). */
  namespaces(identity: K8sIdentity | string): Promise<ReadonlySet<string>>
  /** Every organisation owning a namespace (staff's federated tenant list). */
  organisations(): Promise<Iterable<string>>
  now(): number
}

const DEFAULT_DEPS: ObserveDeps = {
  tool: getTool,
  fetch: (url, init) => fetch(url, init),
  namespaces: async (identity) => (await visibleNamespaces(identity, [...await allNamespaceNames()])).namespaces,
  organisations: async () => (await namespaceOrgs()).values(),
  now: () => Date.now(),
}

const FETCH_TIMEOUT_MS = 15_000

/* ───────────────────────── tool definitions ───────────────────────── */

const SINCE = {
  type: 'string',
  description: 'Start of the window: a duration ago ("15m", "1h", "2d"), "now-6h", or an RFC 3339 time.',
}
const UNTIL = { type: 'string', description: 'End of the window: "now" (default), a duration ago, or an RFC 3339 time.' }
const COST_WINDOW = {
  type: 'string',
  enum: ['1d', '2d', '7d', '14d', '30d', 'today', 'yesterday', 'week', 'month', 'lastweek', 'lastmonth'],
  description: 'Window to cost. Default "7d".',
}

export const OBSERVE_TOOL_DEFS: ToolDef[] = [
  {
    type: 'function',
    function: {
      name: 'metrics_query',
      description:
        'Run a PromQL INSTANT query (the value right now) against the platform metrics store. Use for "what is the current X" — CPU, memory, restarts, request rates. Unless you are platform staff, every selector MUST carry namespace="<ns>" (or namespace=~"a|b") naming namespaces you can see, and a bare metric name is refused. Returns up to `limit` series, highest value first. For a workload\'s health prefer workload_golden_signals.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'PromQL, e.g. sum by (pod) (rate(container_cpu_usage_seconds_total{namespace="shop"}[5m]))' },
          time: { type: 'string', description: 'Evaluate at this time instead of now (duration ago or RFC 3339).' },
          limit: { type: 'number', minimum: 1, maximum: 100, description: 'Max series returned. Default 30.' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'metrics_range',
      description:
        'Run a PromQL RANGE query and get each series summarised (min, max, avg, first, last and ~12 sample points) — use for trends: "did latency rise after the deploy", "memory over the last day". Same namespace rule as metrics_query. The step is raised automatically so a series has at most 200 points; the range is capped at 30 days.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'PromQL with a namespace selector.' },
          since: { ...SINCE, description: `${SINCE.description} Default "1h".` },
          until: UNTIL,
          step: { type: 'string', description: 'Resolution, e.g. "30s", "5m". Raised if it would exceed 200 points.' },
          limit: { type: 'number', minimum: 1, maximum: 50, description: 'Max series (highest peak first). Default 15.' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'logs_query',
      description:
        'Search logs with LogQL (Loki). Use to find errors, stack traces or what a service logged around an incident — across pods, restarts and deleted pods, which k8s_logs cannot. The stream selector MUST include namespace="<ns>" naming a namespace you can see (unless you are platform staff). Example: {namespace="shop", container="api"} |= "error". Metric queries (count_over_time, rate) return summarised series instead of lines.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'LogQL with a {namespace="…"} stream selector.' },
          since: { ...SINCE, description: `${SINCE.description} Default "1h"; capped at 7 days.` },
          until: UNTIL,
          limit: { type: 'number', minimum: 1, maximum: 200, description: 'Max log lines. Default 50.' },
          direction: { type: 'string', enum: ['backward', 'forward'], description: '"backward" (newest first, default) or "forward".' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'traces_search',
      description:
        'Find distributed traces (Tempo) by service, span name, minimum duration or error status — use to locate slow or failing requests, then open one with trace_get. Pass either structured filters or a raw TraceQL query. Traces are available to platform staff only (they cannot yet be narrowed to a team\'s namespaces); others get a refusal.',
      parameters: {
        type: 'object',
        properties: {
          service: { type: 'string', description: 'resource.service.name' },
          namespace: { type: 'string', description: 'resource.k8s.namespace.name' },
          spanName: { type: 'string', description: 'Exact span name, e.g. "GET /checkout".' },
          minDurationMs: { type: 'number', minimum: 0, description: 'Only traces with a span at least this slow.' },
          errorsOnly: { type: 'boolean', description: 'Only spans with error status.' },
          traceql: { type: 'string', description: 'Raw TraceQL; overrides the structured filters.' },
          since: { ...SINCE, description: `${SINCE.description} Default "1h"; capped at 7 days.` },
          until: UNTIL,
          limit: { type: 'number', minimum: 1, maximum: 50, description: 'Max traces. Default 20.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'trace_get',
      description:
        'Open one trace by id and get it as a span tree: each span\'s service, name, offset and duration, errors with their messages, and the slowest spans. Use after traces_search, or with a trace id from a log line. Platform staff only.',
      parameters: {
        type: 'object',
        properties: { traceId: { type: 'string', description: 'Hex trace id (up to 32 characters).' } },
        required: ['traceId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'alerts_list',
      description:
        'List the alerts the platform is raising right now (firing and pending, from the Prometheus rule evaluator), filtered by severity, namespace, alert name or labels. Start here for "is anything alerting" or before diagnosing an incident. Non-staff callers only ever see alerts in namespaces they can access.',
      parameters: {
        type: 'object',
        properties: {
          state: { type: 'string', enum: ['firing', 'pending', 'all'], description: 'Default "all".' },
          severity: { type: 'string', enum: ['critical', 'warning', 'info', 'none'], description: 'Only this severity label.' },
          namespace: { type: 'string' },
          alertname: { type: 'string', description: 'Substring of the alert name (case-insensitive).' },
          labels: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Exact label matches, e.g. {"pod": "api-7d9f-abcde"}.',
          },
          limit: { type: 'number', minimum: 1, maximum: 100, description: 'Default 40.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'silences_list',
      description:
        'List Alertmanager silences (who muted which alerts, until when, and why) — use when an expected alert is not firing or to check whether an incident is already acknowledged. Platform staff only: silences span every organisation.',
      parameters: {
        type: 'object',
        properties: {
          state: { type: 'string', enum: ['active', 'pending', 'expired', 'all'], description: 'Default "active".' },
          matcher: { type: 'string', description: 'Only silences with a matcher whose name or value contains this text (e.g. a namespace or alert name).' },
          limit: { type: 'number', minimum: 1, maximum: 100, description: 'Default 30.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cost_allocation',
      description:
        'What things cost (OpenCost): spend over a window broken down by namespace — or, for platform staff, by controller, pod, node, cluster or a label — with CPU, memory, storage, network and shared cost per row and the total. Use for "what does team X spend", "which namespace grew". Non-staff callers get their own namespaces only, aggregated by namespace.',
      parameters: {
        type: 'object',
        properties: {
          window: COST_WINDOW,
          aggregate: {
            type: 'string',
            enum: ['namespace', 'controller', 'deployment', 'statefulset', 'pod', 'service', 'node', 'cluster', 'label'],
            description: 'Breakdown. Default "namespace"; anything else is platform staff only.',
          },
          label: { type: 'string', description: 'Label key when aggregate is "label", e.g. "app.kubernetes.io/name".' },
          namespace: { type: 'string', description: 'Only this namespace (and, for workload breakdowns, its workloads).' },
          limit: { type: 'number', minimum: 1, maximum: 50, description: 'Max rows, most expensive first. Default 20.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cost_efficiency',
      description:
        'Where money is wasted (OpenCost): requested vs used CPU and memory per namespace (or per workload, platform staff only), efficiency percentages and the estimated cost of the unused requests, worst first. For platform staff also the cluster\'s idle (unallocated) cost. Use for rightsizing and "where can we save".',
      parameters: {
        type: 'object',
        properties: {
          window: COST_WINDOW,
          by: { type: 'string', enum: ['namespace', 'workload'], description: 'Default "namespace"; "workload" is platform staff only.' },
          namespace: { type: 'string', description: 'Only this namespace.' },
          limit: { type: 'number', minimum: 1, maximum: 50, description: 'Default 15.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'workload_golden_signals',
      description:
        'The golden signals of ONE workload in one call: request rate, error %, p50/p99 latency (from whichever mesh/HTTP metrics exist — Cilium Hubble, Istio or app instrumentation), plus CPU and memory usage vs requests/limits, CPU throttling, restarts, OOM kills and ready pods. The fastest first look at "is <service> healthy / why is it slow". Prefer this over hand-writing PromQL.',
      parameters: {
        type: 'object',
        properties: {
          namespace: { type: 'string' },
          workload: { type: 'string', description: 'Deployment / StatefulSet / DaemonSet name.' },
          window: { type: 'string', enum: ['1m', '5m', '15m', '1h'], description: 'Rate window. Default "5m".' },
        },
        required: ['namespace', 'workload'],
      },
    },
  },
]

export const OBSERVE_TOOL_NAMES: string[] = OBSERVE_TOOL_DEFS.map((d) => d.function.name)

export const OBSERVE_TOOL_TITLES: Record<string, string> = {
  metrics_query: 'Query metrics (instant)',
  metrics_range: 'Query metrics over time',
  logs_query: 'Search logs',
  traces_search: 'Search traces',
  trace_get: 'Open a trace',
  alerts_list: 'List active alerts',
  silences_list: 'List alert silences',
  cost_allocation: 'Cost allocation',
  cost_efficiency: 'Cost efficiency and waste',
  workload_golden_signals: 'Workload golden signals',
}

export const OBSERVE_TOOL_AGENTS: Record<string, string[]> = {
  metrics_query: ['sre', 'platform', 'delivery', 'finops'],
  metrics_range: ['sre', 'platform', 'delivery', 'finops'],
  logs_query: ['sre', 'platform', 'delivery', 'security'],
  traces_search: ['sre', 'platform'],
  trace_get: ['sre', 'platform'],
  alerts_list: ['sre', 'platform', 'delivery', 'security'],
  silences_list: ['sre', 'platform'],
  cost_allocation: ['finops', 'platform'],
  cost_efficiency: ['finops', 'platform'],
  workload_golden_signals: ['sre', 'delivery', 'platform', 'finops'],
}

/* ───────────────────────── results ───────────────────────── */

const DENIED_HINT = 'The caller lacks permission for this; say so rather than reporting it as empty.'

function deniedResult(error: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ error, denied: true, hint: DENIED_HINT, ...extra })
}

function unavailableResult(what: string): string {
  return JSON.stringify({
    error: `${what} is not installed on this platform`,
    unavailable: true,
    hint: `Say that ${what} is not available here rather than guessing; fall back to the k8s_* tools.`,
  })
}

const errorResult = (error: string, extra: Record<string, unknown> = {}) => JSON.stringify({ error, ...extra })

/* ───────────────────────── backend access ───────────────────────── */

interface Run {
  identity: K8sIdentity | string
  staff: boolean
  org: string | null
  deps: ObserveDeps
  /** The caller's visible namespaces, asked once per tool call. */
  namespaces(): Promise<ReadonlySet<string>>
}

type Outcome = { ok: true; body: unknown } | { ok: false; result: string }

/**
 * Only what `scopeToolRequest` reads for the tools here (Prometheus, Loki,
 * OpenCost, Tempo, Grafana): the organisation and the visible namespaces. The
 * Argo CD / Harbor / Plane / Coder members are never consulted for these
 * tools, and answer "nothing" so a mistake fails closed.
 */
function scopeContext(run: Run): ScopeContext {
  return {
    org: run.org,
    namespaces: () => run.namespaces(),
    argoProjects: () => Promise.resolve(new Set<string>()),
    argoAppProject: () => Promise.resolve(null),
    harborProjects: new Set<string>(),
    harborProjectName: () => Promise.resolve(null),
    planeWorkspaces: new Set<string>(),
    coderOwner: () => Promise.resolve(null),
    coderOwnerOf: () => Promise.resolve(null),
  }
}

/** The caller's visible namespaces as a hint, so the model can fix an unscoped query. */
async function namespaceHint(run: Run): Promise<Record<string, unknown>> {
  const ns = [...await run.namespaces()].sort()
  if (!ns.length) return { visibleNamespaces: [], note: 'You cannot see any namespace, so there is no telemetry you may read.' }
  return {
    visibleNamespaces: ns.slice(0, 40),
    ...(ns.length > 40 ? { visibleNamespacesTotal: ns.length } : {}),
    fix: 'Add a namespace="<ns>" (or namespace=~"a|b") matcher naming one of visibleNamespaces to EVERY selector, then retry.',
  }
}

function authHeaders(def: BackendDef): Record<string, string> | null {
  switch (def.authMode) {
    case 'none':
      return {}
    case 'service':
      return def.serviceToken ? { authorization: `Bearer ${def.serviceToken}` } : {}
    case 'basic':
      return def.username && def.password ? { authorization: `Basic ${btoa(`${def.username}:${def.password}`)}` } : null
    default:
      // `login` / `user` modes are never used by these backends; refuse rather than call unauthenticated.
      return null
  }
}

/**
 * One GET to a backend, as the proxy would make it for this caller: the
 * tool-scope gate for non-staff (unless `trusted`, for queries this module
 * built itself after checking the namespace), the caller's tenant, the
 * console's credential, a timeout, and the gate's response filter.
 */
async function call(
  run: Run,
  tool: string,
  label: string,
  path: string,
  params: URLSearchParams,
  opts: { trusted?: boolean } = {},
): Promise<Outcome> {
  const def = run.deps.tool(tool)
  if (!def?.baseUrl) return { ok: false, result: unavailableResult(label) }

  let filter: ((body: unknown) => unknown) | undefined
  if (!run.staff && !opts.trusted) {
    const decision = await scopeToolRequest(tool, { method: 'GET', path, params }, scopeContext(run))
    if (!decision.allow) {
      if (decision.status === 404) return { ok: false, result: errorResult(`${label}: not found`) }
      if (decision.status === 401 || decision.status === 403) {
        const extra = decision.error === 'query_not_scoped' ? await namespaceHint(run) : {}
        return { ok: false, result: deniedResult(decision.detail, extra) }
      }
      return { ok: false, result: errorResult(decision.detail) }
    }
    filter = decision.filter
  }

  const auth = authHeaders(def)
  if (!auth) return { ok: false, result: errorResult(`${label} cannot be read by the assistant (its credential is not usable server-side)`) }
  let headers: Record<string, string> = { ...(def.headers ?? {}), ...auth, accept: 'application/json' }

  if (def.tenancy) {
    const organisations = run.staff ? await run.deps.organisations().catch(() => [] as string[]) : []
    const tenant = observabilityTenant(
      { staff: run.staff, org: run.staff ? null : run.org },
      organisations,
      legacyTenant(def.tenancy),
    )
    if (!tenant) {
      return {
        ok: false,
        result: deniedResult('Telemetry is kept per organisation, and this conversation has no organisation to read it for.', {
          hint: 'Ask the user to open the assistant from an organisation they belong to.',
        }),
      }
    }
    headers = withTenant(headers, tenant)
  }

  const qs = params.toString()
  const url = `${def.baseUrl}${path}${qs ? `?${qs}` : ''}`
  let res: Response
  try {
    res = await run.deps.fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  } catch (e) {
    const timedOut = e instanceof DOMException && e.name === 'TimeoutError'
    return {
      ok: false,
      result: errorResult(timedOut ? `${label} did not answer in time` : `${label} is unreachable: ${e instanceof Error ? e.message : String(e)}`, {
        unreachable: true,
      }),
    }
  }

  if (!res.ok) {
    const text = (await res.text().catch(() => '')).slice(0, 1000)
    let reason = text
    try {
      const j = JSON.parse(text) as { error?: unknown; message?: unknown }
      reason = typeof j.error === 'string' ? j.error : typeof j.message === 'string' ? j.message : text
    } catch {
      // plain-text error body
    }
    reason = reason.trim().slice(0, 300)
    if (res.status === 401 || res.status === 403) {
      return { ok: false, result: deniedResult(`${label} refused the request (HTTP ${res.status})${reason ? `: ${reason}` : ''}`) }
    }
    if (res.status === 400 || res.status === 422) {
      return { ok: false, result: errorResult(`${label} rejected the query: ${reason || `HTTP ${res.status}`}`, { hint: 'Fix the query syntax and retry.' }) }
    }
    return { ok: false, result: errorResult(`${label} failed (HTTP ${res.status})${reason ? `: ${reason}` : ''}`) }
  }

  let body: unknown
  try {
    body = await res.json()
  } catch {
    return { ok: false, result: errorResult(`${label} answered with something that is not JSON`) }
  }
  return { ok: true, body: filter ? filter(body) : body }
}

/* ───────────────────────── argument helpers ───────────────────────── */

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

function clampInt(v: unknown, def: number, min: number, max: number): number {
  const n = Math.trunc(Number(v))
  return Number.isFinite(n) && v !== undefined && v !== null && v !== '' ? Math.min(Math.max(n, min), max) : def
}

const MAX_QUERY = 4000

const toSec = (ms: number) => (ms / 1000).toFixed(3).replace(/\.?0+$/, '')

/* ───────────────────────── metrics ───────────────────────── */

async function metricsQuery(run: Run, args: Record<string, unknown>): Promise<string> {
  const query = str(args.query)
  if (!query) return errorResult('query is required')
  if (query.length > MAX_QUERY) return errorResult(`query is longer than ${MAX_QUERY} characters`)
  const limit = clampInt(args.limit, 30, 1, 100)
  const params = new URLSearchParams({ query })
  if (args.time !== undefined && args.time !== null && args.time !== '') {
    const t = parseTime(args.time, run.deps.now())
    if (t === null) return errorResult(`could not read "time" (${String(args.time)}); use e.g. "30m" or an RFC 3339 time`)
    params.set('time', toSec(t))
  }
  const out = await call(run, 'prometheus', 'Prometheus', '/api/v1/query', params)
  if (!out.ok) return out.result
  const data = (out.body as { data?: { resultType?: string; result?: unknown } })?.data
  const type = data?.resultType
  if (type === 'scalar' || type === 'string') {
    const v = data?.result as [number, string] | undefined
    return JSON.stringify({ resultType: type, value: type === 'scalar' ? num(v?.[1]) : v?.[1] })
  }
  if (type === 'matrix') {
    return fit({ resultType: 'matrix', ...summariseMatrix((data?.result as PromMatrixSeries[]) ?? [], Math.min(limit, 20)) }, 'series')
  }
  const res = summariseVector((data?.result as PromVectorSample[]) ?? [], limit)
  return fit({
    resultType: 'vector',
    ...res,
    ...(res.seriesTotal === 0 ? { note: 'No series matched. The metric may not exist, or the selector matches nothing in this window.' } : {}),
  }, 'series')
}

async function metricsRange(run: Run, args: Record<string, unknown>): Promise<string> {
  const query = str(args.query)
  if (!query) return errorResult('query is required')
  if (query.length > MAX_QUERY) return errorResult(`query is longer than ${MAX_QUERY} characters`)
  const range = resolveRange(args.since, args.until, run.deps.now(), 3_600_000, 30 * 86_400_000)
  if (typeof range === 'string') return errorResult(range)
  const requested = typeof args.step === 'string' ? (durationSec(args.step) ?? undefined) : undefined
  const step = autoStep(range.end - range.start, 200, requested)
  const limit = clampInt(args.limit, 15, 1, 50)
  const params = new URLSearchParams({ query, start: toSec(range.start), end: toSec(range.end), step: String(step) })
  const out = await call(run, 'prometheus', 'Prometheus', '/api/v1/query_range', params)
  if (!out.ok) return out.result
  const result = ((out.body as { data?: { result?: PromMatrixSeries[] } })?.data?.result) ?? []
  const res = summariseMatrix(result, limit)
  return fit({
    start: new Date(range.start).toISOString(),
    end: new Date(range.end).toISOString(),
    step: `${step}s`,
    ...(requested && step > requested ? { stepNote: `step raised from ${requested}s to ${step}s to stay under 200 points` } : {}),
    ...(range.clamped ? { rangeNote: range.clamped } : {}),
    ...res,
    ...(res.seriesTotal === 0 ? { note: 'No series matched in this window.' } : {}),
  }, 'series')
}

function durationSec(v: string): number | null {
  const m = /^\s*(\d+)\s*(s|m|h|d)?\s*$/.exec(v)
  if (!m) return null
  return Number(m[1]) * ({ s: 1, m: 60, h: 3600, d: 86400 }[m[2] ?? 's'] ?? 1)
}

/* ───────────────────────── logs ───────────────────────── */

async function logsQuery(run: Run, args: Record<string, unknown>): Promise<string> {
  const query = str(args.query)
  if (!query) return errorResult('query is required')
  if (query.length > MAX_QUERY) return errorResult(`query is longer than ${MAX_QUERY} characters`)
  const range = resolveRange(args.since, args.until, run.deps.now(), 3_600_000, 7 * 86_400_000)
  if (typeof range === 'string') return errorResult(range)
  const limit = clampInt(args.limit, 50, 1, 200)
  const direction = args.direction === 'forward' ? 'forward' : 'backward'
  const step = autoStep(range.end - range.start, 200)
  const params = new URLSearchParams({
    query,
    start: `${Math.floor(range.start)}000000`,
    end: `${Math.floor(range.end)}000000`,
    limit: String(limit),
    direction,
    step: String(step),
  })
  const out = await call(run, 'loki', 'Loki', '/loki/api/v1/query_range', params)
  if (!out.ok) return out.result
  const data = (out.body as { data?: { resultType?: string; result?: unknown[] } })?.data
  const window = {
    start: new Date(range.start).toISOString(),
    end: new Date(range.end).toISOString(),
    ...(range.clamped ? { rangeNote: range.clamped } : {}),
  }
  if (data?.resultType === 'matrix') {
    return fit({ resultType: 'matrix', ...window, step: `${step}s`, ...summariseMatrix((data.result as PromMatrixSeries[]) ?? [], 15) }, 'series')
  }
  const flat = flattenStreams((data?.result as LokiStream[]) ?? [], direction, limit)
  return fit({
    resultType: 'streams',
    ...window,
    direction,
    ...flat,
    ...(flat.lineTotal === 0 ? { note: 'No log lines matched in this window.' } : {}),
    ...(flat.lineTotal >= limit ? { limitNote: `hit the ${limit}-line limit — there may be more; narrow the window or the filter` } : {}),
  }, 'lines')
}

/* ───────────────────────── traces ───────────────────────── */

function traceQl(args: Record<string, unknown>): string {
  const raw = str(args.traceql)
  if (raw) return raw
  const conds: string[] = []
  const service = str(args.service)
  const namespace = str(args.namespace)
  const spanName = str(args.spanName)
  if (service) conds.push(`resource.service.name = "${esc(service)}"`)
  if (namespace) conds.push(`resource.k8s.namespace.name = "${esc(namespace)}"`)
  if (spanName) conds.push(`name = "${esc(spanName)}"`)
  const minMs = Number(args.minDurationMs)
  if (Number.isFinite(minMs) && minMs > 0) conds.push(`duration > ${Math.round(minMs)}ms`)
  if (args.errorsOnly === true) conds.push('status = error')
  return conds.length ? `{ ${conds.join(' && ')} }` : '{}'
}

async function tracesSearch(run: Run, args: Record<string, unknown>): Promise<string> {
  const q = traceQl(args)
  if (q.length > MAX_QUERY) return errorResult(`query is longer than ${MAX_QUERY} characters`)
  const range = resolveRange(args.since, args.until, run.deps.now(), 3_600_000, 7 * 86_400_000)
  if (typeof range === 'string') return errorResult(range)
  const limit = clampInt(args.limit, 20, 1, 50)
  const params = new URLSearchParams({
    q,
    start: String(Math.floor(range.start / 1000)),
    end: String(Math.ceil(range.end / 1000)),
    limit: String(limit),
    spss: '3',
  })
  const out = await call(run, 'tempo', 'Tempo', '/api/search', params)
  if (!out.ok) return out.result
  const traces = ((out.body as { traces?: Array<Record<string, unknown>> })?.traces ?? []).slice(0, limit)
  const rows = traces.map((t) => {
    const sets = (t.spanSets ?? (t.spanSet ? [t.spanSet] : [])) as Array<{ spans?: Array<Record<string, unknown>>; matched?: number }>
    const matched = sets.flatMap((s) => s.spans ?? []).slice(0, 3).map((s) => ({
      name: s.name,
      durationMs: num(Number(s.durationNanos) / 1e6),
    }))
    return {
      traceId: t.traceID,
      rootService: t.rootServiceName,
      rootName: t.rootTraceName,
      start: t.startTimeUnixNano ? new Date(Number(BigInt(String(t.startTimeUnixNano)) / 1_000_000n)).toISOString() : undefined,
      durationMs: num(t.durationMs),
      ...(matched.length ? { matchedSpans: matched } : {}),
    }
  })
  return fit({
    query: q,
    start: new Date(range.start).toISOString(),
    end: new Date(range.end).toISOString(),
    ...(range.clamped ? { rangeNote: range.clamped } : {}),
    count: rows.length,
    traces: rows,
    ...(rows.length === 0 ? { note: 'No traces matched in this window.' } : {}),
  }, 'traces')
}

async function traceGet(run: Run, args: Record<string, unknown>): Promise<string> {
  const id = str(args.traceId)
  if (!id || !/^[0-9a-fA-F]{1,32}$/.test(id)) return errorResult('traceId must be a hex trace id of up to 32 characters')
  const out = await call(run, 'tempo', 'Tempo', `/api/traces/${id.toLowerCase()}`, new URLSearchParams())
  if (!out.ok) {
    return out.result.includes('HTTP 404') ? errorResult(`No trace ${id} in Tempo (it may be older than the retention window).`) : out.result
  }
  const tree = summariseTrace(out.body)
  if (!tree) return errorResult(`Trace ${id} has no spans.`)
  return fit({ traceId: id, ...tree }, 'tree')
}

/* ───────────────────────── alerts ───────────────────────── */

interface PromAlert {
  labels?: Record<string, string>
  annotations?: Record<string, string>
  state?: string
  activeAt?: string
  value?: string
}

const SEVERITY_RANK: Record<string, number> = { critical: 0, error: 1, warning: 2, info: 3 }
/** Heartbeats and inhibition helpers: never news. */
const NOISE = new Set(['Watchdog', 'InfoInhibitor'])

async function alertsList(run: Run, args: Record<string, unknown>): Promise<string> {
  const out = await call(run, 'prometheus', 'Prometheus', '/api/v1/alerts', new URLSearchParams())
  if (!out.ok) return out.result
  const all = ((out.body as { data?: { alerts?: PromAlert[] } })?.data?.alerts ?? []).filter((a) => !NOISE.has(a.labels?.alertname ?? ''))
  const state = args.state === 'firing' || args.state === 'pending' ? args.state : 'all'
  const severity = str(args.severity)
  const namespace = str(args.namespace)
  const name = str(args.alertname)?.toLowerCase()
  const want = args.labels && typeof args.labels === 'object' ? Object.entries(args.labels as Record<string, unknown>) : []
  const matched = all.filter((a) => {
    const l = a.labels ?? {}
    if (state !== 'all' && a.state !== state) return false
    if (severity && (severity === 'none' ? Boolean(l.severity) : l.severity !== severity)) return false
    if (namespace && l.namespace !== namespace) return false
    if (name && !(l.alertname ?? '').toLowerCase().includes(name)) return false
    return want.every(([k, v]) => l[k] === String(v))
  })
  matched.sort((a, b) =>
    (SEVERITY_RANK[a.labels?.severity ?? ''] ?? 9) - (SEVERITY_RANK[b.labels?.severity ?? ''] ?? 9) ||
    (b.activeAt ?? '').localeCompare(a.activeAt ?? '')
  )
  const limit = clampInt(args.limit, 40, 1, 100)
  const bySeverity: Record<string, number> = {}
  for (const a of matched) {
    const s = a.labels?.severity ?? 'none'
    bySeverity[s] = (bySeverity[s] ?? 0) + 1
  }
  const text = (v: string | undefined, n: number) => (v && v.length > n ? `${v.slice(0, n)}…` : v)
  return fit({
    total: matched.length,
    firing: matched.filter((a) => a.state === 'firing').length,
    pending: matched.filter((a) => a.state === 'pending').length,
    bySeverity,
    ...(matched.length > limit ? { truncated: true } : {}),
    ...(matched.length === 0 ? { note: run.staff ? 'Nothing is alerting with these filters.' : 'Nothing is alerting in the namespaces you can see with these filters.' } : {}),
    alerts: matched.slice(0, limit).map((a) => ({
      alertname: a.labels?.alertname,
      severity: a.labels?.severity,
      state: a.state,
      namespace: a.labels?.namespace,
      since: a.activeAt,
      value: num(a.value),
      summary: text(a.annotations?.summary ?? a.annotations?.description, 300),
      ...(a.annotations?.runbook_url ? { runbook: a.annotations.runbook_url } : {}),
      labels: compactLabels(a.labels, ['alertname', 'severity', 'namespace']),
    })),
  }, 'alerts')
}

/* ───────────────────────── silences ───────────────────────── */

interface AmSilence {
  id?: string
  status?: { state?: string }
  matchers?: Array<{ name?: string; value?: string; isRegex?: boolean; isEqual?: boolean }>
  startsAt?: string
  endsAt?: string
  createdBy?: string
  comment?: string
}

/**
 * Alertmanager is not a console tool of its own: it is reached through
 * Grafana's alertmanager datasource (the Discover module's alerting-api.ts
 * does the same), or a direct `alertmanager` tool when one is registered.
 * tool-scope refuses both to non-staff (Grafana data sources answer for every
 * organisation), and so does this.
 */
async function silencesList(run: Run, args: Record<string, unknown>): Promise<string> {
  if (!run.staff) {
    return deniedResult('Only platform staff can read alert silences: they span every organisation and cannot be narrowed to yours.')
  }
  const candidates: Array<{ tool: string; path: string }> = []
  if (run.deps.tool('alertmanager')?.baseUrl) candidates.push({ tool: 'alertmanager', path: '/api/v2/silences' })
  if (run.deps.tool('grafana')?.baseUrl) {
    const uids: string[] = []
    const envUid = env('GRAFANA_DS_ALERTMANAGER')
    if (envUid) uids.push(envUid)
    const ds = await call(run, 'grafana', 'Grafana', '/api/datasources', new URLSearchParams())
    if (ds.ok && Array.isArray(ds.body)) {
      for (const d of ds.body as Array<{ type?: string; uid?: string }>) {
        if (d.type === 'alertmanager' && d.uid && !uids.includes(d.uid)) uids.push(d.uid)
      }
    }
    if (!uids.length) uids.push('alertmanager')
    for (const uid of uids.slice(0, 3)) {
      candidates.push({ tool: 'grafana', path: `/api/alertmanager/${encodeURIComponent(uid)}/api/v2/silences` })
      candidates.push({ tool: 'grafana', path: `/api/datasources/proxy/uid/${encodeURIComponent(uid)}/api/v2/silences` })
    }
  }
  if (!candidates.length) return unavailableResult('Alertmanager')

  let silences: AmSilence[] | null = null
  let last = ''
  for (const c of candidates) {
    const out = await call(run, c.tool, 'Alertmanager', c.path, new URLSearchParams())
    if (out.ok && Array.isArray(out.body)) {
      silences = out.body as AmSilence[]
      break
    }
    if (!out.ok) {
      last = out.result
      if (out.result.includes('"denied":true')) return out.result
    }
  }
  if (!silences) {
    return last.includes('"unavailable":true') ? last : errorResult('No Alertmanager answered through the console (tried Grafana\'s alertmanager datasource).', { unreachable: true })
  }

  const state = typeof args.state === 'string' && ['active', 'pending', 'expired', 'all'].includes(args.state) ? args.state : 'active'
  const needle = str(args.matcher)?.toLowerCase()
  const matched = silences.filter((s) => {
    if (state !== 'all' && s.status?.state !== state) return false
    if (needle && !(s.matchers ?? []).some((m) => `${m.name}=${m.value}`.toLowerCase().includes(needle))) return false
    return true
  }).sort((a, b) => (b.endsAt ?? '').localeCompare(a.endsAt ?? ''))
  const limit = clampInt(args.limit, 30, 1, 100)
  const op = (m: { isRegex?: boolean; isEqual?: boolean }) => (m.isEqual === false ? (m.isRegex ? '!~' : '!=') : m.isRegex ? '=~' : '=')
  return fit({
    total: matched.length,
    state,
    ...(matched.length > limit ? { truncated: true } : {}),
    silences: matched.slice(0, limit).map((s) => ({
      id: s.id,
      state: s.status?.state,
      matchers: (s.matchers ?? []).slice(0, 10).map((m) => `${m.name}${op(m)}"${m.value}"`),
      startsAt: s.startsAt,
      endsAt: s.endsAt,
      createdBy: s.createdBy,
      comment: s.comment && s.comment.length > 200 ? `${s.comment.slice(0, 200)}…` : s.comment,
    })),
  }, 'silences')
}

/* ───────────────────────── cost ───────────────────────── */

interface OcAllocation {
  name?: string
  totalCost?: number
  cpuCost?: number
  ramCost?: number
  pvCost?: number
  networkCost?: number
  gpuCost?: number
  loadBalancerCost?: number
  sharedCost?: number
  externalCost?: number
  cpuEfficiency?: number
  ramEfficiency?: number
  totalEfficiency?: number
  cpuCoreRequestAverage?: number
  cpuCoreUsageAverage?: number
  ramByteRequestAverage?: number
  ramByteUsageAverage?: number
}

const COST_WINDOWS = new Set(['1d', '2d', '7d', '14d', '30d', 'today', 'yesterday', 'week', 'month', 'lastweek', 'lastmonth'])
const WORKLOAD_AGGREGATES = new Set(['controller', 'deployment', 'statefulset', 'pod', 'service'])
const COST_NOTE = 'Costs are in the currency OpenCost is configured with (list-price USD unless custom pricing is set).'

const isPseudo = (k: string) => k.startsWith('__') && k.endsWith('__')

/** One accumulated OpenCost allocation set (the gate's namespace filter already applied for non-staff). */
async function allocation(run: Run, window: string, aggregate: string, includeIdle: boolean): Promise<{ ok: true; set: Record<string, OcAllocation> } | { ok: false; result: string }> {
  const params = new URLSearchParams({ window, aggregate, accumulate: 'true' })
  // Idle is the CLUSTER's unallocated capacity; non-staff never see it (the gate drops non-namespace keys anyway).
  if (includeIdle && run.staff) params.set('includeIdle', 'true')
  const out = await call(run, 'opencost', 'OpenCost', '/allocation/compute', params)
  if (!out.ok) return out
  const body = out.body as { code?: number; message?: string; data?: unknown }
  if (typeof body?.code === 'number' && body.code >= 400) return { ok: false, result: errorResult(`OpenCost error ${body.code}: ${String(body.message ?? '').slice(0, 300)}`) }
  const sets = Array.isArray(body?.data) ? body.data as Array<Record<string, OcAllocation> | null> : []
  const merged: Record<string, OcAllocation> = {}
  for (const s of sets) {
    for (const [k, a] of Object.entries(s ?? {})) {
      const prev = merged[k]
      if (!prev) {
        merged[k] = { ...a }
        continue
      }
      for (const f of ['totalCost', 'cpuCost', 'ramCost', 'pvCost', 'networkCost', 'gpuCost', 'loadBalancerCost', 'sharedCost', 'externalCost'] as const) {
        prev[f] = (prev[f] ?? 0) + (a[f] ?? 0)
      }
    }
  }
  return { ok: true, set: merged }
}

function costWindow(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return '7d'
  return typeof v === 'string' && COST_WINDOWS.has(v) ? v : null
}

const money = (v: number | undefined) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : 0)
const pct = (v: number | undefined) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1000) / 10 : null)

async function costAllocation(run: Run, args: Record<string, unknown>): Promise<string> {
  const window = costWindow(args.window)
  if (!window) return errorResult(`window must be one of ${[...COST_WINDOWS].join(', ')}`)
  const agg = str(args.aggregate) ?? 'namespace'
  const namespace = str(args.namespace)
  let aggregate = agg
  if (agg === 'label') {
    const key = str(args.label)
    if (!key || !/^[A-Za-z0-9._/-]{1,253}$/.test(key)) return errorResult('aggregate "label" needs a label key, e.g. "app.kubernetes.io/name"')
    aggregate = `label:${key}`
  } else if (!['namespace', 'controller', 'deployment', 'statefulset', 'pod', 'service', 'node', 'cluster'].includes(agg)) {
    return errorResult(`unsupported aggregate "${agg}"`)
  }
  // A workload breakdown inside one namespace: aggregate by namespace too, so the key says which.
  const prefixNs = namespace && WORKLOAD_AGGREGATES.has(agg)
  if (prefixNs) aggregate = `namespace,${agg}`
  const r = await allocation(run, window, aggregate, true)
  if (!r.ok) return r.result
  let rows = Object.entries(r.set)
  if (namespace) {
    rows = rows.filter(([k]) => (agg === 'namespace' ? k === namespace : prefixNs ? k.startsWith(`${namespace}/`) : true))
  }
  rows.sort(([, a], [, b]) => (b.totalCost ?? 0) - (a.totalCost ?? 0))
  const limit = clampInt(args.limit, 20, 1, 50)
  const total = rows.reduce((s, [, a]) => s + (a.totalCost ?? 0), 0)
  return fit({
    window,
    aggregate,
    note: COST_NOTE,
    ...(namespace && !prefixNs && agg !== 'namespace' ? { filterNote: 'namespace filter applies to namespace and workload breakdowns only; rows are not filtered' } : {}),
    ...(run.staff ? {} : { scope: 'namespaces you can see' }),
    total: money(total),
    rowTotal: rows.length,
    ...(rows.length > limit ? { truncated: true, othersCost: money(rows.slice(limit).reduce((s, [, a]) => s + (a.totalCost ?? 0), 0)) } : {}),
    ...(rows.length === 0 ? { note: `${COST_NOTE} No cost was allocated in this window${run.staff ? '' : ' to namespaces you can see'}.` } : {}),
    rows: rows.slice(0, limit).map(([k, a]) => ({
      name: isPseudo(k) ? `${k} (${k === '__idle__' ? 'idle cluster capacity' : 'not attributable'})` : k,
      total: money(a.totalCost),
      cpu: money(a.cpuCost),
      memory: money(a.ramCost),
      storage: money(a.pvCost),
      network: money(a.networkCost),
      ...(a.gpuCost ? { gpu: money(a.gpuCost) } : {}),
      ...(a.loadBalancerCost ? { loadBalancer: money(a.loadBalancerCost) } : {}),
      ...(a.sharedCost ? { shared: money(a.sharedCost) } : {}),
      ...(typeof a.totalEfficiency === 'number' ? { efficiencyPct: pct(a.totalEfficiency) } : {}),
    })),
  }, 'rows')
}

async function costEfficiency(run: Run, args: Record<string, unknown>): Promise<string> {
  const window = costWindow(args.window)
  if (!window) return errorResult(`window must be one of ${[...COST_WINDOWS].join(', ')}`)
  const by = args.by === 'workload' ? 'workload' : 'namespace'
  const namespace = str(args.namespace)
  const r = await allocation(run, window, by === 'workload' ? 'namespace,controller' : 'namespace', true)
  if (!r.ok) return r.result
  const idle = r.set.__idle__
  const rows = Object.entries(r.set)
    .filter(([k]) => !isPseudo(k))
    .filter(([k]) => !namespace || k === namespace || k.startsWith(`${namespace}/`))
    .map(([k, a]) => {
      const cpuEff = typeof a.cpuEfficiency === 'number' ? Math.min(Math.max(a.cpuEfficiency, 0), 1) : null
      const ramEff = typeof a.ramEfficiency === 'number' ? Math.min(Math.max(a.ramEfficiency, 0), 1) : null
      // Unused share of what was requested and paid for. Usage above the request is not waste.
      const waste = (cpuEff !== null && (a.cpuCoreRequestAverage ?? 0) > 0 ? (a.cpuCost ?? 0) * (1 - cpuEff) : 0) +
        (ramEff !== null && (a.ramByteRequestAverage ?? 0) > 0 ? (a.ramCost ?? 0) * (1 - ramEff) : 0)
      return {
        name: k,
        total: money(a.totalCost),
        estimatedWaste: money(waste),
        cpu: { requestedCores: num(a.cpuCoreRequestAverage), usedCores: num(a.cpuCoreUsageAverage), efficiencyPct: pct(a.cpuEfficiency) },
        memory: {
          requestedGiB: num((a.ramByteRequestAverage ?? 0) / 1024 ** 3),
          usedGiB: num((a.ramByteUsageAverage ?? 0) / 1024 ** 3),
          efficiencyPct: pct(a.ramEfficiency),
        },
        ...((a.cpuCoreRequestAverage ?? 0) === 0 && (a.cpuCoreUsageAverage ?? 0) > 0 ? { flag: 'no CPU requests set — unschedulable capacity risk, not waste' } : {}),
      }
    })
    .sort((a, b) => b.estimatedWaste - a.estimatedWaste)
  const limit = clampInt(args.limit, 15, 1, 50)
  const totalWaste = rows.reduce((s, x) => s + x.estimatedWaste, 0)
  return fit({
    window,
    by,
    note: `${COST_NOTE} estimatedWaste = cost of requested CPU/memory that went unused (efficiency below 100%).`,
    ...(run.staff ? {} : { scope: 'namespaces you can see' }),
    totalEstimatedWaste: money(totalWaste),
    ...(run.staff && idle ? { clusterIdleCost: money(idle.totalCost), idleNote: 'capacity paid for but allocated to no workload' } : {}),
    rowTotal: rows.length,
    ...(rows.length > limit ? { truncated: true } : {}),
    rows: rows.slice(0, limit),
  }, 'rows')
}

/* ───────────────────────── golden signals ───────────────────────── */

/** HTTP metric families, in preference order (same families as Discover's golden-signals.ts). */
const HTTP_SOURCES = [
  {
    id: 'hubble',
    requests: 'hubble_http_requests_total',
    status: 'status',
    duration: 'hubble_http_request_duration_seconds_bucket',
    toMs: 1000,
    match: (ns: string, wl: string) => `destination_namespace="${esc(ns)}", destination_workload="${esc(wl)}"`,
    reporter: 'reporter',
  },
  {
    id: 'istio',
    requests: 'istio_requests_total',
    status: 'response_code',
    duration: 'istio_request_duration_milliseconds_bucket',
    toMs: 1,
    match: (ns: string, wl: string) => `destination_workload_namespace="${esc(ns)}", destination_workload="${esc(wl)}"`,
    reporter: 'reporter',
  },
  {
    id: 'app',
    requests: 'http_requests_total',
    status: 'status',
    duration: 'http_request_duration_seconds_bucket',
    toMs: 1000,
    match: (ns: string, wl: string) => `namespace="${esc(ns)}", pod=~"${podRegex(wl)}"`,
    reporter: undefined,
  },
] as const

function httpQueries(src: (typeof HTTP_SOURCES)[number], ns: string, wl: string, w: string) {
  const m = src.match(ns, wl)
  const rate = (extra: string) => {
    const inner = `rate(${src.requests}{${m}${extra}}[${w}])`
    return src.reporter ? `max(sum by (${src.reporter}) (${inner}))` : `sum(${inner})`
  }
  const q = (p: number) => `${src.toMs === 1 ? '' : `${src.toMs} * `}histogram_quantile(${p}, sum by (le) (rate(${src.duration}{${m}}[${w}])))`
  return {
    rps: rate(''),
    // No 5xx series at all is 0%, not "no data".
    errorPct: `100 * ((${rate(`, ${src.status}=~"5.."`)}) or vector(0)) / (${rate('')})`,
    p50Ms: q(0.5),
    p99Ms: q(0.99),
  }
}

async function goldenSignals(run: Run, args: Record<string, unknown>): Promise<string> {
  const ns = str(args.namespace)
  const wl = str(args.workload)
  if (!ns || !DNS_NAME.test(ns)) return errorResult('namespace must be a Kubernetes namespace name')
  if (!wl || !DNS_NAME.test(wl)) return errorResult('workload must be a Kubernetes workload name')
  const w = typeof args.window === 'string' && ['1m', '5m', '15m', '1h'].includes(args.window) ? args.window : '5m'
  // The queries below are composed here, not by the model: check the
  // namespace FIRST, then they may run without the generic selector gate.
  if (!run.staff && !(await run.namespaces()).has(ns)) {
    return deniedResult(`namespace "${ns}" is not one you can see`, await namespaceHint(run))
  }
  const pods = `namespace="${esc(ns)}", pod=~"${podRegex(wl)}"`
  const ctr = `${pods}, container!="", container!="POD"`
  const resource: Record<string, string> = {
    cpuCores: `sum(rate(container_cpu_usage_seconds_total{${ctr}}[${w}]))`,
    cpuRequestCores: `sum(kube_pod_container_resource_requests{${pods}, resource="cpu"})`,
    cpuLimitCores: `sum(kube_pod_container_resource_limits{${pods}, resource="cpu"})`,
    cpuThrottledPct: `100 * sum(rate(container_cpu_cfs_throttled_periods_total{${ctr}}[${w}])) / sum(rate(container_cpu_cfs_periods_total{${ctr}}[${w}]))`,
    memoryBytes: `sum(container_memory_working_set_bytes{${ctr}})`,
    memoryRequestBytes: `sum(kube_pod_container_resource_requests{${pods}, resource="memory"})`,
    memoryLimitBytes: `sum(kube_pod_container_resource_limits{${pods}, resource="memory"})`,
    restartsLastHour: `sum(increase(kube_pod_container_status_restarts_total{${pods}}[1h]))`,
    oomKilledContainers: `count(kube_pod_container_status_last_terminated_reason{${pods}, reason="OOMKilled"} > 0) or vector(0)`,
    podsRunning: `sum(kube_pod_status_phase{${pods}, phase="Running"})`,
    podsReady: `sum(kube_pod_status_ready{${pods}, condition="true"})`,
  }
  const scalar = async (query: string): Promise<{ v: number | null } | { err: string }> => {
    const out = await call(run, 'prometheus', 'Prometheus', '/api/v1/query', new URLSearchParams({ query }), { trusted: true })
    if (!out.ok) return { err: out.result }
    const r = ((out.body as { data?: { result?: PromVectorSample[] } })?.data?.result) ?? []
    return { v: r.length ? num(r[0].value?.[1]) : null }
  }
  const keys = Object.keys(resource)
  const vals = await Promise.all(keys.map((k) => scalar(resource[k])))
  const firstErr = vals.find((v): v is { err: string } => 'err' in v)
  if (firstErr && vals.every((v) => 'err' in v)) return firstErr.err
  const res: Record<string, number | null> = {}
  keys.forEach((k, i) => (res[k] = 'v' in vals[i] ? (vals[i] as { v: number | null }).v : null))

  let http: Record<string, unknown> = { source: null, note: 'No HTTP request metrics found for this workload (no Hubble L7, Istio or http_requests_total series).' }
  for (const src of HTTP_SOURCES) {
    const q = httpQueries(src, ns, wl, w)
    const rps = await scalar(q.rps)
    if (!('v' in rps) || rps.v === null) continue
    const [err, p50, p99] = await Promise.all([scalar(q.errorPct), scalar(q.p50Ms), scalar(q.p99Ms)])
    const v = (x: { v: number | null } | { err: string }) => ('v' in x ? x.v : null)
    http = { source: src.id, requestsPerSec: rps.v, errorPct: v(err) ?? (rps.v === 0 ? 0 : null), p50Ms: v(p50), p99Ms: v(p99) }
    break
  }

  const ratio = (a: number | null, b: number | null) => (a !== null && b ? num((100 * a) / b) : null)
  const findings: string[] = []
  if ((res.podsRunning ?? 0) === 0) findings.push('no running pods matched this workload name in this namespace')
  if (res.podsRunning && res.podsReady !== null && res.podsReady < res.podsRunning) findings.push(`${res.podsRunning - res.podsReady} running pod(s) not ready`)
  if ((res.restartsLastHour ?? 0) >= 1) findings.push(`${Math.round(res.restartsLastHour ?? 0)} container restart(s) in the last hour`)
  if ((res.oomKilledContainers ?? 0) > 0) findings.push('containers were OOM-killed — memory limit too low or a leak')
  if ((res.cpuThrottledPct ?? 0) >= 25) findings.push(`CPU throttled ${res.cpuThrottledPct}% of periods — limit too tight`)
  const memOfLimit = ratio(res.memoryBytes, res.memoryLimitBytes)
  if (memOfLimit !== null && memOfLimit >= 90) findings.push(`memory at ${memOfLimit}% of limit`)
  if (typeof http.errorPct === 'number' && http.errorPct >= 1) findings.push(`${http.errorPct}% of requests are 5xx`)

  return JSON.stringify({
    namespace: ns,
    workload: wl,
    window: w,
    traffic: http,
    resources: {
      cpuCores: res.cpuCores,
      cpuRequestCores: res.cpuRequestCores,
      cpuLimitCores: res.cpuLimitCores,
      cpuPctOfRequest: ratio(res.cpuCores, res.cpuRequestCores),
      cpuThrottledPct: res.cpuThrottledPct,
      memoryMiB: res.memoryBytes !== null ? num(res.memoryBytes / 2 ** 20) : null,
      memoryRequestMiB: res.memoryRequestBytes !== null ? num(res.memoryRequestBytes / 2 ** 20) : null,
      memoryLimitMiB: res.memoryLimitBytes !== null ? num(res.memoryLimitBytes / 2 ** 20) : null,
      memoryPctOfLimit: memOfLimit,
    },
    pods: { running: res.podsRunning, ready: res.podsReady, restartsLastHour: res.restartsLastHour, oomKilledContainers: res.oomKilledContainers },
    findings: findings.length ? findings : ['nothing abnormal in these signals'],
    ...(firstErr ? { partial: true, warning: 'some signals could not be read', firstError: JSON.parse(firstErr.err).error } : {}),
    note: 'null = the metric is not scraped on this platform (or the workload has no such series).',
  })
}

/* ───────────────────────── dispatch ───────────────────────── */

/**
 * Run one observability tool for the caller. Returns null for anything it does
 * not own. `caller` is the run's resolved caller (git-tools' `GitCaller` fits:
 * live platform-staff flag + active organisation); without one, staff is read
 * from the identity's token groups and there is no organisation — so the
 * per-organisation backends (Loki, Mimir) refuse rather than guess.
 */
export async function executeObserveTool(
  name: string,
  args: Record<string, unknown>,
  identity: K8sIdentity | string,
  caller?: ObserveCaller,
  deps: ObserveDeps = DEFAULT_DEPS,
): Promise<string | null> {
  if (!OBSERVE_TOOL_NAMES.includes(name)) return null
  const staff = caller ? caller.staff : typeof identity !== 'string' && isPlatformAdmin(identity.user?.groups ?? [])
  let visible: Promise<ReadonlySet<string>> | undefined
  const run: Run = {
    identity,
    staff,
    org: caller?.orgSlug ?? null,
    deps,
    // A failed visibility check must deny, never widen (graph/access.ts does the same).
    namespaces: () => visible ??= deps.namespaces(identity).catch(() => new Set<string>()),
  }
  try {
    switch (name) {
      case 'metrics_query':
        return await metricsQuery(run, args)
      case 'metrics_range':
        return await metricsRange(run, args)
      case 'logs_query':
        return await logsQuery(run, args)
      case 'traces_search':
        return await tracesSearch(run, args)
      case 'trace_get':
        return await traceGet(run, args)
      case 'alerts_list':
        return await alertsList(run, args)
      case 'silences_list':
        return await silencesList(run, args)
      case 'cost_allocation':
        return await costAllocation(run, args)
      case 'cost_efficiency':
        return await costEfficiency(run, args)
      case 'workload_golden_signals':
        return await goldenSignals(run, args)
      default:
        return errorResult(`unknown observability tool ${name}`)
    }
  } catch (e) {
    return errorResult(e instanceof Error ? e.message : String(e))
  }
}
