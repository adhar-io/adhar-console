import { assert, assertEquals, assertRejects } from 'jsr:@std/assert'
import { createPlaneApi, planeApiForWorkspace, PlaneError, PlaneRetry, uploadTarget } from './plane.ts'

/** A clock where sleeping advances time instantly, recording every wait. */
function virtualClock() {
  let t = 1_792_684_000_000
  const sleeps: number[] = []
  return { now: () => t, sleep: (ms: number) => (sleeps.push(ms), (t += ms), Promise.resolve()), sleeps, at: () => t }
}

const res = (status: number, headers: Record<string, string> = {}, body = '{}') => new Response(status === 204 ? null : body, { status, headers })

Deno.test('retry: calls are neither spaced nor queued', async () => {
  const clock = virtualClock()
  const retry = new PlaneRetry(clock)
  let inFlight = 0
  let peak = 0
  const start = clock.at()
  const gate = Promise.withResolvers<void>()
  const calls = [1, 2, 3].map(() =>
    retry.run(async () => {
      peak = Math.max(peak, ++inFlight)
      await gate.promise
      inFlight--
      return res(200)
    })
  )
  await Promise.resolve()
  gate.resolve()
  await Promise.all(calls)
  // All three were in flight together, and nothing slept.
  assertEquals(peak, 3)
  assertEquals(clock.at() - start, 0)
  assertEquals(clock.sleeps, [])
})

Deno.test('retry: rate-limit headers on a success never pause the next call', async () => {
  const clock = virtualClock()
  const retry = new PlaneRetry(clock)
  const reset = Math.floor(clock.at() / 1000) + 40
  await retry.run(() => Promise.resolve(res(200, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) })))
  await retry.run(() => Promise.resolve(res(200)))
  assertEquals(clock.sleeps, [])
})

Deno.test('retry: 429 waits for Retry-After, then succeeds', async () => {
  const clock = virtualClock()
  const retry = new PlaneRetry(clock)
  let n = 0
  const r = await retry.run(() => Promise.resolve(++n === 1 ? res(429, { 'retry-after': '7' }) : res(201)))
  assertEquals(r.status, 201)
  assertEquals(n, 2)
  assertEquals(clock.sleeps, [7_000])
})

Deno.test('retry: a 503 is retried with backoff', async () => {
  const clock = virtualClock()
  const retry = new PlaneRetry(clock)
  let n = 0
  const r = await retry.run(() => Promise.resolve(++n < 3 ? res(503) : res(200)))
  assertEquals(r.status, 200)
  assertEquals(clock.sleeps, [2_000, 4_000])
})

Deno.test('retry: gives up after maxAttempts and returns the last 429', async () => {
  const clock = virtualClock()
  const retry = new PlaneRetry(clock, 3)
  let n = 0
  const r = await retry.run(() => (n++, Promise.resolve(res(429))))
  assertEquals(r.status, 429)
  assertEquals(n, 3)
})

Deno.test('retry: one failed call does not affect the next', async () => {
  const clock = virtualClock()
  const retry = new PlaneRetry(clock, 1)
  await assertRejects(() => retry.run(() => Promise.reject(new Error('network down'))))
  assertEquals((await retry.run(() => Promise.resolve(res(200)))).status, 200)
})

Deno.test('client: API key header, v1 paths, list unwrapping, errors carry the status', async () => {
  const seen: Array<{ method: string; url: string; key: string | null; body?: string }> = []
  const fetchFake = (async (url: string | URL | Request, init?: RequestInit) => {
    const h = new Headers(init?.headers)
    seen.push({ method: init?.method ?? 'GET', url: String(url), key: h.get('x-api-key'), body: init?.body as string | undefined })
    if (String(url).endsWith('/projects/?per_page=100')) return res(200, {}, JSON.stringify({ results: [{ id: 'p1', name: 'Platform Support', identifier: 'SUP' }], next_cursor: null }))
    if (String(url).includes('/issues/') && init?.method === 'POST') return res(201, {}, JSON.stringify({ id: 'i1', sequence_id: 7 }))
    if (String(url).includes('/states/')) return res(403, {}, '{"detail":"forbidden"}')
    return res(200)
  }) as typeof fetch
  const api = createPlaneApi({ baseUrl: 'http://plane-api:8000', headers: { 'x-api-key': 'k' }, workspace: 'adhar', publicUrl: 'https://plane.example', fetch: fetchFake, retry: new PlaneRetry() })
  assertEquals((await api.listProjects())[0].identifier, 'SUP')
  const issue = await api.createIssue('p1', { name: '[incident] x', description_html: '<p>x</p>', priority: 'high', labels: ['l1'] })
  assertEquals(issue.sequence_id, 7)
  assertEquals(seen[1].url, 'http://plane-api:8000/api/v1/workspaces/adhar/projects/p1/issues/')
  assertEquals(JSON.parse(seen[1].body!).priority, 'high')
  assert(seen.every((s) => s.key === 'k'))
  const err = await assertRejects(() => api.listStates('p1'), PlaneError)
  assertEquals(err.status, 403)
  assertEquals(api.issueUrl('p1', 'i1'), 'https://plane.example/adhar/projects/p1/issues/i1')
})

Deno.test('attachments: an upload Plane signed for its own API host goes to the object store', () => {
  const o = { baseUrl: 'http://plane-api.adhar-system.svc.cluster.local:8000', publicUrl: 'https://plane.example', storageUrl: 'http://rustfs.adhar-system.svc.cluster.local:9000' }
  // USE_MINIO + MINIO_ENDPOINT_SSL: https on the plain-HTTP API port — "received corrupt message".
  assertEquals(uploadTarget('https://plane-api.adhar-system.svc.cluster.local:8000/plane', o), 'http://rustfs.adhar-system.svc.cluster.local:9000/plane')
  // No storage URL published yet: the public origin, whose route sends /plane to the store.
  assertEquals(uploadTarget('https://plane-api.adhar-system.svc.cluster.local:8000/plane', { ...o, storageUrl: undefined }), 'https://plane.example/plane')
  // A real S3 endpoint is used as given.
  assertEquals(uploadTarget('https://plane.s3.eu-west-1.amazonaws.com/', o), 'https://plane.s3.eu-west-1.amazonaws.com/')
  assertEquals(uploadTarget('not a url', o), 'not a url')
})

Deno.test('attachments: attach posts the signed form to the object store, then marks it uploaded', async () => {
  const seen: Array<{ method: string; url: string }> = []
  const fetchFake = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ method: init?.method ?? 'GET', url: String(url) })
    if (String(url).endsWith('/issue-attachments/')) {
      return res(200, {}, JSON.stringify({ asset_id: 'a1', upload_data: { url: 'https://plane-api:8000/plane', fields: { key: 'k1', policy: 'p' } } }))
    }
    return res(String(url).startsWith('http://rustfs') ? 204 : 200)
  }) as typeof fetch
  const api = createPlaneApi({ baseUrl: 'http://plane-api:8000', headers: { 'x-api-key': 'k' }, workspace: 'adhar', publicUrl: 'https://plane.example', storageUrl: 'http://rustfs:9000', fetch: fetchFake, retry: new PlaneRetry() })
  await api.attach('p1', 'i1', { name: 'evidence.json', type: 'application/json', bytes: new TextEncoder().encode('{}') })
  assertEquals(seen[1], { method: 'POST', url: 'http://rustfs:9000/plane' })
  assertEquals(seen[2].method, 'PATCH')
  assert(seen[2].url.endsWith('/issue-attachments/a1/'))
})

Deno.test('a workspace client made without a public URL does not take the links from the next one', () => {
  const was = [Deno.env.get('PLANE_URL'), Deno.env.get('PLANE_TOKEN')]
  Deno.env.set('PLANE_URL', 'http://plane.test')
  Deno.env.set('PLANE_TOKEN', 'k')
  try {
    const none = () => undefined
    planeApiForWorkspace('links', '', none) // a project created in the console
    const api = planeApiForWorkspace('links', 'https://plane.example.com', none) // an automation rule
    assertEquals(api?.issueUrl('p', 'i'), 'https://plane.example.com/links/projects/p/issues/i')
    assertEquals(planeApiForWorkspace('links', 'https://plane.example.com', none), api)
  } finally {
    for (const [i, k] of ['PLANE_URL', 'PLANE_TOKEN'].entries()) was[i] === undefined ? Deno.env.delete(k) : Deno.env.set(k, was[i]!)
  }
})
