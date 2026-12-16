/**
 * Invitation tokens: high-entropy, stored only as a hash, single use (claimed
 * atomically, released when what they were for fails), expiring, revocable,
 * and — when bound to an email — usable only by an account whose VERIFIED
 * email is that address.
 */
import { assert, assertEquals, assertFalse, assertMatch, assertNotEquals } from 'jsr:@std/assert@1'
import { drizzle } from 'drizzle-orm/postgres-js'
import * as dbModule from '@adhar/db'
import {
  AttemptLimiter,
  claimInvitation,
  dbInvitationStore,
  extractInvitationToken,
  hashInvitationToken,
  inspectInvitation,
  issueInvitation,
  type InvitationStore,
  memoryInvitationStore,
  mintInvitationToken,
  recordRedemption,
  type Redeemer,
  releaseClaim,
  revokeInvitation,
  stateOf,
} from './invitations.ts'

const staff = { id: 'staff-1', label: 'staff@platform.test' }
const ann: Redeemer = { userId: 'u-ann', label: 'ann@acme.test', email: 'ann@acme.test', emailVerified: true }
const bob: Redeemer = { userId: 'u-bob', label: 'bob@acme.test', email: 'bob@acme.test', emailVerified: true }

async function issued(store: ReturnType<typeof memoryInvitationStore>, input: Parameters<typeof issueInvitation>[1], now = Date.now()) {
  const r = await issueInvitation(store, input, staff, now)
  if (!('token' in r)) throw new Error(`issue refused: ${r.error}`)
  return r
}

Deno.test('a token is 256 random bits and only its SHA-256 is stored', async () => {
  const a = mintInvitationToken()
  assertMatch(a, /^adhinv_[A-Za-z0-9_-]{43}$/)
  assertNotEquals(a, mintInvitationToken())
  const store = memoryInvitationStore()
  const { token, record } = await issued(store, { kind: 'create-org' })
  assertEquals(record.hash, await hashInvitationToken(token))
  const persisted = JSON.stringify([...store.records.values()])
  assertFalse(persisted.includes(token), 'the plaintext token is never stored')
  assert(persisted.includes(record.hash))
  assertEquals(record.prefix, token.slice(0, 12))
})

Deno.test('a pasted invite link or a token with whitespace around it is read as the token', () => {
  const t = mintInvitationToken()
  assertEquals(extractInvitationToken(`  ${t}\n`), t)
  assertEquals(extractInvitationToken(`https://console.example.test/onboarding?invite=${t}`), t)
  assertEquals(extractInvitationToken('adhinv_short'), null)
  assertEquals(extractInvitationToken(42), null)
})

Deno.test('a single-use invitation can be claimed exactly once, even by two redeemers at the same moment', async () => {
  const store = memoryInvitationStore()
  const { token } = await issued(store, { kind: 'create-org' })
  const [a, b] = await Promise.all([
    claimInvitation(store, token, ann, 'create-org'),
    claimInvitation(store, token, bob, 'create-org'),
  ])
  assertEquals([a.ok, b.ok].filter(Boolean).length, 1, 'exactly one of two concurrent claims wins')
  const loser = a.ok ? b : a
  assertEquals(loser.ok ? null : loser.error, 'invitation_used')
  const again = await claimInvitation(store, token, ann, 'create-org')
  assertEquals(again.ok ? null : again.error, 'invitation_used')
})

Deno.test('a released claim gives the use back, so a failed redemption never spends the token', async () => {
  const store = memoryInvitationStore()
  const { token, record } = await issued(store, { kind: 'create-org' })
  const first = await claimInvitation(store, token, ann, 'create-org')
  assert(first.ok)
  await releaseClaim(store, record.hash, first.slot)
  assertEquals(await store.uses(record.hash), 0)
  assert((await claimInvitation(store, token, ann, 'create-org')).ok)
})

Deno.test('a multi-use invitation hands out exactly maxUses uses', async () => {
  const store = memoryInvitationStore()
  const { token, record } = await issued(store, { kind: 'create-org', maxUses: 3 })
  const results = await Promise.all(Array.from({ length: 5 }, (_, i) => claimInvitation(store, token, { ...ann, userId: `u-${i}` }, 'create-org')))
  assertEquals(results.filter((r) => r.ok).length, 3)
  assertEquals(await store.uses(record.hash), 3)
})

Deno.test('expired, revoked and wrong-kind invitations are refused, and say why', async () => {
  const store = memoryInvitationStore()
  const now = Date.parse('2026-12-02T00:00:00Z')
  const { token } = await issued(store, { kind: 'create-org', expiresInDays: 1 }, now)
  const later = now + 2 * 86_400_000
  const expired = await claimInvitation(store, token, ann, 'create-org', later)
  assertEquals(expired.ok ? null : expired.error, 'invitation_expired')
  const wrong = await claimInvitation(store, token, ann, 'join-org', now)
  assertEquals(wrong.ok ? null : wrong.error, 'invitation_wrong_kind')

  const second = await issued(store, { kind: 'join-org', orgSlug: 'acme', role: 'member' }, now)
  await revokeInvitation(store, second.record.hash, staff, now)
  const revoked = await claimInvitation(store, second.token, ann, 'join-org', now)
  assertEquals(revoked.ok ? null : revoked.error, 'invitation_revoked')
  assertEquals(stateOf((await store.get(second.record.hash))!, 0, now), 'revoked')
  // An unknown token says nothing about what exists.
  const unknown = await claimInvitation(store, mintInvitationToken(), ann, 'join-org', now)
  assertEquals(unknown.ok ? null : unknown.error, 'invalid_invitation')
})

Deno.test('an email-bound invitation needs THAT address, verified', async () => {
  const store = memoryInvitationStore()
  const { token } = await issued(store, { kind: 'join-org', orgSlug: 'acme', role: 'member', email: 'Ann@Acme.test' })
  const other = await inspectInvitation(store, token, bob, 'join-org')
  assertEquals(other.ok ? null : other.error, 'invitation_email_mismatch')
  // The same address, signed up by someone who never proved it, is not enough.
  const unverified = await inspectInvitation(store, token, { ...ann, emailVerified: false }, 'join-org')
  assertEquals(unverified.ok ? null : unverified.error, 'invitation_email_unverified')
  assert((await claimInvitation(store, token, { ...ann, email: 'ANN@acme.test' }, 'join-org')).ok)
})

Deno.test('issuing refuses what it cannot honour', async () => {
  const store = memoryInvitationStore()
  const bad = async (input: Parameters<typeof issueInvitation>[1]) => {
    const r = await issueInvitation(store, input, staff)
    return 'error' in r ? r.error : 'issued'
  }
  assertEquals(await bad({ kind: 'join-org', orgSlug: 'acme', role: 'owner' as never }), 'invalid_role')
  assertEquals(await bad({ kind: 'join-org', role: 'member' }), 'invalid_invitation')
  assertEquals(await bad({ kind: 'create-org', email: 'nope' }), 'invalid_email')
  assertEquals(await bad({ kind: 'create-org', maxUses: 0 }), 'invalid_max_uses')
  assertEquals(await bad({ kind: 'create-org', email: 'a@b.test', maxUses: 2 }), 'invalid_max_uses')
  assertEquals(await bad({ kind: 'create-org', expiresInDays: 365 }), 'invalid_expiry')
  assertEquals(await bad({ kind: 'admin' as never }), 'invalid_kind')
  assertEquals(store.records.size, 0)
})

Deno.test('failed attempts are limited per caller and per address, and the wait is said', () => {
  let t = 0
  const lim = new AttemptLimiter(3, 60_000, () => t)
  const keys = ['u:x', 'ip:1.2.3.4']
  for (let i = 0; i < 3; i++) {
    assertEquals(lim.retryAfter(keys), 0)
    lim.fail(keys)
  }
  assertEquals(lim.retryAfter(keys), 60)
  // Another account from the same address is held too.
  assertEquals(lim.retryAfter(['u:y', 'ip:1.2.3.4']), 60)
  t = 61_000
  assertEquals(lim.retryAfter(keys), 0)
})

/* ─────────── a redemption and a revocation cannot undo each other ─────────── */

/**
 * The store as another replica sees it: the FIRST time this request touches
 * the record, `rival` changes it underneath — after a read has been taken,
 * before any write. A read-modify-write then writes its stale copy back.
 */
function racing(base: ReturnType<typeof memoryInvitationStore>, rival: () => void): InvitationStore {
  let fired = false
  const fire = () => {
    if (!fired) (fired = true), rival()
  }
  return {
    ...base,
    get: async (hash) => {
      const snapshot = await base.get(hash)
      fire()
      return snapshot
    },
    put: (rec, by) => (fire(), base.put(rec, by)),
    revoke: (hash, at, by) => (fire(), base.revoke(hash, at, by)),
    addRedemption: (hash, entry) => (fire(), base.addRedemption(hash, entry)),
    setDelivery: (hash, d, by) => (fire(), base.setDelivery(hash, d, by)),
  }
}

Deno.test('a redemption recorded while the invitation is revoked keeps the revocation', async () => {
  const base = memoryInvitationStore()
  const { token, record } = await issued(base, { kind: 'join-org', orgSlug: 'acme', role: 'member', maxUses: 2 })
  const store = racing(base, () => Object.assign(base.records.get(record.hash)!, { revokedAt: '2026-12-16T00:00:00Z', revokedBy: staff }))
  await recordRedemption(store, record.hash, { userId: ann.userId, label: ann.label, orgSlug: 'acme' })
  const after = (await base.get(record.hash))!
  assertEquals(after.revokedAt, '2026-12-16T00:00:00Z', 'the revocation made in between still stands')
  assertEquals(after.redemptions?.map((r) => r.userId), [ann.userId])
  // And the second use is refused.
  const next = await claimInvitation(base, token, bob, 'join-org')
  assertEquals(next.ok ? null : next.error, 'invitation_revoked')
})

Deno.test('a revocation made while a redemption is recorded keeps the redemption, and a second one keeps the first', async () => {
  const base = memoryInvitationStore()
  const { record } = await issued(base, { kind: 'join-org', orgSlug: 'acme', role: 'member', maxUses: 2 })
  const rec = base.records.get(record.hash)!
  const store = racing(base, () => (rec.redemptions = [...(rec.redemptions ?? []), { userId: 'u-bob', label: 'bob', at: '2026-12-16T00:00:00Z' }]))
  const revoked = await revokeInvitation(store, record.hash, staff, Date.parse('2026-12-16T01:00:00Z'))
  assertEquals(revoked?.revokedAt, '2026-12-16T01:00:00.000Z')
  const after = (await base.get(record.hash))!
  assertEquals(after.redemptions?.map((r) => r.userId), ['u-bob'], 'the redemption recorded in between is kept')
  const again = await revokeInvitation(base, record.hash, { id: 'other', label: 'other' }, Date.parse('2026-12-17T00:00:00Z'))
  assertEquals([again?.revokedAt, again?.revokedBy?.id], ['2026-12-16T01:00:00.000Z', staff.id])
})

/** A Drizzle handle over a fake postgres.js client: records every statement, answers with `rows`. */
function recordingDb(rows: () => unknown[][]) {
  const statements: Array<{ sql: string; params: unknown[] }> = []
  const client = {
    options: { parsers: {}, serializers: {} },
    unsafe(sql: string, params: unknown[]) {
      statements.push({ sql, params })
      const out = Object.assign(Promise.resolve(rows()), { values: () => Promise.resolve(rows()) })
      return out
    },
  }
  // deno-lint-ignore no-explicit-any
  return { conn: drizzle({ client: client as any }), statements }
}

Deno.test('the database store changes an issued invitation in place, never by writing a whole copy back', async () => {
  const hash = 'a'.repeat(64)
  const row = [
    '_invitations',
    'tenancy.invitation',
    hash,
    { hash, kind: 'join-org', revokedAt: 'x', revokedBy: staff },
    'staff-1',
    'staff-1',
    new Date(),
    new Date(),
  ]
  const { conn, statements } = recordingDb(() => [row])
  const fake = {
    conn,
    mod: dbModule,
    get: () => Promise.reject(new Error('read-modify-write: an update read the record first')),
    put: () => Promise.reject(new Error('read-modify-write: an update wrote a whole record')),
    query: () => Promise.reject(new Error('unexpected query')),
    remove: () => Promise.reject(new Error('unexpected remove')),
  }
  // deno-lint-ignore no-explicit-any
  const store = dbInvitationStore(() => Promise.resolve(fake as any))

  await recordRedemption(store, hash, { userId: 'u-ann', label: 'ann', orgSlug: 'acme' })
  await revokeInvitation(store, hash, staff)
  await store.setDelivery(hash, { email: 'sent', at: '2026-12-16T00:00:00Z' }, 'staff-1')

  assertEquals(statements.length, 3)
  for (const s of statements) {
    assertMatch(s.sql, /^update "documents" set "data" = /, s.sql)
    assertFalse(/insert into/i.test(s.sql), 'no upsert of the whole document')
  }
  const [redeem, revoke, delivery] = statements
  // The redemption appends to the array the row holds and writes nothing about revocation.
  assertMatch(redeem.sql, /jsonb_set\("documents"\."data", ARRAY\[\$\d+::text\]/)
  assertFalse(redeem.params.some((p) => typeof p === 'string' && p.includes('revokedAt')), 'a redemption never carries revokedAt')
  // The revocation merges two keys, only while none is set.
  assertMatch(revoke.sql, /"documents"\."data" \|\| \$\d+::jsonb/)
  assertMatch(revoke.sql, /NOT \("documents"\."data" \? \$\d+::text\)/)
  assert(revoke.params.includes('revokedAt'))
  assertFalse(revoke.params.some((p) => typeof p === 'string' && p.includes('redemptions')), 'a revocation never carries redemptions')
  assert(delivery.params.some((p) => typeof p === 'string' && p.includes('"delivery"')))
  assertFalse(delivery.params.some((p) => typeof p === 'string' && (p.includes('revokedAt') || p.includes('redemptions'))))
})
