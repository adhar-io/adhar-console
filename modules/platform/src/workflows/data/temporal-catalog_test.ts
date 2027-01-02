import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { readDurableWorkflow, readWorkerTypes, successRate, temporalNamespacesInScope, workerHref } from './temporal-catalog.ts'
import { APPROVALS_POLL_MS, AWAITING_QUERY, awaitingNodes } from '../views/approvals.tsx'
import { filterQuery } from './temporal.ts'
import type { TemporalRun } from './temporal.ts'

/** Design 0029 §8.8 (T2-C4): what the catalogue reads off DurableWorkflow and DurableWorker objects. */

const HASH = `sha256:${'d'.repeat(64)}`

Deno.test('a DurableWorkflow becomes a canvas entry pinned to its published spec hash', () => {
  const e = readDurableWorkflow({
    metadata: { name: 'deploy', annotations: { 'adhar.io/spec-hash': HASH, 'workflows.argoproj.io/title': 'Deploy' } },
    spec: { arguments: { parameters: [{ name: 'env', default: 'dev', enum: ['dev', 'prod'] }, { name: '' }] }, schedules: [{}, {}] },
  }, 'shop-dev')
  assertEquals(e, { key: 'temporal/canvas/shop-dev/deploy', engine: 'temporal', kind: 'canvas', namespace: 'shop-dev', name: 'deploy', title: 'Deploy', specHash: HASH, parameters: [{ name: 'env', value: 'dev', enum: ['dev', 'prod'] }], schedules: 2, scheduleDecls: [] })
  // a malformed hash is no hash: a run from it would be refused by the CRD
  assertEquals(readDurableWorkflow({ metadata: { name: 'x', annotations: { 'adhar.io/spec-hash': 'abc' } } }, 'n').specHash, undefined)
})

Deno.test('worker catalogues become code entries', () => {
  const e = readWorkerTypes([{ metadata: { name: 'orders' }, status: { catalog: { taskQueue: 'orders', workflowTypes: [{ name: 'OrderSaga' }, {}] } } }], 'shop-dev')
  assertEquals(e.map((x) => `${x.kind}:${x.name}:${x.taskQueue}:${x.worker}`), ['code:OrderSaga:orders:orders'])
})

Deno.test('success rate counts closed runs of the last seven days only', () => {
  const now = Date.parse('2026-12-10T00:00:00Z')
  const r = (status: TemporalRun['status'], closeTime?: string) => ({ namespace: 'n', scope: 'canvas', workflowId: 'w', runId: 'r', type: 't', status, ...(closeTime ? { closeTime } : {}) }) as TemporalRun
  assertEquals(successRate([r('Completed', '2026-12-09T00:00:00Z'), r('Failed', '2026-12-08T00:00:00Z'), r('Failed', '2026-11-01T00:00:00Z'), r('Running')], now), 0.5)
  assertEquals(successRate([r('Running')], now), undefined)
})

Deno.test('the catalogue reads only labelled namespaces, narrowed by the top bar', () => {
  assertEquals(temporalNamespacesInScope(['a', 'b'], {}), ['a', 'b'])
  assertEquals(temporalNamespacesInScope(['a', 'b'], { only: 'b' }), ['b'])
  assertEquals(temporalNamespacesInScope(['a'], { only: 'z' }), [])
})

Deno.test('waiting approvals come from AdharAwaiting', () => {
  assertEquals(awaitingNodes({ awaiting: 'gate, prod-gate' }), ['gate', 'prod-gate'])
  assertEquals(awaitingNodes({}), [])
})

Deno.test('approvals: one running-and-awaiting query per namespace, canvas only, every 30 s', () => {
  assertEquals(filterQuery(AWAITING_QUERY.filters).toString(), 'status=Running&awaiting=true')
  assertEquals(AWAITING_QUERY.scopes, ['canvas'])
  assertEquals(APPROVALS_POLL_MS, 30_000)
})

Deno.test('a code-first workflow links to the worker that runs it (Workflows → Workers); a canvas one does not', () => {
  assertEquals(workerHref({ kind: 'code', namespace: 'shop-dev', worker: 'orders' }), '/platform?section=temporal-workers&worker=shop-dev%2Forders')
  assertEquals(workerHref({ kind: 'code', namespace: 'shop-dev' }), undefined)
  assertEquals(workerHref({ kind: 'canvas', namespace: 'shop-dev', worker: 'orders' }), undefined)
})
