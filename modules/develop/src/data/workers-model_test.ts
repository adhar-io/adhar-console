import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import {
  actorFromReview,
  approvalBadge,
  approvalsOfWorker,
  approvalUpdates,
  buildApproval,
  COMMENT_MAX,
  decisionStepsFor,
  type DurableApprovalObj,
  type DurableRunObj,
  type DurableWorkerXR,
  groupWorkers,
  isDurableWorkerApp,
  parseWorkerRef,
  runBadge,
  runsOfWorker,
  workerDashboardUrl,
  workerView,
} from './workers-model.ts'

/** The template's DurableWorker (adhar-templates springboot-temporal-worker deploy/base/durableworker.yaml), as composed. */
const WORKER: DurableWorkerXR = {
  metadata: { name: 'orders-worker', namespace: 'shop-dev', labels: { 'adhar.io/application': 'orders-worker' }, creationTimestamp: '2026-12-07T09:00:00Z' },
  spec: {
    parameters: {
      application: 'orders-worker',
      mode: 'worker',
      taskQueue: 'orders-worker',
      workflowTypes: [{
        name: 'OrderFulfilment',
        signals: [{ name: 'cancelOrder' }],
        updates: [{
          name: 'approveOrder',
          schema: { type: 'object', required: ['actor', 'decision'], properties: { decision: { type: 'string', enum: ['approve', 'reject'] } } },
        }],
      }],
    },
  },
  status: {
    catalog: { taskQueue: 'orders-worker', temporalNamespace: 'shop-dev' },
    credentialSecret: 'temporal-w-orders-worker',
    conditions: [{ type: 'Synced', status: 'True' }, { type: 'Ready', status: 'True' }],
  },
}

const run = (name: string, type: string, status: DurableRunObj['status'] = {}, created = '2026-12-07T10:00:00Z', ns = 'shop-dev', taskQueue?: string): DurableRunObj => ({
  metadata: { name, namespace: ns, creationTimestamp: created },
  spec: { actor: { username: 'oidc:alice' }, workflow: { type, ...(taskQueue ? { taskQueue } : {}) } },
  status,
})

Deno.test('a worker: its Temporal namespace, task queue, credential and readiness', () => {
  const v = workerView(WORKER)
  assertEquals(v.key, 'shop-dev/orders-worker')
  assertEquals(v.temporalNamespace, 'shop-dev')
  assertEquals(v.taskQueue, 'orders-worker')
  assertEquals(v.credential, { secret: 'temporal-w-orders-worker', derived: false })
  assertEquals(v.health, 'ready')
  assertEquals(v.types.map((t) => t.name), ['OrderFulfilment'])
})

Deno.test('a worker the composition has not published yet: defaults the composition would use, and why it waits', () => {
  const v = workerView({
    metadata: { name: 'w', namespace: 'shop-test' },
    spec: { parameters: { application: 'orders' } },
    status: { conditions: [{ type: 'Synced', status: 'False', reason: 'ReconcileError', message: 'namespace shop-test is not wired for Temporal' }] },
  })
  assertEquals(v.taskQueue, 'orders') // §6.5: default = application
  assertEquals(v.temporalNamespace, 'shop-test')
  assertEquals(v.credential, { secret: 'temporal-w-w', derived: true })
  assertEquals(v.health, 'not-ready')
  assertEquals(v.message, 'namespace shop-test is not wired for Temporal')
  assertEquals(workerView({ metadata: { name: 'x', namespace: 'n' } }).health, 'pending')
  assertEquals(workerView({ metadata: { name: 'x', namespace: 'n', deletionTimestamp: 'now' } }).health, 'deleting')
})

Deno.test('the durable-worker label is what makes an Application one', () => {
  assert(isDurableWorkerApp({ metadata: { name: 'a', labels: { 'adhar.io/workload': 'durable-worker' } } }))
  assert(!isDurableWorkerApp({ metadata: { name: 'a', labels: { 'adhar.io/workload': 'batch' } } }))
  assert(!isDurableWorkerApp({ metadata: { name: 'a' } }))
})

Deno.test('grouping: one row per application, environments in promotion order, apps not deployed yet included', () => {
  const prod = { ...WORKER, metadata: { ...WORKER.metadata, namespace: 'shop-prod' } }
  const groups = groupWorkers([prod, WORKER], {
    envByNamespace: new Map([['shop-dev', 'dev'], ['shop-prod', 'prod']]),
    applications: [
      { metadata: { name: 'orders-worker', labels: { 'adhar.io/workload': 'durable-worker' } }, spec: { parameters: { project: 'shop' } } },
      { metadata: { name: 'billing-worker', labels: { 'adhar.io/workload': 'durable-worker' } }, spec: { parameters: { project: 'shop' } } },
      { metadata: { name: 'web', labels: {} } },
    ],
  })
  assertEquals(groups.map((g) => [g.application, g.project, g.pendingApp, g.cells.map((c) => c.env)]), [
    ['billing-worker', 'shop', true, []],
    ['orders-worker', 'shop', false, ['dev', 'prod']],
  ])
})

Deno.test('a worker ref is <namespace>/<name>', () => {
  assertEquals(parseWorkerRef('shop-dev/orders-worker'), { namespace: 'shop-dev', name: 'orders-worker' })
  assertEquals(parseWorkerRef('app:orders'), null)
  assertEquals(parseWorkerRef('nope'), null)
  assertEquals(parseWorkerRef(undefined), null)
})

Deno.test('runs: the types it declares, in its namespace, on its queue; newest first', () => {
  const v = workerView(WORKER)
  const runs = runsOfWorker(v, [
    run('a', 'OrderFulfilment', { phase: 'Done', reason: 'Succeeded' }, '2026-12-07T09:00:00Z'),
    run('b', 'OrderFulfilment', { phase: 'Accepted', workflowId: 'orderfulfilment-1', runId: 'r1' }, '2026-12-07T11:00:00Z'),
    run('c', 'SomethingElse'),
    run('d', 'OrderFulfilment', {}, '2026-12-07T12:00:00Z', 'shop-prod'),
    run('e', 'OrderFulfilment', {}, '2026-12-07T12:00:00Z', 'shop-dev', 'another-queue'),
    { metadata: { name: 'canvas', namespace: 'shop-dev' }, spec: { definition: { name: 'release' } } },
  ])
  assertEquals(runs.map((r) => r.name), ['b', 'a'])
  assert(runs[0].active)
  assert(!runs[1].active)
})

Deno.test('a run reads as what happened to it', () => {
  assertEquals(runBadge({ phase: 'Pending' }).kind, 'unknown')
  assertEquals(runBadge({ phase: 'Accepted' }).label, 'Running')
  assertEquals(runBadge({ phase: 'Done', reason: 'Succeeded' }).kind, 'healthy')
  assertEquals(runBadge({ phase: 'Done', reason: 'Failed' }).kind, 'failed')
  assertEquals(runBadge({ phase: 'Done', reason: 'TimedOut' }).label, 'Timed out')
  assertEquals(runBadge({ phase: 'Done', reason: 'Cancelled' }).kind, 'paused')
  assertEquals(runBadge({ phase: 'Refused', reason: 'NotDeclared' }).label, 'Refused: NotDeclared')
  assertEquals(approvalBadge({ phase: 'Pending' }).label, 'Pending')
  assertEquals(approvalBadge({ phase: 'Accepted' }).label, 'Recorded')
  assertEquals(approvalBadge({ phase: 'Refused', reason: 'NotSupported' }).label, 'Refused: NotSupported')
})

Deno.test('decision steps: an Update whose schema decides approve/reject, else one named for it', () => {
  assertEquals(approvalUpdates(WORKER.spec!.parameters!.workflowTypes![0]).map((u) => u.name), ['approveOrder'])
  assertEquals(approvalUpdates({ name: 'T', updates: [{ name: 'setAddress' }, { name: 'decideRefund' }] }).map((u) => u.name), ['decideRefund'])
  // A decision enum without both outcomes is not an approval.
  assertEquals(approvalUpdates({ name: 'T', updates: [{ name: 'approveLater', schema: { properties: { decision: { enum: ['later'] } } } }] }), [])
  const v = workerView(WORKER)
  assertEquals(decisionStepsFor(v, { type: 'OrderFulfilment' }), ['approveOrder'])
  assertEquals(decisionStepsFor(v, { type: 'Unknown' }), [])
})

Deno.test('approvals: code-first ones for this worker, pending first', () => {
  const v = workerView(WORKER)
  const runs = runsOfWorker(v, [run('b', 'OrderFulfilment', { phase: 'Accepted', workflowId: 'orderfulfilment-1', runId: 'r1' })])
  const a = (name: string, spec: DurableApprovalObj['spec'], status: DurableApprovalObj['status'] = {}, created = '2026-12-07T10:00:00Z', ns = 'shop-dev'): DurableApprovalObj => ({
    metadata: { name, namespace: ns, creationTimestamp: created },
    spec,
    status,
  })
  const out = approvalsOfWorker(v, [
    a('settled', { run: { scope: 'code', workflowId: 'orderfulfilment-1' }, node: 'approveOrder', decision: 'approve' }, { phase: 'Accepted' }, '2026-12-07T11:00:00Z'),
    a('waiting', { run: { scope: 'code', workflowId: 'orderfulfilment-1' }, node: 'approveOrder', decision: 'reject' }, {}, '2026-12-07T10:30:00Z'),
    a('by-step', { run: { scope: 'code', workflowId: 'gone' }, node: 'approveOrder', decision: 'approve' }, { phase: 'Refused', reason: 'NotSupported' }),
    a('canvas', { run: { scope: 'canvas', workflowId: 'orderfulfilment-1' }, node: 'approve', decision: 'approve' }),
    a('other-ns', { run: { scope: 'code', workflowId: 'orderfulfilment-1' }, node: 'approveOrder', decision: 'approve' }, {}, '2026-12-07T10:00:00Z', 'shop-prod'),
    a('other-step', { run: { scope: 'code', workflowId: 'x' }, node: 'somethingElse', decision: 'approve' }),
  ], runs)
  assertEquals(out.map((x) => x.name), ['waiting', 'settled', 'by-step'])
  assert(out[0].pending)
  assertEquals(out[0].decision, 'reject')
})

Deno.test('a decision is a DurableApproval naming the caller exactly, scope code', () => {
  const m = buildApproval({
    namespace: 'shop-dev',
    actor: { username: 'oidc:bob', groups: ['oidc:ws-team-acme.orders', 'system:authenticated'] },
    run: { workflowId: 'OrderFulfilment-1/x', runId: 'r1' },
    node: 'approveOrder',
    decision: 'approve',
    comment: '  ok  ',
  })
  assertEquals(m.apiVersion, 'workflows.adhar.io/v1alpha1')
  assertEquals(m.kind, 'DurableApproval')
  assertEquals(m.metadata.namespace, 'shop-dev')
  assertEquals(m.metadata.name, undefined)
  assertEquals(m.metadata.generateName, 'orderfulfilment-1-x-approve-')
  assertEquals(m.spec, {
    actor: { username: 'oidc:bob', groups: ['oidc:ws-team-acme.orders', 'system:authenticated'] },
    run: { scope: 'code', workflowId: 'OrderFulfilment-1/x', runId: 'r1' },
    node: 'approveOrder',
    decision: 'approve',
    comment: 'ok',
  })
  // The CRD caps the comment at 2 KiB; an empty one is left out.
  assertEquals(buildApproval({ namespace: 'n', actor: { username: 'u' }, run: { workflowId: 'w' }, node: 'n', decision: 'reject', comment: 'x'.repeat(5000) }).spec?.comment?.length, COMMENT_MAX)
  assertEquals('comment' in buildApproval({ namespace: 'n', actor: { username: 'u' }, run: { workflowId: 'w' }, node: 'n', decision: 'reject', comment: ' ' }).spec!, false)
})

Deno.test('the actor comes from the API server, groups included', () => {
  assertEquals(actorFromReview({ status: { userInfo: { username: 'oidc:bob', groups: ['oidc:a', 'system:authenticated', 7] } } }), { username: 'oidc:bob', groups: ['oidc:a', 'system:authenticated'] })
  assertEquals(actorFromReview({ status: { userInfo: { groups: ['x'] } } }), null)
  assertEquals(actorFromReview(null), null)
})

Deno.test('the worker links to its temporal-jvm application dashboard', () => {
  assertEquals(workerDashboardUrl('https://grafana.example.io/', { application: 'orders-worker', namespace: 'shop-dev' }), 'https://grafana.example.io/d/app-orders-worker?var-env=shop-dev')
  assertEquals(workerDashboardUrl('', { application: 'a', namespace: 'b' }), undefined)
})
