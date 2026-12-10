import { assert, assertEquals, assertThrows } from 'jsr:@std/assert@1'
import { matchTemporalRoute, temporalCheckFor, temporalNamespaceOf, type TemporalRoute } from './temporal-authz.ts'

/** Design 0029 §15.2 `temporal-authz_test.ts`: ONE table, route → SSAR + scope → tns. */

const route = (method: string, path: string): TemporalRoute => {
  const m = matchTemporalRoute(method, path)
  if ('error' in m) throw new Error(`${method} ${path}: ${m.error} ${m.detail}`)
  return m.route
}

Deno.test('every route asks exactly the question of the table', () => {
  const table: Array<[string, string, string | null]> = [
    ['GET', '/capabilities', null],
    ['GET', '/shop-dev/canvas/runs', 'list durableruns.workflows.adhar.io@shop-dev'],
    ['GET', '/shop-dev/code/runs/count', 'list durableruns.workflows.adhar.io@shop-dev'],
    ['GET', '/shop-dev/canvas/runs/order%2F42', 'get durableruns.workflows.adhar.io@shop-dev'],
    ['GET', '/shop-dev/canvas/runs/order%2F42/0b9b5c5e-2f9f-4c1e-9d1a-3c1f2a1b0c9d', 'get durableruns.workflows.adhar.io@shop-dev'],
    ['GET', '/shop-dev/canvas/runs/order%2F42/-/history', 'get durableruns.workflows.adhar.io@shop-dev'],
    ['GET', '/shop-dev/code/runs/o/0b9b5c5e-2f9f-4c1e-9d1a-3c1f2a1b0c9d/query/adhar.state', 'get durableruns.workflows.adhar.io@shop-dev'],
    ['GET', '/shop-dev/code/task-queues/orders', 'get durableruns.workflows.adhar.io@shop-dev'],
    ['GET', '/shop-dev/schedules', 'list durableworkflows.workflows.adhar.io@shop-dev'],
    ['GET', '/shop-dev/schedules/adhar-nightly-run', 'list durableworkflows.workflows.adhar.io@shop-dev'],
    ['GET', '/engine', 'update workflows-admin.console.adhar.io@'],
  ]
  for (const [m, p, want] of table) {
    const c = temporalCheckFor(route(m, p))
    assertEquals(c ? `${c.verb} ${c.resource}.${c.group}@${c.namespace ?? ''}` : null, want, `${m} ${p}`)
  }
})

Deno.test('the workflow id is one encoded segment and may contain slashes; nothing else may', () => {
  const r = route('GET', '/shop-dev/canvas/runs/a%2Fb%2Fc/-/history')
  assert(r.op === 't.run.history')
  assertEquals(r.workflowId, 'a/b/c')
  assertEquals(r.runId, undefined)
  for (const p of ['/shop%2Fdev/canvas/runs', '/Shop/canvas/runs', '/shop-dev/both/runs', '/shop-dev/canvas/runs/w/not-a-uuid!', '/shop-dev/canvas/runs/w/-/query/bad%20name', '/shop-dev/code/task-queues/a%2Fb']) {
    const m = matchTemporalRoute('GET', p)
    assert('error' in m && m.error === 'invalid_path', p)
  }
  const long = encodeURIComponent('x'.repeat(1001))
  const m = matchTemporalRoute('GET', `/shop-dev/canvas/runs/${long}`)
  assert('error' in m && m.error === 'invalid_path')
})

Deno.test('reads are GET only (lint is the one POST)', () => {
  for (const p of ['/capabilities', '/shop-dev/canvas/runs', '/shop-dev/canvas/runs/w/-/history', '/shop-dev/schedules']) {
    const m = matchTemporalRoute('POST', p)
    assert('error' in m && m.error === 'method_not_allowed', p)
  }
  assertEquals(route('POST', '/lint').op, 't.lint')
  const m = matchTemporalRoute('GET', '/lint')
  assert('error' in m && m.error === 'method_not_allowed')
})

Deno.test('the Temporal namespace is derived from the Kubernetes namespace and the scope only', () => {
  assertEquals(temporalNamespaceOf('shop-dev', 'canvas'), 'shop-dev.adhar')
  assertEquals(temporalNamespaceOf('shop-dev', 'code'), 'shop-dev')
  assertThrows(() => temporalNamespaceOf('temporal-system.x', 'code'))
  assertThrows(() => temporalNamespaceOf('other.adhar', 'canvas'))
})
