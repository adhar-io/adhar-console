import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { workloadNameOf } from './workload-name.ts'

Deno.test('adhar.io/workload names the Deployment, unless it names a kind of workload', () => {
  assertEquals(workloadNameOf({ 'adhar.io/workload': 'orders-api' }, 'orders'), 'orders-api')
  for (const kind of ['durable-worker', 'batch', 'function']) {
    assertEquals(workloadNameOf({ 'adhar.io/workload': kind }, 'orders-worker'), 'orders-worker')
  }
  assertEquals(workloadNameOf({ 'adhar.io/workload': '  ' }, 'x'), 'x')
  assertEquals(workloadNameOf(undefined, 'x'), 'x')
})
