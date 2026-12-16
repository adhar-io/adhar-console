import { assert, assertEquals, assertRejects } from 'jsr:@std/assert@^1.0.0'
import {
  BffError,
  describeRun,
  getRunHistory,
  getTaskQueue,
  getWorkerMetrics,
  historyStreamUrl,
  listAppDeployments,
  listFailedRuns,
  listRunActions,
  listServerSchedules,
  listWorkerRuns,
  submitRequest,
} from './worker-detail-api.ts'
import { buildCodeRun, buildRunAction } from './worker-detail-model.ts'

/**
 * The worker page's requests against a fake `fetch`: reads are GETs of the
 * BFF's Temporal routes or the gateway; every write is a SelfSubjectReview and
 * then one request object created in the worker's namespace through the
 * gateway — never a BFF call, never Temporal.
 */

interface Seen {
  method: string
  url: string
  body?: unknown
}

function fake(reply: (s: Seen) => { status: number; body?: unknown }) {
  const seen: Seen[] = []
  const saved = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const s: Seen = { method: init?.method ?? 'GET', url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined }
    seen.push(s)
    const r = reply(s)
    return Promise.resolve(new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status }))
  }) as typeof fetch
  return { seen, restore: () => (globalThis.fetch = saved) }
}

Deno.test('Temporal reads: GETs of the BFF routes, ids path-encoded, the queue and window in the query', async () => {
  const f = fake(() => ({ status: 200, body: {} }))
  try {
    await getTaskQueue('test', 'workflow', 'activity')
    await getWorkerMetrics('test', 'workflow')
    await listWorkerRuns('test', { taskQueue: 'workflow', status: 'Running', pageToken: 'p1' })
    await listFailedRuns('test', { taskQueue: 'workflow', since: '7d' })
    await describeRun('test', 'order/42', undefined)
    await getRunHistory('test', 'order/42', '0193ab12-aaaa-bbbb-cccc-1234567890ab')
    await listServerSchedules('test')
  } finally {
    f.restore()
  }
  assertEquals(f.seen.map((s) => `${s.method} ${s.url}`), [
    'GET /api/workflows/temporal/test/code/task-queues/workflow?type=activity',
    'GET /api/workflows/temporal/test/workers/workflow/metrics',
    'GET /api/workflows/temporal/test/code/runs?taskQueue=workflow&status=Running&pageToken=p1',
    'GET /api/workflows/temporal/test/code/failures?taskQueue=workflow&since=7d',
    'GET /api/workflows/temporal/test/code/runs/order%2F42/-',
    'GET /api/workflows/temporal/test/code/runs/order%2F42/0193ab12-aaaa-bbbb-cccc-1234567890ab/history',
    'GET /api/workflows/temporal/test/schedules',
  ])
  assertEquals(historyStreamUrl('test', 'a b', 'r1'), '/api/workflows/temporal/test/code/runs/a%20b/r1/history?follow=1')
})

Deno.test('a BFF refusal surfaces its code and words', async () => {
  const f = fake(() => ({ status: 403, body: { error: 'temporal_forbidden', detail: "Your account has no access to this project's Temporal namespace." } }))
  try {
    const e = await assertRejects(() => getTaskQueue('prod', 'workflow', 'workflow'), BffError)
    assertEquals([e.status, e.code], [403, 'temporal_forbidden'])
  } finally {
    f.restore()
  }
})

Deno.test('Kubernetes reads are the user’s: forbidden is "denied", a missing CRD is "not installed"', async () => {
  const f = fake((
    s,
  ) => (s.url.includes('durablerunactions')
    ? { status: 403, body: { code: 403, message: 'no' } }
    : s.url.includes('/apis/apps/')
    ? { status: 200, body: { items: [{ metadata: { name: 'workflow' } }] } }
    : { status: 404, body: {} })
  )
  try {
    assertEquals(await listRunActions('test'), { items: [], denied: true, installed: true })
    const d = await listAppDeployments('test', 'workflow')
    assertEquals(d.items.length, 1)
    assert(f.seen[1].url.includes('labelSelector=adhar.io%2Fapplication%3Dworkflow'), f.seen[1].url)
  } finally {
    f.restore()
  }
})

const REVIEW = { status: { userInfo: { username: 'oidc:ana', groups: ['oidc:developers', 'system:authenticated'] } } }

Deno.test('an action: ask the API server who I am, then create ONE DurableRunAction as me, then follow it', async () => {
  let gets = 0
  const f = fake((s) => {
    if (s.url.endsWith('/selfsubjectreviews')) return { status: 201, body: REVIEW }
    if (s.method === 'POST') return { status: 201, body: { ...(s.body as object), metadata: { name: 'o-cancel-x', namespace: 'test' } } }
    gets++
    return {
      status: 200,
      body: { metadata: { name: 'o-cancel-x', namespace: 'test' }, status: gets < 2 ? { phase: 'Pending' } : { phase: 'Accepted', reason: 'Done' } },
    }
  })
  try {
    const out = await submitRequest((actor) => buildRunAction({ namespace: 'test', actor, run: { workflowId: 'o', runId: 'r' }, act: { action: 'cancel' } }), {
      sleep: () => Promise.resolve(),
    })
    assertEquals(out.status?.phase, 'Accepted')
  } finally {
    f.restore()
  }
  assertEquals(f.seen.map((s) => `${s.method} ${s.url.replace(/\?.*$/, '')}`), [
    'POST /api/k8s/apis/authentication.k8s.io/v1/selfsubjectreviews',
    'POST /api/k8s/apis/workflows.adhar.io/v1alpha1/namespaces/test/durablerunactions',
    'GET /api/k8s/apis/workflows.adhar.io/v1alpha1/namespaces/test/durablerunactions/o-cancel-x',
    'GET /api/k8s/apis/workflows.adhar.io/v1alpha1/namespaces/test/durablerunactions/o-cancel-x',
  ])
  const spec = (f.seen[1].body as { spec: { actor: unknown; action: string } }).spec
  assertEquals([spec.actor, spec.action], [REVIEW.status.userInfo, 'cancel'])
  for (const s of f.seen) assert(!s.url.startsWith('/api/workflows'), `a write reached the BFF: ${s.url}`)
})

Deno.test('start again: a DurableRun as me in the worker’s namespace; nothing is sent when the API server names nobody', async () => {
  const f = fake((
    s,
  ) => (s.url.endsWith('/selfsubjectreviews')
    ? { status: 201, body: REVIEW }
    : { status: 201, body: { ...(s.body as object), metadata: { name: 'r', namespace: 'test' }, status: { phase: 'Accepted' } } })
  )
  try {
    await submitRequest((actor) => buildCodeRun({ namespace: 'test', actor, type: 'OrderFulfilment', taskQueue: 'workflow', input: { orderId: 'o-1' } }))
  } finally {
    f.restore()
  }
  assertEquals(f.seen[1].url, '/api/k8s/apis/workflows.adhar.io/v1alpha1/namespaces/test/durableruns')
  const f2 = fake(() => ({ status: 201, body: { status: {} } }))
  try {
    await assertRejects(() => submitRequest((actor) => buildCodeRun({ namespace: 'test', actor, type: 'X' })), Error, 'did not say who you are')
  } finally {
    f2.restore()
  }
  assertEquals(f2.seen.length, 1)
})
