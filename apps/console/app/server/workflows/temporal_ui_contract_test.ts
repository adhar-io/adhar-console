import { assert, assertEquals } from 'jsr:@std/assert@1'
import * as req from '../../../../../modules/platform/src/workflows/data/requests.ts'
import * as ui from '../../../../../modules/platform/src/workflows/data/temporal.ts'
import * as worker from '../../../../../modules/develop/src/data/worker-detail-api.ts'
import { buildCodeRun, buildRunAction } from '../../../../../modules/develop/src/data/worker-detail-model.ts'
import { matchTemporalRoute, type TemporalRoute } from './temporal-authz.ts'
import { parseRunFilters } from './temporal.ts'

/**
 * Design 0029 §8.9 / T2-C5: the browser's Temporal data layer
 * (modules/platform/src/workflows/data/temporal.ts) and this BFF are one
 * contract. Every request the UI sends to Temporal is a GET of a route the BFF
 * serves, with a query its parser accepts; every route the BFF serves is
 * called by the UI or names the work that will. And every ACTION is a
 * Kubernetes request object through the gateway — never a BFF call.
 */

type Sent = { method: string; path: string; query: URLSearchParams; body: unknown }

async function capture(fn: () => Promise<unknown> | unknown, reply: unknown = {}): Promise<Sent[]> {
  const sent: Sent[] = []
  const real = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input), 'http://console.local')
    sent.push({ method: (init?.method ?? 'GET').toUpperCase(), path: u.pathname, query: u.searchParams, body: init?.body ? JSON.parse(String(init.body)) : undefined })
    return Promise.resolve(Response.json(reply))
  }) as typeof fetch
  try {
    await fn()
  } catch { /* a reply shape the reader rejects is irrelevant here: what was SENT is the contract */ }
  finally {
    globalThis.fetch = real
  }
  return sent
}

const REF = { namespace: 'shop-dev', scope: 'canvas' as const, workflowId: 'deploy/42:retry', runId: '0193ab12-aaaa-bbbb-cccc-1234567890ab' }

const CALLS: Array<[string, () => Promise<unknown>, TemporalRoute['op']]> = [
  ['capabilities', () => ui.getTemporalCapabilities(), 't.capabilities'],
  ['list runs', () => ui.listTemporalRuns('shop-dev', 'canvas', { status: 'Running', awaiting: true, definition: 'deploy', submitter: 'alice', since: '2026-12-01T00:00:00Z' }), 't.runs.list'],
  ['list code runs', () => ui.listTemporalRuns('shop-dev', 'code', { type: 'OrderSaga' }), 't.runs.list'],
  ['count runs', () => ui.countTemporalRuns('shop-dev', 'code', { status: 'Failed' }), 't.runs.count'],
  ['describe run', () => ui.describeTemporalRun(REF), 't.run.get'],
  ['describe latest run', () => ui.describeTemporalRun({ ...REF, runId: undefined }), 't.run.get'],
  ['history', () => ui.getTemporalHistory(REF), 't.run.history'],
  ['query', () => ui.queryTemporalRun(REF, 'adhar.state'), 't.run.query'],
  ['task queue', () => ui.describeTaskQueue('shop-dev', 'code', 'orders', 'activity'), 't.taskqueue.get'],
  ['schedules', () => ui.listTemporalSchedules('shop-dev'), 't.schedules.list'],
  // Develop → Durable workers: a worker's page (modules/develop/src/data/worker-detail-api.ts).
  ['worker task queue', () => worker.getTaskQueue('shop-dev', 'orders', 'workflow'), 't.taskqueue.get'],
  ['worker runs', () => worker.listWorkerRuns('shop-dev', { taskQueue: 'orders', status: 'Failed', since: '7d' }), 't.runs.list'],
  ['worker failures', () => worker.listFailedRuns('shop-dev', { taskQueue: 'orders', since: '7d' }), 't.failures'],
  ['worker metrics', () => worker.getWorkerMetrics('shop-dev', 'orders'), 't.worker.metrics'],
  ['worker run', () => worker.describeRun('shop-dev', REF.workflowId, REF.runId), 't.run.get'],
  ['worker run history', () => worker.getRunHistory('shop-dev', REF.workflowId, REF.runId), 't.run.history'],
  ['worker schedules', () => worker.listServerSchedules('shop-dev'), 't.schedules.list'],
]

/** Routes the T2 UI does not call yet, and what will. */
const NOT_CALLED: Partial<Record<TemporalRoute['op'], string>> = {
  't.schedule.get': 'T5-C1 schedule detail (the list carries what the table shows)',
  't.lint': 'the designer’s Temporal validation (design 0029 §8.5)',
  't.engine': 'the Engine page’s Temporal panel (design 0029 §8.2)',
}

for (const [what, fn, op] of CALLS) {
  Deno.test(`the UI's Temporal ${what} is a GET route the BFF serves (${op})`, async () => {
    const sent = await capture(fn)
    assertEquals(sent.length, 1, 'one BFF call')
    const s = sent[0]
    assertEquals(s.method, 'GET')
    assert(s.path.startsWith('/api/workflows/temporal'), s.path)
    const m = matchTemporalRoute(s.method, s.path.slice('/api/workflows/temporal'.length))
    assert('route' in m, `${s.method} ${s.path}: ${'error' in m ? m.detail : ''}`)
    assertEquals(m.route.op, op)
    if ('scope' in m.route && (op === 't.runs.list' || op === 't.runs.count' || op === 't.failures')) {
      const f = parseRunFilters(s.query, m.route.scope)
      assert(f.ok, `the BFF refuses the UI's query ${s.query}: ${JSON.stringify(f)}`)
    }
  })
}

Deno.test('the live history stream URL is the history route', () => {
  for (const url of [ui.historyStreamUrl({ ...REF, runId: REF.runId }), worker.historyStreamUrl('shop-dev', REF.workflowId, REF.runId)]) {
    const u = new URL(url, 'http://console.local')
    assertEquals(u.searchParams.get('follow'), '1')
    const m = matchTemporalRoute('GET', u.pathname.slice('/api/workflows/temporal'.length))
    assert('route' in m && m.route.op === 't.run.history', JSON.stringify(m))
  }
})

Deno.test('every Temporal BFF route is called by the UI, or names what will call it', async () => {
  const called = new Set<string>()
  for (const [, fn] of CALLS) {
    for (const s of await capture(fn)) {
      const m = matchTemporalRoute(s.method, s.path.slice('/api/workflows/temporal'.length))
      if ('route' in m) called.add(m.route.op)
    }
  }
  const src = await Deno.readTextFile(new URL('./temporal-authz.ts', import.meta.url))
  const union = src.match(/export type TemporalRoute =([\s\S]*?)\n\n/)?.[1] ?? ''
  const ops = [...union.matchAll(/op: '([a-z.]+)'/g)].map((m) => m[1])
  assert(ops.length >= 10, 'parsed the TemporalRoute union')
  for (const op of ops) assert(called.has(op) || op in NOT_CALLED, `the BFF serves ${op} and the UI never calls it`)
})

Deno.test('every action is a Kubernetes request object through the gateway, never a BFF or Temporal call', async () => {
  const actor = { status: { userInfo: { username: 'alice', groups: ['g'] } } }
  const reply = { ...actor, metadata: { name: 'x-1', namespace: 'shop-dev' }, status: { ...actor.status, phase: 'Accepted' } }
  const runs: Array<() => Promise<unknown>> = [
    () => req.actOnRun('shop-dev', { scope: 'code', workflowId: 'w' }, { action: 'terminate' }, 'incident'),
    () => req.actOnRun('shop-dev', { scope: 'code', workflowId: 'w' }, { action: 'signal', name: 'go' }, undefined),
    () => req.decideDurable('shop-dev', { scope: 'canvas', workflowId: 'w' }, 'gate', 'approve', 'ok'),
    () => req.startDurableRun('shop-dev', { kind: 'code', type: 'OrderSaga' }),
    // The worker page's actions (Develop): the same rule.
    () => worker.submitRequest((actor) => buildRunAction({ namespace: 'shop-dev', actor, run: { workflowId: 'w' }, act: { action: 'terminate' }, reason: 'incident' }), { followMs: 0 }),
    () => worker.submitRequest((actor) => buildRunAction({ namespace: 'shop-dev', actor, run: { workflowId: 'w' }, act: { action: 'reset', to: 'last-completed' }, reason: 'bad build' }), { followMs: 0 }),
    () => worker.submitRequest((actor) => buildCodeRun({ namespace: 'shop-dev', actor, type: 'OrderSaga', taskQueue: 'orders' }), { followMs: 0 }),
  ]
  for (const run of runs) {
    const sent = await capture(run, reply)
    assert(sent.length >= 2, 'a review, then the request')
    for (const s of sent) {
      assert(!s.path.startsWith('/api/workflows'), `an action went to the BFF: ${s.method} ${s.path}`)
      assert(s.path.startsWith('/api/k8s/'), `an action left the gateway: ${s.path}`)
    }
    assert(sent[0].path.endsWith('/selfsubjectreviews'), sent[0].path)
    assert(/\/apis\/workflows\.adhar\.io\/v1alpha1\/namespaces\/shop-dev\/durable(runs|approvals|runactions)$/.test(sent[1].path), sent[1].path)
    assertEquals(sent[1].method, 'POST')
  }
})
