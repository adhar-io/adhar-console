import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { readEvents } from './durable-history-model.ts'
import { type DurableWorkerXR, groupWorkers, workerView } from './workers-model.ts'
import {
  containerConfig,
  failureChain,
  filterGroups,
  filterHistory,
  formatDuration,
  groupIssue,
  groupState,
  inputSkeleton,
  listCounts,
  parseRunInput,
  pendingActivities,
  repoOfUrl,
  rolloutOf,
  runDuration,
  runFacts,
  runOutcome,
  sinceOf,
  workerEvents,
  workerFlowHref,
  workerLogsHref,
  workerRepoHref,
} from './worker-insight-model.ts'

const dw = (ns: string, app: string, ready: 'True' | 'False' | 'Unknown', o: { queue?: string; message?: string; types?: string[] } = {}): DurableWorkerXR => ({
  metadata: { name: app, namespace: ns },
  spec: { parameters: { application: app, taskQueue: o.queue ?? app, workflowTypes: (o.types ?? []).map((name) => ({ name })) } },
  status: { conditions: [{ type: 'Ready', status: ready, ...(o.message ? { message: o.message } : {}) }] },
})

const apps = [
  { metadata: { name: 'orders', labels: { 'adhar.io/workload': 'durable-worker' } }, spec: { parameters: { project: 'shop' } } },
  { metadata: { name: 'billing', labels: { 'adhar.io/workload': 'durable-worker' } }, spec: { parameters: { project: 'shop' } } },
  { metadata: { name: 'ledger', labels: { 'adhar.io/workload': 'durable-worker' } }, spec: { parameters: { project: 'finance' } } },
]
const env = new Map([['shop-dev', 'dev'], ['shop-prod', 'prod']])
const groups = groupWorkers([
  dw('shop-dev', 'orders', 'True', { types: ['OrderWorkflow'] }),
  dw('shop-prod', 'orders', 'True', { types: ['OrderWorkflow'] }),
  dw('shop-dev', 'billing', 'False', { queue: 'bill-q', message: 'client refused' }),
], { envByNamespace: env, applications: apps })

Deno.test('groupState is the worst environment, or undeployed', () => {
  assertEquals(groups.map((g) => [g.application, groupState(g)]), [['billing', 'not-ready'], ['ledger', 'undeployed'], ['orders', 'ready']])
})

Deno.test('filterGroups narrows by text, state, project and environment', () => {
  const names = (f: Parameters<typeof filterGroups>[1]) => filterGroups(groups, f).map((g) => g.application)
  assertEquals(names({}), ['billing', 'ledger', 'orders'])
  assertEquals(names({ q: 'bill-q' }), ['billing'])
  assertEquals(names({ q: 'ORDERWORK' }), ['orders'])
  assertEquals(names({ q: 'shop-prod' }), ['orders'])
  assertEquals(names({ state: 'not-ready' }), ['billing'])
  assertEquals(names({ state: 'undeployed' }), ['ledger'])
  assertEquals(names({ state: 'ready' }), ['orders'])
  assertEquals(names({ project: 'finance' }), ['ledger'])
  assertEquals(names({ env: 'prod' }), ['orders'])
  assertEquals(names({ env: 'prod', q: 'billing' }), [])
})

Deno.test('listCounts counts groups per state and groupIssue names the reason', () => {
  assertEquals(listCounts(groups), { workers: 3, environments: 3, ready: 1, pending: 0, notReady: 1, undeployed: 1 })
  assertEquals(groupIssue(groups[0]), 'dev: client refused')
  assertEquals(groupIssue(groups[2]), undefined)
})

Deno.test('links: repository, logs, delivery flow', () => {
  assertEquals(repoOfUrl('https://gitea.example.test/shop/orders.git'), { owner: 'shop', name: 'orders' })
  assertEquals(repoOfUrl('git@gitea.example.test:shop/orders.git'), { owner: 'shop', name: 'orders' })
  assertEquals(repoOfUrl('https://gitea.example.test/orders'), null)
  assertEquals(repoOfUrl(undefined), null)
  assertEquals(workerRepoHref('https://g.test/shop/orders.git', 'adhar'), { href: '/develop?section=repos&repo=shop%2Forders', label: 'shop/orders' })
  assertEquals(workerRepoHref('https://g.test/adhar/orders', 'Adhar')?.href, '/develop?section=repos&repo=orders')
  assertEquals(
    decodeURIComponent(workerLogsHref({ namespace: 'shop-dev', application: 'orders.v2' })),
    '/discover?section=logs&q={namespace="shop-dev", pod=~"orders\\\\.v2-.*"}&range=1h',
  )
  assertEquals(workerFlowHref({ project: 'shop', application: 'orders' }), '/deliver?section=flow&app=shop%2Forders')
  assertEquals(workerFlowHref({ application: 'orders' }), undefined)
})

Deno.test('time: since, durations', () => {
  const now = Date.parse('2027-01-01T12:00:30Z')
  assertEquals(sinceOf('1h', now), '2027-01-01T11:00:00.000Z')
  assertEquals(sinceOf('', now), undefined)
  assertEquals(sinceOf('nonsense', now), undefined)
  assertEquals([340, 12_000, 64_000, 3_840_000, 50 * 3_600_000].map(formatDuration), ['340 ms', '12 s', '1 min 4 s', '1 h 4 min', '2 d 2 h'])
  assertEquals(formatDuration(undefined), '—')
  assertEquals(runDuration({ start: '2027-01-01T11:59:30Z' }, now), 60_000)
  assertEquals(runDuration({ start: '2027-01-01T11:00:00Z', close: '2027-01-01T11:00:05Z' }, now), 5000)
  assertEquals(runDuration({}, now), undefined)
})

Deno.test('runFacts and pendingActivities read a describe', () => {
  const raw = {
    workflowExecutionInfo: { startTime: '2027-01-01T10:00:00Z', historyLength: '18', taskQueue: 'orders', parentExecution: { workflowId: 'parent-1' } },
    pendingActivities: [
      { activityId: '3', activityType: { name: 'NotifyCustomer' }, state: 'PENDING_ACTIVITY_STATE_STARTED', attempt: 2, maximumAttempts: 5, lastFailure: { message: 'outer', cause: { message: 'smtp refused' } } },
      { activityType: { name: 'NoId' } },
    ],
  }
  assertEquals(runFacts(raw), { start: '2027-01-01T10:00:00Z', historyLength: 18, taskQueue: 'orders', parent: 'parent-1' })
  assertEquals(runFacts(null), {})
  assertEquals(pendingActivities(raw), [{ id: '3', type: 'NotifyCustomer', state: 'Started', attempt: 2, maxAttempts: 5, lastFailure: 'smtp refused' }])
  assertEquals(pendingActivities({}), [])
})

const payload = (v: unknown) => ({ payloads: [{ metadata: { encoding: btoa('json/plain') }, data: btoa(JSON.stringify(v)) }] })

Deno.test('runOutcome reads the closing event', () => {
  const done = readEvents([
    { eventId: '1', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED', workflowExecutionStartedEventAttributes: {} },
    { eventId: '2', eventTime: '2027-01-01T10:00:00Z', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED', workflowExecutionCompletedEventAttributes: { result: payload({ shipped: true }) } },
  ])
  assertEquals(runOutcome(done), { kind: 'completed', result: { shipped: true }, at: '2027-01-01T10:00:00Z' })
  const opaque = readEvents([{ eventId: '2', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED', workflowExecutionCompletedEventAttributes: { result: { payloads: [{ metadata: { encoding: btoa('binary/protobuf') }, data: 'AAAA' }] } } }])
  assertEquals(runOutcome(opaque), { kind: 'completed', opaqueResult: true })
  const failed = readEvents([{
    eventId: '9',
    eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_FAILED',
    workflowExecutionFailedEventAttributes: {
      failure: { message: 'Activity task failed', activityFailureInfo: { activityType: { name: 'ChargeCard' } }, cause: { message: 'card declined', applicationFailureInfo: { type: 'CardDeclined', nonRetryable: true } } },
    },
  }])
  assertEquals(runOutcome(failed), {
    kind: 'failed',
    failure: [{ message: 'Activity task failed', source: 'activity ChargeCard' }, { message: 'card declined', type: 'CardDeclined', nonRetryable: true }],
  })
  const terminated = readEvents([{ eventId: '4', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_TERMINATED', workflowExecutionTerminatedEventAttributes: { reason: 'stuck' } }])
  assertEquals(runOutcome(terminated), { kind: 'terminated', detail: 'stuck' })
  assertEquals(runOutcome(readEvents([{ eventId: '1', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED' }])), null)
  assertEquals(failureChain({ timeoutFailureInfo: { timeoutType: 'TIMEOUT_TYPE_START_TO_CLOSE' } }), [{ message: 'StartToClose timeout', source: 'StartToClose timeout' }])
})

Deno.test('filterHistory narrows by text and to failures', () => {
  const events = readEvents([
    { eventId: '1', eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED' },
    { eventId: '2', eventType: 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED' },
    { eventId: '3', eventType: 'EVENT_TYPE_ACTIVITY_TASK_FAILED' },
  ])
  const summary = (e: { id: number }) => (e.id === 2 ? 'ChargeCard scheduled' : '')
  assertEquals(filterHistory(events, { summary }).length, 3)
  assertEquals(filterHistory(events, { failures: true, summary }).map((e) => e.id), [3])
  assertEquals(filterHistory(events, { q: 'chargecard', summary }).map((e) => e.id), [2])
  assertEquals(filterHistory(events, { q: 'activity', summary }).map((e) => e.id), [2, 3])
  assertEquals(filterHistory(events, { q: '1', summary }).map((e) => e.id), [1])
})

Deno.test('containerConfig carries references and never a literal value', () => {
  const c = containerConfig({
    name: 'worker',
    image: 'r/orders:1.9.0',
    env: [
      { name: 'ADDR', value: 'temporal:7233' },
      { name: 'SECRET', valueFrom: { secretKeyRef: { name: 'temporal-w-orders', key: 'client-secret' } } },
      { name: 'LEVEL', valueFrom: { configMapKeyRef: { name: 'cfg', key: 'level' } } },
      { name: 'POD', valueFrom: { fieldRef: { fieldPath: 'metadata.name' } } },
      {},
    ],
    envFrom: [{ secretRef: { name: 'extra' }, prefix: 'X_' }, { configMapRef: { name: 'shared' } }, {}],
    resources: { requests: { cpu: '250m', memory: '512Mi' }, limits: { memory: '1Gi' } },
  })
  assertEquals(c.env, [
    { name: 'ADDR', source: 'literal' },
    { name: 'SECRET', source: 'secret', ref: 'temporal-w-orders/client-secret' },
    { name: 'LEVEL', source: 'configmap', ref: 'cfg/level' },
    { name: 'POD', source: 'field', ref: 'metadata.name' },
  ])
  assertEquals(JSON.stringify(c).includes('temporal:7233'), false)
  assertEquals(c.envFrom, [{ kind: 'secret', name: 'extra', prefix: 'X_' }, { kind: 'configmap', name: 'shared' }])
  assertEquals([c.requests, c.limits], ['cpu 250m · memory 512Mi', 'memory 1Gi'])
})

Deno.test('rolloutOf reads a Deployment', () => {
  const d = (spec: number, st: Record<string, unknown>, gen = 1) => ({ metadata: { name: 'orders', generation: gen }, spec: { replicas: spec }, status: { observedGeneration: 1, ...st } })
  assertEquals(rolloutOf(d(2, { replicas: 2, readyReplicas: 2, updatedReplicas: 2, availableReplicas: 2 })).state, 'complete')
  assertEquals(rolloutOf(d(2, { replicas: 3, readyReplicas: 2, updatedReplicas: 1 })).state, 'progressing')
  assertEquals(rolloutOf(d(2, { replicas: 2, readyReplicas: 2, updatedReplicas: 2 }, 2)).state, 'progressing')
  assertEquals(rolloutOf(d(2, { replicas: 2, readyReplicas: 1, updatedReplicas: 2 })).state, 'degraded')
  assertEquals(rolloutOf(d(0, {})).state, 'scaled-to-zero')
  const stuck = rolloutOf(d(2, { replicas: 2, updatedReplicas: 1, conditions: [{ type: 'Progressing', status: 'False', message: 'deadline exceeded' }] }))
  assertEquals([stuck.state, stuck.message], ['degraded', 'deadline exceeded'])
})

Deno.test('workerEvents keeps the worker’s own, warnings first', () => {
  const ev = (name: string, obj: string, type: string, at: string) => ({ metadata: { name }, type, reason: 'R', message: 'm', lastTimestamp: at, involvedObject: { kind: 'Pod', name: obj } })
  const rows = workerEvents([
    ev('a', 'orders-abc', 'Normal', '2027-01-01T10:00:00Z'),
    ev('b', 'orders', 'Warning', '2027-01-01T09:00:00Z'),
    ev('c', 'ordersx', 'Warning', '2027-01-01T11:00:00Z'),
    ev('d', 'billing-1', 'Normal', '2027-01-01T11:00:00Z'),
  ], { application: 'orders', name: 'orders' })
  assertEquals(rows.map((r) => r.key), ['b', 'a'])
  assertEquals(rows[0].warning, true)
})

Deno.test('parseRunInput and inputSkeleton', () => {
  assertEquals(parseRunInput('  '), { ok: true })
  assertEquals(parseRunInput('{"a":1}'), { ok: true, input: { a: 1 } })
  assertEquals(parseRunInput('[1]').ok, false)
  assertEquals(parseRunInput('{oops').ok, false)
  assertEquals(JSON.parse(inputSkeleton({ properties: { orderId: { type: 'string' }, amount: { type: 'number' }, mode: { enum: ['fast', 'slow'] }, ok: { type: 'boolean' } } })), { orderId: '', amount: 0, mode: 'fast', ok: false })
  assertEquals(inputSkeleton(undefined), '')
})

Deno.test('the worker view carries its conditions and versioning; a group its repository', () => {
  const v = workerView({
    metadata: { name: 'orders', namespace: 'shop-dev' },
    spec: { parameters: { application: 'orders', versioning: 'build-id' } },
    status: { conditions: [{ type: 'Ready', status: 'False', reason: 'Unavailable', message: 'no client', lastTransitionTime: '2027-01-01T00:00:00Z' }, { status: 'True' }] },
  })
  assertEquals(v.versioning, 'build-id')
  assertEquals(v.conditions, [{ type: 'Ready', status: 'False', reason: 'Unavailable', message: 'no client', since: '2027-01-01T00:00:00Z' }])
  assertEquals(workerView({ metadata: { name: 'x', namespace: 'n' } }).conditions, undefined)
  const withRepo = groupWorkers([dw('shop-dev', 'orders', 'True')], {
    applications: [{ metadata: { name: 'orders', labels: { 'adhar.io/workload': 'durable-worker' } }, spec: { parameters: { project: 'shop', source: { repoURL: 'https://g.test/shop/orders.git' } } } }],
  })
  assertEquals(withRepo[0].repoUrl, 'https://g.test/shop/orders.git')
  assertEquals(groups[0].repoUrl, undefined)
})
