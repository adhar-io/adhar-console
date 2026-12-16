import { assert, assertEquals, assertFalse } from 'jsr:@std/assert@^1.0.0'
import {
  barSpan,
  decodePayload,
  eventSummary,
  mergeEvents,
  phaseOf,
  readEvents,
  replayAt,
  resetPointAtOrBefore,
  runStart,
  timelineRows,
} from './durable-history-model.ts'

/**
 * A code-first run's history (an OrderFulfilment saga), in Temporal's JSON as
 * the BFF passes it: enums in full, attributes under `<type>EventAttributes`,
 * payloads base64 with their encoding.
 */

const b64 = (s: string) => btoa(s)
const json = (v: unknown) => ({ metadata: { encoding: b64('json/plain') }, data: b64(JSON.stringify(v)) })
const T = (sec: number) => new Date(Date.UTC(2026, 11, 16, 1, 0, sec)).toISOString()

function ev(id: number, type: string, attrs: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  const camel = type.toLowerCase().split('_').map((w, i) => (i ? w.charAt(0).toUpperCase() + w.slice(1) : w)).join('')
  return { eventId: String(id), eventTime: T(id), eventType: `EVENT_TYPE_${type}`, [`${camel}EventAttributes`]: attrs, ...extra }
}

const RAW = [
  ev(1, 'WORKFLOW_EXECUTION_STARTED', {
    workflowType: { name: 'OrderFulfilment' },
    taskQueue: { name: 'workflow' },
    input: { payloads: [json({ orderId: 'o-1', amount: 5 })] },
    identity: 'adhar-interpreter/test',
  }),
  ev(2, 'WORKFLOW_TASK_SCHEDULED'),
  ev(3, 'WORKFLOW_TASK_STARTED'),
  ev(4, 'WORKFLOW_TASK_COMPLETED'),
  ev(5, 'ACTIVITY_TASK_SCHEDULED', { activityType: { name: 'ReserveStock' }, activityId: '5' }),
  ev(6, 'ACTIVITY_TASK_STARTED', { scheduledEventId: '5', attempt: 1 }),
  ev(7, 'ACTIVITY_TASK_COMPLETED', { scheduledEventId: '5' }),
  ev(8, 'WORKFLOW_TASK_COMPLETED'),
  ev(9, 'WORKFLOW_EXECUTION_UPDATE_ACCEPTED', { acceptedRequest: { meta: { updateId: 'u-1' }, input: { name: 'approveOrder' } } }),
  ev(10, 'WORKFLOW_EXECUTION_UPDATE_COMPLETED', { meta: { updateId: 'u-1' }, outcome: { success: {} } }),
  ev(11, 'TIMER_STARTED', { timerId: 'cooling-off', startToFireTimeout: '60s' }),
  ev(12, 'ACTIVITY_TASK_SCHEDULED', { activityType: { name: 'ChargeCard' }, activityId: '12' }),
  ev(13, 'ACTIVITY_TASK_STARTED', { scheduledEventId: '12', attempt: 3 }),
  ev(14, 'WORKFLOW_EXECUTION_SIGNALED', { signalName: 'cancelOrder', identity: 'adhar-interpreter/test: signal by oidc:ana' }),
  ev(15, 'TIMER_FIRED', { timerId: 'cooling-off' }),
  ev(16, 'ACTIVITY_TASK_FAILED', { scheduledEventId: '12', failure: { message: 'charge failed', cause: { message: 'card declined' } } }),
  ev(17, 'WORKFLOW_TASK_FAILED', { cause: 'WORKFLOW_TASK_FAILED_CAUSE_NON_DETERMINISTIC_ERROR', failure: { message: 'nondeterministic' } }),
  ev(18, 'WORKFLOW_TASK_COMPLETED'),
  ev(19, 'WORKFLOW_EXECUTION_FAILED', { failure: { message: 'saga failed', cause: { message: 'card declined' } } }),
]

Deno.test('events are read, sorted and de-duplicated; enum spellings become PascalCase', () => {
  const ev2 = readEvents([RAW[2], RAW[0], RAW[2], { eventId: 'x' }, null])
  assertEquals(ev2.map((e) => [e.id, e.type]), [[1, 'WorkflowExecutionStarted'], [3, 'WorkflowTaskStarted']])
  const merged = mergeEvents(ev2, readEvents([RAW[2], RAW[3]]), false)
  assertEquals(merged.map((e) => e.id), [1, 3, 4])
  assertEquals(mergeEvents(merged, readEvents([RAW[0]]), true).map((e) => e.id), [1])
})

Deno.test('payloads: json/plain is decoded, anything else is not shown', () => {
  assertEquals(decodePayload(json({ a: 1 })), { a: 1 })
  assertEquals(decodePayload({ metadata: { encoding: b64('binary/encrypted') }, data: b64('xx') }), undefined)
  assertEquals(decodePayload('plain'), undefined)
})

Deno.test('the start: type, queue and the decoded input a retry reuses', () => {
  const events = readEvents(RAW)
  assertEquals(runStart(events), {
    type: 'OrderFulfilment',
    taskQueue: 'workflow',
    input: { orderId: 'o-1', amount: 5 },
    opaqueInput: false,
    identity: 'adhar-interpreter/test',
  })
  const opaque = readEvents([
    ev(1, 'WORKFLOW_EXECUTION_STARTED', {
      workflowType: { name: 'X' },
      input: { payloads: [{ metadata: { encoding: b64('binary/protobuf') }, data: 'AA==' }] },
    }),
  ])
  assertEquals(runStart(opaque)?.opaqueInput, true)
  assertEquals(runStart(opaque)?.input, undefined)
})

Deno.test('the timeline pairs each activity, timer and update with how it closed', () => {
  const rows = timelineRows(readEvents(RAW))
  const view = rows.map((r) => [r.kind, r.label, r.status, r.endId ?? null, r.attempt ?? null])
  assertEquals(view, [
    ['activity', 'ReserveStock', 'ok', 7, 1],
    ['update', 'update approveOrder', 'ok', 10, null],
    ['timer', 'timer cooling-off (60s)', 'ok', 15, null],
    ['activity', 'ChargeCard', 'failed', 16, 3],
    ['signal', 'signal cancelOrder', 'point', null, null],
    ['workflow-task-failure', 'workflow task failed: NonDeterministicError', 'failed', null, null],
  ])
  assertEquals(rows.find((r) => r.label === 'ChargeCard')?.detail, 'card declined')
})

Deno.test('a bar is placed between the run’s first and last event', () => {
  const from = Date.parse(T(0))
  const to = Date.parse(T(20))
  assertEquals(barSpan({ start: T(5), end: T(7) }, from, to), { left: 0.25, width: 0.1 })
  // Still open: it runs to the end of the axis.
  assertEquals(barSpan({ start: T(10) }, from, to), { left: 0.5, width: 0.5 })
})

Deno.test('replay: the state after any event, as a worker replaying the run would hold it', () => {
  const events = readEvents(RAW)
  const at13 = replayAt(events, 13)
  assertEquals(at13.phase, 'Running')
  assertEquals(at13.openActivities, [{ label: 'ChargeCard', since: T(12), attempt: 3, started: true }])
  assertEquals(at13.openTimers, ['cooling-off (60s)'])
  assertEquals([at13.completedActivities, at13.failedActivities, at13.retries], [1, 0, 2])
  assertEquals(at13.updates, [{ name: 'approveOrder', done: true }])
  assertEquals(at13.signals, [])

  const at17 = replayAt(events, 17)
  assertEquals([at17.openActivities.length, at17.openTimers.length, at17.failedActivities, at17.workflowTaskFailures], [0, 0, 1, 1])
  assertEquals(at17.signals.map((x) => x.name), ['cancelOrder'])

  const end = replayAt(events, 999)
  assertEquals([end.at, end.phase, end.closedWith], [19, 'Failed', 'card declined'])
  assertEquals(replayAt(events, 0).index, -1)
})

Deno.test('reset points are completed workflow tasks at or before the chosen event', () => {
  const events = readEvents(RAW)
  assertEquals(resetPointAtOrBefore(events, 3), undefined)
  assertEquals(resetPointAtOrBefore(events, 4), 4)
  assertEquals(resetPointAtOrBefore(events, 16), 8)
  assertEquals(resetPointAtOrBefore(events, 19), 18)
})

Deno.test('the run’s phase and one-line event summaries', () => {
  const events = readEvents(RAW)
  assertEquals(phaseOf(events), 'Failed')
  assertEquals(phaseOf(events.slice(0, 10)), 'Running')
  const byId = new Map(events.map((e) => [e.id, eventSummary(e)]))
  assertEquals(byId.get(1), 'started OrderFulfilment on workflow')
  assertEquals(byId.get(5), 'ReserveStock scheduled (id 5)')
  assertEquals(byId.get(9), 'update approveOrder accepted')
  assertEquals(byId.get(14), 'signal cancelOrder from adhar-interpreter/test: signal by oidc:ana')
  assertEquals(byId.get(17), 'nondeterministic')
  assert(byId.get(19)?.includes('card declined'))
  assertFalse(byId.get(2) === undefined)
})
