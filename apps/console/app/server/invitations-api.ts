import { env } from '@adhar/utils'
import { originOk } from './k8s/gateway.ts'
import { getRequestContext, type RequestContext, unauthorized } from './request-user.ts'
import { invitationMail, isMailConfigured, type MailMessage, type MailResult, sendMail } from './mail.ts'
import { getKeycloakAdmin, type IdentityDirectory, kcErrorResponse } from './workspace/keycloak-admin.ts'
import { KIND, openStore, type Store, type TeamDoc, writeAudit } from './workspace/store.ts'
import { type LiveGroups, sharedLiveGroups } from './tenancy/entitlement.ts'
import { confirmOrgAdminLive, isPlatformAdmin, OrgAccessError, type OrgRole } from './tenancy/org-access.ts'
import {
  attemptKeys,
  AttemptLimiter,
  dbInvitationStore,
  inspectInvitation,
  type InvitationStore,
  isIssueProblem,
  issueInvitation,
  type Redeemer,
  REDEEM_DETAIL,
  redemptionAttempts,
  revokeInvitation,
  toView,
} from './tenancy/invitations.ts'

/**
 * Invitations — `/api/invitations/*` (the model is tenancy/invitations.ts).
 *
 *   GET    /api/invitations?scope=platform  create-org invitations   (platform admins)
 *   GET    /api/invitations?scope=org       join invitations of the active organisation (its admins)
 *   POST   /api/invitations                 issue one → { invitation, token, link, email }
 *                                           the token is in THIS response only
 *   DELETE /api/invitations/<id>            revoke
 *   POST   /api/invitations/inspect         { token } → what it is for, and whether
 *                                           the caller can use it (consumes nothing)
 *
 * A join invitation is redeemed with `POST /api/organizations/join`, a create
 * invitation with `POST /api/organizations` — the endpoints that do what the
 * invitation is for, so a token is spent only when that succeeds.
 */

export interface InvitationsDeps {
  context(req: Request): Promise<RequestContext | null>
  store: InvitationStore
  kc(): IdentityDirectory | null
  liveGroups: LiveGroups
  openStore(tenant: string): Promise<Store | null>
  send(msg: MailMessage): Promise<MailResult>
  mailConfigured(): Promise<boolean>
  consoleUrl(): string
  originOk(req: Request): boolean
  attempts: AttemptLimiter
}

let defaultStore: InvitationStore | null = null
const DEFAULT_DEPS: InvitationsDeps = {
  context: getRequestContext,
  get store() {
    return (defaultStore ??= dbInvitationStore())
  },
  kc: getKeycloakAdmin,
  liveGroups: sharedLiveGroups,
  openStore,
  send: (msg) => sendMail(msg),
  mailConfigured: () => isMailConfigured(),
  consoleUrl: consolePublicUrl,
  originOk,
  attempts: redemptionAttempts,
}

/** The console's public base URL, for links in emails ('' when unknown — the UI builds the link then). */
export function consolePublicUrl(): string {
  return (env('AUTH_PUBLIC_URL') ?? env('ADHAR_CONSOLE_URL') ?? '').replace(/\/$/, '')
}

/** The link an invitation is accepted at. Relative when the console's own URL is not known. */
export function inviteLink(base: string, token: string): string {
  return `${base}/onboarding?invite=${encodeURIComponent(token)}`
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })

function withCookie(res: Response, cookie?: string): Response {
  if (cookie) res.headers.append('set-cookie', cookie)
  return res
}

/**
 * The redeeming account as Keycloak says it is — the verified flag comes
 * from Keycloak, never from the token or the session, because an email-bound
 * invitation is exactly the case where an unverified address is someone
 * else's sign-up.
 */
export async function redeemerOf(kc: IdentityDirectory | null, user: { id: string; name: string; email: string }): Promise<Redeemer> {
  const u = kc ? await kc.getUser(user.id).catch(() => null) : null
  return {
    userId: user.id,
    label: user.email || user.name,
    email: u?.email ?? user.email,
    emailVerified: u?.emailVerified === true,
  }
}

/**
 * Platform staff by the groups Keycloak holds NOW — null when allowed, else
 * the refusal. When Keycloak cannot say, the answer is 503, never the
 * session's groups: a role taken away since sign-in is still in the token.
 */
async function platformAdminRefusal(deps: InvitationsDeps, ctx: RequestContext, detail?: string): Promise<Response | null> {
  const live = await deps.liveGroups.get(ctx.user.id, 0).catch(() => null)
  if (live === null) {
    return json({
      error: 'authorization_unavailable',
      detail: 'Your platform role could not be checked with Keycloak right now, so nothing was done. Try again shortly.',
    }, 503)
  }
  if (!isPlatformAdmin(live)) return json({ error: 'requires_platform_admin', ...(detail ? { detail } : {}) }, 403)
  return null
}

/** Org admin of the ACTIVE organisation, confirmed live — null when allowed, else the refusal. */
async function orgAdminRefusal(deps: InvitationsDeps, ctx: RequestContext): Promise<Response | null> {
  if (!ctx.org) {
    return json({ error: 'no_organisation', detail: 'Open the organisation you want to invite people to first.' }, 409)
  }
  if (ctx.access.role !== 'admin') {
    return json({ error: 'requires_org_admin', detail: 'Only organisation admins can invite people.' }, 403)
  }
  const kc = deps.kc()
  if (kc) {
    try {
      await confirmOrgAdminLive(kc, ctx.user.id, ctx.org.slug)
    } catch (e) {
      if (e instanceof OrgAccessError) return json({ error: 'requires_org_admin', detail: 'Only organisation admins can invite people.' }, 403)
      throw e
    }
  }
  return null
}

export async function handleInvitations(req: Request, subpath: string, overrides: Partial<InvitationsDeps> = {}): Promise<Response> {
  const deps: InvitationsDeps = { ...DEFAULT_DEPS, ...overrides }
  const ctx = await deps.context(req)
  if (!ctx) return unauthorized()
  const attach = (res: Response) => withCookie(res, ctx.refreshedCookie)
  const method = req.method.toUpperCase()
  if (method !== 'GET' && !deps.originOk(req)) return attach(json({ error: 'origin_not_allowed' }, 403))
  const seg = subpath.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
  try {
    if (seg.length === 0 && method === 'GET') return attach(await list(req, deps, ctx))
    if (seg.length === 0 && method === 'POST') return attach(await issue(req, deps, ctx))
    if (seg.length === 1 && seg[0] === 'inspect' && method === 'POST') return attach(await inspect(req, deps, ctx))
    if (seg.length === 1 && method === 'DELETE') return attach(await revoke(req, deps, ctx, seg[0]))
    return attach(json({ error: 'not_found' }, 404))
  } catch (e) {
    const kc = kcErrorResponse(e)
    if (kc) return attach(kc)
    if (e instanceof Error && /database not configured/.test(e.message)) {
      return attach(json({ error: 'store_unavailable', detail: 'Invitations need the console database.' }, 503))
    }
    console.error('[invitations] handler error:', e instanceof Error ? e.message : e)
    return attach(json({ error: 'internal_error' }, 500))
  }
}

async function list(req: Request, deps: InvitationsDeps, ctx: RequestContext): Promise<Response> {
  const scope = new URL(req.url).searchParams.get('scope') ?? 'org'
  let records
  if (scope === 'platform') {
    const refused = await platformAdminRefusal(deps, ctx)
    if (refused) return refused
    records = await deps.store.list({ kind: 'create-org' })
  } else {
    const refused = await orgAdminRefusal(deps, ctx)
    if (refused) return refused
    records = await deps.store.list({ kind: 'join-org', orgSlug: ctx.org!.slug })
  }
  const views = await Promise.all(records.map(async (r) => toView(r, await deps.store.uses(r.hash))))
  views.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return json({ items: views, mailConfigured: await deps.mailConfigured().catch(() => false) })
}

async function issue(req: Request, deps: InvitationsDeps, ctx: RequestContext): Promise<Response> {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'invalid_json' }, 400)
  const kind = body.kind === 'create-org' ? 'create-org' : body.kind === 'join-org' ? 'join-org' : null
  if (!kind) return json({ error: 'invalid_kind', detail: 'kind is create-org or join-org.' }, 400)
  const by = { id: ctx.user.id, label: ctx.user.email || ctx.user.name }

  let orgStore: Store | null = null
  let team: string | undefined
  if (kind === 'create-org') {
    const refused = await platformAdminRefusal(deps, ctx, 'Only platform staff can invite someone to create an organisation.')
    if (refused) return refused
  } else {
    const refused = await orgAdminRefusal(deps, ctx)
    if (refused) return refused
    orgStore = await deps.openStore(ctx.activeTenant)
    if (typeof body.team === 'string' && body.team) {
      const teams = orgStore ? await orgStore.list<TeamDoc>(KIND.team) : []
      if (!teams.some((t) => t.data.slug === body.team)) {
        return json({ error: 'unknown_team', detail: `This organisation has no team "${body.team}".` }, 400)
      }
      team = body.team
    }
  }

  const issued = await issueInvitation(deps.store, {
    kind,
    // An unknown role reaches normaliseIssue as typed and is refused there.
    // The tenant id binds it to THIS organisation, not to whatever holds the slug when it is redeemed.
    ...(kind === 'join-org'
      ? { orgSlug: ctx.org!.slug, orgName: ctx.org!.name, orgTenantId: ctx.org!.tenantId, role: (body.role ?? 'member') as OrgRole, team }
      : {}),
    email: typeof body.email === 'string' ? body.email : undefined,
    maxUses: body.maxUses === undefined ? undefined : Number(body.maxUses),
    expiresInDays: body.expiresInDays === undefined ? undefined : Number(body.expiresInDays),
    note: typeof body.note === 'string' ? body.note : undefined,
  }, by)
  if (isIssueProblem(issued)) return json(issued, 400)
  const { token, record } = issued
  const base = deps.consoleUrl()
  const link = inviteLink(base, token)

  // Email when asked AND there is an address AND mail is configured; the link
  // to copy is in the response either way.
  let email: { status: 'sent' | 'failed' | 'not_configured' | 'skipped'; detail?: string } = { status: 'skipped' }
  if (body.sendEmail === true && record.email) {
    if (!(await deps.mailConfigured().catch(() => false))) {
      email = { status: 'not_configured', detail: 'Email is not configured on this platform — copy the link instead.' }
    } else {
      const msg = invitationMail({
        kind,
        link: base ? link : `${link} (on this platform's console)`,
        token,
        orgName: record.orgName,
        role: record.role,
        team: record.team,
        invitedBy: by.label,
        expiresAt: record.expiresAt,
        note: record.note,
      })
      const res = await deps.send({ ...msg, to: record.email })
      email = res.sent ? { status: 'sent' } : { status: 'failed', detail: 'The email could not be delivered — copy the link instead.' }
      if (!res.sent) console.warn('[invitations] invitation email failed:', res.detail ?? res.reason)
    }
    await deps.store.setDelivery(record.hash, { email: email.status, to: record.email, at: new Date().toISOString() }, by.id)
  }

  if (kind === 'join-org' && orgStore) {
    await writeAudit(orgStore, { id: ctx.user.id, name: by.label }, 'invitation.create', { type: 'member', id: record.hash.slice(0, 12), label: record.email ?? `${record.role} invitation` }, req, {
      role: record.role,
      team: record.team,
      maxUses: record.maxUses,
      expiresAt: record.expiresAt,
      emailed: email.status,
    })
  }
  return json({ invitation: toView(record, 0), token, link, email }, 201)
}

async function revoke(req: Request, deps: InvitationsDeps, ctx: RequestContext, id: string): Promise<Response> {
  const rec = await deps.store.get(id)
  if (!rec) return json({ error: 'not_found' }, 404)
  if (rec.kind === 'create-org') {
    const refused = await platformAdminRefusal(deps, ctx)
    if (refused) return refused
  } else {
    const refused = await orgAdminRefusal(deps, ctx)
    if (refused) return refused
    // Another organisation's invitation is not this admin's to see or revoke.
    if (rec.orgSlug !== ctx.org!.slug) return json({ error: 'not_found' }, 404)
  }
  const by = { id: ctx.user.id, label: ctx.user.email || ctx.user.name }
  const next = await revokeInvitation(deps.store, id, by)
  if (!next) return json({ error: 'not_found' }, 404)
  if (rec.kind === 'join-org') {
    const store = await deps.openStore(ctx.activeTenant)
    if (store) {
      await writeAudit(store, { id: by.id, name: by.label }, 'invitation.revoke', { type: 'member', id: id.slice(0, 12), label: rec.email ?? `${rec.role} invitation` }, req)
    }
  }
  return json({ invitation: toView(next, await deps.store.uses(id)) })
}

/**
 * What a token is for, before using it: the onboarding wizard shows "Join
 * Acme as a member" or "Create an organisation" and asks for confirmation.
 * Counts as an attempt (a failed inspect is a failed guess).
 */
async function inspect(req: Request, deps: InvitationsDeps, ctx: RequestContext): Promise<Response> {
  const keys = attemptKeys(req, ctx.user.id)
  const wait = deps.attempts.retryAfter(keys)
  if (wait > 0) {
    const res = json({ error: 'rate_limited', detail: `Too many invitation attempts. Try again in ${wait} seconds.` }, 429)
    res.headers.set('retry-after', String(wait))
    return res
  }
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
  const who = await redeemerOf(deps.kc(), ctx.user)
  const seen = await inspectInvitation(deps.store, body.token, who, null)
  if (!seen.ok) {
    deps.attempts.fail(keys)
    return json({ error: seen.error, detail: REDEEM_DETAIL[seen.error] }, seen.error === 'invalid_invitation' ? 404 : 409)
  }
  const r = seen.record
  return json({
    kind: r.kind,
    ...(r.kind === 'join-org' ? { orgName: r.orgName, orgSlug: r.orgSlug, role: r.role, team: r.team } : {}),
    emailBound: Boolean(r.email),
    expiresAt: r.expiresAt,
    invitedBy: r.createdBy.label,
    ...(r.note ? { note: r.note } : {}),
  })
}
