import { assert, assertEquals, assertFalse, assertRejects, assertStringIncludes } from 'jsr:@std/assert@1'
import { toClientSession } from '@adhar/auth/server'
import type { K8sIdentity } from '../k8s/gateway.ts'
import {
  buildVisibilityQuery,
  CA_REREAD_MS,
  CA_RETRY_MS,
  caClientCache,
  createTemporalReader,
  ExchangeCache,
  exchangeForm,
  isReadEndpoint,
  parseRunFilters,
  READ_ENDPOINTS,
  TemporalError,
  type TemporalReader,
} from './temporal.ts'

/**
 * Design 0029 §15.2 `temporal_test.ts`: the bearer is the exchanged token of
 * the session's OWN user and no code path produces another; the client has no
 * mutating method; the query builder refuses free text. Plus V-18 (the
 * DescribeTaskQueue call) and V-26 (the access token never reaches the browser).
 */

const ana: K8sIdentity = { token: 'kc-ana', user: { id: 'u-ana', name: 'Ana', email: 'a@x.io', username: 'ana' } }
const bo: K8sIdentity = { token: 'kc-bo', user: { id: 'u-bo', name: 'Bo', email: 'b@x.io', username: 'bo' } }

interface Seen {
  url: string
  method: string
  auth: string | null
  body?: string
}

function reader(seen: Seen[], opts: { bearer?: (id: K8sIdentity) => Promise<string>; status?: number } = {}): TemporalReader {
  return createTemporalReader({
    config: { baseUrl: 'https://temporal-frontend:7243' },
    bearer: opts.bearer ?? ((id) => Promise.resolve(`exchanged(${id.token})`)),
    fetch: (url, init) => {
      seen.push({ url, method: String(init.method), auth: new Headers(init.headers).get('authorization'), body: init.body as string | undefined })
      return Promise.resolve(Response.json({ ok: true }, { status: opts.status ?? 200 }))
    },
  })
}

/** Every reader method, called once. */
async function callAll(r: TemporalReader, id: K8sIdentity) {
  await r.systemInfo(id)
  await r.listWorkflows(id, 'shop-dev.adhar', { query: "ExecutionStatus = 'Running'" })
  await r.countWorkflows(id, 'shop-dev.adhar', '')
  await r.describeWorkflow(id, 'shop-dev.adhar', 'order/42', 'r-1')
  await r.history(id, 'shop-dev.adhar', 'order/42', 'r-1', { wait: true, pageToken: 'abc' })
  await r.queryWorkflow(id, 'shop-dev.adhar', 'order/42', 'r-1', 'adhar.state')
  await r.describeTaskQueue(id, 'shop-dev', 'orders', 'activity')
  await r.listSchedules(id, 'shop-dev.adhar')
  await r.describeSchedule(id, 'shop-dev.adhar', 'adhar-nightly-run')
}

Deno.test('every Temporal call carries the exchanged token of the calling user, and only that', async () => {
  const seen: Seen[] = []
  const r = reader(seen)
  await callAll(r, ana)
  await callAll(r, bo)
  assertEquals(seen.length, 18)
  for (const s of seen.slice(0, 9)) assertEquals(s.auth, 'Bearer exchanged(kc-ana)')
  for (const s of seen.slice(9)) assertEquals(s.auth, 'Bearer exchanged(kc-bo)')
})

Deno.test('when the exchange fails nothing reaches Temporal — there is no fallback identity', async () => {
  const seen: Seen[] = []
  const r = reader(seen, { bearer: () => Promise.reject(new TemporalError(503, 'token_exchange_failed', 'no')) })
  await assertRejects(() => r.systemInfo(ana), TemporalError)
  await assertRejects(() => r.listWorkflows(ana, 'x.adhar', { query: '' }), TemporalError)
  assertEquals(seen.length, 0)
})

Deno.test('the client calls read endpoints only; the one POST is QueryWorkflow', async () => {
  const seen: Seen[] = []
  await callAll(reader(seen), ana)
  for (const s of seen) {
    const path = new URL(s.url).pathname
    assert(isReadEndpoint(s.method, path), `${s.method} ${path} is not a read endpoint`)
    if (s.method === 'POST') assertStringIncludes(path, '/query/')
  }
  // The allow-list itself: GET everywhere, POST only for the query.
  for (const e of READ_ENDPOINTS) assert(e.method === 'GET' || e.name === 'QueryWorkflow', e.name)
})

Deno.test('mutating Temporal APIs are not read endpoints', () => {
  const ns = '/api/v1/namespaces/shop-dev.adhar'
  const writes: Array<[string, string]> = [
    ['POST', `${ns}/workflows/w1`], // StartWorkflowExecution
    ['POST', `${ns}/workflows/w1/cancel`],
    ['POST', `${ns}/workflows/w1/terminate`],
    ['POST', `${ns}/workflows/w1/reset`],
    ['POST', `${ns}/workflows/w1/signal/go`],
    ['POST', `${ns}/workflows/w1/update/adhar.decide`],
    ['POST', `${ns}/workflows/w1/signal-with-start/go`],
    ['POST', `${ns}/schedules/s1`],
    ['POST', `${ns}/schedules/s1/patch`],
    ['POST', `${ns}/schedules/s1/update`],
    ['DELETE', `${ns}/schedules/s1`],
    ['POST', `${ns}/task-queues/q/update-config`],
    ['GET', '/api/v1/namespaces'], // ListNamespaces (cluster-scoped)
    ['GET', '/api/v1/cluster-info'], // GetClusterInfo
    ['GET', '/api/v1/namespaces/shop-dev.adhar/search-attributes'],
    ['GET', '/api/v1/cluster/namespaces/shop-dev.adhar/search-attributes'], // operator service
  ]
  for (const [m, p] of writes) assertFalse(isReadEndpoint(m, p), `${m} ${p} must not be allowed`)
})

Deno.test('the reader has exactly the read methods (a mutating method fails this)', () => {
  const r = reader([])
  assertEquals(Object.keys(r).sort(), [
    'countWorkflows',
    'describeSchedule',
    'describeTaskQueue',
    'describeWorkflow',
    'history',
    'listSchedules',
    'listWorkflows',
    'queryWorkflow',
    'systemInfo',
  ])
})

Deno.test('no Temporal module reaches for a service credential', async () => {
  for (const f of ['temporal.ts', 'temporal-handler.ts', 'temporal-history.ts', 'temporal-authz.ts', 'bearer.ts']) {
    const src = await Deno.readTextFile(new URL(f, import.meta.url))
    for (const banned of ['getK8sServiceToken', 'serviceToken', 'service-account', 'SA_TOKEN', 'client_credentials']) {
      assertFalse(src.includes(banned), `${f} mentions ${banned}`)
    }
  }
  // One place builds the Authorization header, from deps.bearer(id).
  const src = await Deno.readTextFile(new URL('temporal.ts', import.meta.url))
  assertEquals(src.match(/authorization:/g)?.length, 1)
  assertStringIncludes(src, 'authorization: `Bearer ${bearer}`')
  assertStringIncludes(src, 'const bearer = await deps.bearer(id)')
})

Deno.test('token exchange: the subject is the caller, the audience and scope are temporal', () => {
  const f = exchangeForm('kc-ana', { id: 'adhar-console', secret: 's3cret' })
  assertEquals(f.get('grant_type'), 'urn:ietf:params:oauth:grant-type:token-exchange')
  assertEquals(f.get('subject_token'), 'kc-ana')
  assertEquals(f.get('subject_token_type'), 'urn:ietf:params:oauth:token-type:access_token')
  assertEquals(f.get('requested_token_type'), 'urn:ietf:params:oauth:token-type:access_token')
  assertEquals(f.get('audience'), 'temporal')
  assertEquals(f.get('scope'), 'temporal')
  assertEquals(f.get('client_id'), 'adhar-console')
  assertFalse(f.has('requested_subject'), 'never impersonates another subject')
})

Deno.test('exchanged tokens are cached per subject token for at most 60 s, and never across users', async () => {
  let now = 1_000_000
  const calls: string[] = []
  const cache = new ExchangeCache((subject) => {
    calls.push(subject)
    return Promise.resolve({ token: `t${calls.length}(${subject})`, expiresIn: 300 })
  }, () => now)
  assertEquals(await cache.bearerFor('kc-ana'), 't1(kc-ana)')
  assertEquals(await cache.bearerFor('kc-ana'), 't1(kc-ana)')
  assertEquals(await cache.bearerFor('kc-bo'), 't2(kc-bo)')
  now += 59_000
  assertEquals(await cache.bearerFor('kc-ana'), 't1(kc-ana)')
  now += 2_000
  assertEquals(await cache.bearerFor('kc-ana'), 't3(kc-ana)')
  assertEquals(calls, ['kc-ana', 'kc-bo', 'kc-ana'])
  await assertRejects(() => cache.bearerFor(''), TemporalError)
})

Deno.test('a short-lived exchanged token is not served past its own expiry', async () => {
  let now = 0
  let n = 0
  const cache = new ExchangeCache(() => Promise.resolve({ token: `t${++n}`, expiresIn: 15 }), () => now)
  assertEquals(await cache.bearerFor('kc-ana'), 't1')
  now += 6_000 // 15 s − 10 s skew = 5 s
  assertEquals(await cache.bearerFor('kc-ana'), 't2')
})

Deno.test('the visibility query is built from allow-listed filters only; free text is refused', () => {
  const ok = parseRunFilters(new URLSearchParams({ status: 'Running', definition: 'nightly-report', submitter: 'oidc:ana', since: '2026-12-01T00:00:00Z', awaiting: 'true', query: "WorkflowId = 'x' OR 1=1" }), 'canvas')
  assert(ok.ok)
  assertEquals(
    buildVisibilityQuery(ok.value),
    "ExecutionStatus = 'Running' AND AdharDefinition = 'nightly-report' AND AdharSubmitter = 'oidc:ana' AND StartTime >= '2026-12-01T00:00:00.000Z' AND AdharAwaiting IS NOT NULL",
  )
  const refused: Array<[Record<string, string>, 'canvas' | 'code']> = [
    [{ status: "Running' OR 'a'='a" }, 'canvas'],
    [{ type: "Order' OR WorkflowType != 'x" }, 'code'],
    [{ definition: 'Has Spaces' }, 'canvas'],
    [{ submitter: "ana' OR 1=1 --" }, 'canvas'],
    [{ since: 'yesterday' }, 'canvas'],
    [{ definition: 'nightly' }, 'code'],
    [{ awaiting: 'true' }, 'code'],
  ]
  for (const [q, scope] of refused) assertFalse(parseRunFilters(new URLSearchParams(q), scope).ok, JSON.stringify(q))
  assertEquals(buildVisibilityQuery({}), '')
})

Deno.test('V-18: task queues are described in DEFAULT mode with stats, never with the deprecated report_pollers', async () => {
  const seen: Seen[] = []
  await reader(seen).describeTaskQueue(ana, 'shop-dev', 'orders', 'activity')
  const u = new URL(seen[0].url)
  assertEquals(u.pathname, '/api/v1/namespaces/shop-dev/task-queues/orders')
  assertEquals(u.searchParams.get('taskQueueType'), 'TASK_QUEUE_TYPE_ACTIVITY')
  assertEquals(u.searchParams.get('reportStats'), 'true')
  assertFalse(u.searchParams.has('reportPollers'))
  assertFalse(u.searchParams.has('apiMode'))
})

Deno.test('a Temporal refusal is a 403 in the console’s words, never retried as anyone else', async () => {
  const seen: Seen[] = []
  const e = await assertRejects(() => reader(seen, { status: 403 }).listWorkflows(ana, 'x.adhar', { query: '' }), TemporalError)
  assertEquals((e as TemporalError).status, 403)
  assertStringIncludes((e as TemporalError).message, "no access to this project's Temporal namespace")
  assertEquals(seen.length, 1)
})

Deno.test('ids are path-encoded: a workflow id cannot climb out of its namespace', async () => {
  const seen: Seen[] = []
  await reader(seen).describeWorkflow(ana, 'shop-dev.adhar', '../../other.adhar/workflows/x', undefined)
  assertEquals(new URL(seen[0].url).pathname, '/api/v1/namespaces/shop-dev.adhar/workflows/..%2F..%2Fother.adhar%2Fworkflows%2Fx')
})

Deno.test('V-26: the browser session never carries the Keycloak access token', () => {
  const client = toClientSession({
    id: 's1',
    user: { id: 'u', email: 'a@x.io', name: 'A', roles: [], tenants: [] },
    accessToken: 'REAL-KEYCLOAK-TOKEN',
    refreshToken: 'REAL-REFRESH',
    idToken: 'REAL-ID',
    expiresAt: 1,
    createdAt: 0,
  } as unknown as Parameters<typeof toClientSession>[0])
  const text = JSON.stringify(client)
  assertFalse(text.includes('REAL-KEYCLOAK-TOKEN'))
  assertFalse(text.includes('REAL-REFRESH'))
  assertFalse(text.includes('REAL-ID'))
})

Deno.test('a CA that is not mounted yet is looked for again, never cached as absent; a rotated CA replaces the client', async () => {
  // The console's CA mount is optional: it starts before the temporal package
  // and the kubelet fills the volume later. Caching "no CA" left every read
  // failing "unknown authority" until a restart.
  let t = 0
  let file: string | undefined
  let reads = 0
  const made: Array<{ pem: string; closed: boolean; close(): void }> = []
  const clientFor = caClientCache({
    read: (_f) => {
      reads++
      return file === undefined ? Promise.reject(new Deno.errors.NotFound('no ca.crt')) : Promise.resolve(file)
    },
    create: (pem) => {
      const c = { pem, closed: false, close() { this.closed = true } }
      made.push(c)
      return c
    },
    now: () => t,
  })
  assertEquals(await clientFor(undefined), undefined)
  assertEquals(await clientFor('/ca/ca.crt'), undefined)
  t += 1_000
  assertEquals(await clientFor('/ca/ca.crt'), undefined, 'within the retry interval: not re-read')
  assertEquals(reads, 1)
  file = 'PEM-1'
  t += CA_RETRY_MS
  const first = await clientFor('/ca/ca.crt') as unknown as { pem: string }
  assertEquals(first?.pem, 'PEM-1', 'the CA that appeared is used without a restart')
  t += CA_RETRY_MS
  assert((await clientFor('/ca/ca.crt')) === (first as unknown), 'a present CA is not re-read on every call')
  assertEquals(reads, 2)
  t += CA_REREAD_MS
  assert((await clientFor('/ca/ca.crt')) === (first as unknown), 'an unchanged CA keeps its client')
  file = 'PEM-2'
  t += CA_REREAD_MS
  const second = await clientFor('/ca/ca.crt') as unknown as { pem: string }
  assertEquals(second.pem, 'PEM-2')
  assert(made[0].closed, 'the replaced client is closed')
  file = undefined
  t += CA_REREAD_MS
  assert((await clientFor('/ca/ca.crt')) === (second as unknown), 'a momentarily unreadable CA keeps the client in use')
})
