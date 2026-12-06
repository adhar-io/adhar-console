import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { DURABLE_SOURCES, durableSignal } from './durable-sources.ts'
import { SOURCES } from './platform-events.ts'

const NOW = Date.parse('2026-12-07T10:00:00Z')

function obj(spec: Record<string, unknown>, status: Record<string, unknown> = {}, created = '2026-12-07T10:05:00Z') {
  return {
    metadata: { name: 'r-1', namespace: 'shop-dev', uid: 'u-1', creationTimestamp: created },
    spec: { actor: { username: 'oidc:bob', groups: ['oidc:x'] }, ...spec },
    status,
  }
}

Deno.test('a refused approval tells its author why', () => {
  const s = durableSignal('approval', obj({ node: 'approveOrder', decision: 'approve', run: { scope: 'code', workflowId: 'w' } }, { phase: 'Refused', reason: 'NotSupported', message: 'approvals of code-first runs arrive with the kit (T4)' }), { since: NOW })
  assert(s)
  assertEquals(s.signature, 'refused')
  assertEquals(s.doc.kind, 'warning')
  assertEquals(s.doc.title, 'Approval of approveOrder refused')
  assertEquals(s.doc.description, 'NotSupported: approvals of code-first runs arrive with the kit (T4)')
  assertEquals(s.doc.href, '/platform?section=temporal-workers&ns=shop-dev')
  assertEquals(s.doc.actor, { id: 'oidc:bob', label: 'bob' })
})

Deno.test('the normal path is not news: pending, accepted, a run that succeeded', () => {
  for (const status of [{}, { phase: 'Pending' }, { phase: 'Accepted' }, { phase: 'Done', reason: 'Succeeded' }]) {
    assertEquals(durableSignal('run', obj({ workflow: { type: 'OrderFulfilment' } }, status), { since: NOW }), null)
  }
})

Deno.test('a run that failed or timed out is an error; cancelled or terminated a warning', () => {
  const failed = durableSignal('run', obj({ workflow: { type: 'OrderFulfilment' } }, { phase: 'Done', reason: 'Failed', message: 'PaymentDeclined', workflowId: 'orderfulfilment-abc' }), { since: NOW })
  assertEquals(failed?.doc.kind, 'error')
  assertEquals(failed?.doc.title, 'OrderFulfilment failed')
  assertEquals(failed?.signature, 'done:Failed')
  assertEquals(durableSignal('run', obj({ workflow: { type: 'T' } }, { phase: 'Done', reason: 'TimedOut' }), { since: NOW })?.doc.title, 'T timed out')
  assertEquals(durableSignal('run', obj({ workflow: { type: 'T' } }, { phase: 'Done', reason: 'Cancelled' }), { since: NOW })?.doc.kind, 'warning')
})

Deno.test('a request settled before the console started is history, not news', () => {
  const old = obj({ action: 'cancel', run: { workflowId: 'w' } }, { phase: 'Refused', reason: 'Refused', settledAt: '2026-12-07T09:00:00Z' }, '2026-12-07T08:59:00Z')
  assertEquals(durableSignal('action', old, { since: NOW }), null)
  // …unless it settled after the start.
  const late = obj({ action: 'cancel', run: { workflowId: 'w' } }, { phase: 'Refused', reason: 'Refused', settledAt: '2026-12-07T10:01:00Z' }, '2026-12-07T08:59:00Z')
  assertEquals(durableSignal('action', late, { since: NOW })?.doc.title, 'cancel on w refused')
})

Deno.test('the three request kinds are watched, as workflows.adhar.io v1alpha1', () => {
  assertEquals(DURABLE_SOURCES.map((s) => `${s.group}/${s.version}/${s.resource}`).sort(), [
    'workflows.adhar.io/v1alpha1/durableapprovals',
    'workflows.adhar.io/v1alpha1/durablerunactions',
    'workflows.adhar.io/v1alpha1/durableruns',
  ])
  for (const s of DURABLE_SOURCES) assert(SOURCES.includes(s), `${s.id} is not registered with the watcher`)
})
