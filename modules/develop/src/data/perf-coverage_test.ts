import { assertEquals } from 'jsr:@std/assert@1'
import { type ApplicationLike, defaultNewTestApp, perfCoverage, repoNameOf, workloadsByRepo } from './perf-coverage.ts'

// The six Applications on the Civo cluster (2026-12-16), reduced to what is read.
const civo: ApplicationLike[] = [
  {
    metadata: { name: 'bat-job', labels: { 'adhar.io/workload': 'batch' } },
    spec: {
      parameters: {
        type: 'batch',
        source: { repoURL: 'https://gitea.hub.adhar.io/adhar/bat-job.git' },
      },
    },
  },
  {
    metadata: { name: 'deno-func', labels: { 'adhar.io/workload': 'function' } },
    spec: {
      parameters: {
        type: 'function',
        source: { repoURL: 'https://gitea.hub.adhar.io/adhar/deno-func.git' },
      },
    },
  },
  {
    metadata: { name: 'gateway-service' },
    spec: {
      parameters: {
        type: 'service',
        source: { repoURL: 'https://gitea.hub.adhar.io/adhar/gateway-service.git' },
      },
    },
  },
  {
    metadata: { name: 'reactapp' },
    spec: {
      parameters: {
        type: 'web',
        source: { repoURL: 'https://gitea.hub.adhar.io/adhar/reactapp.git' },
      },
    },
  },
  {
    metadata: { name: 'transaction-service' },
    spec: {
      parameters: {
        type: 'service',
        source: { repoURL: 'https://gitea.hub.adhar.io/adhar/transaction-service.git' },
      },
    },
  },
  {
    metadata: { name: 'workflow', labels: { 'adhar.io/workload': 'durable-worker' } },
    spec: {
      parameters: {
        type: 'worker',
        source: { repoURL: 'https://gitea.hub.adhar.io/adhar/workflow.git' },
      },
    },
  },
]
const repos = civo.map((a) => ({ name: a.metadata.name }))
const tests = [{ repo: 'reactapp' }, { repo: 'gateway-service' }, { repo: 'transaction-service' }, {
  repo: 'transaction-service',
}]

Deno.test('every application repository is listed: tested, untested, or not load-testable and why', () => {
  const c = perfCoverage(repos, tests, workloadsByRepo(civo))
  assertEquals(c.map((x) => [x.app, x.state, x.tests]), [
    ['gateway-service', 'tested', 1],
    ['reactapp', 'tested', 1],
    ['transaction-service', 'tested', 2],
    ['deno-func', 'untested', 0],
    ['bat-job', 'not-load-testable', 0],
    ['workflow', 'not-load-testable', 0],
  ])
  assertEquals(c.find((x) => x.app === 'workflow')?.reason?.startsWith('A Temporal worker'), true)
  assertEquals(c.find((x) => x.app === 'bat-job')?.reason?.startsWith('A batch job'), true)
  assertEquals(c.find((x) => x.app === 'deno-func')?.workload, 'function')
})

Deno.test('a new test defaults to the first application that should have one', () => {
  assertEquals(
    defaultNewTestApp(perfCoverage(repos, tests, workloadsByRepo(civo)), repos),
    'deno-func',
  )
  // Every load-testable app has a test: not a batch job or a worker.
  const all = [...tests, { repo: 'deno-func' }]
  assertEquals(
    defaultNewTestApp(perfCoverage(repos, all, workloadsByRepo(civo)), repos),
    'deno-func',
  )
})

Deno.test('the workload comes from the label, else the type, and is matched by repository', () => {
  const w = workloadsByRepo([
    {
      metadata: { name: 'nightly' },
      spec: { parameters: { type: 'batch', source: { repoURL: 'https://g/x/nightly-jobs.git/' } } },
    },
    { metadata: { name: 'orders-worker' }, spec: { parameters: { type: 'worker' } } },
  ])
  assertEquals(w.get('nightly-jobs'), 'batch')
  assertEquals(w.get('nightly'), 'batch')
  assertEquals(w.get('orders-worker'), 'durable-worker')
  assertEquals(repoNameOf('https://g/x/shop.git'), 'shop')
  assertEquals(repoNameOf(undefined), undefined)
})

Deno.test('a repository with no Application, or tests in a worker repo, is reported as it is', () => {
  const c = perfCoverage(
    [{ name: 'unknown' }, { name: 'workflow' }],
    [{ repo: 'workflow' }],
    workloadsByRepo(civo),
  )
  assertEquals(c.map((x) => [x.app, x.state]), [['workflow', 'tested'], ['unknown', 'untested']])
})
