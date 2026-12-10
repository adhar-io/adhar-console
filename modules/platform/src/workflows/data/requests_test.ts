import { assert, assertEquals, assertRejects, assertThrows } from 'jsr:@std/assert@^1.0.0'
import { DURABLE_APPROVALS, DURABLE_RUN_ACTIONS, DURABLE_RUNS, SELF_SUBJECT_REVIEWS } from './gvr.ts'
import {
  actorFromReview,
  buildApproval,
  buildDurableRun,
  buildRunAction,
  describeRequest,
  nameStem,
  type RequestDeps,
  type RequestObject,
  submitRequest,
} from './requests.ts'

/**
 * Design 0029 §4.4 / §8.7: every action on a Temporal run is a request object
 * created AS THE USER, whose actor is exactly what the API server says (P5).
 */

const ACTOR = { username: 'alice@example.com', groups: ['ws-team-acme.web', 'system:authenticated'] }
const HASH = `sha256:${'a'.repeat(64)}`

Deno.test('the actor comes from the SelfSubjectReview, groups and all', () => {
  assertEquals(actorFromReview({ status: { userInfo: { username: 'bob', groups: ['g1', 7, 'g2'] } } }), { username: 'bob', groups: ['g1', 'g2'] })
  assertEquals(actorFromReview({ status: { userInfo: { username: '' } } }), null)
  assertEquals(actorFromReview(null), null)
})

Deno.test('a canvas DurableRun pins the definition and its spec hash', () => {
  const r = buildDurableRun({ namespace: 'shop-dev', actor: ACTOR, start: { kind: 'canvas', definition: 'deploy', specHash: HASH, parameters: { env: 'dev' } } })
  assertEquals(r.apiVersion, 'workflows.adhar.io/v1alpha1')
  assertEquals(r.kind, 'DurableRun')
  assertEquals(r.metadata.namespace, 'shop-dev')
  assertEquals(r.spec, { actor: ACTOR, definition: { name: 'deploy', specHash: HASH }, parameters: { env: 'dev' } })
  // exactly one of definition / workflow (the CRD's CEL rule)
  assert(!('workflow' in r.spec))
  assertThrows(() => buildDurableRun({ namespace: 'x', actor: ACTOR, start: { kind: 'canvas', definition: 'd', specHash: 'abc' } }))
})

Deno.test('a code DurableRun names the type and never a definition', () => {
  const r = buildDurableRun({ namespace: 'shop-dev', actor: ACTOR, start: { kind: 'code', type: 'OrderSaga', taskQueue: 'orders', input: { id: 1 } } })
  assertEquals(r.spec, { actor: ACTOR, workflow: { type: 'OrderSaga', taskQueue: 'orders' }, input: { id: 1 } })
})

Deno.test('approvals and actions carry the run, the actor and nothing invented', () => {
  const run = { scope: 'canvas' as const, workflowId: 'deploy/Run:1', runId: 'abcdef12-3456' }
  const a = buildApproval({ namespace: 'shop-dev', actor: ACTOR, run, node: 'gate', decision: 'reject', comment: '  not now  ' })
  assertEquals(a.spec, { actor: ACTOR, run, node: 'gate', decision: 'reject', comment: 'not now' })
  assertEquals(a.metadata.generateName, 'deploy-run-1-reject-')

  const c = buildRunAction({ namespace: 'shop-dev', actor: ACTOR, run, act: { action: 'cancel' } })
  assertEquals(c.spec, { actor: ACTOR, run, action: 'cancel' })
  const s = buildRunAction({ namespace: 'shop-dev', actor: ACTOR, run, act: { action: 'signal', name: ' go ', payload: { n: 1 } } })
  assertEquals(s.spec.signal, { name: 'go', payload: { n: 1 } })
  const r = buildRunAction({ namespace: 'shop-dev', actor: ACTOR, run, act: { action: 'reset', to: 'event', eventId: 12, excludeSignals: true }, reason: 'bad deploy' })
  assertEquals(r.spec, { actor: ACTOR, run, action: 'reset', reset: { to: 'event', eventId: 12, excludeSignals: true }, reason: 'bad deploy' })
  assertEquals(buildRunAction({ namespace: 'n', actor: ACTOR, run, act: { action: 'reset', to: 'first' } }).spec.reset, { to: 'first' })
  assertThrows(() => buildRunAction({ namespace: 'n', actor: ACTOR, run, act: { action: 'reset', to: 'event' } }))
  assertThrows(() => buildRunAction({ namespace: 'n', actor: ACTOR, run, act: { action: 'signal', name: ' ' } }))
})

Deno.test('generateName stems are DNS-1123', () => {
  assertEquals(nameStem('A/B::C', 'run'), 'a-b-c-run-')
  assertEquals(nameStem('///', 'cancel'), 'run-cancel-')
  assert(/^[a-z0-9]([-a-z0-9]*)?-$/.test(nameStem('x'.repeat(300), 'terminate')))
})

Deno.test('submitRequest reviews the caller first, creates as them, follows the status', async () => {
  const calls: string[] = []
  let gets = 0
  const deps: RequestDeps = {
    create: <T>(gvr: { resource: string }, ns: string | undefined, body: unknown) => {
      calls.push(`create ${gvr.resource} ${ns ?? ''}`)
      if (gvr === SELF_SUBJECT_REVIEWS) return Promise.resolve({ status: { userInfo: { username: 'alice', groups: ['g'] } } } as T)
      return Promise.resolve({ ...(body as RequestObject), metadata: { ...(body as RequestObject).metadata, name: 'x-1' } } as T)
    },
    get: <T>(gvr: { resource: string }) => {
      calls.push(`get ${gvr.resource}`)
      gets++
      return Promise.resolve({ metadata: { name: 'x-1', namespace: 'n' }, status: gets < 2 ? { phase: 'Pending' } : { phase: 'Refused', reason: 'Forbidden', message: 'not an approver' } } as T)
    },
    sleep: () => Promise.resolve(),
  }
  const out = await submitRequest((actor) => buildApproval({ namespace: 'n', actor, run: { scope: 'code', workflowId: 'w' }, node: 'gate', decision: 'approve' }), { deps })
  assertEquals(calls, ['create selfsubjectreviews ', 'create durableapprovals n', 'get durableapprovals', 'get durableapprovals'])
  assertEquals(describeRequest(out.status), { tone: 'refused', text: 'Refused: not an approver' })
  assertEquals(DURABLE_APPROVALS.group, 'workflows.adhar.io')
  assertEquals([DURABLE_RUNS.resource, DURABLE_RUN_ACTIONS.resource], ['durableruns', 'durablerunactions'])
})

Deno.test('no actor, no request', async () => {
  let created = 0
  const deps: RequestDeps = {
    create: <T>(gvr: unknown) => {
      if (gvr !== SELF_SUBJECT_REVIEWS) created++
      return Promise.resolve({ status: {} } as T)
    },
    get: () => Promise.reject(new Error('unused')),
    sleep: () => Promise.resolve(),
  }
  await assertRejects(() => submitRequest((actor) => buildRunAction({ namespace: 'n', actor, run: { scope: 'code', workflowId: 'w' }, act: { action: 'cancel' } }), { deps }))
  assertEquals(created, 0)
})
