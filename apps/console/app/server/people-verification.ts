import { originOk } from './k8s/gateway.ts'
import { getRequestContext, type RequestContext, unauthorized } from './request-user.ts'
import { getKeycloakAdmin, type IdentityDirectory, kcErrorResponse, keycloakNotConfigured, type KcUser } from './workspace/keycloak-admin.ts'
import { type LiveGroups, sharedLiveGroups } from './tenancy/entitlement.ts'
import { isPlatformAdmin, PLATFORM_TENANT_ID, UUID_RE } from './tenancy/org-access.ts'
import { openStore, type Store, writeAudit } from './workspace/store.ts'
import { cachedSmtpSecret, type SmtpRead, usableSmtp } from './smtp-config.ts'

/**
 * People → email verification — `/api/people/*`.
 *
 *   GET  /api/people/me                 the caller's own account: is its email
 *                                       verified, and can this platform send mail
 *                                       (anyone signed in — the onboarding page)
 *   GET  /api/people/unverified         platform staff: every account in the realm
 *                                       whose email Keycloak has not verified, and
 *                                       the mail state for the banner
 *   POST /api/people/<id>/verify-email  platform staff: mark that account's email
 *                                       verified — never their own
 *
 * Why it exists: every app's oauth2-proxy (and Plane) refuses an id_token whose
 * `email_verified` is false, and on a cluster with no mail server Keycloak can
 * never send the verification mail. So a person who signed themselves up is
 * locked out of everything but the console until someone with authority
 * VOUCHES that the address is theirs. That someone is platform staff
 * (`isPlatformAdmin`: platform-admin, platform-engineer, super-admin — the same
 * people who may already add an unverified account to an organisation,
 * workspace/handlers.ts `allowUnverifiedEmail`), read LIVE from Keycloak for the
 * write, never from anything the browser sends.
 *
 * Nobody verifies their own address, staff included: vouching for yourself
 * proves nothing, and it would turn a compromised unverified staff account into
 * one every app trusts. Another member of staff — or the CLI, which acts as the
 * platform's own admin — does it.
 *
 * Every verification is recorded: who, whom, when, in the platform
 * organisation's audit trail (Settings → Audit log in `adhar`) and in the
 * server log. With no console database there is no audit trail, so nothing is
 * verified. The console has no event-bus publisher; Keycloak's own admin
 * events are off on this realm.
 *
 * Keycloak permission: manage-users on realm-management, which the console's
 * service account already holds (the keycloak package's realm job grants it;
 * TestConsoleServiceAccountNeverHoldsManageRealm pins it).
 */

/** Where the adhar-smtp Secret leaves mail: what the admin view's banner reads. */
export type MailState = 'enabled' | 'disabled' | 'incomplete' | 'absent' | 'unknown'

export interface PeopleDeps {
  context(req: Request): Promise<RequestContext | null>
  kc(): IdentityDirectory | null
  liveGroups: LiveGroups
  originOk(req: Request): boolean
  smtp(): Promise<SmtpRead>
  openStore(tenant: string): Promise<Store | null>
}

const DEFAULT_DEPS: PeopleDeps = {
  context: getRequestContext,
  kc: getKeycloakAdmin,
  liveGroups: sharedLiveGroups,
  originOk,
  smtp: () => cachedSmtpSecret(),
  openStore,
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })

/** The Secret's verdict: only an enabled, complete server can send Keycloak's verification mail. */
export function mailStateOf(read: SmtpRead): MailState {
  if ('error' in read) return 'unknown'
  if (!read.found) return 'absent'
  if (!read.settings.enabled) return 'disabled'
  return usableSmtp(read.settings) ? 'enabled' : 'incomplete'
}

/** True / false for the banner; null when the cluster would not say (no banner then). */
export function mailConfigured(state: MailState): boolean | null {
  return state === 'unknown' ? null : state === 'enabled'
}

function displayName(u: KcUser): string {
  const full = [u.firstName, u.lastName].filter((s) => s && s.trim()).join(' ').trim()
  return full || u.username || u.email || u.id
}

export interface UnverifiedPerson {
  userId: string
  email: string
  name: string
  username: string
  enabled: boolean
  createdAt?: string
  /** The caller's own account: listed, but they cannot verify it. */
  self: boolean
}

/**
 * Who may mark `targetId`'s email verified: platform staff by their LIVE
 * groups, and never for themselves. Null when allowed, else the refusal. Pure,
 * so the rule is tested on its own (people_verification_test.ts).
 */
export function verifyRefusal(callerId: string, liveGroups: readonly string[] | null, targetId: string): { status: number; error: string; detail: string } | null {
  if (liveGroups === null) {
    return { status: 503, error: 'authorization_unavailable', detail: 'Your platform role could not be checked with Keycloak right now, so nothing was changed. Try again shortly.' }
  }
  if (!isPlatformAdmin(liveGroups)) {
    return { status: 403, error: 'requires_platform_admin', detail: 'Only platform admins can mark an email address verified.' }
  }
  if (callerId === targetId) {
    return { status: 403, error: 'cannot_verify_self', detail: 'You cannot vouch for your own email address. Ask another platform admin, or verify it from the email Keycloak sends.' }
  }
  return null
}

/**
 * Platform staff by the groups Keycloak holds NOW; null when allowed, else the
 * refusal — 503 when Keycloak cannot say, like `verifyRefusal`, never the
 * session's groups.
 */
async function staffRefusal(deps: PeopleDeps, ctx: RequestContext, detail: string): Promise<Response | null> {
  const live = await deps.liveGroups.get(ctx.user.id, 0).catch(() => null)
  if (live === null) {
    return json({
      error: 'authorization_unavailable',
      detail: 'Your platform role could not be checked with Keycloak right now. Try again shortly.',
    }, 503)
  }
  if (!isPlatformAdmin(live)) return json({ error: 'requires_platform_admin', detail }, 403)
  return null
}

export async function handlePeople(req: Request, subpath: string, overrides: Partial<PeopleDeps> = {}): Promise<Response> {
  const deps: PeopleDeps = { ...DEFAULT_DEPS, ...overrides }
  const ctx = await deps.context(req)
  if (!ctx) return unauthorized()
  const attach = (res: Response) => {
    if (ctx.refreshedCookie) res.headers.append('set-cookie', ctx.refreshedCookie)
    return res
  }
  const method = req.method.toUpperCase()
  if (method !== 'GET' && !deps.originOk(req)) return attach(json({ error: 'origin_not_allowed' }, 403))
  const seg = subpath.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
  try {
    if (seg.length === 1 && seg[0] === 'me' && method === 'GET') return attach(await me(deps, ctx))
    if (seg.length === 1 && seg[0] === 'unverified' && method === 'GET') return attach(await unverified(req, deps, ctx))
    if (seg.length === 2 && seg[1] === 'verify-email' && method === 'POST') return attach(await verify(req, deps, ctx, seg[0]))
    return attach(json({ error: 'not_found' }, 404))
  } catch (e) {
    const kc = kcErrorResponse(e)
    if (kc) return attach(kc)
    console.error('[people] handler error:', e)
    return attach(json({ error: 'internal_error' }, 500))
  }
}

/** The caller's own verification state, read from Keycloak — never from the session's token. */
async function me(deps: PeopleDeps, ctx: RequestContext): Promise<Response> {
  const kc = deps.kc()
  const mail = mailStateOf(await deps.smtp().catch((e) => ({ error: String(e) })))
  const u = kc ? await kc.getUser(ctx.user.id).catch(() => null) : null
  return json({
    email: u?.email ?? ctx.user.email ?? '',
    // Null when Keycloak could not say: the page then says nothing rather than guess.
    emailVerified: u ? u.emailVerified === true : null,
    mailConfigured: mailConfigured(mail),
  })
}

async function unverified(req: Request, deps: PeopleDeps, ctx: RequestContext): Promise<Response> {
  const refused = await staffRefusal(deps, ctx, 'Only platform admins see every unverified account.')
  if (refused) return refused
  const kc = deps.kc()
  if (!kc) return keycloakNotConfigured()
  const q = (new URL(req.url).searchParams.get('q') ?? '').trim().toLowerCase().slice(0, 100)
  const [list, smtp] = await Promise.all([kc.listUnverifiedUsers(), deps.smtp().catch((e) => ({ error: String(e) }) as SmtpRead)])
  const items: UnverifiedPerson[] = list.users
    .map((u) => ({
      userId: u.id,
      email: u.email ?? '',
      name: displayName(u),
      username: u.username,
      enabled: u.enabled !== false,
      ...(u.createdTimestamp ? { createdAt: new Date(u.createdTimestamp).toISOString() } : {}),
      self: u.id === ctx.user.id,
    }))
    .filter((p) => !q || p.email.toLowerCase().includes(q) || p.name.toLowerCase().includes(q) || p.username.toLowerCase().includes(q))
    .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '') || a.email.localeCompare(b.email))
  const state = mailStateOf(smtp)
  return json({ items, truncated: list.truncated, mail: { state, configured: mailConfigured(state) } })
}

async function verify(req: Request, deps: PeopleDeps, ctx: RequestContext, userId: string): Promise<Response> {
  if (!UUID_RE.test(userId)) return json({ error: 'invalid_user_id' }, 400)
  const live = await deps.liveGroups.get(ctx.user.id, 0).catch(() => null)
  const refused = verifyRefusal(ctx.user.id, live, userId)
  if (refused) {
    if (refused.error === 'cannot_verify_self') console.warn(`[people] ${ctx.user.email || ctx.user.id} tried to verify their own email; refused`)
    return json({ error: refused.error, detail: refused.detail }, refused.status)
  }
  const kc = deps.kc()
  if (!kc) return keycloakNotConfigured()
  // No audit trail, no verification: the record is part of the action.
  const store = await deps.openStore(PLATFORM_TENANT_ID)
  if (!store) {
    return json({ error: 'store_unavailable', detail: 'The console database is not configured, so this cannot be recorded — and is not done.' }, 503)
  }
  const target = await kc.getUser(userId)
  if (!target || (target.username ?? '').startsWith('service-account-')) {
    return json({ error: 'user_not_found', detail: 'No Keycloak account has that id.' }, 404)
  }
  if (!target.email) return json({ error: 'no_email', detail: 'That account has no email address to verify.' }, 400)
  const by = { id: ctx.user.id, name: ctx.user.email || ctx.user.name }
  const whom = { type: 'member', id: userId, label: target.email }
  let result: { changed: boolean }
  try {
    result = await kc.markEmailVerified(userId)
  } catch (e) {
    await writeAudit(store, by, 'member.verify_email', whom, req, { email: target.email }, 'failure')
    throw e
  }
  if (result.changed) {
    await writeAudit(store, by, 'member.verify_email', whom, req, { email: target.email, vouchedBy: by.name })
    console.info(`[people] ${by.name} (${by.id}) marked the email of ${target.email} (${userId}) verified`)
  }
  return json({
    userId,
    email: target.email,
    emailVerified: true,
    alreadyVerified: !result.changed,
    // Apps read the claim from the person's NEXT token.
    note: 'They may need to sign out and in again before every app accepts them.',
  })
}
