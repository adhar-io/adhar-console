import { assert, assertEquals, assertFalse, assertThrows } from 'jsr:@std/assert@^1.0.0'
import {
  actionGate,
  actionsOn,
  buildCodeRun,
  buildDefinitionRun,
  buildRunAction,
  causeOf,
  durableScore,
  durationSec,
  type FailedRunIn,
  failuresOfWorker,
  formatRunParam,
  fullRunHref,
  type GateInput,
  groupFailures,
  imageVersion,
  liveHealth,
  mergeRuns,
  normaliseMessage,
  parseRunParam,
  readRunSummaries,
  readTaskQueue,
  staffOrOrgAdmin,
  triggerNow,
  validatePayload,
  versionRows,
  workerDeployment,
  workerSchedules,
} from './worker-detail-model.ts'
import { runView, workerView } from './workers-model.ts'

/**
 * The worker page's model, against the shapes the live cluster and Temporal
 * return (DurableWorker `workflow` in test on the Civo cluster; Temporal's
 * protojson for DescribeTaskQueue and ListSchedules).
 */

const NOW = Date.parse('2026-12-16T06:00:00Z')
const ago = (ms: number) => new Date(NOW - ms).toISOString()

const WORKER = workerView({
  metadata: { name: 'workflow', namespace: 'test', labels: { 'adhar.io/application': 'workflow' } },
  spec: {
    parameters: {
      application: 'workflow',
      mode: 'worker',
      taskQueue: 'workflow',
      workflowTypes: [{
        name: 'OrderFulfilment',
        signals: [{ name: 'cancelOrder', schema: { type: 'object', properties: { reason: { type: 'string', maxLength: 500 } } } }],
      }],
    },
  },
  status: { catalog: { taskQueue: 'workflow', temporalNamespace: 'test' }, conditions: [{ type: 'Ready', status: 'True' }] },
})

/* ─────────────────────────── task queues and health ─────────────────────────── */

const QUEUE = {
  pollers: [
    { lastAccessTime: ago(5_000), identity: '1@workflow-7d9-abc', ratePerSecond: 100000, workerVersionCapabilities: { buildId: '', useVersioning: false } },
    { lastAccessTime: ago(600_000), identity: '1@workflow-old', ratePerSecond: 100000 },
    {
      lastAccessTime: ago(1_000),
      identity: '1@workflow-v2',
      deploymentOptions: { deploymentName: 'workflow', buildId: 'b42', workerVersioningMode: 'WORKER_VERSIONING_MODE_VERSIONED' },
    },
  ],
  stats: { approximateBacklogCount: '3', approximateBacklogAge: '7.5s', tasksAddRate: 0.4, tasksDispatchRate: 0.3 },
  versioningInfo: {
    currentDeploymentVersion: { deploymentName: 'workflow', buildId: 'b42' },
    rampingDeploymentVersion: { deploymentName: 'workflow', buildId: 'b43' },
    rampingVersionPercentage: 10,
  },
}

Deno.test('a task queue: pollers newest first with their builds, backlog stats, the routed version', () => {
  const q = readTaskQueue(QUEUE)
  assertEquals(q.pollers.map((p) => [p.identity, p.buildId ?? null, p.versioned]), [['1@workflow-v2', 'b42', true], ['1@workflow-7d9-abc', null, false], [
    '1@workflow-old',
    null,
    false,
  ]])
  assertEquals(q.stats, { backlog: 3, backlogAgeSec: 7.5, addRate: 0.4, dispatchRate: 0.3 })
  assertEquals([q.current, q.ramping], ['workflow.b42', { version: 'workflow.b43', percent: 10 }])
  assertEquals(readTaskQueue({}).pollers, [])
  assertEquals([durationSec('1.250s'), durationSec({ seconds: '2', nanos: 500_000_000 }), durationSec('soon')], [1.25, 2.5, undefined])
})

Deno.test('health: nobody polling workflow tasks is down; a long wait is degraded; fresh pollers and no wait are healthy', () => {
  const healthy = liveHealth({
    mode: 'worker',
    taskQueue: 'workflow',
    workflow: readTaskQueue({ pollers: QUEUE.pollers }),
    activity: readTaskQueue({ pollers: QUEUE.pollers }),
    now: NOW,
  })
  assertEquals(healthy.level, 'healthy')
  const stale = liveHealth({
    mode: 'worker',
    taskQueue: 'workflow',
    workflow: readTaskQueue({ pollers: [QUEUE.pollers[1]] }),
    activity: readTaskQueue({ pollers: QUEUE.pollers }),
    now: NOW,
  })
  assertEquals(stale.level, 'down')
  assert(stale.findings.some((f) => f.tone === 'bad' && f.text.includes('in the last 2 minutes')))
  const none = liveHealth({ mode: 'worker', taskQueue: 'workflow', workflow: readTaskQueue({}), activity: null, now: NOW })
  assertEquals(none.level, 'down')
  // A workflow task waiting 7.5 s is past the 5 s line.
  const slow = liveHealth({
    mode: 'worker',
    taskQueue: 'workflow',
    workflow: readTaskQueue(QUEUE),
    activity: readTaskQueue({ pollers: QUEUE.pollers }),
    now: NOW,
  })
  assertEquals(slow.level, 'degraded')
  // Activities: 7.5 s waits is only a warning (5 s / 30 s).
  const act = liveHealth({
    mode: 'worker',
    taskQueue: 'workflow',
    workflow: readTaskQueue({ pollers: QUEUE.pollers }),
    activity: readTaskQueue(QUEUE),
    now: NOW,
  })
  assertEquals(act.findings.find((f) => f.text.startsWith('The oldest activity'))?.tone, 'warn')
  const metrics = liveHealth({
    mode: 'worker',
    taskQueue: 'workflow',
    workflow: readTaskQueue({ pollers: QUEUE.pollers }),
    activity: readTaskQueue({ pollers: QUEUE.pollers }),
    metrics: { targets: 2, targetsUp: 1, activityScheduleToStartP95: 31, workflowScheduleToStartP95: null },
    now: NOW,
  })
  assertEquals(metrics.level, 'degraded')
  assert(metrics.findings.some((f) => f.text === '1 of 2 worker pods do not answer the metrics scrape.'))
  assertEquals(liveHealth({ mode: 'client', taskQueue: 'x', now: NOW }).level, 'client')
  assertEquals(liveHealth({ mode: 'worker', taskQueue: 'x', queueError: 'forbidden', now: NOW }).level, 'unknown')
})

/* ─────────────────────────── versions per environment ─────────────────────────── */

Deno.test('versions: each environment’s image, ready pods and builds, against the one before it', () => {
  const dep = (image: string, ready = 1) => ({
    metadata: { name: 'workflow', labels: { 'adhar.io/application': 'workflow' } },
    spec: { replicas: 1, template: { spec: { containers: [{ image }] } } },
    status: { readyReplicas: ready },
  })
  const A = 'harbor-core.adhar-system.svc.cluster.local/library/workflow@sha256:a23a35a2d798ab6692efda5af635371149c974b2f487e0bb399d7e738237dffa'
  const B = 'harbor-core.adhar-system.svc.cluster.local/library/workflow@sha256:ffff35a2d798ab6692efda5af635371149c974b2f487e0bb399d7e738237dffa'
  const rows = versionRows([
    { env: 'dev', namespace: 'dev', deployment: dep(B), queue: readTaskQueue(QUEUE), now: NOW },
    { env: 'test', namespace: 'test', deployment: dep(A), queue: readTaskQueue({ pollers: [QUEUE.pollers[0]] }), now: NOW },
    { env: 'prod', namespace: 'prod', deployment: dep(A, 0), now: NOW },
    { env: 'staging', namespace: 'staging', now: NOW },
  ])
  assertEquals(rows.map((r) => [r.env, r.image ?? null, r.ready ?? null, r.pollers, r.vsPrevious ?? null]), [
    ['dev', 'sha256:ffff35a2d798', 1, 2, null],
    ['test', 'sha256:a23a35a2d798', 1, 1, 'differs'],
    ['prod', 'sha256:a23a35a2d798', 0, 0, 'same'],
    ['staging', null, null, 0, 'unknown'],
  ])
  assertEquals(rows[0].buildIds, ['b42'])
  assertEquals([imageVersion('r/x:1.4.2'), imageVersion('localhost:5000/x'), imageVersion(undefined)], ['1.4.2', 'latest', undefined])
  const other = { ...dep(A), metadata: { name: 'workflow-cache', labels: { 'adhar.io/application': 'workflow' } } }
  assertEquals(workerDeployment([other, dep(B)], 'workflow')?.metadata.name, 'workflow')
})

/* ─────────────────────────── runs ─────────────────────────── */

Deno.test('runs: Temporal’s beside the DurableRun requests; refused requests are rows of their own', () => {
  const t = readRunSummaries({
    runs: [
      {
        workflowId: 'o-1',
        runId: '0193ab12-0000-0000-0000-000000000001',
        type: 'OrderFulfilment',
        status: 'Failed',
        startTime: '2026-12-16T01:00:00Z',
        taskQueue: 'workflow',
      },
      { workflowId: 'o-2', runId: '0193ab12-0000-0000-0000-000000000002', type: 'OrderFulfilment', status: 'Bogus', startTime: '2026-12-16T03:00:00Z' },
      { runId: 'no-wid' },
    ],
    nextPageToken: 'n',
  })
  assertEquals(t.nextPageToken, 'n')
  assertEquals(t.runs.map((r) => r.status), ['Failed', 'Unknown'])
  const reqs = [
    runView({
      metadata: { name: 'of-run-a', namespace: 'test', creationTimestamp: '2026-12-16T00:59:00Z' },
      spec: { actor: { username: 'oidc:ana' }, workflow: { type: 'OrderFulfilment' } },
      status: { phase: 'Accepted', workflowId: 'o-1' },
    }),
    runView({
      metadata: { name: 'of-run-b', namespace: 'test', creationTimestamp: '2026-12-16T02:00:00Z' },
      spec: { workflow: { type: 'OrderFulfilment' } },
      status: { phase: 'Refused', reason: 'InvalidRequest', message: 'amount must be > 0' },
    }),
    runView({
      metadata: { name: 'of-run-c', namespace: 'test', creationTimestamp: '2026-12-16T02:30:00Z' },
      spec: { workflow: { type: 'OrderFulfilment' } },
      status: { phase: 'Accepted', workflowId: 'o-9' },
    }),
  ]
  const merged = mergeRuns(t.runs, reqs)
  assertEquals(merged.map((r) => [r.workflowId, r.status, r.request?.actor ?? null]), [['o-2', 'Unknown', null], ['of-run-b', 'Refused', null], [
    'o-1',
    'Failed',
    'oidc:ana',
  ]])
  assertEquals(merged[1].request?.message, 'amount must be > 0')
})

Deno.test('the open run round-trips through the URL, slashes in the id included', () => {
  const p = formatRunParam({ workflowId: 'order/42:retry', runId: '0193ab12-aaaa-bbbb-cccc-1234567890ab' })
  assertEquals(parseRunParam(p), { workflowId: 'order/42:retry', runId: '0193ab12-aaaa-bbbb-cccc-1234567890ab' })
  assertEquals(parseRunParam(formatRunParam({ workflowId: 'x' })), { workflowId: 'x' })
  for (const bad of ['', 'x', '/r', 'x/not a run id', '%E0%A4%A/-']) assertEquals(parseRunParam(bad), null, bad)
  assertEquals(
    fullRunHref('test', { workflowId: 'a/b', runId: '0193ab12-aaaa-bbbb-cccc-1234567890ab' }),
    '/platform?section=workflow-runs&run=temporal%3Atest%2Fcode%2Fa%252Fb%2F0193ab12-aaaa-bbbb-cccc-1234567890ab',
  )
})

/* ─────────────────────────── gates ─────────────────────────── */

const RUNNING = { status: 'Running' } as const
const CLOSED = { status: 'Failed' } as const
const ALL = { createAction: true, createRun: true, workflowsAdmin: true }
const dev = (o: Partial<GateInput>): GateInput => ({
  action: 'cancel',
  run: RUNNING,
  tier: 'dev',
  org: 'adhar',
  caller: { username: 'oidc:ana', groups: ['oidc:developers'] },
  can: ALL,
  signals: 1,
  retryable: true,
  ...o,
})

Deno.test('gates: signal and cancel reach a running run with create durablerunactions; cancel asks once', () => {
  assertEquals(actionGate(dev({ action: 'cancel' })), { allowed: true, confirm: 'simple', needsReason: false })
  assertEquals(actionGate(dev({ action: 'signal' })).allowed, true)
  assertFalse(actionGate(dev({ action: 'signal', signals: 0 })).allowed)
  assertFalse(actionGate(dev({ action: 'cancel', run: CLOSED })).allowed)
  const denied = actionGate(dev({ action: 'cancel', can: { ...ALL, createAction: false } }))
  assertEquals([denied.allowed, denied.reason], [false, 'Acting on a run needs create durablerunactions in this namespace.'])
  assertEquals(actionGate(dev({ action: 'cancel', can: {} })).reason, 'Checking your access…')
  assertFalse(actionGate(dev({ action: 'cancel', run: { status: 'Refused' } })).allowed)
})

Deno.test('gates: terminate and reset need workflows-admin, a typed confirmation and a reason', () => {
  for (const action of ['terminate', 'reset'] as const) {
    assertEquals(actionGate(dev({ action })), { allowed: true, confirm: 'typed', needsReason: true })
    assertFalse(actionGate(dev({ action, can: { ...ALL, workflowsAdmin: false } })).allowed, action)
    assertFalse(actionGate(dev({ action, can: { ...ALL, workflowsAdmin: undefined } })).allowed, action)
  }
  // Reset can rewind a closed run; terminate cannot end one twice.
  assert(actionGate(dev({ action: 'reset', run: CLOSED })).allowed)
  assertFalse(actionGate(dev({ action: 'terminate', run: CLOSED })).allowed)
})

Deno.test('gates: in prod, terminate and reset only for platform staff or the organisation’s admins (P5)', () => {
  const prod = (groups: string[], action: 'terminate' | 'reset' | 'cancel' = 'terminate') =>
    actionGate(dev({ action, tier: 'prod', caller: { username: 'oidc:ana', groups } }))
  const dev1 = prod(['oidc:developers'])
  assertFalse(dev1.allowed)
  assertEquals(dev1.reason, "In a prod namespace only platform staff or the adhar organisation's admins may terminate a run (admission policy P5).")
  assert(prod(['oidc:org-adhar-admin']).allowed)
  assert(prod(['oidc:platform-engineer'], 'reset').allowed)
  assertFalse(prod(['oidc:org-other-admin'], 'reset').allowed)
  // Cancel is not destructive: P5 does not limit it.
  assert(prod(['oidc:developers'], 'cancel').allowed)
  assertFalse(actionGate(dev({ action: 'terminate', tier: 'prod', caller: undefined })).allowed)
  assertEquals([staffOrOrgAdmin(['oidc:org--admin'], ''), staffOrOrgAdmin(['oidc:platform-admin'], undefined)], [false, true])
})

Deno.test('gates: retry starts a closed run again only when its input can be read and runs may be started', () => {
  assertEquals(actionGate(dev({ action: 'retry', run: CLOSED })), { allowed: true, confirm: 'simple', needsReason: false })
  assertFalse(actionGate(dev({ action: 'retry', run: RUNNING })).allowed)
  assertFalse(actionGate(dev({ action: 'retry', run: CLOSED, retryable: false })).allowed)
  assertEquals(actionGate(dev({ action: 'retry', run: CLOSED, retryable: undefined })).reason, 'Reading the run’s input…')
  assertFalse(actionGate(dev({ action: 'retry', run: CLOSED, can: { ...ALL, createRun: false } })).allowed)
})

/* ─────────────────────────── request objects ─────────────────────────── */

const ACTOR = { username: 'oidc:ana', groups: ['oidc:developers', 'system:authenticated'] }

Deno.test('a run action is a code-scope DurableRunAction naming the caller exactly', () => {
  const o = buildRunAction({
    namespace: 'test',
    actor: ACTOR,
    run: { workflowId: 'Order/42', runId: 'r1' },
    act: { action: 'signal', name: ' cancelOrder ', payload: { reason: 'dup' } },
  })
  assertEquals(o.kind, 'DurableRunAction')
  assertEquals(o.metadata, { generateName: 'order-42-signal-', namespace: 'test', labels: { 'adhar.io/created-by': 'adhar-console' } })
  assertEquals(o.spec, {
    actor: ACTOR,
    run: { scope: 'code', workflowId: 'Order/42', runId: 'r1' },
    action: 'signal',
    signal: { name: 'cancelOrder', payload: { reason: 'dup' } },
  })
  assert(o.spec.actor.groups !== ACTOR.groups, 'a copy, not the caller’s array')
  const reset = buildRunAction({
    namespace: 'test',
    actor: ACTOR,
    run: { workflowId: 'o' },
    act: { action: 'reset', to: 'event', eventId: 8, excludeSignals: true },
    reason: ' bad deploy ',
  })
  assertEquals([reset.spec.reset, reset.spec.reason], [{ to: 'event', eventId: 8, excludeSignals: true }, 'bad deploy'])
  assertThrows(() => buildRunAction({ namespace: 'test', actor: ACTOR, run: { workflowId: 'o' }, act: { action: 'terminate' } }), Error, 'needs a reason')
  assertThrows(
    () => buildRunAction({ namespace: 'test', actor: ACTOR, run: { workflowId: 'o' }, act: { action: 'reset', to: 'event' }, reason: 'x' }),
    Error,
    'names that event',
  )
  assertEquals(buildRunAction({ namespace: 'test', actor: ACTOR, run: { workflowId: 'o' }, act: { action: 'cancel' } }).spec.reason, undefined)
})

Deno.test('start again: a DurableRun of the same type on the worker’s queue with the same input; trigger pins the definition', () => {
  const r = buildCodeRun({ namespace: 'test', actor: ACTOR, type: 'OrderFulfilment', taskQueue: 'workflow', input: { orderId: 'o-1' } })
  assertEquals([r.kind, r.spec.workflow, r.spec.input], ['DurableRun', { type: 'OrderFulfilment', taskQueue: 'workflow' }, { orderId: 'o-1' }])
  const hash = `sha256:${'a'.repeat(64)}`
  assertEquals(
    buildDefinitionRun({ namespace: 'test', actor: ACTOR, definition: 'workflow-smoke', specHash: hash, parameters: { orderId: 'x' } }).spec.definition,
    { name: 'workflow-smoke', specHash: hash },
  )
  assertThrows(() => buildDefinitionRun({ namespace: 'test', actor: ACTOR, definition: 'd', specHash: 'latest' }))
})

Deno.test('a signal payload is checked against the declared schema, $ref into the worker’s schemas included', () => {
  const schemas = {
    Reason: { type: 'object', required: ['reason'], properties: { reason: { type: 'string', maxLength: 5 }, n: { type: 'integer', minimum: 1 } } },
  }
  assertEquals(validatePayload({ reason: 'ok' }, { $ref: '#/schemas/Reason' }, schemas), [])
  assertEquals(validatePayload({ reason: 'too long', n: 0 }, { $ref: '#/schemas/Reason' }, schemas), [
    '$.reason must be at most 5 characters',
    '$.n must be ≥ 1',
  ])
  assertEquals(validatePayload({}, { $ref: '#/schemas/Reason' }, schemas), ['$.reason is required'])
  assertEquals(validatePayload('x', { type: 'object' }), ['$ must be an object'])
  assertEquals(validatePayload({ amount: 0 }, { type: 'object', properties: { amount: { type: 'number', exclusiveMinimum: 0 } } }), ['$.amount must be > 0'])
  assertEquals(validatePayload({ d: 'maybe' }, { type: 'object', properties: { d: { enum: ['approve', 'reject'] } } }), [
    '$.d must be one of "approve", "reject"',
  ])
  assertEquals(validatePayload({ x: 1 }, undefined), [])
})

Deno.test('the actions taken on the worker’s runs: code scope, its runs only, newest first', () => {
  const a = (name: string, wid: string, scope: string, at: string) => ({
    metadata: { name, creationTimestamp: at },
    spec: { actor: { username: 'oidc:bo' }, run: { scope, workflowId: wid }, action: 'cancel' },
    status: { phase: 'Accepted', reason: 'Done' },
  })
  const v = actionsOn([
    a('x1', 'o-1', 'code', '2026-12-16T01:00:00Z'),
    a('x2', 'o-1', 'canvas', '2026-12-16T02:00:00Z'),
    a('x3', 'o-2', 'code', '2026-12-16T03:00:00Z'),
    a('x4', 'zz', 'code', '2026-12-16T04:00:00Z'),
  ], new Set(['o-1', 'o-2']))
  assertEquals(v.map((x) => x.name), ['x3', 'x1'])
})

/* ─────────────────────────── failures ─────────────────────────── */

const failed = (wid: string, close: FailedRunIn['close'], closeTime = '2026-12-16T01:00:00Z', type = 'OrderFulfilment'): FailedRunIn => ({
  workflowId: wid,
  type,
  status: 'Failed',
  closeTime,
  close,
})

Deno.test('a run’s cause is the innermost application error, with the activity it happened in', () => {
  const c = causeOf(failed('o-1', {
    eventType: 'WorkflowExecutionFailed',
    chain: [
      { kind: 'activity', message: 'Activity task failed', activity: 'ChargeCard' },
      { kind: 'application', message: 'card 4111 declined for order 9f1c2b3a7d', type: 'PaymentDeclined', nonRetryable: true },
    ],
  }))
  assertEquals(c, {
    key: 'application|PaymentDeclined|ChargeCard|card … declined for order …',
    kind: 'application',
    title: 'PaymentDeclined in ChargeCard',
    message: 'card … declined for order …',
    nonRetryable: true,
  })
  const t = causeOf(
    failed('o-2', {
      eventType: 'WorkflowExecutionFailed',
      chain: [{ kind: 'activity', message: 'x', activity: 'Ship' }, { kind: 'timeout', message: 'activity StartToClose timeout', timeoutType: 'StartToClose' }],
    }),
  )
  assertEquals([t.kind, t.title], ['timeout', 'StartToClose timeout in Ship'])
  assertEquals(causeOf(failed('o-3', { eventType: 'WorkflowExecutionTimedOut', chain: [] })).key, 'timeout|Workflow')
  assertEquals(causeOf(failed('o-4', null)).kind, 'unreadable')
  const term = causeOf(
    failed('o-5', {
      eventType: 'WorkflowExecutionTerminated',
      chain: [{ kind: 'terminated', message: 'x' }],
      reason: 'terminate by oidc:ana (DurableRunAction o-5-terminate-abc): stuck on 3 retries',
    }),
  )
  assertEquals([term.key, term.actor, term.message], ['terminated', 'oidc:ana', 'stuck on … retries'])
})

Deno.test('failures group by cause, largest first; ids, numbers and quoted values do not split a cause', () => {
  const declined = (wid: string, order: string, at: string) =>
    failed(wid, {
      eventType: 'WorkflowExecutionFailed',
      chain: [{ kind: 'activity', message: 'a', activity: 'ChargeCard' }, {
        kind: 'application',
        message: `card declined for order ${order}`,
        type: 'PaymentDeclined',
      }],
    }, at)
  const groups = groupFailures([
    declined('o-1', '1001', '2026-12-16T01:00:00Z'),
    failed('o-2', { eventType: 'WorkflowExecutionTimedOut', chain: [] }, '2026-12-16T05:00:00Z'),
    declined('o-3', '1002', '2026-12-16T03:00:00Z'),
    declined('o-4', '"ORD-xyz"', '2026-12-16T02:00:00Z'),
  ])
  assertEquals(groups.map((g) => [g.cause.title, g.count]), [['PaymentDeclined in ChargeCard', 3], ['The run timed out (execution or run timeout)', 1]])
  assertEquals([groups[0].first, groups[0].last], ['2026-12-16T01:00:00Z', '2026-12-16T03:00:00Z'])
  assertEquals(groups[0].runs.map((r) => r.workflowId), ['o-3', 'o-4', 'o-1'])
  assertEquals(groups[0].types, { OrderFulfilment: 3 })
  // A different exception type in the same activity is a different cause.
  const two = groupFailures([
    declined('o-1', '1', 'a'),
    failed('o-9', {
      eventType: 'WorkflowExecutionFailed',
      chain: [{ kind: 'activity', message: 'a', activity: 'ChargeCard' }, { kind: 'application', message: 'card declined for order 1', type: 'GatewayDown' }],
    }),
  ])
  assertEquals(two.length, 2)
  assertEquals(normaliseMessage('id 0193ab12-aaaa-bbbb-cccc-1234567890ab took 12.5s'), 'id … took …s')
  assertEquals(failuresOfWorker([failed('a', null, 'x', 'OrderFulfilment'), failed('b', null, 'x', 'Other')], WORKER).map((r) => r.workflowId), ['a'])
})

/* ─────────────────────────── scorecard ─────────────────────────── */

Deno.test('the scorecard: the application’s durable signals from the scorer’s results', () => {
  const sc = {
    configured: true,
    lastRun: '2026-12-16T05:30:00Z',
    services: [
      { name: 'workflow', kind: 'package', score: 10, signals: [{ name: 'durable_failure_ratio', applicable: true, score: 0 }] },
      {
        name: 'workflow',
        kind: 'application',
        score: 82,
        grade: 'B',
        environment: 'prod',
        signals: [
          { name: 'argocd_health', applicable: true, score: 1 },
          { name: 'durable_failure_ratio', applicable: true, score: 0, detail: '12% failed (7 d)' },
          { name: 'durable_no_terminate', applicable: false, score: 0 },
          { name: 'durable_new_thing', applicable: true, score: 2 },
        ],
      },
    ],
  }
  const d = durableScore(sc, 'workflow')
  assertEquals([d.state, d.grade, d.environment], ['scored', 'B', 'prod'])
  assertEquals(d.signals.map((x) => [x.name, x.label, x.applicable, x.score]), [
    ['durable_failure_ratio', 'Failure ratio', true, 0],
    ['durable_no_terminate', 'No terminate in prod', false, 0],
    ['durable_new_thing', 'new thing', true, 1],
  ])
  assertEquals(durableScore(sc, 'nope').state, 'not-scored')
  assertEquals(durableScore({ configured: false }, 'workflow').state, 'no-scorer')
})

/* ─────────────────────────── schedules ─────────────────────────── */

Deno.test('schedules: those of definitions that start the worker’s types, beside what Temporal holds', () => {
  const hash = `sha256:${'b'.repeat(64)}`
  const def = (
    name: string,
    tasks: Array<{ name: string; workflow?: { type: string; taskQueue?: string } }>,
    schedules: unknown[],
    ann: Record<string, string> = {},
  ) => ({
    metadata: { name, namespace: 'test', annotations: ann },
    spec: { templates: [{ name: 'main', dag: { tasks } }], schedules },
  })
  const defs = [
    def('nightly', [{ name: 'fulfil', workflow: { type: 'OrderFulfilment', taskQueue: 'workflow' } }], [
      { name: 'run', cron: ['0 2 * * *'], timezone: 'Asia/Singapore', parameters: { orderId: 'n' } },
      { name: 'hourly', interval: [{ every: '1h', offset: '5m' }], paused: true },
      { bad: true },
    ], { 'adhar.io/spec-hash': hash, 'argocd.argoproj.io/tracking-id': 'x' }),
    def('other-queue', [{ name: 'f', workflow: { type: 'OrderFulfilment', taskQueue: 'elsewhere' } }], [{ name: 'run', cron: ['* * * * *'] }]),
    def('unrelated', [{ name: 'c' }], [{ name: 'run', cron: ['* * * * *'] }]),
  ]
  const server = [
    {
      scheduleId: 'adhar-nightly-run',
      info: {
        paused: false,
        futureActionTimes: ['2026-12-16T18:00:00Z', '2026-12-17T18:00:00Z'],
        notes: `adhar.io/spec-hash=sha256:${'c'.repeat(64)}`,
        recentActions: [{ actualTime: '2026-12-15T18:00:01Z', startWorkflowResult: { workflowId: 'w1', runId: 'r1' } }],
      },
    },
  ]
  const rows = workerSchedules(defs, server, WORKER)
  assertEquals(rows.map((r) => [r.id, r.timing, r.declaredPaused, r.drift ?? null]), [
    ['adhar-nightly-hourly', ['every 1h (offset 5m)'], true, 'missing'],
    ['adhar-nightly-run', ['cron 0 2 * * *'], false, 'stale'],
  ])
  const run = rows[1]
  assertEquals([run.timezone, run.starts, run.gitOwned, run.server?.next.length, run.server?.last?.workflowId], [
    'Asia/Singapore',
    ['OrderFulfilment'],
    true,
    2,
    'w1',
  ])
  assertEquals(triggerNow(run), { ok: true, definition: 'nightly', specHash: hash, parameters: { orderId: 'n' } })
  // Server not readable: nothing is judged.
  assertEquals(workerSchedules(defs, null, WORKER).map((r) => r.drift ?? null), [null, null])
  const unpinned =
    workerSchedules([def('smoke', [{ name: 'f', workflow: { type: 'OrderFulfilment' } }], [{ name: 'run', cron: ['0 * * * *'] }])], [], WORKER)[0]
  assertFalse(triggerNow(unpinned).ok)
})
