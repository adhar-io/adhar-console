import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { inferFamily, isDurableWorkerTemplate } from './templates.ts'
import { applicationManifest, applicationTypeOf, DASHBOARD_TYPES, dashboardTypeOf, WORKLOAD_LABEL } from './control-plane.ts'
import { scaffoldWorkload } from './scaffolder.ts'

/* ─── a Temporal worker template registers a durable worker (design 0029 §6.5, §10.3) ─── */

const WORKER_TEMPLATE = {
  metadata: {
    name: 'springboot-temporal-worker',
    tags: ['java', 'temporal', 'worker'],
    labels: { 'adhar.io/workload': 'durable-worker', 'adhar.io/dashboard-type': 'temporal-jvm' },
  },
}

Deno.test('durable-worker templates: by label, and by name when only the wizard id is known', () => {
  assert(isDurableWorkerTemplate('orders', { 'adhar.io/workload': 'durable-worker' }))
  assert(isDurableWorkerTemplate('springboot-temporal-worker'))
  assert(!isDurableWorkerTemplate('springboot-web-service', { 'adhar.io/workload': 'batch' }))
  assert(!isDurableWorkerTemplate('temporal-workers-guide'))
})

Deno.test('a worker template stays a backend in the catalogue: it deploys like a service', () => {
  assertEquals(inferFamily('springboot-temporal-worker', ['java', 'temporal'], WORKER_TEMPLATE.metadata.labels), 'service')
})

Deno.test('the template decides: label, then the wizard id only when the template is unreadable', () => {
  assertEquals(scaffoldWorkload(WORKER_TEMPLATE), 'durable-worker')
  assertEquals(scaffoldWorkload({ metadata: { name: 'orders', labels: { 'adhar.io/workload': 'durable-worker' } } }), 'durable-worker')
  assertEquals(scaffoldWorkload(null, { templateId: 'springboot-temporal-worker', tags: [] }), 'durable-worker')
  // A readable template that does not say so is not one, whatever the wizard says.
  assertEquals(scaffoldWorkload({ metadata: { name: 'springboot-web-service' } }, { templateId: 'springboot-temporal-worker' }), undefined)
  // Batch and function still win where they apply.
  assertEquals(scaffoldWorkload({ metadata: { name: 'x', labels: { 'adhar.io/workload': 'batch' } } }), 'batch')
})

Deno.test('a worker scaffold registers a `worker` Application labelled durable-worker', () => {
  assertEquals(applicationTypeOf(undefined, 'durable-worker'), 'worker')
  assertEquals(applicationTypeOf('temporal-jvm', 'durable-worker'), 'worker')
  // A dashboard alone does not make a workload.
  assertEquals(applicationTypeOf('temporal-jvm'), undefined)
  const m = applicationManifest({ name: 'orders-worker', project: 'shop', repoUrl: 'http://gitea/x.git', workload: 'durable-worker', dashboardType: 'temporal-jvm' })
  assertEquals(m.spec.parameters.type, 'worker')
  assertEquals(m.metadata.labels[WORKLOAD_LABEL], 'durable-worker')
  assertEquals(m.metadata.labels['adhar.io/dashboard-type'], 'temporal-jvm')
})

Deno.test('temporal-jvm is a dashboard type a template may declare', () => {
  assert((DASHBOARD_TYPES as readonly string[]).includes('temporal-jvm'))
  assertEquals(dashboardTypeOf(WORKER_TEMPLATE), 'temporal-jvm')
})
