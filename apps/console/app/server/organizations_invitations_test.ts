/**
 * Signing up gives an account, not an organisation. Creating one needs a
 * create-org invitation (or platform staff); joining one needs that
 * organisation's join invitation. A token is spent only when what it was for
 * succeeded, a retried create of your own organisation is success rather than
 * "name taken", and an organisation that never worked can be given back.
 */
import { assert, assertEquals, assertFalse } from 'jsr:@std/assert@1'
import { ACME, call, setup } from './organizations_harness_test_util.ts'
import { AttemptLimiter, issueInvitation } from './tenancy/invitations.ts'
import { KIND } from './workspace/store.ts'

const dave = (h: Awaited<ReturnType<typeof setup>>) => ({ userId: h.ids.dave, tenant: '_u_dave', groups: [] as string[] })

async function token(h: Awaited<ReturnType<typeof setup>>, input: Parameters<typeof issueInvitation>[1]) {
  const r = await issueInvitation(h.invitations, input, { id: 'issuer', label: 'issuer@test' })
  if (!('token' in r)) throw new Error(r.error)
  return r
}

/* ─────────── creating needs an invitation ─────────── */

Deno.test('a signed-up account without an invitation cannot create an organisation', async () => {
  const h = await setup()
  const r = await call(h, dave(h), 'POST', '', { name: 'Gamma', invitation: '' })
  assertEquals([r.status, r.body.error], [403, 'invitation_required'])
  assertFalse(h.kc.hasGroup('org-gamma'), 'nothing was created')
})

Deno.test('platform staff create organisations without an invitation', async () => {
  const h = await setup()
  const r = await call(h, { userId: h.ids.pat, tenant: 'default' }, 'POST', '', { name: 'Gamma', invitation: '' })
  assertEquals(r.status, 201)
  assertEquals(h.kc.membersOf('org-gamma-admin'), [h.ids.pat])
})

Deno.test('a create-org invitation is spent by the create it allowed, and by nothing else', async () => {
  const h = await setup()
  const { token: t, record } = await token(h, { kind: 'create-org' })
  // A taken name creates nothing, so the use goes back.
  const taken = await call(h, dave(h), 'POST', '', { name: 'Acme', invitation: t })
  assertEquals([taken.status, taken.body.error], [409, 'name_taken'])
  assertEquals(await h.invitations.uses(record.hash), 0)
  // Keycloak down: nothing created, the use goes back.
  h.kc.failOn = (c) => (c.method === 'POST' ? 503 : null)
  const down = await call(h, dave(h), 'POST', '', { name: 'Gamma', invitation: t })
  assertEquals(down.status, 503)
  assertEquals(await h.invitations.uses(record.hash), 0)
  h.kc.failOn = () => null
  const ok = await call(h, dave(h), 'POST', '', { name: 'Gamma', invitation: t })
  assertEquals(ok.status, 201)
  assertEquals(await h.invitations.uses(record.hash), 1)
  assertEquals((await h.invitations.get(record.hash))?.redemptions?.map((x) => x.orgSlug), ['gamma'])
  // Single use: someone else holding the same token gets nothing.
  const again = await call(h, { userId: h.ids.bob }, 'POST', '', { name: 'Delta', invitation: t })
  assertEquals([again.status, again.body.error], [409, 'invitation_used'])
})

Deno.test('a join invitation cannot create an organisation', async () => {
  const h = await setup()
  const { token: t } = await token(h, { kind: 'join-org', orgSlug: 'acme', role: 'admin' })
  const r = await call(h, dave(h), 'POST', '', { name: 'Gamma', invitation: t })
  assertEquals([r.status, r.body.error], [409, 'invitation_wrong_kind'])
})

Deno.test('wrong tokens are rate limited per caller', async () => {
  const h = await setup()
  h.deps.attempts = new AttemptLimiter(3, 60_000)
  for (let i = 0; i < 3; i++) {
    const r = await call(h, dave(h), 'POST', '', { name: 'Gamma', invitation: `adhinv_${'x'.repeat(43)}` })
    assertEquals([r.status, r.body.error], [403, 'invalid_invitation'])
  }
  const limited = await call(h, dave(h), 'POST', '', { name: 'Gamma', invitation: h.createToken })
  assertEquals([limited.status, limited.body.error], [429, 'rate_limited'])
})

Deno.test('someone who is not staff may create only orgCreateLimit organisations', async () => {
  const h = await setup()
  h.deps.orgCreateLimit = () => 1
  assertEquals((await call(h, dave(h), 'POST', '', { name: 'Gamma' })).status, 201)
  const second = await call(h, dave(h), 'POST', '', { name: 'Delta' })
  assertEquals([second.status, second.body.error], [403, 'org_limit_reached'])
})

/* ─────────── a retried create is success ─────────── */

Deno.test('creating your own organisation again answers 200 with it — not 409, not a second one', async () => {
  const h = await setup()
  const first = await call(h, dave(h), 'POST', '', { name: 'Gamma' })
  assertEquals(first.status, 201)
  const usesAfterFirst = await h.invitations.uses((await h.invitations.list({ kind: 'create-org' }))[0].hash)
  // The response was lost; the wizard retries (with the same now-spent token, or none).
  const retry = await call(h, dave(h), 'POST', '', { name: 'Gamma', invitation: '' })
  assertEquals([retry.status, retry.body.resumed, retry.body.organization.slug, retry.body.activeId], [200, true, 'gamma', first.body.activeId])
  assertEquals(await h.invitations.uses((await h.invitations.list({ kind: 'create-org' }))[0].hash), usesAfterFirst, 'no second use')
  assertEquals(h.kc.membersOf('org-gamma-admin'), [h.ids.dave])
  // Someone else asking for the same name is still refused.
  const other = await call(h, { userId: h.ids.bob }, 'POST', '', { name: 'Gamma' })
  assertEquals([other.status, other.body.error], [409, 'name_taken'])
})

/* ─────────── joining ─────────── */

Deno.test('a join invitation makes the redeemer a member (or admin) of ITS organisation, in its team, and opens it', async () => {
  const h = await setup()
  h.db.put(ACME, KIND.team, 't-pay', { slug: 'payments', name: 'Payments', createdAt: '2026-01-01T00:00:00Z' })
  const { token: t, record } = await token(h, { kind: 'join-org', orgSlug: 'acme', orgName: 'Acme', role: 'member', team: 'payments' })
  const r = await call(h, dave(h), 'POST', 'join', { invitation: t })
  assertEquals([r.status, r.body.joined, r.body.activeId, r.body.organization.role], [200, true, ACME, 'member'])
  assertEquals(h.kc.groupsOf(h.ids.dave), ['org-acme', 'ws-team-acme.payments'])
  assertFalse(h.kc.groupsOf(h.ids.dave).includes('org-acme-admin'), 'a member invitation does not make an admin')
  assertEquals(await h.invitations.uses(record.hash), 1)
  assertEquals(h.gitea, ['+acme:member'], 'and they can push to the organisation\'s repositories')
  assert(r.cookie?.includes(ACME), 'the session moves into the organisation')
  const audit = h.db.all<{ action: string }>(ACME, KIND.audit).map((d) => d.data.action)
  assert(audit.includes('member.join'), 'recorded in the organisation\'s audit trail')
})

Deno.test('an admin invitation makes an admin; one already in the organisation spends nothing', async () => {
  const h = await setup()
  const admin = await token(h, { kind: 'join-org', orgSlug: 'acme', role: 'admin' })
  await call(h, dave(h), 'POST', 'join', { invitation: admin.token })
  assertEquals(h.kc.groupsOf(h.ids.dave), ['org-acme', 'org-acme-admin'])
  const member = await token(h, { kind: 'join-org', orgSlug: 'acme', role: 'member' })
  const r = await call(h, { userId: h.ids.bob }, 'POST', 'join', { invitation: member.token })
  assertEquals([r.status, r.body.joined], [200, false])
  assertEquals(await h.invitations.uses(member.record.hash), 0)
})

Deno.test('an email-bound join invitation refuses another address and an unverified one', async () => {
  const h = await setup()
  const { token: t, record } = await token(h, { kind: 'join-org', orgSlug: 'acme', role: 'member', email: 'erin@acme.test' })
  const wrong = await call(h, dave(h), 'POST', 'join', { invitation: t })
  assertEquals([wrong.status, wrong.body.error], [409, 'invitation_email_mismatch'])
  const erinUnverified = h.kc.addUser({ username: 'erin@acme.test', emailVerified: false })
  const unverified = await call(h, { userId: erinUnverified, tenant: '_u_erin', groups: [] }, 'POST', 'join', { invitation: t })
  assertEquals([unverified.status, unverified.body.error], [409, 'invitation_email_unverified'])
  assertEquals(h.kc.groupsOf(erinUnverified), [])
  assertEquals(await h.invitations.uses(record.hash), 0)
  h.kc.users.get(erinUnverified)!.emailVerified = true
  assertEquals((await call(h, { userId: erinUnverified, tenant: '_u_erin', groups: [] }, 'POST', 'join', { invitation: t })).status, 200)
  assertEquals(h.kc.groupsOf(erinUnverified), ['org-acme'])
})

Deno.test('a join that Keycloak refuses takes back what it added and spends nothing', async () => {
  const h = await setup()
  const { token: t, record } = await token(h, { kind: 'join-org', orgSlug: 'acme', role: 'admin' })
  let puts = 0
  h.kc.failOn = (c) => (c.method === 'PUT' && ++puts === 2 ? 503 : null)
  const r = await call(h, dave(h), 'POST', 'join', { invitation: t })
  assertEquals(r.status, 503)
  assertEquals(h.kc.groupsOf(h.ids.dave), [], 'no half-member')
  assertEquals(await h.invitations.uses(record.hash), 0)
})

Deno.test('a create invitation cannot be used to join', async () => {
  const h = await setup()
  const r = await call(h, dave(h), 'POST', 'join', { invitation: h.createToken })
  assertEquals([r.status, r.body.error], [409, 'invitation_wrong_kind'])
})

/* ─────────── leaving, abandoning ─────────── */

Deno.test('leaving an organisation takes the leaver out of its Gitea organisation', async () => {
  const h = await setup()
  const r = await call(h, { userId: h.ids.bob }, 'DELETE', ACME)
  assertEquals(r.status, 200)
  assertEquals(h.gitea, ['-acme'])
})

Deno.test('an organisation nobody else is in can be abandoned by its creator, freeing its name', async () => {
  const h = await setup()
  const created = await call(h, dave(h), 'POST', '', { name: 'Gamma' })
  const id = created.body.activeId
  const notConfirmed = await call(h, { ...dave(h), tenant: id, groups: h.kc.groupsOf(h.ids.dave) }, 'POST', `${id}/abandon`, { confirm: 'nope' })
  assertEquals(notConfirmed.body.error, 'confirmation_mismatch')
  const bobTries = await call(h, { userId: h.ids.bob }, 'POST', `${id}/abandon`, { confirm: 'Gamma' })
  assertEquals(bobTries.body.error, 'not_creator')
  const r = await call(h, { ...dave(h), tenant: id, groups: h.kc.groupsOf(h.ids.dave) }, 'POST', `${id}/abandon`, { confirm: 'Gamma' })
  assertEquals(r.status, 200)
  assertEquals(h.deletedXrs.map((m) => `${m.kind}/${m.metadata.name}`), ['Project/gamma', 'Team/gamma-core', 'Organisation/gamma'])
  assertFalse(h.kc.hasGroup('org-gamma'))
  assertFalse(h.kc.hasGroup('org-gamma-admin'))
  assertEquals(await h.directory.bySlug('gamma'), null)
  // The name stays reserved: its Gitea org, registry and storage outlive it.
  assertEquals(r.body.nameReserved, true)
  assert(String(r.body.detail).includes('stays reserved until a platform admin purges'))
})

Deno.test('a name whose old organisation\'s credentials still exist is refused, with the reason', async () => {
  const h = await setup()
  h.deps.slugChecks = {
    namespaceExists: () => Promise.resolve(false),
    groupExists: () => Promise.resolve(false),
    credentialsExist: (slug) => Promise.resolve(slug === 'gamma'),
  }
  const r = await call(h, dave(h), 'POST', '', { name: 'Gamma' })
  assertEquals([r.status, r.body.error], [409, 'name_retired'])
  assertFalse(h.kc.hasGroup('org-gamma'), 'nothing was created')
  assertEquals(await h.invitations.uses((await h.invitations.list({ kind: 'create-org' }))[0].hash), 0, 'the invitation was not spent')
  assertEquals((await call(h, dave(h), 'POST', '', { name: 'Delta' })).status, 201)
})

Deno.test('an organisation someone else joined cannot be abandoned', async () => {
  const h = await setup()
  const created = await call(h, dave(h), 'POST', '', { name: 'Gamma' })
  const id = created.body.activeId
  h.kc.join(h.ids.bob, 'org-gamma')
  const r = await call(h, { ...dave(h), tenant: id, groups: h.kc.groupsOf(h.ids.dave) }, 'POST', `${id}/abandon`, { confirm: 'Gamma' })
  assertEquals([r.status, r.body.error], [409, 'organisation_in_use'])
  assert(h.kc.hasGroup('org-gamma'))
})
