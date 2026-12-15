import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@1'
import type { AccessCheck } from '@adhar/auth/server'
import type { K8sIdentity } from '../k8s/gateway.ts'
import { handleWorkflows, type WorkflowsDeps } from './handler.ts'
import { eventPath, parseTriggerBody, triggerError, triggerObjects, triggerSelector } from './triggers.ts'

/**
 * W4-C2 (design 0026 §7.2–§7.3): the console's triggers are the CLI's
 * (adhar platform/workflows/triggers.go) object for object, created AS THE
 * USER, never in production, and never half a bundle; the token is read
 * once, as the user, from the webhook's own Secret only.
 */

Deno.test('a webhook is the binding plus its sender bundle, exactly as the CLI builds it', () => {
  const objs = triggerObjects({ namespace: 'shop-dev', name: 'on-push', template: 'integration-suite', selector: 'payload.ref == "refs/heads/main"', params: { 'event-id': 'metadata["x-adhar-event-id"][0]', commit: 'payload.after' } })
  assertEquals(objs.map((o) => `${o.kind}/${(o.metadata as { name: string }).name}`), ['WorkflowEventBinding/on-push', 'ServiceAccount/on-push-webhook', 'Role/on-push-webhook', 'RoleBinding/on-push-webhook', 'Secret/on-push-webhook-token'])
  assertEquals(objs[0].spec, {
    event: { selector: 'discriminator == "on-push" && (payload.ref == "refs/heads/main")' },
    // Parameters sorted by name, as the Go builder sorts them.
    submit: { workflowTemplateRef: { name: 'integration-suite' }, arguments: { parameters: [{ name: 'commit', valueFrom: { event: 'payload.after' } }, { name: 'event-id', valueFrom: { event: 'metadata["x-adhar-event-id"][0]' } }] } },
  })
  assertEquals((objs[0].metadata as { labels: Record<string, string> }).labels, { 'adhar.io/trigger': 'webhook' })
  // The Role reads that ONE template and creates workflows; nothing else.
  assertEquals((objs[2] as { rules: unknown[] }).rules, [
    { apiGroups: ['argoproj.io'], resources: ['workflowtemplates'], resourceNames: ['integration-suite'], verbs: ['get'] },
    { apiGroups: ['argoproj.io'], resources: ['workfloweventbindings'], verbs: ['get', 'list'] },
    { apiGroups: ['argoproj.io'], resources: ['workflows'], verbs: ['create'] },
  ])
  assertEquals(objs[4].type, 'kubernetes.io/service-account-token')
  assert(!('data' in objs[4]) && !('stringData' in objs[4]), 'no secret material is written')
  // A cluster template: no namespaced read to grant.
  assertEquals((triggerObjects({ namespace: 'n', name: 'w', template: 't', clusterTemplate: true })[2] as { rules: unknown[] }).rules.length, 2)
})

Deno.test('a platform-event subscription is one binding on the adhar-bus discriminator', () => {
  const objs = triggerObjects({ namespace: 'shop', name: 'smoke-on-sync', template: 'smoke-test', eventType: 'io.adhar.delivery.package.synced', subject: 'shop/checkout-prod' })
  assertEquals(objs.length, 1)
  assertEquals((objs[0].spec as { event: { selector: string } }).event.selector, 'discriminator == "adhar-bus" && payload.type == "io.adhar.delivery.package.synced" && payload.subject == "shop/checkout-prod"')
  assertEquals((objs[0].metadata as { labels: Record<string, string> }).labels['adhar.io/trigger'], 'bus')
  // A quote in a subject cannot close the literal.
  assertEquals(triggerSelector({ namespace: 'n', name: 'x', template: 't', eventType: 'io.adhar.a.b.c', subject: 'a" || true || "' }), 'discriminator == "adhar-bus" && payload.type == "io.adhar.a.b.c" && payload.subject == "a\\" || true || \\""')
})

Deno.test('what the CLI refuses, the console refuses', () => {
  const ok = { namespace: 'shop-dev', name: 'on-push', template: 't' }
  assertEquals(triggerError(ok), null)
  assertStringIncludes(triggerError({ ...ok, name: 'x'.repeat(50) })!, 'at most 49')
  assertStringIncludes(triggerError({ ...ok, name: 'adhar-bus' })!, 'relay')
  assertStringIncludes(triggerError({ ...ok, template: '' })!, 'template')
  assertStringIncludes(triggerError({ ...ok, eventType: 'push' })!, 'platform event type')
  assertStringIncludes(triggerError({ ...ok, subject: 'x' })!, 'subject')
  assertStringIncludes(triggerError({ ...ok, params: { 'bad name': 'x' } })!, 'not a parameter name')
  assertStringIncludes(triggerError({ ...ok, params: { a: ' ' } })!, 'name the event field')
  const p = parseTriggerBody('shop-dev', { name: 'on-push', template: 't', parameters: ['commit=payload.after'] }, 'webhook')
  assert(p.ok && p.value.params?.commit === 'payload.after')
  assert(!parseTriggerBody('shop-dev', { name: 'on-push', template: 't', eventType: 'io.adhar.a.b.c' }, 'webhook').ok, 'a webhook takes no eventType')
  assert(!parseTriggerBody('shop-dev', { name: 'on-push', template: 't' }, 'bus').ok, 'a subscription names its event type')
  assertEquals(eventPath('shop-dev', 'on-push'), '/api/v1/events/shop-dev/on-push')
})

/* ─────────── the routes ─────────── */

interface W {
  allow: Set<string>
  tiers: Record<string, string | undefined>
  calls: Array<{ path: string; method: string; body?: unknown; query?: string }>
  argo: Array<{ path: string; body?: unknown }>
  records: string[]
  secret?: Record<string, unknown>
  failKind?: string
}

const ana: K8sIdentity = { token: 'kc-ana', user: { id: 'u-ana', name: 'Ana', email: 'ana@x.io', username: 'ana', groups: [] } }
const keyOf = (c: AccessCheck) => `${c.verb} ${c.resource}@${c.namespace ?? ''}`

function deps(w: W): WorkflowsDeps {
  return {
    identity: () => Promise.resolve(ana),
    verifyBearer: () => Promise.resolve(null),
    tenant: () => Promise.resolve('acme'),
    authorize: (_req, c) => Promise.resolve({ allowed: w.allow.has('*') || w.allow.has(keyOf(c)), degraded: false }),
    k8s: (_id, path, init) => {
      const method = init?.method ?? 'GET'
      w.calls.push({ path, method, query: init?.search, ...(init?.body ? { body: JSON.parse(init.body) } : {}) })
      const ns = /^\/api\/v1\/namespaces\/([^/]+)$/.exec(path)
      if (ns) return Promise.resolve(ns[1] in w.tiers ? Response.json({ metadata: { labels: w.tiers[ns[1]] ? { 'adhar.io/tier': w.tiers[ns[1]] } : {} } }) : Response.json({}, { status: 403 }))
      if (/\/secrets\/[^/]+$/.test(path) && method === 'GET') return Promise.resolve(w.secret ? Response.json(w.secret) : Response.json({ message: 'nope' }, { status: 404 }))
      if (w.failKind && method === 'PATCH' && path.includes(w.failKind)) return Promise.resolve(Response.json({ message: `${w.failKind} is forbidden` }, { status: 403 }))
      return Promise.resolve(Response.json({}))
    },
    argo: (_id, path, init) => {
      w.argo.push({ path, body: init?.body })
      return Promise.resolve({ res: Response.json({}), mode: 'user' as const })
    },
    argoConfigured: () => true,
    patchAsArgo: () => Promise.resolve(true),
    clusterKnown: () => true,
    loki: () => Promise.reject(new Error('unused')),
    prom: () => Promise.resolve([]),
    obsTenant: () => Promise.resolve(null),
    artifactNamespaces: () => [],
    record: (_t, _a, action, target, _req, _meta, outcome) => {
      w.records.push(`${action} ${target.id} ${outcome}`)
      return Promise.resolve()
    },
    log: () => {},
    now: () => 0,
  }
}

const world = (over: Partial<W> = {}): W => ({ allow: new Set(['*']), tiers: { 'shop-dev': 'dev', 'shop-prod': 'prod', 'shop-test': 'test' }, calls: [], argo: [], records: [], ...over })
async function call(w: W, method: string, path: string, body?: unknown) {
  const res = await handleWorkflows(new Request(`http://console/api/workflows${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }), path, deps(w))
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers }
}

Deno.test('creating a webhook applies the whole bundle as the user, server-side, in dev and test', async () => {
  const w = world()
  const r = await call(w, 'POST', '/triggers/shop-test/webhooks', { name: 'on-push', template: 'integration-suite' })
  assertEquals(r.status, 200)
  assertEquals(r.body.eventPath, '/api/v1/events/shop-test/on-push')
  const applies = w.calls.filter((c) => c.method === 'PATCH')
  assertEquals(applies.length, 5)
  assert(applies.every((c) => c.query?.includes('fieldManager=adhar-console-triggers')))
  assertEquals(w.records, ['workflow.trigger.create shop-test/on-push success'])
})

Deno.test('production is publish-only; an unreadable namespace is refused, not assumed', async () => {
  const w = world()
  const r = await call(w, 'POST', '/triggers/shop-prod/webhooks', { name: 'on-push', template: 't' })
  assertEquals([r.status, r.body.error], [403, 'publish_only'])
  const u = await call(world({ tiers: {} }), 'POST', '/triggers/shop-dev/webhooks', { name: 'on-push', template: 't' })
  assertEquals([u.status, u.body.error], [403, 'tier_unknown'])
  assertEquals(w.calls.filter((c) => c.method !== 'GET').length, 0, 'nothing written')
})

Deno.test('no half bundles: every object is asked for before anything is written', async () => {
  const w = world({ allow: new Set(['create workfloweventbindings@shop-dev', 'create serviceaccounts@shop-dev', 'create roles@shop-dev', 'create secrets@shop-dev']) })
  const r = await call(w, 'POST', '/triggers/shop-dev/webhooks', { name: 'on-push', template: 't' })
  assertEquals(r.status, 403)
  assertEquals(w.calls.filter((c) => c.method === 'PATCH').length, 0)
  // A refusal mid-apply says what was already applied.
  const f = world({ failKind: 'rolebindings' })
  const out = await call(f, 'POST', '/triggers/shop-dev/webhooks', { name: 'on-push', template: 't' })
  assertEquals(out.status, 403)
  assertEquals(out.body.applied, ['WorkflowEventBinding/on-push', 'ServiceAccount/on-push-webhook', 'Role/on-push-webhook'])
  assertEquals(f.records, ['workflow.trigger.create shop-dev/on-push failure'])
})

Deno.test('a platform-event subscription writes only its binding', async () => {
  const w = world()
  const r = await call(w, 'POST', '/triggers/shop-dev/subscriptions', { name: 'smoke', template: 'smoke-test', eventType: 'io.adhar.delivery.package.synced' })
  assertEquals(r.status, 200)
  assertEquals(w.calls.filter((c) => c.method === 'PATCH').map((c) => c.path), ['/apis/argoproj.io/v1alpha1/namespaces/shop-dev/workfloweventbindings/smoke'])
})

const TOKEN_SECRET = { type: 'kubernetes.io/service-account-token', metadata: { labels: { 'adhar.io/trigger': 'webhook' } }, data: { token: btoa('eyJ.token') } }

Deno.test('the token comes from the webhook\'s own Secret only, uncached, and is never recorded', async () => {
  const w = world({ secret: TOKEN_SECRET })
  const r = await call(w, 'GET', '/triggers/shop-dev/webhooks/on-push/token')
  assertEquals(r.status, 200)
  assertEquals(r.body.token, 'eyJ.token')
  assertEquals(r.headers.get('cache-control'), 'no-store')
  assertEquals(w.calls.find((c) => c.path.includes('/secrets/'))?.path, '/api/v1/namespaces/shop-dev/secrets/on-push-webhook-token')
  assert(!w.records.join(' ').includes('eyJ'), 'the token value is never recorded')
  // Any other Secret under that name is not a webhook token.
  const other = await call(world({ secret: { type: 'Opaque', metadata: { labels: { 'adhar.io/trigger': 'webhook' } }, data: { token: btoa('x') } } }), 'GET', '/triggers/shop-dev/webhooks/on-push/token')
  assertEquals(other.status, 404)
  const unlabelled = await call(world({ secret: { ...TOKEN_SECRET, metadata: {} } }), 'GET', '/triggers/shop-dev/webhooks/on-push/token')
  assertEquals(unlabelled.status, 404)
  // Reading it needs get secrets.
  const denied = await call(world({ allow: new Set() }), 'GET', '/triggers/shop-dev/webhooks/on-push/token')
  assertEquals(denied.status, 403)
})

Deno.test('a test event goes to argo-server\'s event endpoint with the payload; rotate replaces the token Secret', async () => {
  const w = world({ secret: TOKEN_SECRET })
  const t = await call(w, 'POST', '/triggers/shop-dev/webhooks/on-push/test', { payload: { ref: 'refs/heads/main' } })
  assertEquals(t.status, 200)
  assertEquals(w.argo, [{ path: '/api/v1/events/shop-dev/on-push', body: { ref: 'refs/heads/main' } }])
  const r = await call(w, 'POST', '/triggers/shop-dev/webhooks/on-push/rotate')
  assertEquals(r.status, 200)
  assertEquals(w.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`), ['DELETE /api/v1/namespaces/shop-dev/secrets/on-push-webhook-token', 'POST /api/v1/namespaces/shop-dev/secrets'])
  assertEquals((w.calls.at(-1)!.body as { metadata: { annotations: Record<string, string> } }).metadata.annotations['kubernetes.io/service-account.name'], 'on-push-webhook')
  // Rotate never deletes a Secret that is not a webhook token.
  const o = world({ secret: { type: 'Opaque' } })
  assertEquals((await call(o, 'POST', '/triggers/shop-dev/webhooks/on-push/rotate')).status, 404)
  assertEquals(o.calls.filter((c) => c.method === 'DELETE').length, 0)
})
