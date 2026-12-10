import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { readEvents } from '../data/history.ts'
import { mergeEvents, readInterpreterState } from '../data/temporal-hooks.ts'
import type { TemporalRun } from '../data/temporal.ts'
import { resetChoiceOf } from './reset-dialog.tsx'
import { fieldsOf, parseJsonObject, payloadOf } from './signal-dialog.tsx'
import { declaredSignals, retryOf, temporalTabs } from '../data/temporal-run-model.ts'

/**
 * Design 0029 §8.7 (T2-C3): the run view's pure parts — tabs per kind of run,
 * "start again with the same input", the signal form from the declared schema,
 * the reset choice, the history merge and the `adhar.state` reader.
 */

const run = (over: Partial<TemporalRun> = {}): TemporalRun => ({ namespace: 'shop-dev', scope: 'code', workflowId: 'w', runId: 'r', type: 'OrderSaga', status: 'Failed', taskQueue: 'orders', ...over })
const json = (v: unknown) => ({ payloads: [{ metadata: { encoding: btoa('json/plain') }, data: btoa(JSON.stringify(v)) }] })

Deno.test('interpreter runs open on the graph; code-first runs have no graph tab', () => {
  assertEquals(temporalTabs(true)[0].id, 'graph')
  assert(!temporalTabs(false).some((t) => t.id === 'graph'))
  assert(temporalTabs(false).some((t) => t.id === 'queries'))
})

Deno.test('retry starts the SAME input: the snapshot for canvas, the start input for code', () => {
  const hash = `sha256:${'c'.repeat(64)}`
  assertEquals(retryOf(run({ type: 'adhar.interpreter', scope: 'canvas' }), true, { name: 'deploy', specHash: hash, parameters: { env: 'dev' } }, []), {
    kind: 'canvas',
    definition: 'deploy',
    specHash: hash,
    parameters: { env: 'dev' },
  })
  assertEquals(retryOf(run({ type: 'adhar.interpreter' }), true, null, []), undefined)
  const evs = readEvents([{ eventId: '1', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED', workflowExecutionStartedEventAttributes: { input: json({ orderId: 7 }) } }])
  assertEquals(retryOf(run(), false, null, evs), { kind: 'code', type: 'OrderSaga', taskQueue: 'orders', input: { orderId: 7 } })
})

Deno.test('signals come from the declaration only', () => {
  assertEquals(declaredSignals({ signals: [{ name: 'go', schema: { type: 'object' } }, { name: '' }, 'x'] }), [{ name: 'go', schema: { type: 'object' } }])
  assertEquals(declaredSignals(undefined), [])
})

Deno.test('the signal form follows the declared schema and parses what it is given', () => {
  const fields = fieldsOf({ type: 'object', required: ['n'], properties: { n: { type: 'integer' }, ok: { type: 'boolean' }, note: { type: 'string' } } })!
  assertEquals(fields.map((f) => `${f.name}:${f.type}:${f.required}`), ['n:integer:true', 'ok:boolean:false', 'note:string:false'])
  assertEquals(payloadOf(fields, { n: '3', ok: 'true' }), { n: 3, ok: true })
  assertEquals(payloadOf(fields, { n: '3.5' }), 'n must be an integer')
  assertEquals(payloadOf(fields, {}), 'n is required')
  assertEquals(fieldsOf({ type: 'object', properties: { deep: { type: 'object' } } }), null)
  assertEquals(parseJsonObject('[1]'), 'The payload must be a JSON object')
  assertEquals(parseJsonObject('{"a":1}'), { a: 1 })
})

Deno.test('reset to an event needs the event', () => {
  assertEquals(resetChoiceOf('event', '', false), 'Name the event id to reset to (from the History tab).')
  assertEquals(resetChoiceOf('event', '17', true), { action: 'reset', to: 'event', eventId: 17, excludeSignals: true })
  assertEquals(resetChoiceOf('first', 'ignored', false), { action: 'reset', to: 'first' })
})

Deno.test('history batches merge by event id; a snapshot replaces', () => {
  const a = readEvents([{ eventId: '1', eventType: 'X' }, { eventId: '2', eventType: 'Y' }])
  const b = readEvents([{ eventId: '2', eventType: 'Y' }, { eventId: '3', eventType: 'Z' }])
  assertEquals(mergeEvents(a, b, false).map((e) => e.id), [1, 2, 3])
  assertEquals(mergeEvents(a, b, true).map((e) => e.id), [2, 3])
  assert(mergeEvents(a, a, false) === a)
})

Deno.test('adhar.state reads approvals and waiting signals; a rejected query is no state', () => {
  assertEquals(readInterpreterState({ pendingApprovals: [{ node: 'gate', approvers: ['ops', 1], forbidSelfApproval: true }, { approvers: [] }], waitingSignals: ['go'], submitter: 'alice' }), {
    pendingApprovals: [{ node: 'gate', approvers: ['ops'], forbidSelfApproval: true }],
    waitingSignals: ['go'],
    submitter: 'alice',
  })
  assertEquals(readInterpreterState({ rejected: true }), null)
})
