import { env } from '@adhar/utils'
import { apiServerFetch, originOk } from './k8s/gateway.ts'
import { getK8sServiceToken } from './tool-registry.ts'
import { getRequestContext, type RequestContext, unauthorized } from './request-user.ts'
import { isPlatformAdmin } from './tenancy/org-access.ts'
import { type LiveGroups, sharedLiveGroups } from './tenancy/entitlement.ts'
import { type MailMessage, type MailResult, sendMail, smtpTransport, testMail } from './mail.ts'
import { getKeycloakAdmin, type RealmMailState } from './workspace/keycloak-admin.ts'
import {
  DEFAULT_PORT,
  invalidateSmtpCache,
  readSmtpSecret,
  secretDataFromSettings,
  secretPath,
  SMTP_SECRET_NAME,
  SMTP_SECRET_NAMESPACE,
  type SmtpRead,
  type SmtpSecurity,
  type SmtpSettings,
} from './smtp-config.ts'

/**
 * Settings → Email — the platform's outgoing mail server, `/api/settings/smtp`.
 *
 *   GET   /api/settings/smtp       → { settings (no password), passwordSet, source }
 *   GET   /api/settings/smtp/delivery → { reachable: true | false | null, detail? } does the
 *                                     SAVED server accept a connection from here; null = mail is off
 *   PUT   /api/settings/smtp       → save; `password` omitted/empty keeps the stored one,
 *                                     `clearPassword: true` removes it
 *   POST  /api/settings/smtp/test  → { to, settings? } send a test email with the
 *                                     saved settings, or with unsaved form values
 *                                     (the stored password filling in a blank one)
 *
 * Platform admins only — the same people who administer every organisation
 * (`isPlatformAdmin`, read live from Keycloak). The server is the platform's,
 * not an organisation's: Keycloak sends its set-password and verify-email
 * messages through it too (smtp-config.ts has the Secret contract).
 *
 * The password is write-only: no response carries it, and the audit log
 * line names the fields that changed, never their values.
 */

export interface SmtpSettingsDeps {
  context(req: Request): Promise<RequestContext | null>
  liveGroups: LiveGroups
  read(): Promise<SmtpRead>
  write(s: SmtpSettings, existing: SmtpRead): Promise<{ ok: true } | { ok: false; status: number; detail: string }>
  send(msg: MailMessage, s: SmtpSettings): Promise<MailResult>
  originOk(req: Request): boolean
  consoleUrl(): string
  /** The realm's mail state as Keycloak holds it now; null when it cannot be asked. */
  realm(): Promise<RealmMailState | null>
  /** Does host:port accept a TCP connection from this pod? Asked after a failed test send and by `/delivery`. */
  reachable(host: string, port: number): Promise<boolean>
  /** The MX hosts of a mail domain (lower case, no trailing dot); [] when unknown. */
  mxHosts(domain: string): Promise<string[]>
}

async function tcpReachable(host: string, port: number, ms = 6000): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const conn = await Promise.race([
      Deno.connect({ hostname: host, port }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), ms)
      }),
    ])
    conn.close()
    return true
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

async function lookupMx(domain: string): Promise<string[]> {
  try {
    const recs = await Deno.resolveDns(domain, 'MX')
    return recs.map((r) => r.exchange.toLowerCase().replace(/\.$/, ''))
  } catch {
    return []
  }
}

/**
 * Why a test send failed, in words an admin can act on (2026-12-16). Two causes
 * look identical from the SMTP library — a timeout — and both happened on the
 * same platform: the host was the domain's INCOMING server (its MX record,
 * smtp.secureserver.net for GoDaddy, which never accepts submissions), and the
 * cloud dropped outbound 25/465/587 (Civo), where a relay on 2525/2587 works.
 */
export function explainSendFailure(detail: string, s: SmtpSettings, facts: { reachable: boolean; mx: string[] }): string {
  const hints = deliveryHints(s, facts)
  return hints.length ? `${hints.join(' ')} (${detail})` : detail
}

function deliveryHints(s: SmtpSettings, facts: { reachable: boolean; mx: string[] }): string[] {
  const host = s.host.toLowerCase().replace(/\.$/, '')
  const domain = s.from.split('@')[1]?.toLowerCase() ?? ''
  const hints: string[] = []
  if (domain && facts.mx.includes(host)) {
    hints.push(
      `${s.host} is where mail TO ${domain} is delivered (its MX record), not a server that sends mail for you. ` +
        `Use your provider's outgoing (submission) server instead — for GoDaddy that is smtpout.secureserver.net.`,
    )
  }
  if (!facts.reachable) {
    hints.push(
      `The platform could not connect to ${s.host}:${s.port} at all. Many clouds (Civo among them) block outbound mail ports 25, 465 and 587; ` +
        `ask the cloud to lift the block for your account, or use a provider with an alternate port — SendGrid, Brevo, Mailgun and Postmark listen on 2525 (starttls), Amazon SES and Resend on 2587 (starttls) and 2465 (ssl).`,
    )
  }
  return hints
}

/** The reachability of a server and its domain's MX hosts; a check that itself fails accuses nobody. */
async function deliveryFacts(deps: SmtpSettingsDeps, s: SmtpSettings): Promise<{ reachable: boolean; mx: string[] }> {
  const domain = s.from.split('@')[1] ?? ''
  const [reachable, mx] = await Promise.all([
    deps.reachable(s.host, s.port).catch(() => true),
    domain ? deps.mxHosts(domain).catch(() => [] as string[]) : Promise.resolve([] as string[]),
  ])
  return { reachable, mx }
}

const DEFAULT_DEPS: SmtpSettingsDeps = {
  context: getRequestContext,
  liveGroups: sharedLiveGroups,
  read: () => readSmtpSecret(),
  write: writeSmtpSecret,
  send: (msg, s) => sendMail(msg, { transport: smtpTransport(s) }),
  reachable: tcpReachable,
  mxHosts: lookupMx,
  originOk,
  consoleUrl: () => (env('AUTH_PUBLIC_URL') ?? env('ADHAR_CONSOLE_URL') ?? '').replace(/\/$/, ''),
  realm: async () => {
    const kc = getKeycloakAdmin()
    if (!kc?.realmMailState) return null
    return await kc.realmMailState().catch(() => null)
  },
}

/** How long Keycloak takes to follow the Secret (its client-reconcile CronJob). */
export const KEYCLOAK_APPLY_NOTE = 'Keycloak applies changes within 5 minutes.'

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } })

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
// A host name or an IP literal; nothing that could smuggle a path or a scheme.
const HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$|^\[?[0-9A-Fa-f:.]+\]?$/
// deno-lint-ignore no-control-regex
const CONTROL_RE = /[\x00-\x1f\x7f]/

export const EMPTY_SETTINGS: SmtpSettings = {
  enabled: false,
  host: '',
  port: DEFAULT_PORT.starttls,
  security: 'starttls',
  from: '',
  fromDisplayName: 'Adhar',
  username: '',
  password: '',
}

/** Settings as a response shows them: everything but the password. */
export function publicView(s: SmtpSettings) {
  const { password, ...rest } = s
  return { ...rest, passwordSet: password.length > 0 }
}

export type SmtpProblem = { error: string; detail: string }

/**
 * Merge a request body onto the stored settings and validate the result.
 * A blank/absent password keeps the stored one (the form never receives it,
 * so it cannot send it back); `clearPassword` removes it.
 */
export function mergeSettings(body: Record<string, unknown>, stored: SmtpSettings): SmtpSettings | SmtpProblem {
  const str = (k: string, fallback: string) => (typeof body[k] === 'string' ? (body[k] as string).trim() : fallback)
  const security = str('security', stored.security).toLowerCase()
  if (security !== 'starttls' && security !== 'ssl' && security !== 'none') {
    return { error: 'invalid_security', detail: 'Security is starttls, ssl or none — Keycloak refuses any other value.' }
  }
  const portRaw = body.port === undefined ? stored.port : Number(body.port)
  if (!Number.isInteger(portRaw) || portRaw < 1 || portRaw > 65535) return { error: 'invalid_port', detail: 'The port is a number from 1 to 65535 — Keycloak refuses any other value.' }
  const enabled = typeof body.enabled === 'boolean' ? body.enabled : stored.enabled
  const host = str('host', stored.host)
  const from = str('from', stored.from).toLowerCase()
  const fromDisplayName = str('fromDisplayName', stored.fromDisplayName).slice(0, 100)
  const username = str('username', stored.username)
  const typedPassword = typeof body.password === 'string' ? body.password : ''
  const password = body.clearPassword === true ? '' : typedPassword ? typedPassword : stored.password
  if (host && (host.length > 253 || !HOST_RE.test(host))) return { error: 'invalid_host', detail: 'The host is a host name or an IP address, without a scheme or port.' }
  if (from && (from.length > 254 || !EMAIL_RE.test(from) || CONTROL_RE.test(from))) return { error: 'invalid_from', detail: 'The from address is an email address.' }
  // deno-lint-ignore no-control-regex
  if (CONTROL_RE.test(fromDisplayName) || CONTROL_RE.test(username) || /[\r\n\x00]/.test(password)) {
    return { error: 'invalid_value', detail: 'Names and credentials may not contain line breaks or control characters.' }
  }
  if (username.length > 254 || password.length > 1024) return { error: 'invalid_value', detail: 'The username or password is too long.' }
  // Keycloak follows this Secret, and an ENABLED Secret without a host or a
  // from address (or with a port that is not a number, or an unknown
  // security) is one it refuses: it leaves the realm's mail as it was and
  // email verification OFF. Saying so here beats a save that silently does
  // nothing on the Keycloak side.
  if (enabled && (!host || !from)) {
    return {
      error: 'incomplete',
      detail: `To turn email on, give the ${[!host ? 'host' : '', !from ? 'from address' : ''].filter(Boolean).join(' and ')} — Keycloak refuses an enabled server without them and would leave email verification off.`,
    }
  }
  if (security === 'none' && username && password && enabled && !isLocalHost(host)) {
    // Allowed — some relays inside the cluster take AUTH in the clear — but
    // only to a host that does not leave the cluster or the machine.
    return { error: 'plaintext_auth', detail: 'Sending a password over an unencrypted connection is only allowed to an in-cluster relay. Choose starttls or ssl.' }
  }
  return { enabled, host, port: portRaw, security: security as SmtpSecurity, from, fromDisplayName, username, password }
}

function isLocalHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.svc') || host.endsWith('.svc.cluster.local') || !host.includes('.')
}

export const isProblem = (v: SmtpSettings | SmtpProblem): v is SmtpProblem => 'error' in v

/** Create or replace the Secret with exactly the contract's keys. */
export async function writeSmtpSecret(
  s: SmtpSettings,
  existing: SmtpRead,
  token: string | undefined = getK8sServiceToken(),
): Promise<{ ok: true } | { ok: false; status: number; detail: string }> {
  if (!token) return { ok: false, status: 503, detail: 'console ServiceAccount token unavailable' }
  const found = 'found' in existing && existing.found
  const manifest = {
    apiVersion: 'v1',
    kind: 'Secret',
    type: 'Opaque',
    metadata: {
      name: SMTP_SECRET_NAME,
      namespace: SMTP_SECRET_NAMESPACE,
      labels: { 'app.kubernetes.io/managed-by': 'adhar-console', 'adhar.io/contract': 'smtp' },
      ...(found && existing.resourceVersion ? { resourceVersion: existing.resourceVersion } : {}),
    },
    data: secretDataFromSettings(s),
  }
  const res = await apiServerFetch(
    token,
    found ? secretPath() : `/api/v1/namespaces/${SMTP_SECRET_NAMESPACE}/secrets`,
    { method: found ? 'PUT' : 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(manifest) },
  )
  await res.body?.cancel().catch(() => {})
  if (res.ok) return { ok: true }
  return {
    ok: false,
    status: res.status,
    detail: res.status === 403
      ? `The console's ServiceAccount may not write Secret ${SMTP_SECRET_NAMESPACE}/${SMTP_SECRET_NAME} (RBAC).`
      : res.status === 409
      ? 'The settings changed while you were editing them. Reload and save again.'
      : `Saving the settings answered HTTP ${res.status}.`,
  }
}

/**
 * Platform admin by the groups Keycloak holds NOW; null when allowed, else the
 * refusal. When Keycloak cannot say: 503, never the session's groups (a role
 * taken away since sign-in is still in the token).
 */
async function platformAdminRefusal(deps: SmtpSettingsDeps, ctx: RequestContext): Promise<Response | null> {
  const live = await deps.liveGroups.get(ctx.user.id, 0).catch(() => null)
  if (live === null) {
    return json({
      error: 'authorization_unavailable',
      detail: 'Your platform role could not be checked with Keycloak right now, so nothing was read or changed. Try again shortly.',
    }, 503)
  }
  if (!isPlatformAdmin(live)) {
    return json({ error: 'requires_platform_admin', detail: 'Only platform admins can see or change the platform\'s email server.' }, 403)
  }
  return null
}

/** Per-admin ceiling on test sends — each is a real email to an address someone typed. */
const testSends = new Map<string, number[]>()
function testLimited(userId: string, now = Date.now()): boolean {
  const recent = (testSends.get(userId) ?? []).filter((t) => now - t < 10 * 60_000)
  if (recent.length >= 10) return true
  recent.push(now)
  testSends.set(userId, recent)
  return false
}

export async function handleSmtpSettings(req: Request, subpath: string, overrides: Partial<SmtpSettingsDeps> = {}): Promise<Response> {
  const deps: SmtpSettingsDeps = { ...DEFAULT_DEPS, ...overrides }
  const ctx = await deps.context(req)
  if (!ctx) return unauthorized()
  const method = req.method.toUpperCase()
  if (method !== 'GET' && !deps.originOk(req)) return json({ error: 'origin_not_allowed' }, 403)
  const refused = await platformAdminRefusal(deps, ctx)
  if (refused) return refused
  const seg = subpath.replace(/^\/+|\/+$/g, '')

  const current = await deps.read()
  if ('error' in current) {
    console.warn('[smtp-settings] reading the Secret failed:', current.error)
    return json({ error: 'settings_unavailable', detail: 'The email settings could not be read from the cluster. Try again shortly.' }, 503)
  }
  const stored = current.found ? current.settings : EMPTY_SETTINGS

  if (seg === '' && method === 'GET') {
    return json({
      settings: publicView(stored),
      saved: current.found,
      secret: `${SMTP_SECRET_NAMESPACE}/${SMTP_SECRET_NAME}`,
      // What Keycloak has NOW — it follows the Secret on its own schedule.
      realm: await deps.realm().catch(() => null),
      applyNote: KEYCLOAK_APPLY_NOTE,
    })
  }

  // Its own request, so a blocked port (a six-second timeout) never holds the
  // page up. Until 2026-12-19 a saved server nothing could reach looked exactly
  // like a working one here: "Mail server: <host>", and no mail ever arrived.
  if (seg === 'delivery' && method === 'GET') {
    if (!stored.enabled || !stored.host) return json({ reachable: null })
    const facts = await deliveryFacts(deps, stored)
    return json(facts.reachable ? { reachable: true } : { reachable: false, detail: deliveryHints(stored, facts).join(' ') })
  }

  if (seg === '' && method === 'PUT') {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'invalid_json' }, 400)
    const next = mergeSettings(body, stored)
    if (isProblem(next)) return json(next, 400)
    const out = await deps.write(next, current)
    if (!out.ok) return json({ error: 'save_failed', detail: out.detail }, out.status === 409 ? 409 : 502)
    invalidateSmtpCache()
    const changed = (Object.keys(next) as Array<keyof SmtpSettings>).filter((k) => next[k] !== stored[k])
    console.info(`[smtp-settings] ${ctx.user.email || ctx.user.id} saved the email settings (changed: ${changed.join(', ') || 'nothing'})`)
    return json({ settings: publicView(next), saved: true, applyNote: KEYCLOAK_APPLY_NOTE })
  }

  if (seg === 'test' && method === 'POST') {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const to = typeof body.to === 'string' ? body.to.trim() : ''
    if (!EMAIL_RE.test(to) || CONTROL_RE.test(to)) return json({ error: 'invalid_email', detail: 'Send the test to an email address.' }, 400)
    if (testLimited(ctx.user.id)) return json({ error: 'rate_limited', detail: 'Ten test emails in ten minutes is the limit. Try again shortly.' }, 429)
    // Unsaved values are tested as typed; the stored password fills a blank one.
    const draft = body.settings && typeof body.settings === 'object' ? mergeSettings({ ...(body.settings as Record<string, unknown>), enabled: true }, stored) : stored
    if (isProblem(draft)) return json(draft, 400)
    if (!draft.host || !draft.from) return json({ error: 'incomplete', detail: 'Give at least the host and the from address first.' }, 400)
    const msg = { ...testMail({ sentBy: ctx.user.email || ctx.user.name, consoleUrl: deps.consoleUrl() }), to }
    const res = await deps.send(msg, draft)
    if (res.sent) return json({ sent: true, to })
    // The SMTP server's own words help the admin fix it; they never contain the password.
    const raw = res.detail ?? res.reason ?? 'The email could not be sent.'
    return json({ sent: false, error: 'send_failed', detail: explainSendFailure(raw, draft, await deliveryFacts(deps, draft)) }, 502)
  }

  return json({ error: 'not_found' }, 404)
}
