import { assert, assertEquals } from 'jsr:@std/assert@1'
import type { CloudEvent } from '../bus.ts'
import type { KubeObject } from '../k8s/sa-watch.ts'
import { eventId, type RecorderDeps, WorkflowRecorder } from './recorder.ts'

/**
 * W4-C3: the recorder puts Argo run transitions and waiting approvals on the
 * platform bus (adhar platform/events/CONTRACT.md, `adhar.workflow`), with
 * the deterministic ids taxonomy.go names, the namespace's hierarchy and
 * `engine: argo` — and the bus never decides whether a notification goes out.
 */

function recorder(over: Partial<RecorderDeps> = {}) {
  const events: CloudEvent[] = []
  const notified: string[] = []
  const deps: RecorderDeps = {
    emit: (_t, doc) => {
      notified.push(doc.title)
      return Promise.resolve()
    },
    tenantOf: () => 'acme',
    usersByName: (names) => Promise.resolve(names.some((n) => n.includes('ana')) ? ['u-ana'] : []),
    groupMembers: () => Promise.resolve([]),
    now: () => Date.parse('2026-12-10T10:00:00Z'),
    log: () => {},
    publish: (e) => events.push(e),
    hierarchyOf: (ns) => (ns === 'shop-dev' ? { organisation: 'acme', project: 'shop', environment: 'dev' } : {}),
    source: '/adhar/adhar/adhar-console',
    ...over,
  }
  return { r: new WorkflowRecorder(deps), events, notified }
}

const run = (phase: string, uid = 'u-1'): KubeObject => ({
  kind: 'PartialObjectMetadata',
  metadata: {
    uid,
    name: 'nightly-x',
    namespace: 'shop-dev',
    labels: { 'workflows.argoproj.io/phase': phase, 'workflows.argoproj.io/workflow-template': 'nightly', 'workflows.argoproj.io/cron-workflow': 'nightly-cron' },
    annotations: { 'adhar.io/submitted-by': 'oidc:ana' },
  },
})

Deno.test('each transition is one run event with the deterministic id, the namespace\'s hierarchy and engine argo', async () => {
  const { r, events } = recorder()
  await r.onRun(run('Pending'), false)
  await r.onRun(run('Running'), false)
  await r.onRun(run('Running'), false)
  await r.onRun(run('Failed'), false)
  assertEquals(events.map((e) => e.type), ['io.adhar.workflow.run.started', 'io.adhar.workflow.run.failed'])
  const failed = events[1]
  assertEquals(failed.id, await eventId('u-1', 'Failed'))
  assertEquals(failed.subject, 'shop-dev/nightly-x')
  assertEquals(failed.data, { template: 'nightly', trigger: 'cron', submitter: 'oidc:ana' })
  assertEquals([failed.adharorganisation, failed.adharproject, failed.adharenvironment, failed.adharcorrelationid, failed.engine], ['acme', 'shop', 'dev', 'u-1', 'argo'])
  assertEquals([failed.source, failed.time], ['/adhar/adhar/adhar-console', '2026-12-10T10:00:00.000Z'])
})

Deno.test('a run first seen finished still started; Error is errored; priming says nothing', async () => {
  const { r, events } = recorder()
  await r.onRun(run('Succeeded', 'u-2'), true)
  assertEquals(events.length, 0, 'a baseline is not news')
  await r.onRun(run('Error', 'u-3'), false)
  assertEquals(events.map((e) => e.type), ['io.adhar.workflow.run.started', 'io.adhar.workflow.run.errored'])
  assertEquals(events[0].id, await eventId('u-3', 'Running'), 'the id a Running sighting would have had')
  await r.onRun(run('Succeeded', 'u-4'), false)
  assertEquals(events.slice(2).map((e) => e.type), ['io.adhar.workflow.run.started', 'io.adhar.workflow.run.succeeded'])
})

Deno.test('a bus that throws never stops the notification', async () => {
  const { r, notified } = recorder({ publish: () => { throw new Error('bridge gone') } })
  await r.onRun(run('Failed'), false)
  assertEquals(notified.length, 1)
})

const approvalRun = (approvers: string): KubeObject => ({
  metadata: { uid: 'r-1', name: 'release', namespace: 'shop-dev' },
  status: { nodes: { 'release-42': { id: 'release-42', type: 'Suspend', phase: 'Running', inputs: { parameters: [{ name: 'question', value: 'Ship 1.2?' }, { name: 'approvers', value: approvers }] } } } },
} as unknown as KubeObject)

Deno.test('a waiting approval is on the bus once, even while its approvers do not resolve yet', async () => {
  const { r, events, notified } = recorder()
  const w = approvalRun('nobody-resolves')
  await r.onApprovals(w)
  await r.onApprovals(w)
  assertEquals(notified.length, 0, 'the notification waits for its approvers')
  assertEquals(events.length, 1)
  const e = events[0]
  assertEquals([e.type, e.subject, e.id], ['io.adhar.workflow.approval.requested', 'shop-dev/release/release-42', await eventId('r-1', 'release-42')])
  assertEquals(e.data, { question: 'Ship 1.2?', approvers: ['nobody-resolves'] })
  assert(e.adharproject === 'shop')
})
