/**
 * Server-side AI conversation history: strictly per user, bounded, retained.
 */
import { assert, assertEquals } from 'jsr:@std/assert@1'
import { handleThreads, sanitizeThread, THREAD_KIND, THREAD_LIMITS, type ThreadDeps } from './threads.ts'
import { memoryAiStore } from './history-store.ts'
import type { AiCaller } from './caller.ts'
import { personalTenantId } from '../tenancy/entitlement.ts'
import { isReservedKind } from '../api-handlers.ts'

const ALICE: AiCaller = { id: 'sub-alice', email: 'alice@example.test', name: 'Alice', tenant: 'acme', org: 'acme', groups: [] }
const BOB: AiCaller = { id: 'sub-bob', email: 'bob@example.test', name: 'Bob', tenant: 'acme', org: 'acme', groups: [] }

function thread(id: string, updatedAt = new Date().toISOString(), extra: Record<string, unknown> = {}) {
  return {
    id,
    title: `Thread ${id}`,
    agentId: 'sre',
    createdAt: updatedAt,
    updatedAt,
    messages: [
      { id: `${id}-u`, role: 'user', content: 'why is checkout crashlooping?', toolCalls: [], ui: [], at: updatedAt },
      { id: `${id}-a`, role: 'assistant', content: 'OOMKilled.', toolCalls: [], ui: [], at: updatedAt, streaming: true },
    ],
    ...extra,
  }
}

function harness(clock: () => Date = () => new Date()) {
  const store = memoryAiStore(clock)
  let who: AiCaller | null = ALICE
  const deps: Partial<ThreadDeps> = { caller: () => Promise.resolve(who), store: () => Promise.resolve(store), now: clock }
  const call = async (method: string, rest = '', body?: unknown) => {
    const req = new Request(`http://console.test/api/ai/threads${rest}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    })
    const res = await handleThreads(req, rest, deps)
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }
  return { store, call, as: (c: AiCaller | null) => (who = c) }
}

Deno.test('threads: a user can never read, list, overwrite or delete another user’s thread', async () => {
  const h = harness()
  assertEquals((await h.call('PUT', '/t1', { thread: thread('t1') })).status, 200)

  h.as(BOB)
  assertEquals((await h.call('GET', '/t1')).status, 404)
  assertEquals((await h.call('GET')).body.threads, [])
  assertEquals((await h.call('DELETE', '/t1')).status, 404)
  // Bob writing the same id writes HIS thread, in his own space.
  assertEquals((await h.call('PUT', '/t1', { thread: thread('t1', undefined, { title: 'Bob’s' }) })).status, 200)
  assertEquals((await h.call('DELETE')).body.removed, 1)

  h.as(ALICE)
  const got = await h.call('GET', '/t1')
  assertEquals(got.status, 200)
  assertEquals((got.body.thread as { title: string }).title, 'Thread t1')
  assertEquals(((await h.call('GET')).body.threads as unknown[]).length, 1)

  // Rows are keyed by the session subject's personal tenant, nothing else.
  const tenants = new Set([...h.store.rows.keys()].map((k) => k.split('\u0000')[0]))
  assertEquals([...tenants], [await personalTenantId(ALICE.id)])
})

Deno.test('threads: unauthenticated callers get 401 and nothing is touched', async () => {
  const h = harness()
  h.as(null)
  assertEquals((await h.call('GET')).status, 401)
  assertEquals((await h.call('PUT', '/t1', { thread: thread('t1') })).status, 401)
  assertEquals(h.store.rows.size, 0)
})

Deno.test('threads: no database → 503, so the browser keeps its local copy', async () => {
  const res = await handleThreads(new Request('http://console.test/api/ai/threads'), '', {
    caller: () => Promise.resolve(ALICE),
    store: () => Promise.resolve(null),
  })
  assertEquals(res.status, 503)
})

Deno.test('threads: list is summaries only (no transcript), newest first', async () => {
  const h = harness()
  await h.call('PUT', '/old', { thread: thread('old', '2026-12-01T00:00:00.000Z') })
  await h.call('PUT', '/new', { thread: thread('new', '2026-12-05T00:00:00.000Z') })
  const list = (await h.call('GET')).body
  const threads = list.threads as Array<Record<string, unknown>>
  assertEquals(threads.map((t) => t.id), ['new', 'old'])
  assertEquals(threads[0].messageCount, 2)
  assert(!('messages' in threads[0]))
  assertEquals(list.owner, await personalTenantId(ALICE.id))
})

Deno.test('threads: stored copy is normalised — no streaming flags, server bookkeeping stripped on read', async () => {
  const h = harness()
  await h.call('PUT', '/t1', { thread: thread('t1') })
  const t = (await h.call('GET', '/t1')).body.thread as { messages: Array<Record<string, unknown>> } & Record<string, unknown>
  assert(t.messages.every((m) => !('streaming' in m)))
  assert(!('org' in t) && !('messageCount' in t))
})

Deno.test('threads: bounds — bad ids, malformed messages, too many messages, too many bytes', async () => {
  const h = harness()
  assertEquals((await h.call('PUT', '/bad%20id', { thread: thread('x') })).status, 400)
  assertEquals((await h.call('PUT', '/t1', { thread: { ...thread('t1'), id: 't2' } })).status, 400)
  assertEquals((await h.call('PUT', '/t1', { thread: { ...thread('t1'), messages: [{ role: 'system', content: 'x', id: 'm' }] } })).status, 400)

  const many = Array.from({ length: THREAD_LIMITS.maxMessages + 1 }, (_, i) => ({ id: `m${i}`, role: 'user', content: 'hi' }))
  assertEquals((await h.call('PUT', '/t1', { thread: { ...thread('t1'), messages: many } })).status, 413)

  const huge = [{ id: 'm', role: 'user', content: 'x'.repeat(THREAD_LIMITS.maxBytes) }]
  assertEquals((await h.call('PUT', '/t1', { thread: { ...thread('t1'), messages: huge } })).status, 413)
  assertEquals(h.store.rows.size, 0)
})

Deno.test('sanitizeThread: a future updatedAt is clamped to now; titles are bounded', () => {
  const now = new Date('2026-12-06T00:00:00.000Z')
  const r = sanitizeThread({ ...thread('t1', '2030-01-01T00:00:00.000Z'), title: 'x'.repeat(500) }, 't1', 'acme', now)
  assert(r.ok)
  if (!r.ok) return
  assertEquals(r.thread.updatedAt, now.toISOString())
  assertEquals(r.thread.title.length, THREAD_LIMITS.titleMax)
  assertEquals(r.thread.org, 'acme')
})

Deno.test('threads: retention — at most maxThreads per user, the oldest go first', async () => {
  let t = Date.parse('2026-12-01T00:00:00.000Z')
  const h = harness(() => new Date(t))
  for (let i = 0; i < THREAD_LIMITS.maxThreads + 3; i++) {
    t += 1000
    await h.call('PUT', `/t${i}`, { thread: thread(`t${i}`, new Date(t).toISOString()) })
  }
  const ids = ((await h.call('GET')).body.threads as Array<{ id: string }>).map((x) => x.id)
  assertEquals(ids.length, THREAD_LIMITS.maxThreads)
  assert(!ids.includes('t0') && !ids.includes('t1') && !ids.includes('t2'))
  assert(ids.includes(`t${THREAD_LIMITS.maxThreads + 2}`))
})

Deno.test('threads: retention — a thread not written for retentionDays is gone', async () => {
  let t = Date.parse('2026-01-01T00:00:00.000Z')
  const h = harness(() => new Date(t))
  await h.call('PUT', '/stale', { thread: thread('stale', new Date(t).toISOString()) })
  t += (THREAD_LIMITS.retentionDays + 1) * 86_400_000
  assertEquals((await h.call('GET', '/stale')).status, 404)
  assertEquals((await h.call('GET')).body.threads, [])
  assertEquals(h.store.rows.size, 0)
})

Deno.test('ai.* kinds are reserved: /api/store cannot read or write threads or the audit trail', () => {
  assert(isReservedKind(THREAD_KIND))
  assert(isReservedKind('ai.audit'))
})
