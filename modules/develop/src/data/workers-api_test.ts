import { assertEquals, assertRejects } from 'jsr:@std/assert@^1.0.0'
import { decide, listApprovals, listDurableWorkers, listRuns, whoAmI } from './workers-api.ts'

/**
 * The requests against a fake Kubernetes gateway: `fetch` is what `kube`
 * calls, so these assert the method, path and body each one sends.
 */

interface Seen {
  method: string
  url: string
  body?: unknown
}

type Reply = { status: number; body?: unknown }

function fakeGateway(routes: Record<string, Reply>) {
  const seen: Seen[] = []
  const saved = globalThis.fetch
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const req: Seen = { method: init?.method ?? 'GET', url, body: init?.body ? JSON.parse(String(init.body)) : undefined }
    seen.push(req)
    const key = Object.keys(routes).filter((k) => `${req.method} ${url}`.startsWith(k)).sort((a, b) => b.length - a.length)[0]
    const r = key ? routes[key] : { status: 500, body: { message: `no route for ${req.method} ${url}` } }
    return Promise.resolve(new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status, statusText: String(r.status) }))
  }) as typeof fetch
  return { seen, restore: () => (globalThis.fetch = saved) }
}

const WORKERS = 'GET /api/k8s/apis/platform.adhar.io/v1alpha1'
const forbidden = { status: 403, body: { kind: 'Status', status: 'Failure', reason: 'Forbidden', code: 403, message: 'forbidden' } }
const notFound = { status: 404, body: { kind: 'Status', status: 'Failure', reason: 'NotFound', code: 404, message: 'not found' } }
const W = (ns: string) => ({ metadata: { name: 'orders-worker', namespace: ns } })

Deno.test('workers: one cluster-wide read when RBAC allows it', async () => {
  const g = fakeGateway({ [`${WORKERS}/durableworkers`]: { status: 200, body: { items: [W('shop-dev')] } } })
  try {
    const l = await listDurableWorkers(['shop-dev'])
    assertEquals([l.scope, l.items.length, l.installed], ['cluster', 1, true])
    assertEquals(g.seen.length, 1)
  } finally {
    g.restore()
  }
})

Deno.test('workers: per namespace when the cluster-wide read is refused, naming what stays hidden', async () => {
  const g = fakeGateway({
    [`${WORKERS}/durableworkers`]: forbidden,
    [`${WORKERS}/namespaces/shop-dev/durableworkers`]: { status: 200, body: { items: [W('shop-dev')] } },
    [`${WORKERS}/namespaces/shop-prod/durableworkers`]: forbidden,
  })
  try {
    const l = await listDurableWorkers(['shop-prod', 'shop-dev', 'shop-dev'])
    assertEquals([l.scope, l.items.length, l.denied], ['namespaces', 1, ['shop-prod']])
  } finally {
    g.restore()
  }
})

Deno.test('workers: a control plane without the XRD is "not installed", not an error', async () => {
  const g = fakeGateway({ [`${WORKERS}/durableworkers`]: notFound })
  try {
    assertEquals((await listDurableWorkers([])).installed, false)
  } finally {
    g.restore()
  }
})

Deno.test('runs and approvals: per namespace; no Temporal package is "not installed"; refused is "denied"', async () => {
  const g = fakeGateway({
    'GET /api/k8s/apis/workflows.adhar.io/v1alpha1/namespaces/shop-dev/durableruns': { status: 200, body: { items: [{ metadata: { name: 'r' } }] } },
    'GET /api/k8s/apis/workflows.adhar.io/v1alpha1/namespaces/shop-dev/durableapprovals': forbidden,
    'GET /api/k8s/apis/workflows.adhar.io/v1alpha1/namespaces/other/durableruns': notFound,
  })
  try {
    assertEquals(await listRuns('shop-dev'), { items: [{ metadata: { name: 'r' } }], installed: true, denied: false })
    assertEquals(await listApprovals('shop-dev'), { items: [], installed: true, denied: true })
    assertEquals(await listRuns('other'), { items: [], installed: false, denied: false })
  } finally {
    g.restore()
  }
})

Deno.test('a decision: ask the API server who I am, then create one DurableApproval as me', async () => {
  const g = fakeGateway({
    'POST /api/k8s/apis/authentication.k8s.io/v1/selfsubjectreviews': {
      status: 201,
      body: { status: { userInfo: { username: 'oidc:bob', groups: ['oidc:ws-team-acme.orders', 'system:authenticated'] } } },
    },
    'POST /api/k8s/apis/workflows.adhar.io/v1alpha1/namespaces/shop-dev/durableapprovals': { status: 201, body: { metadata: { name: 'x-approve-abcde' } } },
  })
  try {
    const out = await decide({ namespace: 'shop-dev', run: { workflowId: 'orderfulfilment-1', runId: 'r1' }, node: 'approveOrder', decision: 'approve', comment: 'ok' })
    assertEquals(out.metadata.name, 'x-approve-abcde')
    assertEquals(g.seen.map((s) => `${s.method} ${s.url}`), [
      'POST /api/k8s/apis/authentication.k8s.io/v1/selfsubjectreviews',
      'POST /api/k8s/apis/workflows.adhar.io/v1alpha1/namespaces/shop-dev/durableapprovals',
    ])
    assertEquals(g.seen[0].body, { apiVersion: 'authentication.k8s.io/v1', kind: 'SelfSubjectReview' })
    const body = g.seen[1].body as { spec: Record<string, unknown> }
    assertEquals(body.spec.actor, { username: 'oidc:bob', groups: ['oidc:ws-team-acme.orders', 'system:authenticated'] })
    assertEquals(body.spec.run, { scope: 'code', workflowId: 'orderfulfilment-1', runId: 'r1' })
  } finally {
    g.restore()
  }
})

Deno.test('no decision is sent when the API server will not say who the caller is', async () => {
  const g = fakeGateway({ 'POST /api/k8s/apis/authentication.k8s.io/v1/selfsubjectreviews': { status: 201, body: { status: {} } } })
  try {
    await assertRejects(() => whoAmI())
    await assertRejects(() => decide({ namespace: 'n', run: { workflowId: 'w' }, node: 'approveOrder', decision: 'reject' }))
    assertEquals(g.seen.filter((s) => s.url.includes('durableapprovals')).length, 0)
  } finally {
    g.restore()
  }
})
