import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { readEvents } from './history.ts'
import {
  attemptLabel,
  attemptLabels,
  attemptsOf,
  delegatedWorkflowName,
  lokiExploreUrl,
  noPodReason,
  podsOfAttempt,
  runPodSelector,
  shortHash,
  STEP_JOB_TTL_MS,
  stepAttempts,
  stepJobName,
  stepTasks,
} from './temporal-logs.ts'

/**
 * Design 0029 §8.7 (T2): the Logs tab finds a step's pod from the run's
 * history. The hashes are the interpreter's (adhar
 * platform/workflows/durable: `ShortHash`, `JobName`, `ArgoWorkflowName`,
 * the labels `BuildJob` stamps); the vectors below are sha256 computed
 * independently of this code, so a drift on either side fails here.
 */

let n = 0
const ev = (type: string, attrs: Record<string, unknown>) => {
  n++
  const key = type.charAt(0).toLowerCase() + type.slice(1) + 'EventAttributes'
  return { eventId: String(n), eventTime: `2026-12-10T10:00:${String(n).padStart(2, '0')}Z`, eventType: `EVENT_TYPE_${type.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase()}`, [key]: attrs }
}
const scheduled = (activityId: string, type: string) => ev('ActivityTaskScheduled', { activityId, activityType: { name: type } })

function history() {
  n = 0
  return readEvents([
    ev('WorkflowExecutionStarted', {}),
    scheduled('adhar.start@0', 'adhar.start'), // 2
    ev('ActivityTaskCompleted', { scheduledEventId: '2' }),
    scheduled('main/build@0', 'adhar.step.job'), // 4
    ev('ActivityTaskFailed', { scheduledEventId: '4', failure: { message: 'exit 1' } }),
    scheduled('main/build@1', 'adhar.step.job'), // 6
    ev('ActivityTaskStarted', { scheduledEventId: '6', attempt: 1 }),
    scheduled('main/fan[2]@0', 'adhar.step.job'), // 8
    scheduled('main/ci@0', 'adhar.step.argo'), // 9
    scheduled('main/child@0', 'adhar.step.codeworkflow'), // 10
    scheduled('main/gate@0', 'adhar.read-approval'), // 11: not a step
    scheduled('main/build~compensate@0', 'adhar.step.job'), // 12
  ])
}

const WID = 'adhar-deploy-7f3a'

Deno.test('the hashes are the interpreter’s: ShortHash, JobName and ArgoWorkflowName', async () => {
  assertEquals(await shortHash(WID), '0b35ed7b4b')
  assertEquals(await shortHash('main/build'), 'adedf0f623')
  assertEquals(await shortHash('main/fan[2]'), 'e054ddd84f')
  assertEquals(await stepJobName(WID, { nodePath: 'main/build', userAttempt: 1 }), 'd-d06636c9e9')
  assertEquals(await delegatedWorkflowName(WID, 'main/ci'), 'da-938b7a6698')
  assertEquals(await runPodSelector(WID), 'adhar.io/durable-run=0b35ed7b4b')
  assertEquals(await attemptLabels(WID, { nodePath: 'main/fan[2]', userAttempt: 0 }), {
    'adhar.io/durable-run': '0b35ed7b4b',
    'adhar.io/durable-node': 'e054ddd84f',
    'adhar.io/durable-attempt': '0',
  })
})

Deno.test('step attempts come from step activities only, keyed by node path without the attempt', () => {
  const all = stepAttempts(history())
  assertEquals(all.map((a) => `${a.kind}:${a.nodePath}@${a.userAttempt}`), [
    'job:main/build@0',
    'job:main/build@1',
    'job:main/fan[2]@0',
    'argo:main/ci@0',
    'code:main/child@0',
    'job:main/build~compensate@0',
  ])
  assertEquals(stepTasks(all), ['build', 'fan', 'ci', 'child'])
  const build = attemptsOf(all, 'build')
  assertEquals(build.map((a) => a.activityId), ['main/build~compensate@0', 'main/build@1', 'main/build@0'], 'newest first')
  assertEquals(build[1].outcome, 'Running')
  assertEquals(build[2].outcome, 'Failed')
  assertEquals(attemptLabel(build[1]), 'attempt 2')
  assertEquals(attemptLabel(build[0]), 'attempt 1 · compensation')
  assertEquals(attemptLabel(attemptsOf(all, 'fan')[0]), 'attempt 1 · item 2')
})

Deno.test('an attempt’s pods are the ones carrying all three of its labels, newest first', async () => {
  const labels = await attemptLabels(WID, { nodePath: 'main/build', userAttempt: 1 })
  const pod = (name: string, l: Record<string, string>, at: string) => ({ metadata: { name, labels: l, creationTimestamp: at } })
  const pods = [
    pod('d-old', { ...labels }, '2026-12-10T10:00:00Z'),
    pod('d-new', { ...labels, 'job-name': 'd-d06636c9e9' }, '2026-12-10T10:05:00Z'),
    pod('other-attempt', { ...labels, 'adhar.io/durable-attempt': '0' }, '2026-12-10T10:06:00Z'),
    pod('other-node', { ...labels, 'adhar.io/durable-node': await shortHash('main/test') }, '2026-12-10T10:07:00Z'),
    pod('no-labels', {}, '2026-12-10T10:08:00Z'),
  ]
  assertEquals(podsOfAttempt(pods, labels).map((p) => p.metadata.name), ['d-new', 'd-old'])
})

Deno.test('a missing pod says why: not started, not scheduled, or past the Job’s one-hour TTL', () => {
  const a = stepAttempts(history())
  const finished = { ...a[0], closedAt: '2026-12-10T10:00:00Z' }
  const at = Date.parse('2026-12-10T10:00:00Z')
  assert(/Loki/.test(noPodReason(finished, at + STEP_JOB_TTL_MS)))
  assert(/an hour/.test(noPodReason(finished, at + STEP_JOB_TTL_MS)))
  assert(!/an hour/.test(noPodReason(finished, at + 60_000)))
  assert(/No pod yet/.test(noPodReason(a[1], at)))
  assert(/not picked/.test(noPodReason({ ...a[1], outcome: 'Scheduled' }, at)))
})

Deno.test('the Loki link is pinned to the namespace and the attempt’s Job', () => {
  assertEquals(lokiExploreUrl('', 'shop-dev', 'd-x'), undefined)
  const url = lokiExploreUrl('https://grafana.example/', 'shop-dev', 'd-d06636c9e9')!
  assert(url.startsWith('https://grafana.example/explore?'))
  const panes = JSON.parse(decodeURIComponent(url.split('panes=')[1]))
  assertEquals(panes.a.queries[0].expr, '{namespace="shop-dev",pod=~"d-d06636c9e9-.*"}')
})
