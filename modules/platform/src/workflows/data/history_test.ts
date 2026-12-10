import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { activityRows, decodedAttrs, durableRunGraph, eventTypeOf, groupEvents, nodeStates, parseActivityId, readEvents, startSnapshot, timelineRows } from './history.ts'

/**
 * Design 0029 §8.7: the run view is fed FROM HISTORY, mapped by activity id
 * (`<dag>/<task>[<item>]#<loop>@<userAttempt>`, §7.4), for live and closed
 * runs alike. Events are shaped as the frontend's HTTP API returns them
 * (go.temporal.io/api v1.64.3 JSON: `eventId` as a string, `eventType` as the
 * enum name, `<type>EventAttributes`, payloads base64 with an encoding).
 */

const b64 = (s: string) => btoa(s)
const payloads = (v: unknown) => ({ payloads: [{ metadata: { encoding: b64('json/plain') }, data: b64(JSON.stringify(v)) }] })

let n = 0
const ev = (type: string, attrs: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
  n++
  const key = type.charAt(0).toLowerCase() + type.slice(1) + 'EventAttributes'
  return { eventId: String(n), eventTime: `2026-12-10T10:00:${String(n).padStart(2, '0')}Z`, eventType: `EVENT_TYPE_${type.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase()}`, [key]: attrs, ...extra }
}

const SNAP = {
  snapshot: {
    name: 'deploy',
    specHash: `sha256:${'b'.repeat(64)}`,
    spec: {
      entrypoint: 'main',
      templates: [
        { name: 'main', dag: { tasks: [{ name: 'build', template: 'c' }, { name: 'test', template: 'c', depends: 'build' }, { name: 'gate', template: 'approve', depends: 'test' }, { name: 'ship', template: 'c', depends: 'gate.Succeeded' }] } },
        { name: 'c', container: { image: 'x' } },
        { name: 'approve', suspend: {} },
      ],
    },
  },
  parameters: { env: 'dev' },
  submitter: 'alice',
}

function history() {
  n = 0
  const sched = (id: string, type = 'adhar.step.job') => ev('ActivityTaskScheduled', { activityId: id, activityType: { name: type } })
  const raw = [
    ev('WorkflowExecutionStarted', { input: payloads({ definition: 'deploy' }) }, { principal: { type: 'users', name: 'alice' } }), // 1
    sched('start@0', 'adhar.start'), // 2
    ev('ActivityTaskStarted', { scheduledEventId: '2', attempt: 1 }), // 3
    ev('ActivityTaskCompleted', { scheduledEventId: '2', result: payloads(SNAP) }), // 4
    sched('main/build@0'), // 5
    ev('ActivityTaskStarted', { scheduledEventId: '5', attempt: 1 }), // 6
    ev('ActivityTaskFailed', { scheduledEventId: '5', failure: { message: 'exit 1' } }), // 7
    sched('main/build@1'), // 8  (user retry)
    ev('ActivityTaskStarted', { scheduledEventId: '8', attempt: 2 }), // 9
    ev('ActivityTaskCompleted', { scheduledEventId: '8', result: payloads({ ok: true }) }), // 10
    sched('main/test[0]@0'), // 11
    sched('main/test[1]@0'), // 12
    ev('ActivityTaskStarted', { scheduledEventId: '11', attempt: 1 }), // 13
    ev('ActivityTaskCompleted', { scheduledEventId: '11' }), // 14
    ev('ActivityTaskStarted', { scheduledEventId: '12', attempt: 1 }), // 15
    ev('TimerStarted', { timerId: 't1' }), // 16
    ev('TimerFired', { timerId: 't1' }), // 17
    ev('WorkflowExecutionSignaled', { signalName: 'go' }), // 18
  ]
  return readEvents(raw.reverse())
}

Deno.test('event types normalise from both spellings', () => {
  assertEquals(eventTypeOf('EVENT_TYPE_ACTIVITY_TASK_SCHEDULED'), 'ActivityTaskScheduled')
  assertEquals(eventTypeOf('ActivityTaskScheduled'), 'ActivityTaskScheduled')
  assertEquals(eventTypeOf('activityTaskScheduled'), 'ActivityTaskScheduled')
  assertEquals(eventTypeOf(undefined), 'Unspecified')
})

Deno.test('events are read in id order, with the principal kept', () => {
  const evs = history()
  assertEquals(evs.map((e) => e.id).slice(0, 3), [1, 2, 3])
  assertEquals(evs[0].principal, { type: 'users', name: 'alice' })
  assertEquals(evs[0].type, 'WorkflowExecutionStarted')
})

Deno.test('activity ids parse into node paths', () => {
  assertEquals(parseActivityId('main/build@0'), { path: 'main/build', task: 'build', userAttempt: 0, compensate: false })
  assertEquals(parseActivityId('main/sub/test[3]#2@1'), { path: 'main/sub/test', task: 'test', item: 3, loop: 2, userAttempt: 1, compensate: false })
  assertEquals(parseActivityId('main/pay~compensate@0')?.compensate, true)
  assertEquals(parseActivityId('main/pay~compensate@0')?.task, 'pay')
  assertEquals(parseActivityId('a-code-workers-own-id'), null)
})

Deno.test('the start snapshot is the graph: what the run executes, not today\'s definition', () => {
  const evs = history()
  const snap = startSnapshot(evs)
  assertEquals(snap?.name, 'deploy')
  assertEquals(snap?.parameters, { env: 'dev' })
  const g = durableRunGraph(snap, nodeStates(evs), new Set(['gate']))
  assertEquals(g.source, 'template')
  assertEquals(g.nodes.map((x) => x.id), ['build', 'test', 'gate', 'ship'])
  assertEquals(g.edges.map((e) => `${e.source}->${e.target}:${e.condition}:${e.state}`), [
    'build->test:Succeeded:done',
    'test->gate:Succeeded:active',
    'gate->ship:Succeeded:ahead',
  ])
  const by = Object.fromEntries(g.nodes.map((x) => [x.id, x]))
  assertEquals(by.build.status, 'healthy')
  assertEquals(by.build.attempts, 2)
  assertEquals(by.test.status, 'progressing')
  assertEquals(by.test.fanOut, { total: 2, succeeded: 1, failed: 0, running: 1 })
  assertEquals(by.gate.kind, 'approval')
  assert(by.gate.awaitingApproval)
  assert(by.ship.dim)
})

Deno.test('a node\'s phase is its LAST user attempt; compensation marks the task it undoes', () => {
  n = 0
  const evs = readEvents([
    ev('ActivityTaskScheduled', { activityId: 'main/pay@0', activityType: { name: 'adhar.step.job' } }),
    ev('ActivityTaskFailed', { scheduledEventId: '1', failure: { message: 'card declined' } }),
    ev('ActivityTaskScheduled', { activityId: 'main/pay@1', activityType: { name: 'adhar.step.job' } }),
    ev('ActivityTaskStarted', { scheduledEventId: '3', attempt: 1 }),
  ])
  assertEquals(nodeStates(evs).get('pay')?.phase, 'Running')
  assertEquals(nodeStates(evs).get('pay')?.attempts, 2)
  n = 0
  const comp = readEvents([
    ev('ActivityTaskScheduled', { activityId: 'main/pay@0', activityType: { name: 'adhar.step.job' } }),
    ev('ActivityTaskCompleted', { scheduledEventId: '1' }),
    ev('ActivityTaskScheduled', { activityId: 'main/pay~compensate@0', activityType: { name: 'adhar.step.job' } }),
    ev('ActivityTaskCompleted', { scheduledEventId: '3' }),
  ])
  const s = nodeStates(comp).get('pay')!
  assertEquals(s.phase, 'Compensated')
  assertEquals(s.compensation, 'Completed')
  assertEquals(s.attempts, 1)
})

Deno.test('activity rows decode results and failures', () => {
  const rows = activityRows(history())
  const build0 = rows.find((r) => r.activityId === 'main/build@0')!
  assertEquals(build0.outcome, 'Failed')
  assertEquals(build0.failure, 'exit 1')
  assertEquals(rows.find((r) => r.activityId === 'main/build@1')!.result, { ok: true })
})

Deno.test('timeline: user attempts as rows, timers and signals; the start activity hidden', () => {
  const rows = timelineRows(history())
  assert(!rows.some((r) => r.label.includes('start')))
  assertEquals(rows.filter((r) => r.node === 'build').map((r) => r.status), ['failed', 'ok'])
  assert(rows.some((r) => r.kind === 'timer' && r.status === 'ok'))
  assert(rows.some((r) => r.kind === 'signal' && r.label === 'signal go'))
  const starts = rows.map((r) => r.start ?? '')
  assertEquals(starts, [...starts].sort())
})

Deno.test('history groups: one group per activity and timer', () => {
  const groups = groupEvents(history())
  const build = groups.find((g) => g.title === 'Activity main/build@0')!
  assertEquals(build.events.map((e) => e.type), ['ActivityTaskScheduled', 'ActivityTaskStarted', 'ActivityTaskFailed'])
  assertEquals(build.tone, 'failed')
  assertEquals(groups.find((g) => g.title === 'Timer t1')!.events.length, 2)
  assertEquals(groups.reduce((s, g) => s + g.events.length, 0), 18)
})

Deno.test('payloads decode only when they are JSON', () => {
  const [started] = history()
  assertEquals(decodedAttrs(started).input, { definition: 'deploy' })
})

Deno.test('without a snapshot (a code-first run) the graph is the states alone', () => {
  n = 0
  const evs = readEvents([ev('ActivityTaskScheduled', { activityId: 'x/charge@0', activityType: { name: 'Charge' } })])
  const g = durableRunGraph(startSnapshot(evs), nodeStates(evs))
  assertEquals(g.source, 'status')
  assertEquals(g.nodes.map((x) => x.id), ['charge'])
  assertEquals(durableRunGraph(null, new Map()).source, 'empty')
})
