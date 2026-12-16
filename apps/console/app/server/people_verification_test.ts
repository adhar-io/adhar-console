/**
 * /api/people/* — platform staff vouch for someone's email address.
 *
 * Pinned here: only platform staff (by their LIVE Keycloak groups, never the
 * token or anything the browser sends) may mark an email verified; nobody may
 * mark their own, staff included; every verification lands in the platform
 * organisation's audit trail (who, whom, when) and nothing is verified when it
 * cannot be recorded; Keycloak gets the whole account back with only the
 * verification changed; and the banner's mail state follows the adhar-smtp
 * Secret.
 */
import { assert, assertEquals, assertFalse } from 'jsr:@std/assert@1'
import { handlePeople, mailConfigured, mailStateOf, type PeopleDeps, verifyRefusal } from './people-verification.ts'
import { FakeKeycloak } from './workspace/testing/fake-keycloak.ts'
import { MemoryDb } from './workspace/testing/memory-store.ts'
import { createLiveGroups } from './tenancy/entitlement.ts'
import { NO_ACCESS, PLATFORM_TENANT_ID } from './tenancy/org-access.ts'
import { KIND } from './workspace/store.ts'
import type { RequestContext } from './request-user.ts'
import type { SmtpRead, SmtpSettings } from './smtp-config.ts'

const SMTP: SmtpSettings = {
  enabled: true,
  host: 'smtp.example.test',
  port: 587,
  security: 'starttls',
  from: 'noreply@example.test',
  fromDisplayName: 'Adhar',
  username: '',
  password: '',
}

function setup() {
  const kc = new FakeKeycloak()
  const db = new MemoryDb()
  const ids = {
    pat: kc.addUser({ username: 'pat@platform.test', firstName: 'Pat', lastName: 'Staff' }),
    sam: kc.addUser({ username: 'sam@platform.test', emailVerified: false }), // staff, unverified
    eve: kc.addUser({ username: 'eve@else.test', firstName: 'Eve', lastName: 'Newcomer', emailVerified: false, requiredActions: ['VERIFY_EMAIL', 'CONFIGURE_TOTP'] }),
    olga: kc.addUser({ username: 'olga@acme.test', emailVerified: false }), // an org admin, not staff
    bot: kc.addUser({ username: 'service-account-thing', email: 'bot@else.test', emailVerified: false }),
    noemail: kc.addUser({ username: 'nobody', emailVerified: false }),
    done: kc.addUser({ username: 'done@else.test' }),
  }
  kc.join(ids.pat, 'platform-admin')
  kc.join(ids.sam, 'super-admin')
  kc.join(ids.olga, 'org-acme-admin')
  const client = kc.client()
  let smtp: SmtpRead = { found: false }
  const h = {
    kc,
    db,
    ids,
    setSmtp: (r: SmtpRead) => (smtp = r),
    deps: {
      kc: () => client,
      liveGroups: createLiveGroups(() => client),
      originOk: () => true,
      smtp: () => Promise.resolve(smtp),
      openStore: (t: string) => Promise.resolve(db.store(t)),
    } as Partial<PeopleDeps>,
  }
  return h
}

type H = ReturnType<typeof setup>

function ctxFor(h: H, userId: string, tokenGroups?: string[]): RequestContext {
  const u = h.kc.users.get(userId)!
  return {
    user: { id: userId, email: u.email ?? '', name: u.username, roles: [], groups: tokenGroups ?? h.kc.groupsOf(userId), tenants: [] },
    activeTenant: 'default',
    org: null,
    access: NO_ACCESS,
    personal: true,
    degraded: false,
  }
}

async function call(h: H, as: { userId: string; groups?: string[] }, method: string, sub: string, body?: unknown, extra: Partial<PeopleDeps> = {}) {
  const res = await handlePeople(
    new Request(`http://console.test/api/people/${sub}`, {
      method,
      ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    }),
    sub,
    { ...h.deps, context: () => Promise.resolve(ctxFor(h, as.userId, as.groups)), ...extra },
  )
  return { status: res.status, body: await res.json() }
}

const puts = (h: H) => h.kc.writes().filter((c) => c.method === 'PUT')
const audits = (h: H, tenant = PLATFORM_TENANT_ID) => h.db.all<Record<string, unknown>>(tenant, KIND.audit)

/* ─────────── the rule ─────────── */

Deno.test('verifyRefusal: platform staff by live groups, never themselves', () => {
  assertEquals(verifyRefusal('a', null, 'b')?.status, 503, 'Keycloak could not be asked: no decision')
  assertEquals(verifyRefusal('a', [], 'b')?.error, 'requires_platform_admin')
  assertEquals(verifyRefusal('a', ['org-acme-admin', 'admin', 'platform-developer'], 'b')?.error, 'requires_platform_admin')
  for (const g of ['platform-admin', 'platform-engineer', 'super-admin']) {
    assertEquals(verifyRefusal('a', [g], 'b'), null, g)
    assertEquals(verifyRefusal('a', [g], 'a')?.error, 'cannot_verify_self', `${g} on themselves`)
  }
  // Case matters (Kubernetes binds groups case-sensitively).
  assertEquals(verifyRefusal('a', ['PLATFORM-ADMIN'], 'b')?.error, 'requires_platform_admin')
})

/* ─────────── verifying ─────────── */

Deno.test('staff marks another person verified: the whole account goes back, VERIFY_EMAIL goes, the audit names who and whom', async () => {
  const h = setup()
  const r = await call(h, { userId: h.ids.pat }, 'POST', `${h.ids.eve}/verify-email`)
  assertEquals(r.status, 200)
  assertEquals(r.body.alreadyVerified, false)
  const eve = h.kc.users.get(h.ids.eve)!
  assert(eve.emailVerified)
  assertEquals(eve.requiredActions, ['CONFIGURE_TOTP'])
  // The fake clears what a PUT leaves out, like Keycloak's user profile can.
  assertEquals([eve.firstName, eve.lastName, eve.email, eve.username], ['Eve', 'Newcomer', 'eve@else.test', 'eve@else.test'])
  const [a] = audits(h)
  assertEquals(audits(h).length, 1)
  assertEquals(a.data.action, 'member.verify_email')
  assertEquals((a.data.actor as Record<string, unknown>).id, h.ids.pat)
  assertEquals((a.data.actor as Record<string, unknown>).label, 'pat@platform.test')
  assertEquals((a.data.target as Record<string, unknown>).id, h.ids.eve)
  assertEquals((a.data.target as Record<string, unknown>).label, 'eve@else.test')
  assertEquals(a.data.outcome, 'success')
  assert(typeof a.data.at === 'string')
})

Deno.test('nobody verifies their own email — not even staff', async () => {
  const h = setup()
  const r = await call(h, { userId: h.ids.sam }, 'POST', `${h.ids.sam}/verify-email`)
  assertEquals(r.status, 403)
  assertEquals(r.body.error, 'cannot_verify_self')
  assertFalse(h.kc.users.get(h.ids.sam)!.emailVerified)
  assertEquals(puts(h).length, 0)
  // Another member of staff can.
  assertEquals((await call(h, { userId: h.ids.pat }, 'POST', `${h.ids.sam}/verify-email`)).status, 200)
  assert(h.kc.users.get(h.ids.sam)!.emailVerified)
})

Deno.test('an organisation admin, or a token that claims staff, may not verify anyone', async () => {
  const h = setup()
  const r = await call(h, { userId: h.ids.olga }, 'POST', `${h.ids.eve}/verify-email`, { role: 'platform-admin', groups: ['platform-admin'] })
  assertEquals(r.status, 403)
  assertEquals(r.body.error, 'requires_platform_admin')
  // A token still carrying platform-admin after Keycloak took it away.
  const stale = await call(h, { userId: h.ids.olga, groups: ['platform-admin'] }, 'POST', `${h.ids.eve}/verify-email`)
  assertEquals(stale.status, 403)
  assertEquals(puts(h).length, 0)
  assertFalse(h.kc.users.get(h.ids.eve)!.emailVerified)
  assertEquals(audits(h).length, 0)
})

Deno.test('when Keycloak cannot confirm the caller is staff, nothing is verified', async () => {
  const h = setup()
  const r = await call(h, { userId: h.ids.pat, groups: ['platform-admin'] }, 'POST', `${h.ids.eve}/verify-email`, undefined, {
    liveGroups: { get: () => Promise.resolve(null), invalidate: () => {} },
  })
  assertEquals(r.status, 503)
  assertEquals(puts(h).length, 0)
})

Deno.test('when Keycloak cannot confirm the caller is staff, the realm\'s unverified accounts are not listed', async () => {
  const h = setup()
  // The session still says platform-admin.
  const r = await call(h, { userId: h.ids.pat, groups: ['platform-admin'] }, 'GET', 'unverified', undefined, {
    liveGroups: { get: () => Promise.resolve(null), invalidate: () => {} },
  })
  assertEquals([r.status, r.body.error], [503, 'authorization_unavailable'])
  assertFalse('items' in r.body)
  assertFalse(JSON.stringify(r.body).includes('eve@else.test'))
})

Deno.test('no audit trail, no verification; a foreign origin is refused', async () => {
  const h = setup()
  const r = await call(h, { userId: h.ids.pat }, 'POST', `${h.ids.eve}/verify-email`, undefined, { openStore: () => Promise.resolve(null) })
  assertEquals(r.status, 503)
  assertEquals(puts(h).length, 0)
  const o = await call(h, { userId: h.ids.pat }, 'POST', `${h.ids.eve}/verify-email`, undefined, { originOk: () => false })
  assertEquals(o.status, 403)
  assertEquals(puts(h).length, 0)
})

Deno.test('already verified, a service account, no email, a bad id', async () => {
  const h = setup()
  const again = await call(h, { userId: h.ids.pat }, 'POST', `${h.ids.done}/verify-email`)
  assertEquals([again.status, again.body.alreadyVerified], [200, true])
  assertEquals(puts(h).length, 0)
  assertEquals(audits(h).length, 0, 'nothing changed, nothing to record')
  assertEquals((await call(h, { userId: h.ids.pat }, 'POST', `${h.ids.bot}/verify-email`)).status, 404)
  assertEquals((await call(h, { userId: h.ids.pat }, 'POST', `${h.ids.noemail}/verify-email`)).body.error, 'no_email')
  assertEquals((await call(h, { userId: h.ids.pat }, 'POST', 'not-a-uuid/verify-email')).status, 400)
  assertEquals((await call(h, { userId: h.ids.pat }, 'POST', `${crypto.randomUUID()}/verify-email`)).status, 404)
  assertEquals(puts(h).length, 0)
})

Deno.test('a Keycloak refusal is reported and recorded as a failure', async () => {
  const h = setup()
  h.kc.failOn = (c) => (c.method === 'PUT' ? 403 : null)
  const r = await call(h, { userId: h.ids.pat }, 'POST', `${h.ids.eve}/verify-email`)
  assertEquals(r.status, 502)
  assertEquals(r.body.error, 'keycloak_denied')
  assertEquals(audits(h).map((a) => a.data.outcome), ['failure'])
})

/* ─────────── listing and the banner ─────────── */

Deno.test('staff list every unverified account with an email; service accounts are not people', async () => {
  const h = setup()
  const r = await call(h, { userId: h.ids.sam }, 'GET', 'unverified')
  assertEquals(r.status, 200)
  const emails = (r.body.items as Array<{ email: string; self: boolean }>).map((p) => p.email).sort()
  assertEquals(emails, ['eve@else.test', 'olga@acme.test', 'sam@platform.test'])
  assertEquals((r.body.items as Array<{ email: string; self: boolean }>).find((p) => p.self)?.email, 'sam@platform.test')
  assertEquals(r.body.mail, { state: 'absent', configured: false })
  const q = await call(h, { userId: h.ids.pat }, 'GET', 'unverified')
  assertEquals(q.status, 200)
  assertEquals((await call(h, { userId: h.ids.olga }, 'GET', 'unverified')).status, 403)
})

Deno.test('the banner follows the adhar-smtp Secret', () => {
  assertEquals(mailStateOf({ found: false }), 'absent')
  assertEquals(mailStateOf({ found: true, settings: { ...SMTP, enabled: false } }), 'disabled')
  assertEquals(mailStateOf({ found: true, settings: { ...SMTP, host: '' } }), 'incomplete')
  assertEquals(mailStateOf({ found: true, settings: SMTP }), 'enabled')
  assertEquals(mailStateOf({ error: 'HTTP 403' }), 'unknown')
  assertEquals(['absent', 'disabled', 'incomplete', 'enabled', 'unknown'].map((s) => mailConfigured(s as never)), [false, false, false, true, null])
})

Deno.test('anyone reads their own state, from Keycloak rather than their token', async () => {
  const h = setup()
  h.setSmtp({ found: true, settings: SMTP })
  const eve = await call(h, { userId: h.ids.eve }, 'GET', 'me')
  assertEquals(eve.body, { email: 'eve@else.test', emailVerified: false, mailConfigured: true })
  await call(h, { userId: h.ids.pat }, 'POST', `${h.ids.eve}/verify-email`)
  assertEquals((await call(h, { userId: h.ids.eve }, 'GET', 'me')).body.emailVerified, true)
})
