import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { argsHash, canonicalJson, issueApproval, ReplayGuard, verifyApproval } from './approval.ts'
import { memoryAiStore } from '../history-store.ts'

const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('k'.repeat(32)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
const otherKey = await crypto.subtle.importKey('raw', new TextEncoder().encode('o'.repeat(32)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])

const binding = async (args: unknown = { id: 7, title: 'x' }) => ({
  sub: 'user-1',
  thr: 'thread_1',
  tc: 'call_1',
  srv: 'tickets',
  tool: 'mcp__tickets__create_issue',
  ah: await argsHash(args),
  agent: 'sre',
})

Deno.test('canonical args: key order does not change the hash; values do', async () => {
  assertEquals(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: null } }), '{"a":{"c":null,"d":[1,{"y":2,"z":1}]},"b":1}')
  assertEquals(await argsHash({ a: 1, b: 2 }), await argsHash({ b: 2, a: 1 }))
  assert((await argsHash({ a: 1 })) !== (await argsHash({ a: 2 })))
})

Deno.test('a valid token verifies against the exact call', async () => {
  const b = await binding()
  const { token } = await issueApproval(b, { key, now: 1_000_000 })
  const v = await verifyApproval(token, b, { key, now: 1_000_000 + 1000 })
  assert(v.ok)
})

Deno.test('forgery: a token signed with another key, or edited, is rejected', async () => {
  const b = await binding()
  const { token } = await issueApproval(b, { key: otherKey, now: 0 })
  assertEquals((await verifyApproval(token, b, { key, now: 0 })), { ok: false, reason: 'bad_signature' })

  const { token: real } = await issueApproval(b, { key, now: 0 })
  const [payload, sig] = real.split('.')
  const claims = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as Record<string, unknown>
  claims.tool = 'mcp__tickets__delete_everything'
  const forged = `${btoa(JSON.stringify(claims)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}.${sig}`
  assertEquals((await verifyApproval(forged, { ...b, tool: 'mcp__tickets__delete_everything' }, { key, now: 0 })).ok, false)

  for (const junk of [undefined, '', 'abc', 'a.b.c', 42, 'x'.repeat(5000)]) {
    assertEquals((await verifyApproval(junk, b, { key, now: 0 })).ok, false)
  }
})

Deno.test('binding: other args, person, thread, call, tool or agent are all refused', async () => {
  const b = await binding()
  const { token } = await issueApproval(b, { key, now: 0 })
  const cases: Array<[keyof typeof b, string]> = [
    ['ah', await argsHash({ id: 8, title: 'x' })],
    ['sub', 'user-2'],
    ['thr', 'thread_2'],
    ['tc', 'call_2'],
    ['tool', 'mcp__tickets__close_issue'],
    ['srv', 'other'],
    ['agent', 'security'],
  ]
  for (const [field, value] of cases) {
    const v = await verifyApproval(token, { ...b, [field]: value }, { key, now: 0 })
    assertEquals(v, { ok: false, reason: 'mismatch', field }, field)
  }
})

Deno.test('expiry: a token past its ttl is refused', async () => {
  const b = await binding()
  const { token } = await issueApproval(b, { key, now: 0, ttlMs: 60_000 })
  assertEquals((await verifyApproval(token, b, { key, now: 60_000 })).ok, false)
  assertEquals((await verifyApproval(token, b, { key, now: 59_000 })).ok, true)
})

Deno.test('replay: a token is redeemed once, across replicas sharing the store', async () => {
  const store = memoryAiStore()
  const a = new ReplayGuard(() => Promise.resolve(store))
  const b = new ReplayGuard(() => Promise.resolve(store))
  const { claims } = await issueApproval(await binding(), { key, now: Date.now() })
  assertEquals(await a.consume(claims), true)
  assertEquals(await a.consume(claims), false)
  // Replica b never saw it in-process, but the shared store did.
  assertEquals(await b.consume(claims), false)
  // No database: still single-use within the process.
  const local = new ReplayGuard()
  assertEquals(await local.consume(claims), true)
  assertEquals(await local.consume(claims), false)
})
