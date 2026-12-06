/**
 * The observability tools read telemetry AS the caller: a non-staff caller is
 * held to the same tool-scope gate and per-organisation tenant as the UI
 * proxy, refusals come back as `{error, denied: true}` (never as an empty
 * answer), a missing backend as `{unavailable: true}`, and every result is
 * bounded. No network: the registry, fetch and namespace visibility are stubs.
 */
import { assert, assertEquals, assertFalse, assertStringIncludes } from 'jsr:@std/assert@1'
import {
  executeObserveTool,
  type ObserveCaller,
  type ObserveDeps,
  OBSERVE_TOOL_AGENTS,
  OBSERVE_TOOL_DEFS,
  OBSERVE_TOOL_NAMES,
  OBSERVE_TOOL_TITLES,
} from './tools-observe.ts'
import { fit, parseTime, summariseSeries, summariseTrace } from './tools-observe-shape.ts'
import type { ToolDef as BackendDef } from '../tool-registry.ts'
import type { K8sIdentity } from '../k8s/gateway.ts'
import { TOOL_DEFS } from './tools.ts'
import { AGENTIC_TOOL_DEFS, AGENTS } from './agui/agents.ts'

const NOW = Date.parse('2026-12-06T12:00:00Z')

const ID: K8sIdentity = { token: 't', user: { id: 'u1', name: 'Ann', email: 'ann@acme.test', groups: [] } }
const TENANT: ObserveCaller = { staff: false, orgSlug: 'acme' }
const STAFF: ObserveCaller = { staff: true, orgSlug: 'adhar' }

const REGISTRY: Record<string, BackendDef> = {
  prometheus: { baseUrl: 'http://mimir.test/prometheus', authMode: 'service', headers: { 'X-Scope-OrgID': 'adhar' }, tenancy: 'mimir' },
  loki: { baseUrl: 'http://loki.test', authMode: 'service', headers: { 'X-Scope-OrgID': 'adhar' }, tenancy: 'loki' },
  tempo: { baseUrl: 'http://tempo.test', authMode: 'service', headers: { 'X-Scope-OrgID': 'adhar' }, tenancy: 'tempo' },
  opencost: { baseUrl: 'http://opencost.test', authMode: 'none' },
  grafana: { baseUrl: 'http://grafana.test', authMode: 'basic', username: 'admin', password: 'pw' },
}

interface Call {
  url: URL
  headers: Record<string, string>
}

function fake(
  route: (url: URL) => Response | undefined,
  opts: { registry?: Record<string, BackendDef>; namespaces?: string[] } = {},
) {
  const calls: Call[] = []
  const reg = opts.registry ?? REGISTRY
  const deps: ObserveDeps = {
    tool: (name) => (Object.hasOwn(reg, name) ? reg[name] : undefined),
    fetch: (url, init) => {
      const u = new URL(url)
      calls.push({ url: u, headers: { ...(init.headers as Record<string, string>) } })
      return Promise.resolve(route(u) ?? new Response('not found', { status: 404 }))
    },
    namespaces: () => Promise.resolve(new Set(opts.namespaces ?? ['shop', 'shop-dev'])),
    organisations: () => Promise.resolve(['beta', 'acme']),
    now: () => NOW,
  }
  return { deps, calls }
}

const prom = (resultType: string, result: unknown) => Response.json({ status: 'success', data: { resultType, result } })

async function run(name: string, args: Record<string, unknown>, caller: ObserveCaller | undefined, deps: ObserveDeps) {
  const out = await executeObserveTool(name, args, ID, caller, deps)
  assert(out !== null, `${name} should be handled`)
  return JSON.parse(out) as Record<string, unknown>
}

/* ───────────────────────── contract ───────────────────────── */

Deno.test('schema: every def is complete, unique, and clear of reserved and existing names', () => {
  const names = OBSERVE_TOOL_DEFS.map((d) => d.function.name)
  assertEquals(new Set(names).size, names.length)
  assertEquals(OBSERVE_TOOL_NAMES, names)
  // TOOL_DEFS includes this module's defs (tools.ts spreads them): clash-check against the rest.
  const taken = new Set([...TOOL_DEFS, ...AGENTIC_TOOL_DEFS].map((d) => d.function.name).filter((n) => !names.includes(n)))
  assertEquals(TOOL_DEFS.filter((d) => names.includes(d.function.name)).length, names.length, 'every observe tool is in the shared catalogue exactly once')
  const agentIds = new Set(AGENTS.map((a) => a.id as string))
  for (const d of OBSERVE_TOOL_DEFS) {
    const { name, description, parameters } = d.function
    assertEquals(d.type, 'function')
    assert(/^[a-z][a-z0-9_]{0,63}$/.test(name), name)
    assertFalse(name.startsWith('mcp__'), name)
    assertFalse(taken.has(name), `${name} collides with an existing tool`)
    assert(description.length > 60, `${name} needs a description that says what and when`)
    assertEquals(parameters.type, 'object')
    const props = (parameters.properties ?? {}) as Record<string, unknown>
    for (const r of (parameters.required as string[] | undefined) ?? []) assert(r in props, `${name}.${r} is required but undeclared`)
    assert(OBSERVE_TOOL_TITLES[name], `${name} has no title`)
    assert(OBSERVE_TOOL_AGENTS[name]?.length, `${name} has no agents`)
    for (const a of OBSERVE_TOOL_AGENTS[name]) assert(agentIds.has(a), `${name}: unknown agent ${a}`)
  }
  // FinOps finally has cost tools.
  assert(OBSERVE_TOOL_AGENTS.cost_allocation.includes('finops'))
  assert(OBSERVE_TOOL_AGENTS.cost_efficiency.includes('finops'))
})

Deno.test('a name it does not own falls through as null', async () => {
  const { deps, calls } = fake(() => undefined)
  assertEquals(await executeObserveTool('k8s_list', {}, ID, TENANT, deps), null)
  assertEquals(calls.length, 0)
})

/* ───────────────────────── metrics ───────────────────────── */

Deno.test('metrics: a tenant\'s unscoped query is refused with the namespaces they may name, before any backend call', async () => {
  const { deps, calls } = fake(() => prom('vector', []))
  const r = await run('metrics_query', { query: 'sum(up)' }, TENANT, deps)
  assertEquals(r.denied, true)
  assertStringIncludes(String(r.error), 'namespace')
  assertEquals(r.visibleNamespaces, ['shop', 'shop-dev'])
  assertEquals(calls.length, 0)
})

Deno.test('metrics: a tenant naming someone else\'s namespace is refused', async () => {
  const { deps, calls } = fake(() => prom('vector', []))
  const r = await run('metrics_query', { query: 'up{namespace="globex"}' }, TENANT, deps)
  assertEquals(r.denied, true)
  assertStringIncludes(String(r.error), 'globex')
  assertEquals(calls.length, 0)
})

Deno.test('metrics: a scoped tenant query runs in the organisation\'s tenant and is summarised', async () => {
  const series = Array.from({ length: 40 }, (_, i) => ({ metric: { pod: `p${i}`, namespace: 'shop' }, value: [NOW / 1000, String(i)] }))
  const { deps, calls } = fake((u) => (u.pathname.endsWith('/api/v1/query') ? prom('vector', series) : undefined))
  const r = await run('metrics_query', { query: 'up{namespace="shop"}', limit: 5 }, TENANT, deps)
  assertEquals(calls.length, 1)
  assertEquals(calls[0].headers['X-Scope-OrgID'], 'acme')
  assertEquals(calls[0].url.searchParams.get('query'), 'up{namespace="shop"}')
  assertEquals(r.seriesTotal, 40)
  assertEquals(r.truncated, true)
  const rows = r.series as Array<{ value: number }>
  assertEquals(rows.length, 5)
  assertEquals(rows[0].value, 39) // highest first
})

Deno.test('metrics: platform staff may query unscoped, across the federated tenant list', async () => {
  const { deps, calls } = fake(() => prom('vector', [{ metric: {}, value: [0, '3'] }]))
  const r = await run('metrics_query', { query: 'sum(up)' }, STAFF, deps)
  assertEquals(r.seriesTotal, 1)
  assertEquals(calls[0].headers['X-Scope-OrgID'], 'adhar|anonymous|acme|beta')
})

Deno.test('metrics: without a caller, a token without staff groups is a tenant with no organisation — Mimir refuses', async () => {
  const { deps, calls } = fake(() => prom('vector', []))
  const r = await run('metrics_query', { query: 'up{namespace="shop"}' }, undefined, deps)
  assertEquals(r.denied, true)
  assertEquals(calls.length, 0)
})

Deno.test('metrics: plain Prometheus (no tenants) still holds a tenant to their namespaces', async () => {
  const registry = { ...REGISTRY, prometheus: { baseUrl: 'http://prom.test', authMode: 'service' as const } }
  const { deps, calls } = fake(() => prom('vector', []), { registry })
  const r = await run('metrics_query', { query: 'up{namespace="shop"}' }, { staff: false, orgSlug: null }, deps)
  assertEquals(r.seriesTotal, 0)
  assertEquals(calls[0].headers['X-Scope-OrgID'], undefined)
  const denied = await run('metrics_query', { query: 'up' }, { staff: false, orgSlug: null }, deps)
  assertEquals(denied.denied, true)
})

Deno.test('metrics_range: the step is raised to cap points, the range to 30 days, and series are summarised', async () => {
  const matrix = Array.from({ length: 30 }, (_, i) => ({
    metric: { pod: `p${i}`, namespace: 'shop' },
    values: Array.from({ length: 50 }, (_, j) => [NOW / 1000 - (50 - j) * 60, String(i + j)]),
  }))
  const { deps, calls } = fake(() => prom('matrix', matrix))
  const r = await run('metrics_range', { query: 'rate(x_total{namespace="shop"}[5m])', since: '90d', step: '1s' }, TENANT, deps)
  const q = calls[0].url.searchParams
  const start = Number(q.get('start'))
  const end = Number(q.get('end'))
  assertEquals(end - start, 30 * 86400)
  assert((end - start) / Number(q.get('step')) <= 200)
  assert(r.rangeNote && r.stepNote)
  assertEquals(r.seriesTotal, 30)
  const s = (r.series as Array<Record<string, unknown>>)
  assertEquals(s.length, 15)
  assertEquals(s[0].max, 78) // highest peak first: series 29, last point 29+49
  assertEquals(s[0].points, 50)
  assert((s[0].sample as unknown[]).length <= 12)
})

Deno.test('metrics: a backend that answers 403 is a denial, not an empty result', async () => {
  const { deps } = fake(() => new Response(JSON.stringify({ error: 'tenant not allowed' }), { status: 403 }))
  const r = await run('metrics_query', { query: 'up{namespace="shop"}' }, TENANT, deps)
  assertEquals(r.denied, true)
  assertStringIncludes(String(r.error), 'tenant not allowed')
})

Deno.test('metrics: a bad query surfaces the backend\'s reason', async () => {
  const { deps } = fake(() => new Response(JSON.stringify({ status: 'error', error: 'parse error at char 5' }), { status: 400 }))
  const r = await run('metrics_query', { query: 'up{namespace="shop"} +' }, STAFF, deps)
  assertStringIncludes(String(r.error), 'parse error')
  assertFalse(r.denied)
})

Deno.test('metrics: an unconfigured backend says it is not installed', async () => {
  const { deps, calls } = fake(() => undefined, { registry: { ...REGISTRY, prometheus: { baseUrl: '', authMode: 'none' } } })
  const r = await run('metrics_query', { query: 'up{namespace="shop"}' }, STAFF, deps)
  assertEquals(r.unavailable, true)
  assertStringIncludes(String(r.error), 'not installed')
  assertEquals(calls.length, 0)
})

Deno.test('metrics: an unreachable backend is reported, never thrown', async () => {
  const { deps } = fake(() => undefined)
  deps.fetch = () => Promise.reject(new TypeError('connection refused'))
  const r = await run('metrics_query', { query: 'up{namespace="shop"}' }, STAFF, deps)
  assertEquals(r.unreachable, true)
  assertStringIncludes(String(r.error), 'connection refused')
})

/* ───────────────────────── logs ───────────────────────── */

Deno.test('logs: a tenant must name a visible namespace in the stream selector', async () => {
  const { deps, calls } = fake(() => undefined)
  const r = await run('logs_query', { query: '{app="api"} |= "error"' }, TENANT, deps)
  assertEquals(r.denied, true)
  assertEquals(calls.length, 0)
})

Deno.test('logs: limit, range and line length are bounded; lines are merged newest first', async () => {
  const ts = (ms: number) => `${ms}000000`
  const streams = [
    { stream: { namespace: 'shop', pod: 'api-1' }, values: [[ts(NOW - 1000), 'x'.repeat(1000)], [ts(NOW - 3000), 'old']] },
    { stream: { namespace: 'shop', pod: 'api-2' }, values: [[ts(NOW - 2000), 'middle']] },
  ]
  const { deps, calls } = fake(() => Response.json({ status: 'success', data: { resultType: 'streams', result: streams } }))
  const r = await run('logs_query', { query: '{namespace="shop"}', limit: 5000, since: '30d' }, TENANT, deps)
  const q = calls[0].url.searchParams
  assertEquals(calls[0].headers['X-Scope-OrgID'], 'acme')
  assertEquals(q.get('limit'), '200')
  assertEquals(BigInt(q.get('end')!) - BigInt(q.get('start')!), BigInt(7 * 86_400_000) * 1_000_000n)
  assert(r.rangeNote)
  assertEquals(r.commonLabels, { namespace: 'shop' })
  const lines = r.lines as Array<{ line: string; labels: string }>
  assertEquals(lines.map((l) => l.labels), ['pod=api-1', 'pod=api-2', 'pod=api-1'])
  assert(lines[0].line.length < 500)
  assertStringIncludes(lines[0].line, 'more chars')
  assertEquals(lines[2].line, 'old')
})

/* ───────────────────────── traces ───────────────────────── */

Deno.test('traces: refused to non-staff (cannot be narrowed to a team) without calling Tempo', async () => {
  const { deps, calls } = fake(() => undefined)
  const search = await run('traces_search', { service: 'api' }, TENANT, deps)
  const one = await run('trace_get', { traceId: 'abc123' }, TENANT, deps)
  assertEquals(search.denied, true)
  assertEquals(one.denied, true)
  assertEquals(calls.length, 0)
})

Deno.test('traces: staff search builds TraceQL from filters', async () => {
  const { deps, calls } = fake(() =>
    Response.json({ traces: [{ traceID: 'aa11', rootServiceName: 'api', rootTraceName: 'GET /x', startTimeUnixNano: `${NOW}000000`, durationMs: 812 }] })
  )
  const r = await run('traces_search', { service: 'api', minDurationMs: 500, errorsOnly: true, limit: 999 }, STAFF, deps)
  assertEquals(calls[0].url.searchParams.get('q'), '{ resource.service.name = "api" && duration > 500ms && status = error }')
  assertEquals(calls[0].url.searchParams.get('limit'), '50')
  assertEquals(r.count, 1)
  assertEquals((r.traces as Array<{ traceId: string }>)[0].traceId, 'aa11')
})

Deno.test('trace_get: a trace becomes a span tree with errors and the slowest spans', async () => {
  const t0 = BigInt(NOW) * 1_000_000n
  const span = (id: string, parent: string | undefined, name: string, startMs: number, durMs: number, err = false) => ({
    spanId: id,
    ...(parent ? { parentSpanId: parent } : {}),
    name,
    startTimeUnixNano: String(t0 + BigInt(startMs) * 1_000_000n),
    endTimeUnixNano: String(t0 + BigInt(startMs + durMs) * 1_000_000n),
    ...(err ? { status: { code: 'STATUS_CODE_ERROR', message: 'db timeout' } } : {}),
  })
  const body = {
    batches: [
      { resource: { attributes: [{ key: 'service.name', value: { stringValue: 'api' } }] }, scopeSpans: [{ spans: [span('r', undefined, 'GET /checkout', 0, 900), span('c', 'r', 'charge', 10, 850, true)] }] },
      { resource: { attributes: [{ key: 'service.name', value: { stringValue: 'db' } }] }, scopeSpans: [{ spans: [span('q', 'c', 'SELECT', 20, 800)] }] },
    ],
  }
  const { deps, calls } = fake((u) => (u.pathname === '/api/traces/abc123' ? Response.json(body) : undefined))
  const r = await run('trace_get', { traceId: 'ABC123' }, STAFF, deps)
  assertEquals(calls[0].url.pathname, '/api/traces/abc123')
  assertEquals(r.spanCount, 3)
  assertEquals(r.errorCount, 1)
  assertEquals(r.services, ['api', 'db'])
  const tree = r.tree as Array<{ depth: number; name: string; service: string }>
  assertEquals(tree.map((s) => [s.depth, s.name]), [[0, 'GET /checkout'], [1, 'charge'], [2, 'SELECT']])
  assertEquals((r.errors as Array<{ statusMessage: string }>)[0].statusMessage, 'db timeout')
  assertEquals((r.slowest as Array<{ name: string }>)[0].name, 'GET /checkout')
})

Deno.test('trace_get: a malformed id is refused before any call', async () => {
  const { deps, calls } = fake(() => undefined)
  const r = await run('trace_get', { traceId: '../../admin' }, STAFF, deps)
  assert(r.error)
  assertEquals(calls.length, 0)
})

/* ───────────────────────── alerts & silences ───────────────────────── */

const ALERTS = [
  { labels: { alertname: 'KubePodCrashLooping', severity: 'warning', namespace: 'shop', pod: 'api-1' }, state: 'firing', activeAt: '2026-12-06T11:00:00Z', annotations: { summary: 'crashloop' } },
  { labels: { alertname: 'HighErrorRate', severity: 'critical', namespace: 'shop' }, state: 'pending', activeAt: '2026-12-06T11:30:00Z' },
  { labels: { alertname: 'DiskFull', severity: 'critical', namespace: 'globex' }, state: 'firing', activeAt: '2026-12-06T10:00:00Z' },
  { labels: { alertname: 'Watchdog', severity: 'none' }, state: 'firing' },
]

Deno.test('alerts: a tenant sees only alerts in namespaces they can see; Watchdog is dropped', async () => {
  const { deps, calls } = fake((u) => (u.pathname.endsWith('/api/v1/alerts') ? Response.json({ status: 'success', data: { alerts: ALERTS } }) : undefined))
  const r = await run('alerts_list', {}, TENANT, deps)
  assertEquals(calls[0].headers['X-Scope-OrgID'], 'acme')
  assertEquals(r.total, 2)
  const names = (r.alerts as Array<{ alertname: string }>).map((a) => a.alertname)
  assertEquals(names, ['HighErrorRate', 'KubePodCrashLooping']) // critical first
  assertFalse(JSON.stringify(r).includes('globex'))
})

Deno.test('alerts: staff see everything, filtered by severity and state', async () => {
  const { deps } = fake(() => Response.json({ status: 'success', data: { alerts: ALERTS } }))
  const r = await run('alerts_list', { severity: 'critical', state: 'firing' }, STAFF, deps)
  assertEquals((r.alerts as Array<{ alertname: string }>).map((a) => a.alertname), ['DiskFull'])
})

Deno.test('silences: refused to non-staff without touching Grafana', async () => {
  const { deps, calls } = fake(() => undefined)
  const r = await run('silences_list', {}, TENANT, deps)
  assertEquals(r.denied, true)
  assertEquals(calls.length, 0)
})

Deno.test('silences: staff read them through Grafana\'s alertmanager datasource', async () => {
  const silences = [
    { id: 's1', status: { state: 'active' }, matchers: [{ name: 'namespace', value: 'shop', isRegex: false, isEqual: true }], endsAt: '2026-12-07T00:00:00Z', createdBy: 'ops', comment: 'maintenance' },
    { id: 's2', status: { state: 'expired' }, matchers: [{ name: 'alertname', value: 'Disk.*', isRegex: true, isEqual: true }], endsAt: '2026-12-01T00:00:00Z' },
  ]
  const { deps, calls } = fake((u) => {
    if (u.pathname === '/api/datasources') return Response.json([{ type: 'prometheus', uid: 'p' }, { type: 'alertmanager', uid: 'am' }])
    if (u.pathname === '/api/alertmanager/am/api/v2/silences') return Response.json(silences)
    return undefined
  })
  const r = await run('silences_list', {}, STAFF, deps)
  assertEquals(calls.at(-1)?.headers.authorization, `Basic ${btoa('admin:pw')}`)
  assertEquals(r.total, 1)
  assertEquals((r.silences as Array<{ matchers: string[] }>)[0].matchers, ['namespace="shop"'])
  const all = await run('silences_list', { state: 'all', matcher: 'disk' }, STAFF, deps)
  assertEquals((all.silences as Array<{ matchers: string[] }>)[0].matchers, ['alertname=~"Disk.*"'])
})

/* ───────────────────────── cost ───────────────────────── */

const ALLOC = {
  code: 200,
  data: [{
    shop: { totalCost: 40, cpuCost: 30, ramCost: 10, cpuEfficiency: 0.2, ramEfficiency: 0.5, cpuCoreRequestAverage: 2, cpuCoreUsageAverage: 0.4, ramByteRequestAverage: 2 ** 31, ramByteUsageAverage: 2 ** 30 },
    'shop-dev': { totalCost: 5, cpuCost: 3, ramCost: 2, cpuEfficiency: 0.9, ramEfficiency: 0.9, cpuCoreRequestAverage: 1, ramByteRequestAverage: 2 ** 30 },
    globex: { totalCost: 900, cpuCost: 800, ramCost: 100 },
    __idle__: { totalCost: 300 },
  }],
}

Deno.test('cost: a tenant is held to namespace aggregation over their own namespaces', async () => {
  const { deps, calls } = fake((u) => (u.pathname === '/allocation/compute' ? Response.json(ALLOC) : undefined))
  const denied = await run('cost_allocation', { aggregate: 'controller' }, TENANT, deps)
  assertEquals(denied.denied, true)
  assertEquals(calls.length, 0)

  const r = await run('cost_allocation', { window: '30d' }, TENANT, deps)
  assertEquals(calls[0].url.searchParams.get('aggregate'), 'namespace')
  assertEquals(calls[0].url.searchParams.get('window'), '30d')
  assertEquals(calls[0].url.searchParams.get('includeIdle'), null)
  assertEquals((r.rows as Array<{ name: string }>).map((x) => x.name), ['shop', 'shop-dev'])
  assertEquals(r.total, 45)
  assertFalse(JSON.stringify(r).includes('globex'))
  assertFalse(JSON.stringify(r).includes('__idle__'))
})

Deno.test('cost: staff can break a namespace down by workload', async () => {
  const body = { code: 200, data: [{ 'shop/api': { totalCost: 7 }, 'shop/worker': { totalCost: 9 }, 'globex/x': { totalCost: 99 } }] }
  const { deps, calls } = fake(() => Response.json(body))
  const r = await run('cost_allocation', { aggregate: 'controller', namespace: 'shop' }, STAFF, deps)
  assertEquals(calls[0].url.searchParams.get('aggregate'), 'namespace,controller')
  assertEquals((r.rows as Array<{ name: string }>).map((x) => x.name), ['shop/worker', 'shop/api'])
})

Deno.test('cost_efficiency: waste is the unused share of requested cost, worst first; idle only for staff', async () => {
  const { deps } = fake(() => Response.json(ALLOC))
  const tenant = await run('cost_efficiency', {}, TENANT, deps)
  const rows = tenant.rows as Array<{ name: string; estimatedWaste: number }>
  assertEquals(rows[0].name, 'shop')
  assertEquals(rows[0].estimatedWaste, 29) // 30*(1-0.2) + 10*(1-0.5)
  assertEquals(tenant.clusterIdleCost, undefined)
  const staff = await run('cost_efficiency', {}, STAFF, deps)
  assertEquals(staff.clusterIdleCost, 300)
})

Deno.test('cost: OpenCost not configured → unavailable; bad window refused', async () => {
  const { deps, calls } = fake(() => undefined, { registry: { ...REGISTRY, opencost: { baseUrl: '', authMode: 'none' } } })
  const r = await run('cost_allocation', {}, TENANT, deps)
  assertEquals(r.unavailable, true)
  const bad = await run('cost_efficiency', { window: '10y' }, STAFF, deps)
  assert(bad.error)
  assertEquals(calls.length, 0)
})

/* ───────────────────────── golden signals ───────────────────────── */

Deno.test('golden signals: a namespace the caller cannot see is refused before any query', async () => {
  const { deps, calls } = fake(() => prom('vector', []))
  const r = await run('workload_golden_signals', { namespace: 'globex', workload: 'api' }, TENANT, deps)
  assertEquals(r.denied, true)
  assertEquals(calls.length, 0)
})

Deno.test('golden signals: preset queries are pinned to the namespace and tenant; Hubble traffic is used when present', async () => {
  const { deps, calls } = fake((u) => {
    const q = u.searchParams.get('query') ?? ''
    const v = (x: number) => prom('vector', [{ metric: {}, value: [NOW / 1000, String(x)] }])
    if (q.includes('hubble_http_request_duration_seconds_bucket')) return v(q.includes('0.99') ? 950 : 40)
    if (q.includes('hubble_http_requests_total')) return v(q.includes('5..') ? 3.5 : 120)
    if (q.includes('kube_pod_status_phase')) return v(3)
    if (q.includes('kube_pod_status_ready')) return v(2)
    if (q.includes('restarts')) return v(4)
    if (q.includes('istio') || q.includes('http_requests_total')) return prom('vector', [])
    return v(1)
  })
  const r = await run('workload_golden_signals', { namespace: 'shop', workload: 'api' }, TENANT, deps)
  for (const c of calls) {
    assertEquals(c.headers['X-Scope-OrgID'], 'acme')
    assertStringIncludes(c.url.searchParams.get('query') ?? '', '"shop"')
  }
  assertFalse(calls.some((c) => (c.url.searchParams.get('query') ?? '').includes('istio')))
  const traffic = r.traffic as Record<string, unknown>
  assertEquals(traffic.source, 'hubble')
  assertEquals(traffic.requestsPerSec, 120)
  assertEquals(traffic.errorPct, 3.5)
  assertEquals(traffic.p99Ms, 950)
  const findings = (r.findings as string[]).join(' | ')
  assertStringIncludes(findings, 'not ready')
  assertStringIncludes(findings, 'restart')
  assertStringIncludes(findings, '5xx')
})

Deno.test('golden signals: names that are not Kubernetes names are refused (no PromQL injection)', async () => {
  const { deps, calls } = fake(() => undefined)
  const r = await run('workload_golden_signals', { namespace: 'shop', workload: 'api"} or up{x="' }, STAFF, deps)
  assert(r.error)
  assertEquals(calls.length, 0)
})

/* ───────────────────────── shaping ───────────────────────── */

Deno.test('shape: relative, absolute and unix times parse; nonsense does not', () => {
  assertEquals(parseTime('1h', NOW), NOW - 3_600_000)
  assertEquals(parseTime('now-15m', NOW), NOW - 900_000)
  assertEquals(parseTime('2026-12-06T00:00:00Z', NOW), Date.parse('2026-12-06T00:00:00Z'))
  assertEquals(parseTime(1_765_000_000, NOW), 1_765_000_000_000)
  assertEquals(parseTime('yesterday-ish', NOW), null)
})

Deno.test('shape: a series summary keeps stats and at most 12 samples ending on the last point', () => {
  const s = summariseSeries({ metric: { a: 'b' }, values: Array.from({ length: 100 }, (_, i) => [i, String(i)] as [number, string]) })
  assertEquals([s.min, s.max, s.avg, s.first, s.last], [0, 99, 49.5, 0, 99])
  assertEquals(s.sample?.length, 12)
  assertEquals(s.sample?.at(-1)?.[1], 99)
})

Deno.test('shape: fit halves an oversized list and says so', () => {
  const out = fit({ rows: Array.from({ length: 1000 }, (_, i) => ({ i, pad: 'x'.repeat(50) })) }, 'rows', 4000)
  assert(out.length <= 4000)
  const j = JSON.parse(out)
  assertEquals(j.truncated, true)
  assertStringIncludes(j.sizeNote, 'of 1000 rows')
})

Deno.test('shape: an empty trace body is not a tree', () => {
  assertEquals(summariseTrace({ batches: [] }), null)
})
