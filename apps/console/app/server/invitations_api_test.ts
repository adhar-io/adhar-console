/**
 * /api/invitations: platform staff issue create-org invitations, an
 * organisation's admins issue (and see, and revoke) only THEIR organisation's
 * join invitations; the token is in the issuing response and nowhere else;
 * it is emailed when asked and mail is configured, and inspecting one
 * consumes nothing.
 */
import { assert, assertEquals, assertFalse } from 'jsr:@std/assert@1'
import { handleInvitations, type InvitationsDeps } from './invitations-api.ts'
import { FakeKeycloak } from './workspace/testing/fake-keycloak.ts'
import { MemoryDb } from './workspace/testing/memory-store.ts'
import { OrgDirectory } from './tenancy/directory.ts'
import { createLiveGroups } from './tenancy/entitlement.ts'
import { NO_ACCESS, orgAccess } from './tenancy/org-access.ts'
import { AttemptLimiter, memoryInvitationStore } from './tenancy/invitations.ts'
import { KIND } from './workspace/store.ts'
import type { RequestContext } from './request-user.ts'
import type { MailMessage } from './mail.ts'

const ACME = 'acme-x1y2z'
const BETA = 'beta-q9w8e'

function setup() {
  const kc = new FakeKeycloak()
  const db = new MemoryDb()
  db.put('_directory', 'workspace.org-directory', 'acme', { slug: 'acme', tenantId: ACME, name: 'Acme', createdAt: '2026-01-01T00:00:00Z' })
  db.put('_directory', 'workspace.org-directory', 'beta', { slug: 'beta', tenantId: BETA, name: 'Beta', createdAt: '2026-01-02T00:00:00Z' })
  db.put(ACME, KIND.team, 't-pay', { slug: 'payments', name: 'Payments', createdAt: '2026-01-01T00:00:00Z' })
  const ids = {
    alice: kc.addUser({ username: 'alice@acme.test' }),
    bob: kc.addUser({ username: 'bob@acme.test' }),
    olga: kc.addUser({ username: 'olga@beta.test' }),
    pat: kc.addUser({ username: 'pat@platform.test' }),
    dave: kc.addUser({ username: 'dave@else.test' }),
  }
  for (const g of ['org-acme', 'org-acme-admin']) kc.join(ids.alice, g)
  kc.join(ids.bob, 'org-acme')
  for (const g of ['org-beta', 'org-beta-admin']) kc.join(ids.olga, g)
  kc.join(ids.pat, 'platform-admin')
  const client = kc.client()
  const directory = new OrgDirectory(db.directorySource(), { log: () => {} })
  const store = memoryInvitationStore()
  const sent: MailMessage[] = []
  const state = { mail: true }
  const deps: Partial<InvitationsDeps> = {
    store,
    kc: () => client,
    liveGroups: createLiveGroups(() => client),
    openStore: (t) => Promise.resolve(db.store(t)),
    send: (m) => {
      sent.push(m)
      return Promise.resolve({ sent: true, transport: 'smtp' })
    },
    mailConfigured: () => Promise.resolve(state.mail),
    consoleUrl: () => 'https://console.example.test',
    originOk: () => true,
    attempts: new AttemptLimiter(),
  }
  return { kc, db, ids, directory, store, sent, state, deps }
}
type H = ReturnType<typeof setup>

async function call(h: H, as: { userId: string; tenant?: string }, method: string, subpath: string, body?: unknown, query = '') {
  const tenant = as.tenant ?? ACME
  const org = tenant.startsWith('_') || tenant === 'default' ? null : await h.directory.byTenant(tenant)
  const groups = h.kc.groupsOf(as.userId)
  const u = h.kc.users.get(as.userId)!
  const ctx: RequestContext = {
    user: { id: as.userId, email: u.email ?? '', name: u.username, roles: [], groups, tenants: [] },
    activeTenant: tenant,
    org,
    access: org ? orgAccess(groups, org.slug) : NO_ACCESS,
    personal: !org,
    degraded: false,
  }
  const req = new Request(`http://console.test/api/invitations/${subpath}${query}`, {
    method,
    ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  })
  const res = await handleInvitations(req, subpath, { ...h.deps, context: () => Promise.resolve(ctx) })
  return { status: res.status, body: await res.json() }
}

Deno.test('only platform staff issue create-org invitations', async () => {
  const h = setup()
  const denied = await call(h, { userId: h.ids.alice }, 'POST', '', { kind: 'create-org' })
  assertEquals([denied.status, denied.body.error], [403, 'requires_platform_admin'])
  const ok = await call(h, { userId: h.ids.pat, tenant: 'default' }, 'POST', '', { kind: 'create-org', maxUses: 5 })
  assertEquals(ok.status, 201)
  assert(ok.body.token.startsWith('adhinv_'))
  assertEquals(ok.body.link, `https://console.example.test/onboarding?invite=${ok.body.token}`)
  // The token is not stored, and no listing carries it.
  assertFalse(JSON.stringify([...h.store.records.values()]).includes(ok.body.token))
  const list = await call(h, { userId: h.ids.pat, tenant: 'default' }, 'GET', '', undefined, '?scope=platform')
  assertEquals(list.body.items.length, 1)
  assertFalse(JSON.stringify(list.body).includes(ok.body.token))
  assertEquals((await call(h, { userId: h.ids.alice }, 'GET', '', undefined, '?scope=platform')).status, 403)
})

Deno.test('org admins issue join invitations for THEIR organisation only, to teams it has', async () => {
  const h = setup()
  const member = await call(h, { userId: h.ids.bob }, 'POST', '', { kind: 'join-org', role: 'member' })
  assertEquals([member.status, member.body.error], [403, 'requires_org_admin'])
  const badTeam = await call(h, { userId: h.ids.alice }, 'POST', '', { kind: 'join-org', role: 'member', team: 'nope' })
  assertEquals([badTeam.status, badTeam.body.error], [400, 'unknown_team'])
  const ok = await call(h, { userId: h.ids.alice }, 'POST', '', { kind: 'join-org', role: 'admin', team: 'payments', orgSlug: 'beta' })
  assertEquals(ok.status, 201)
  // The organisation is the caller's active one, whatever the body says.
  assertEquals([ok.body.invitation.orgSlug, ok.body.invitation.role, ok.body.invitation.team], ['acme', 'admin', 'payments'])
  const audit = h.db.all<{ action: string }>(ACME, KIND.audit).map((d) => d.data.action)
  assert(audit.includes('invitation.create'))
})

Deno.test('another organisation\'s admin neither sees nor revokes these invitations', async () => {
  const h = setup()
  const ok = await call(h, { userId: h.ids.alice }, 'POST', '', { kind: 'join-org', role: 'member' })
  const olgaList = await call(h, { userId: h.ids.olga, tenant: BETA }, 'GET', '')
  assertEquals(olgaList.body.items, [])
  const olgaRevoke = await call(h, { userId: h.ids.olga, tenant: BETA }, 'DELETE', ok.body.invitation.id)
  assertEquals(olgaRevoke.status, 404)
  const aliceRevoke = await call(h, { userId: h.ids.alice }, 'DELETE', ok.body.invitation.id)
  assertEquals([aliceRevoke.status, aliceRevoke.body.invitation.state], [200, 'revoked'])
})

Deno.test('an invitation is emailed when asked and mail is configured; otherwise the link is the way', async () => {
  const h = setup()
  const sent = await call(h, { userId: h.ids.alice }, 'POST', '', { kind: 'join-org', role: 'member', email: 'erin@acme.test', sendEmail: true })
  assertEquals(sent.body.email.status, 'sent')
  assertEquals(h.sent.length, 1)
  assertEquals(h.sent[0].to, 'erin@acme.test')
  assert(h.sent[0].text.includes(sent.body.token), 'the email carries the token')
  assert(h.sent[0].text.includes(sent.body.link))
  h.state.mail = false
  const notSent = await call(h, { userId: h.ids.alice }, 'POST', '', { kind: 'join-org', role: 'member', email: 'fay@acme.test', sendEmail: true })
  assertEquals([notSent.status, notSent.body.email.status], [201, 'not_configured'])
  assertEquals(h.sent.length, 1)
})

Deno.test('inspecting a token says what it is for and consumes nothing; a wrong one counts as an attempt', async () => {
  const h = setup()
  const ok = await call(h, { userId: h.ids.alice }, 'POST', '', { kind: 'join-org', role: 'member', team: 'payments' })
  const seen = await call(h, { userId: h.ids.dave, tenant: '_u_dave' }, 'POST', 'inspect', { token: ok.body.token })
  assertEquals([seen.status, seen.body.kind, seen.body.orgName, seen.body.role, seen.body.team], [200, 'join-org', 'Acme', 'member', 'payments'])
  assertEquals(await h.store.uses(ok.body.invitation.id), 0)
  h.deps.attempts = new AttemptLimiter(2, 60_000)
  for (let i = 0; i < 2; i++) {
    assertEquals((await call(h, { userId: h.ids.dave, tenant: '_u_dave' }, 'POST', 'inspect', { token: 'adhinv_nope' })).status, 404)
  }
  assertEquals((await call(h, { userId: h.ids.dave, tenant: '_u_dave' }, 'POST', 'inspect', { token: ok.body.token })).status, 429)
})

Deno.test('when Keycloak cannot confirm the caller is platform staff, create-org invitations are neither issued, listed nor revoked', async () => {
  const h = setup()
  const issued = await call(h, { userId: h.ids.pat, tenant: 'default' }, 'POST', '', { kind: 'create-org' })
  assertEquals(issued.status, 201)
  // Pat's token still says platform-admin; Keycloak cannot be asked.
  h.deps.liveGroups = { get: () => Promise.resolve(null), invalidate: () => {} }
  const issue = await call(h, { userId: h.ids.pat, tenant: 'default' }, 'POST', '', { kind: 'create-org' })
  assertEquals([issue.status, issue.body.error], [503, 'authorization_unavailable'])
  const list = await call(h, { userId: h.ids.pat, tenant: 'default' }, 'GET', '', undefined, '?scope=platform')
  assertEquals([list.status, list.body.error], [503, 'authorization_unavailable'])
  const revoke = await call(h, { userId: h.ids.pat, tenant: 'default' }, 'DELETE', issued.body.invitation.id)
  assertEquals([revoke.status, revoke.body.error], [503, 'authorization_unavailable'])
  assertEquals(h.store.records.size, 1, 'nothing was issued')
  assertFalse(Boolean(h.store.records.get(issued.body.invitation.id)?.revokedAt), 'nothing was revoked')
})

Deno.test('a join invitation is bound to the organisation\'s tenant id when it is issued', async () => {
  const h = setup()
  const ok = await call(h, { userId: h.ids.alice }, 'POST', '', { kind: 'join-org', role: 'member' })
  assertEquals(h.store.records.get(ok.body.invitation.id)?.orgTenantId, ACME)
})

Deno.test('recording how the email went never undoes a revocation made while it was being sent', async () => {
  const h = setup()
  // Another admin revokes it while the mail server is still answering.
  h.deps.send = () => {
    for (const r of h.store.records.values()) Object.assign(r, { revokedAt: '2026-12-16T00:00:00Z', revokedBy: { id: 'olga', label: 'olga' } })
    return Promise.resolve({ sent: true, transport: 'smtp' })
  }
  const r = await call(h, { userId: h.ids.alice }, 'POST', '', { kind: 'join-org', role: 'member', email: 'erin@acme.test', sendEmail: true })
  assertEquals(r.body.email.status, 'sent')
  const rec = h.store.records.get(r.body.invitation.id)!
  assertEquals([rec.revokedAt, rec.delivery?.email], ['2026-12-16T00:00:00Z', 'sent'])
})
