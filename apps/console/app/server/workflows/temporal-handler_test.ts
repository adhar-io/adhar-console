import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@1'
import type { AccessCheck } from '@adhar/auth/server'
import type { K8sIdentity } from '../k8s/gateway.ts'
import { handleWorkflows, type WorkflowsDeps } from './handler.ts'
import { resetTemporalCapabilitiesCache, type TemporalDeps } from './temporal-handler.ts'
import { HistoryHub } from './temporal-history.ts'
import { TemporalError, type TemporalReader } from './temporal.ts'

/**
 * `/api/workflows/temporal/*` end to end through `handleWorkflows` (design 0029
 * §8.9): the order of checks, the derived Temporal namespace, the CLI bearer and
 * the refusals, against a fake reader that records who asked for what.
 */

const ana: K8sIdentity = { token: 'kc-ana', user: { id: 'u-ana', name: 'Ana', email: 'a@x.io', username: 'ana' } }
const cli: K8sIdentity = { token: 'cli-jwt', user: { id: 'u-cli', name: 'Cli', email: '', username: 'cli' } }

interface Call {
  fn: string
  user: string
  tns?: string
  args: unknown[]
}

interface W {
  session?: K8sIdentity | null
  allow: Set<string>
  labelled: Set<string> | null
  reader: boolean
  calls: Call[]
  checks: AccessCheck[]
  fail?: TemporalError
  declared?: Set<string>
}

const key = (c: AccessCheck) => `${c.verb} ${c.resource}@${c.namespace ?? ''}`

function fakeReader(w: W): TemporalReader {
  const rec = (fn: string) => (id: K8sIdentity, tns?: unknown, ...args: unknown[]) => {
    w.calls.push({ fn, user: id.user.id, tns: tns as string | undefined, args })
    if (w.fail) return Promise.reject(w.fail)
    if (fn === 'systemInfo') return Promise.resolve({ serverVersion: '1.32.2' })
    if (fn === 'describeWorkflow') return Promise.resolve({ workflowExecutionInfo: { execution: { runId: 'r-latest' } } })
    if (fn === 'history') return Promise.resolve({ history: { events: [{ eventId: '1' }] } })
    return Promise.resolve({ fn })
  }
  return {
    systemInfo: (id) => rec('systemInfo')(id),
    listWorkflows: rec('listWorkflows'),
    countWorkflows: rec('countWorkflows'),
    describeWorkflow: rec('describeWorkflow'),
    history: rec('history'),
    queryWorkflow: rec('queryWorkflow'),
    describeTaskQueue: rec('describeTaskQueue'),
    listSchedules: rec('listSchedules'),
    describeSchedule: rec('describeSchedule'),
  } as TemporalReader
}

function deps(w: W): TemporalDeps {
  const reader = fakeReader(w)
  return {
    identity: () => Promise.resolve(w.session === undefined ? ana : w.session),
    verifyBearer: (token) => Promise.resolve(token === 'good-cli' ? { ok: true, id: cli } : { ok: false, detail: 'refused' }),
    authorize: (_req, c) => {
      w.checks.push(c)
      return Promise.resolve({ allowed: w.allow.has('*') || w.allow.has(key(c)), degraded: false })
    },
    checkMany: (_id, cs) => Promise.resolve(cs.map((c) => w.allow.has('*') || w.allow.has(key(c)))),
    temporalNamespaces: () => Promise.resolve(w.labelled),
    durableServed: () => Promise.resolve(true),
    reader: () => (w.reader ? reader : null),
    declaredQueries: () => Promise.resolve(w.declared ?? new Set()),
    lint: () => Promise.resolve(null),
    prom: () => Promise.resolve([{ value: [0, '5'] }]),
    hub: new HistoryHub(() => {
      throw new Error('not used')
    }),
    log: () => {},
    now: () => 0,
  }
}

function world(over: Partial<W> = {}): W {
  return { allow: new Set(['*']), labelled: new Set(['shop-dev', 'shop-prod']), reader: true, calls: [], checks: [], ...over }
}

const argoDeps = {} as WorkflowsDeps
async function call(w: W, method: string, path: string, init: { headers?: Record<string, string>; body?: unknown } = {}) {
  const req = new Request(`http://console/api/workflows${path}`, { method, headers: init.headers, ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}) })
  const res = await handleWorkflows(req, path.split("?")[0], argoDeps, deps(w))
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

Deno.test('signed out with no bearer: 401 and Temporal is never called', async () => {
  const w = world({ session: null })
  const r = await call(w, 'GET', '/temporal/shop-dev/canvas/runs')
  assertEquals(r.status, 401)
  assertEquals(w.calls.length, 0)
})

Deno.test('a CLI bearer is accepted for Temporal reads; a bad one is 401', async () => {
  const w = world({ session: null })
  const ok = await call(w, 'GET', '/temporal/shop-dev/code/runs', { headers: { authorization: 'Bearer good-cli' } })
  assertEquals(ok.status, 200)
  assertEquals(w.calls[0].user, 'u-cli')
  const bad = await call(world({ session: null }), 'GET', '/temporal/shop-dev/code/runs', { headers: { authorization: 'Bearer forged' } })
  assertEquals(bad.status, 401)
})

Deno.test('the SSAR is asked first, as the user; a refusal stops before Temporal', async () => {
  const w = world({ allow: new Set() })
  const r = await call(w, 'GET', '/temporal/shop-dev/canvas/runs')
  assertEquals(r.status, 403)
  assertEquals(w.checks.map(key), ['list durableruns@shop-dev'])
  assertEquals(w.calls.length, 0)
})

Deno.test('a namespace without Temporal is a 404 after the SSAR', async () => {
  const w = world()
  const r = await call(w, 'GET', '/temporal/billing-dev/canvas/runs')
  assertEquals(r.status, 404)
  assertEquals(w.checks.length, 1)
  assertEquals(w.calls.length, 0)
})

Deno.test('canvas runs are read from <ns>.adhar, code runs from <ns>, with a server-built query', async () => {
  const w = world()
  await call(w, 'GET', `/temporal/shop-dev/canvas/runs?status=Running&query=${encodeURIComponent("WorkflowId='x' OR 1=1")}`)
  await call(w, 'GET', '/temporal/shop-dev/code/runs?type=OrderWorkflow')
  assertEquals(w.calls.map((c) => [c.fn, c.tns]), [['listWorkflows', 'shop-dev.adhar'], ['listWorkflows', 'shop-dev']])
  assertEquals((w.calls[0].args[0] as { query: string }).query, "ExecutionStatus = 'Running'")
  assertEquals((w.calls[1].args[0] as { query: string }).query, "WorkflowType = 'OrderWorkflow'")
  const bad = await call(world(), 'GET', `/temporal/shop-dev/canvas/runs?status=${encodeURIComponent("Running' OR 'a'='a")}`)
  assertEquals(bad.status, 400)
})

Deno.test('queries: canvas runs answer adhar.state only; code runs what their worker declares', async () => {
  const w = world({ declared: new Set(['progress']) })
  const run = '/temporal/shop-dev/canvas/runs/o1/0b9b5c5e-2f9f-4c1e-9d1a-3c1f2a1b0c9d'
  assertEquals((await call(w, 'GET', `${run}/query/adhar.state`)).status, 200)
  assertEquals((await call(w, 'GET', `${run}/query/__stack_trace`)).status, 404)
  const code = '/temporal/shop-dev/code/runs/o1/0b9b5c5e-2f9f-4c1e-9d1a-3c1f2a1b0c9d'
  assertEquals((await call(w, 'GET', `${code}/query/progress`)).status, 200)
  assertEquals((await call(w, 'GET', `${code}/query/adhar.state`)).status, 404)
  assertEquals(w.calls.filter((c) => c.fn === 'queryWorkflow').map((c) => c.tns), ['shop-dev.adhar', 'shop-dev'])
})

Deno.test('history resolves the latest run as the user, then returns its events', async () => {
  const w = world()
  const r = await call(w, 'GET', '/temporal/shop-dev/canvas/runs/order%2F42/-/history')
  assertEquals(r.status, 200)
  assertEquals(r.body.runId, 'r-latest')
  assertEquals(r.body.events, [{ eventId: '1' }])
  assertEquals(w.calls.map((c) => [c.fn, c.user, c.tns, c.args[0]]), [
    ['describeWorkflow', 'u-ana', 'shop-dev.adhar', 'order/42'],
    ['history', 'u-ana', 'shop-dev.adhar', 'order/42'],
  ])
})

Deno.test('a Temporal PermissionDenied is 403 in the console’s words', async () => {
  const w = world({ fail: new TemporalError(403, 'temporal_forbidden', "Your account has no access to this project's Temporal namespace.") })
  const r = await call(w, 'GET', '/temporal/shop-prod/code/runs')
  assertEquals(r.status, 403)
  assertEquals(r.body.error, 'temporal_forbidden')
  assertStringIncludes(r.body.detail, 'no access')
  assertEquals(w.calls.length, 1, 'not retried')
})

Deno.test('capabilities list only the labelled namespaces the caller may list runs in', async () => {
  resetTemporalCapabilitiesCache()
  const w = world({ allow: new Set(['list durableruns@shop-dev']) })
  const r = await call(w, 'GET', '/temporal/capabilities')
  assertEquals(r.status, 200)
  assertEquals(r.body.installed, true)
  assertEquals(r.body.reachable, true)
  assertEquals(r.body.identity, 'user')
  assertEquals(r.body.version, '1.32.2')
  assertEquals(r.body.namespaces, ['shop-dev'])
  resetTemporalCapabilitiesCache()
  const none = await call(world({ reader: false }), 'GET', '/temporal/capabilities')
  assertEquals(none.body.installed, false)
  resetTemporalCapabilitiesCache()
})

Deno.test('the engine page is workflowsAdmin only; lint asks create durableworkflows in the body namespace', async () => {
  const w = world({ allow: new Set() })
  assertEquals((await call(w, 'GET', '/temporal/engine')).status, 403)
  const l = world({ allow: new Set(['create durableworkflows@shop-dev']) })
  const r = await call(l, 'POST', '/temporal/lint', { body: { namespace: 'shop-dev', manifest: { kind: 'DurableWorkflow' } } })
  assertEquals(r.status, 503)
  assertEquals(r.body.error, 'lint_unavailable')
  assertEquals(l.checks.map(key), ['create durableworkflows@shop-dev'])
  assert(l.calls.length === 0)
})
