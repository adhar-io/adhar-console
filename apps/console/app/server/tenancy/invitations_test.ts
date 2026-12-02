/**
 * Invitation tokens: high-entropy, stored only as a hash, single use (claimed
 * atomically, released when what they were for fails), expiring, revocable,
 * and — when bound to an email — usable only by an account whose VERIFIED
 * email is that address.
 */
import { assert, assertEquals, assertFalse, assertMatch, assertNotEquals } from 'jsr:@std/assert@1'
import {
  AttemptLimiter,
  claimInvitation,
  extractInvitationToken,
  hashInvitationToken,
  inspectInvitation,
  issueInvitation,
  memoryInvitationStore,
  mintInvitationToken,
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
