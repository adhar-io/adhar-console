import { env } from '@adhar/utils'
import { usernameFromEmail } from '@adhar/api-clients/coder'
import { getRequestContext, getRequestUser } from './request-user.ts'
import { getServerAuthConfig } from '@adhar/auth/server'
import { getTool } from './tool-registry.ts'
import { proxyToolRequest } from './proxy.ts'
import { toPublicToolUrl, toolPublicUrl } from './domain.ts'

/**
 * Opening a cloud IDE as the right person.
 *
 * `/api/svc/coder/*` reaches Coder with the console's own credential, so the
 * console can read workspaces. A BROWSER opening code-server cannot use that:
 * the IDE is served by Coder's own app proxy on Coder's domain, and the tab
 * arrives with no Coder session. Every "Open in VS Code" therefore ended at
 * Coder's sign-in page, or at a 404 for a workspace the visitor could not see.
 *
 * Coder accepts a session token as the `coder_session_token` query parameter
 * on an app URL, exchanges it for a cookie on its own domain and redirects to
 * the clean URL. So the fix is to mint a SHORT-LIVED token for the workspace's
 * owner here, server-side, and hand the browser a URL that already carries it.
 *
 * Whose token, and why that is safe:
 *
 *   • the signed-in person's own Coder account, matched by e-mail, and created
 *     for them when they have none and belong to an organisation or the platform
 *     (`mayHaveEnvironment`) — they are getting a token for themselves;
 *   • when the console runs WITHOUT an identity provider (a laptop against a
 *     dev cluster: no Keycloak, stub session) there is no person to match, so
 *     it falls back to the console's own Coder identity. That is the same
 *     identity this process already uses for every Coder call, and the
 *     credential is already on that laptop, so nothing is escalated. The
 *     fallback is refused as soon as an identity provider is configured, and
 *     refused outright adhar-controlplane.
 *
 * The client never names an owner: it asks for a workspace it can already see
 * and the owner is resolved here, so nobody can request a token for someone
 * else by editing a request.
 */

const KEY_LIFETIME_SECONDS = 120
/**
 * Desktop IDEs keep the token: the VS Code Coder extension and JetBrains
 * Gateway use it for every reconnect, so a two-minute token dropped the
 * session minutes after it opened. A week matches Coder's own "Open in VS
 * Code" and is still a token minted for the person themselves.
 */
const DESKTOP_KEY_LIFETIME = '168h'
const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/
/** Only the home directory or one repository folder directly under it. */
const FOLDER_RE = /^\/home\/coder(\/[A-Za-z0-9][A-Za-z0-9._-]{0,99})?$/

export type IdeKind = 'code-server' | 'vscode-desktop' | 'intellij'
const CODE_SERVER_RE = /^code-server$|vscode-web|^code$/i

export interface CoderIdentity {
  /** Coder username whose workspaces this person drives. Empty when unresolved. */
  owner: string
  /** True when `owner` is this person's own account (not the console's). */
  matched: boolean
  /** True when the account was created for them just now. */
  created: boolean
  /** Why it is not matched — shown to the person rather than swallowed. */
  reason?: string
}

function withCookie(res: Response, cookie?: string): Response {
  if (cookie) res.headers.append('set-cookie', cookie)
  return res
}

/** True when this console has no identity provider — a laptop, not a deployment. */
function stubAuth(): boolean {
  return !getServerAuthConfig() && !env('KUBERNETES_SERVICE_HOST')
}

/** Call Coder through the console's own tool proxy, reusing its credential. */
async function coder<T>(req: Request, path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const upstream = new Request(`http://internal/api/svc/coder${path}`, {
    method: init?.method ?? 'GET',
    headers: {
      accept: 'application/json',
      ...(init?.body === undefined ? {} : { 'content-type': 'application/json' }),
      // Forward the caller's cookies so per-user proxy modes still apply.
      ...(req.headers.get('cookie') ? { cookie: req.headers.get('cookie')! } : {}),
    },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
  })
  // `trusted`: these are the console's own fixed Coder calls for THIS user's
  // account and workspaces, not a browser-chosen path; the browser itself
  // cannot reach Coder's owner credential (tool-scope.ts).
  const res = await proxyToolRequest(upstream, 'coder', path, { trusted: true })
  const text = await res.text()
  if (!res.ok) {
    let detail = text.slice(0, 300)
    try {
      const j = JSON.parse(text) as { message?: string; detail?: string; validations?: Array<{ detail?: string }> }
      detail = [j.message, j.detail, ...(j.validations ?? []).map((v) => v.detail)].filter(Boolean).join(' — ') || detail
    } catch { /* not JSON */ }
    throw new Error(`Coder ${res.status}: ${detail}`)
  }
  return (text ? JSON.parse(text) : {}) as T
}

interface CoderUser {
  id?: string
  username: string
  email?: string
  status?: 'active' | 'dormant' | 'suspended' | string
  /** ISO time; `0001-01-01T00:00:00Z` for an account nobody has ever used. */
  last_seen_at?: string
  organization_ids?: string[]
}

/**
 * Coder marks an account `dormant`, and a dormant account cannot be used —
 * not even by the workspace agent, which is where this actually bites. A
 * workspace created for a dormant user builds fine and reports `running`, and
 * then its agent is refused:
 *
 *   401: User is not active (status = "dormant"). Contact an admin to
 *   reactivate your account.
 *
 * So the environment never becomes usable and no IDE can attach to it, while
 * everything upstream looks healthy.
 *
 * Two facts about Coder 2.37 decide how to clear it (read in coderd, and seen
 * in this platform's audit log on 2026-12-06):
 *
 *   • an account is created `dormant` unless `user_status` says otherwise;
 *   • every 15 minutes the dormancy job marks dormant EVERY active account
 *     whose `last_seen_at` is older than 90 days — and an account the console
 *     created has `last_seen_at` = 0001-01-01, because the person never used
 *     it. `PUT /users/{id}/status/activate` does NOT touch `last_seen_at`, so
 *     the console's activation at 13:11 was undone by the job at 13:25.
 *
 * What makes an account active AND seen is what a sign-in does: a request
 * authenticated with one of the person's own keys (Coder's
 * ActivateDormantUser with UserIsSeen, or the last-seen refresh). So the
 * console mints a key for the person, makes one request with it, and deletes
 * the key. `suspended` is deliberately NOT touched: that is an administrator
 * disabling an account, and undoing it from a console page would be the
 * console overriding a decision it knows nothing about. The platform's
 * CronJob coder-user-activity does the same for every workspace owner, for
 * people who stop opening the console (adhar: coder/manifests/user-activity.yaml).
 */
export const SEEN_REFRESH_MS = 7 * 24 * 60 * 60 * 1000

/** True when the account must be woken before anything of theirs can run. */
export function needsWake(user: Pick<CoderUser, 'status' | 'last_seen_at'>, now = Date.now()): boolean {
  if (user.status === 'suspended') return false
  if (user.status === 'dormant') return true
  const seen = user.last_seen_at ? Date.parse(user.last_seen_at) : NaN
  // Never seen (0001-01-01), unparseable, or seen long enough ago that the
  // dormancy job could take it before the person's next visit.
  return !Number.isFinite(seen) || now - seen >= SEEN_REFRESH_MS
}

/** The Coder calls waking an account takes; injected so the order can be tested. */
export interface CoderAccountIo {
  /** POST /api/v2/users/{who}/keys as the console; the new key. */
  mintKey(who: string): Promise<string>
  /** GET /api/v2/users/me with `key`; the HTTP status. */
  whoAmI(key: string): Promise<number>
  /** DELETE /api/v2/users/{who}/keys/{keyId} as the console. */
  deleteKey(who: string, keyId: string): Promise<void>
  /** PUT /api/v2/users/{who}/status/activate as the console. */
  activate(who: string): Promise<void>
}

/**
 * Make the account active and seen, as a sign-in would. Returns a message for
 * the person when it could not be done, undefined otherwise.
 */
export async function wakeCoderAccount(
  user: CoderUser,
  io: CoderAccountIo,
  now = Date.now(),
): Promise<string | undefined> {
  if (!needsWake(user, now)) return undefined
  const who = user.id || user.username
  let why = ''
  try {
    const key = await io.mintKey(who)
    try {
      const status = await io.whoAmI(key)
      if (status >= 200 && status < 300) return undefined
      why = `Coder answered ${status} to the account's own key`
    } finally {
      // The key existed only to be used once; it is not left behind. A Coder
      // key is "<id>-<secret>".
      await io.deleteKey(who, key.split('-')[0]).catch(() => undefined)
    }
  } catch (e) {
    why = e instanceof Error ? e.message : String(e)
  }
  // Second best: active now, though the dormancy job may take it back while
  // the account stays unseen. Better than a workspace whose agent is refused.
  if (user.status === 'dormant') {
    try {
      await io.activate(who)
      return undefined
    } catch (e) {
      why = `${why}; activating it failed too (${e instanceof Error ? e.message : String(e)})`
    }
    // Worth reporting rather than swallowing: the workspace will build and
    // then sit there with an agent nothing can talk to.
    return `Coder account "${user.username}" is dormant and could not be reactivated: ${why}`
  }
  return undefined
}

/** The body that creates a person's Coder account: ACTIVE, never Coder's default `dormant`. */
export function newCoderUserBody(email: string, username: string, name: string | undefined, orgs: string[]) {
  return {
    email,
    username,
    name: name || undefined,
    login_type: 'oidc',
    user_status: 'active',
    organization_ids: orgs,
  }
}

async function ensureActive(req: Request, user: CoderUser): Promise<string | undefined> {
  const internal = (getTool('coder')?.baseUrl ?? '').replace(/\/$/, '')
  return await wakeCoderAccount(user, {
    mintKey: async (who) => {
      const minted = await coder<{ key: string }>(req, `/api/v2/users/${encodeURIComponent(who)}/keys`, { method: 'POST', body: {} })
      if (!minted.key) throw new Error('Coder minted no key')
      return minted.key
    },
    whoAmI: async (key) => {
      if (!internal) throw new Error('no Coder URL')
      const res = await fetch(`${internal}/api/v2/users/me`, {
        headers: { accept: 'application/json', 'Coder-Session-Token': key },
        signal: AbortSignal.timeout(10_000),
      })
      await res.body?.cancel()
      return res.status
    },
    deleteKey: async (who, keyId) => {
      await coder(req, `/api/v2/users/${encodeURIComponent(who)}/keys/${encodeURIComponent(keyId)}`, { method: 'DELETE' })
    },
    activate: async (who) => {
      await coder<CoderUser>(req, `/api/v2/users/${encodeURIComponent(who)}/status/activate`, { method: 'PUT' })
    },
  })
}

/**
 * The usernames to try for an e-mail, in order: Coder's own rule, then — every
 * `user1@…` maps to `user1` — the same with six hex digits of the address. The
 * platform's CronJob coder-access names accounts identically.
 */
export async function coderUsernames(email: string): Promise<[string, string]> {
  const base = usernameFromEmail(email)
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email.toLowerCase()))
  const hash = [...new Uint8Array(digest).slice(0, 3)].map((b) => b.toString(16).padStart(2, '0')).join('')
  return [base, `${base.slice(0, 25).replace(/-$/, '')}-${hash}`]
}

/**
 * Whether somebody may have a cloud environment: a member of an organisation, or
 * one of the platform's people. Anybody may register in Keycloak, and an
 * environment is a shell inside the cluster, so registering alone gives none.
 * CronJob coder-access (adhar: application/coder/manifests/access.yaml) applies
 * the same rule to existing accounts, and suspends whoever no longer meets it.
 */
export function mayHaveEnvironment(groups: readonly string[], org: string | null): boolean {
  return org !== null ||
    groups.some((g) => /^(org-|ws-team-|platform-|application-|security-)/.test(g) || g === 'admin' || g === 'super-admin')
}

const NO_ENVIRONMENT = 'Cloud environments are for members of an organisation, and you are not in one yet. ' +
  'Create one or accept an invitation, then open the environment again.'

const isConflict = (e: unknown): boolean => /\b409\b|already exists/i.test(e instanceof Error ? e.message : String(e))

/**
 * The Coder account this request acts as. Order: the person's own account,
 * an account created for them, then — only without an identity provider — the
 * console's own.
 */
export async function resolveCoderIdentity(req: Request): Promise<CoderIdentity> {
  const auth = await getRequestUser(req)
  const email = auth?.user.email?.trim().toLowerCase() ?? ''

  if (email) {
    // "Could not look" and "looked and found nothing" are DIFFERENT answers, and
    // conflating them is what produced the contradictory message
    //   Coder has no account for <email>, and one could not be created
    //   (Coder 409: User already exists.)
    // The lookup had failed with a 400, an empty `catch` turned that into "no
    // account", and the create then collided with the account that was there all
    // along. A lookup that errors is now reported as a lookup error.
    let lookupError = ''
    const findByEmail = async (): Promise<CoderUser | undefined> => {
      const found = await coder<{ users?: CoderUser[] }>(
        req,
        `/api/v2/users?q=${encodeURIComponent(email)}&limit=5`,
      )
      return (found.users ?? []).find((u) => u.email?.toLowerCase() === email)
    }

    const entitled = mayHaveEnvironment(auth?.user.groups ?? [], (await getRequestContext(req).catch(() => null))?.org?.slug ?? null)

    try {
      const exact = await findByEmail()
      if (exact) {
        if (exact.status === 'suspended') {
          return {
            owner: '',
            matched: false,
            created: false,
            reason: entitled
              ? `Coder account "${exact.username}" is suspended. If you joined an organisation a moment ago it is ` +
                `restored within five minutes; otherwise an administrator has to reactivate it.`
              : NO_ENVIRONMENT,
          }
        }
        const problem = await ensureActive(req, exact)
        return { owner: exact.username, matched: true, created: false, ...(problem ? { reason: problem } : {}) }
      }
    } catch (e) {
      lookupError = e instanceof Error ? e.message : String(e)
    }

    if (!entitled && !stubAuth()) return { owner: '', matched: false, created: false, reason: NO_ENVIRONMENT }

    const [username, second] = await coderUsernames(email)
    try {
      const me = await coder<CoderUser>(req, '/api/v2/users/me')
      const orgs = me.organization_ids?.length
        ? me.organization_ids
        : (await coder<Array<{ id: string }>>(req, '/api/v2/organizations')).map((o) => o.id)
      const create = (name: string) =>
        coder<CoderUser>(req, '/api/v2/users', { method: 'POST', body: newCoderUserBody(email, name, auth?.user.name, orgs) })
      const made = await create(username).catch(async (e) => {
        // The name is somebody else's, unless the account is this person's after
        // all (a lookup that missed it): that one is adopted below.
        if (!isConflict(e) || await findByEmail()) throw e
        return await create(second)
      })
      // Active is not enough: never seen, the dormancy job takes it back
      // within 15 minutes, mid-build (see needsWake). Wake it as a sign-in would.
      const problem = await ensureActive(req, { ...made, last_seen_at: made.last_seen_at ?? '0001-01-01T00:00:00Z' })
      return { owner: made.username, matched: true, created: true, ...(problem ? { reason: problem } : {}) }
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e)

      // A CONFLICT is not a failure — it is Coder telling us the account exists.
      // Re-read after it, because the most likely cause of landing here is a
      // lookup that could not see what the create just bumped into.
      if (isConflict(e)) {
        try {
          const exact = await findByEmail()
          if (exact) {
            const problem = await ensureActive(req, exact)
            return { owner: exact.username, matched: true, created: false, ...(problem ? { reason: problem } : {}) }
          }
        } catch { /* fall through to the reported error below */ }

        // Both names are other people's. Adopting one would hand this person
        // somebody else's workspaces, so refuse and say precisely why.
        return {
          owner: '',
          matched: false,
          created: false,
          reason:
            `Coder already has users named "${username}" and "${second}" whose e-mail is not ${email}. An ` +
            `administrator should rename one of them in the Coder UI (Users).`,
        }
      }

      if (!stubAuth()) {
        // Lead with the lookup failure when there was one: that is the actual
        // fault, and "no account" would be a guess built on top of it.
        const detail = lookupError
          ? `could not read Coder's user list (${lookupError}), and creating an account failed too (${reason})`
          : `no account matched ${email} and one could not be created (${reason})`
        return { owner: '', matched: false, created: false, reason: `Coder integration error: ${detail}.` }
      }
    }
  }

  if (!stubAuth()) {
    return {
      owner: '',
      matched: false,
      created: false,
      reason: 'You are signed in without an e-mail address, so no Coder account could be matched. Add one to your Keycloak account and sign in again.',
    }
  }
  // Laptop, no identity provider: act as the console's own Coder identity.
  const me = await coder<CoderUser>(req, '/api/v2/users/me')
  return {
    owner: me.username,
    matched: false,
    created: false,
    reason: `No identity provider is configured, so cloud environments open as the console's own Coder account (${me.username}).`,
  }
}

/** `GET /api/coder/identity` — whose workspaces the browser should show and drive. */
export async function handleCoderIdentity(req: Request): Promise<Response> {
  if (req.method !== 'GET') return new Response('Method Not Allowed', { status: 405 })
  const auth = await getRequestUser(req)
  try {
    const id = await resolveCoderIdentity(req)
    return withCookie(Response.json(id), auth?.refreshedCookie)
  } catch (e) {
    return withCookie(
      Response.json({ owner: '', matched: false, created: false, reason: e instanceof Error ? e.message : String(e) }),
      auth?.refreshedCookie,
    )
  }
}

/* ───────── external auth: the person's Gitea link inside Coder ───────── */

/** What the browser needs to know about one Coder external-auth provider. */
export interface ExternalAuthStatus {
  provider: string
  /** False when this Coder has no such provider — nothing to link, nothing to wait for. */
  configured: boolean
  authenticated: boolean
  displayName?: string
  /**
   * Opening this in the person's browser starts the link: Coder's
   * `/external-auth/<id>/callback` without a `code` redirects to the provider
   * (and back), signing the person in to Coder first if needed.
   */
  startUrl: string
}

export function externalAuthStatus(
  provider: string,
  coderStatus: number,
  body: { authenticated?: boolean; display_name?: string } | null,
  publicBase: string,
): ExternalAuthStatus {
  const startUrl = `${publicBase}/external-auth/${provider}/callback?redirect=${encodeURIComponent(`/external-auth/${provider}`)}`
  if (coderStatus === 404) return { provider, configured: false, authenticated: false, startUrl }
  return { provider, configured: true, authenticated: Boolean(body?.authenticated), displayName: body?.display_name, startUrl }
}

/** Short-lived keys minted for a person, reused while they last (polling must not mint one per call). */
const userKeys = new Map<string, { key: string; expires: number }>()

async function userKey(req: Request, owner: string): Promise<string> {
  const cached = userKeys.get(owner)
  if (cached && cached.expires - Date.now() > 30_000) return cached.key
  const minted = await coder<{ key: string }>(req, `/api/v2/users/${encodeURIComponent(owner)}/keys`, {
    method: 'POST',
    body: { lifetime: `${KEY_LIFETIME_SECONDS}s` },
  })
  if (!minted.key) throw new Error('Coder minted no key')
  userKeys.set(owner, { key: minted.key, expires: Date.now() + KEY_LIFETIME_SECONDS * 1000 })
  return minted.key
}

/**
 * `GET /api/coder/external-auth?provider=gitea` — has the person linked Gitea
 * in Coder? Asked AS the person (a key minted for them): the console's own
 * Coder identity has its own links, and answering with those said "linked" for
 * everyone. A workspace's first `git clone` of a private repository otherwise
 * waits on GIT_ASKPASS for a link nobody was shown, and the IDE opened on an
 * empty folder (2026-10-27).
 */
export async function handleCoderExternalAuth(req: Request): Promise<Response> {
  if (req.method !== 'GET') return new Response('Method Not Allowed', { status: 405 })
  const auth = await getRequestUser(req)
  const provider = new URL(req.url).searchParams.get('provider') || 'gitea'
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(provider)) {
    return withCookie(Response.json({ error: 'invalid_provider' }, { status: 400 }), auth?.refreshedCookie)
  }
  let identity: CoderIdentity
  try {
    identity = await resolveCoderIdentity(req)
  } catch (e) {
    return withCookie(Response.json({ error: 'coder_unreachable', detail: e instanceof Error ? e.message : String(e) }, { status: 502 }), auth?.refreshedCookie)
  }
  if (!identity.owner) {
    return withCookie(Response.json({ error: 'no_coder_account', detail: identity.reason }, { status: 403 }), auth?.refreshedCookie)
  }
  const internal = (getTool('coder')?.baseUrl ?? '').replace(/\/$/, '')
  try {
    const key = await userKey(req, identity.owner)
    const res = await fetch(`${internal}/api/v2/external-auth/${provider}`, {
      headers: { accept: 'application/json', 'Coder-Session-Token': key },
      signal: AbortSignal.timeout(10_000),
    })
    if (res.status === 401) userKeys.delete(identity.owner)
    if (!res.ok) {
      await res.body?.cancel()
      if (res.status !== 404) throw new Error(`Coder ${res.status}`)
    }
    const body = res.ok ? (await res.json()) as { authenticated?: boolean; display_name?: string } : null
    return withCookie(Response.json(externalAuthStatus(provider, res.status, body, coderPublicUrl())), auth?.refreshedCookie)
  } catch (e) {
    return withCookie(Response.json({ error: 'coder_unreachable', detail: e instanceof Error ? e.message : String(e) }, { status: 502 }), auth?.refreshedCookie)
  }
}

interface WorkspaceApp {
  slug: string
  external?: boolean
  url?: string
}
interface Workspace {
  name: string
  owner_name: string
  latest_build: {
    status: string
    resources?: Array<{ agents?: Array<{ id?: string; name: string; apps?: WorkspaceApp[] }> }>
  }
}

/**
 * A deep link that opens the workspace in a desktop IDE, built here rather
 * than taken from the template: workspaces built from an older template
 * version have no desktop apps at all, and the link only needs facts this
 * handler already has. Formats are the ones the Coder clients register:
 *   • VS Code — the `coder.coder-remote` extension's `/open` URI;
 *   • IntelliJ — JetBrains Gateway's Coder connector (`ide_product_code=IU`;
 *     Gateway offers to download the backend on first connect).
 */
export function desktopDeepLink(
  ide: 'vscode-desktop' | 'intellij',
  p: { owner: string; workspace: string; agent: string; url: string; token: string; folder: string },
): string {
  const q = (o: Record<string, string>) => Object.entries(o).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')
  if (ide === 'vscode-desktop') {
    return `vscode://coder.coder-remote/open?${q({ owner: p.owner, workspace: p.workspace, agent: p.agent, url: p.url, token: p.token, folder: p.folder })}`
  }
  return `jetbrains-gateway://connect#${q({
    type: 'coder',
    workspace: p.workspace,
    owner: p.owner,
    agent: p.agent,
    // Newer Gateway plugin versions read `agent_name`; older ones `agent`.
    agent_name: p.agent,
    url: p.url,
    token: p.token,
    ide_product_code: 'IU',
    folder: p.folder,
  })}`
}

/**
 * Make dark the default theme in the workspace's code-server.
 *
 * Runs one short command in the workspace through the agent's reconnecting
 * PTY, as the workspace owner (with the token just minted for them). It
 * only ADDS keys that are not there: a person who picked a theme keeps it.
 * `workbench.startupEditor` is set alongside because the template's start
 * script skips its own settings when the file already exists — without it
 * this would bring the Welcome tab back. Best effort and bounded: the IDE
 * opens either way.
 */
async function ensureDarkCodeServer(agentId: string, key: string): Promise<void> {
  const internal = (getTool('coder')?.baseUrl ?? '').replace(/\/$/, '')
  if (!internal || !agentId) return
  const script = [
    'F="$HOME/.local/share/code-server/User/settings.json"',
    'mkdir -p "$(dirname "$F")"',
    '[ -s "$F" ] || { printf "{\\n  \\"workbench.colorTheme\\": \\"Default Dark Modern\\",\\n  \\"workbench.startupEditor\\": \\"none\\"\\n}\\n" > "$F"; exit 0; }',
    'grep -q "\\"workbench.colorTheme\\"" "$F" || sed -i "0,/{/s//{\\n  \\"workbench.colorTheme\\": \\"Default Dark Modern\\",/" "$F"',
    'grep -q "\\"workbench.startupEditor\\"" "$F" || sed -i "0,/{/s//{\\n  \\"workbench.startupEditor\\": \\"none\\",/" "$F"',
    'exit 0',
  ].join('; ')
  const wsUrl = internal.replace(/^http/, 'ws') +
    `/api/v2/workspaceagents/${encodeURIComponent(agentId)}/pty?reconnect=${crypto.randomUUID()}` +
    `&width=80&height=24&command=${encodeURIComponent(`sh -c '${script.replaceAll("'", "'\\''")}'`)}` +
    `&coder_session_token=${encodeURIComponent(key)}`
  await new Promise<void>((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      try {
        sock.close()
      } catch { /* already closed */ }
      resolve()
    }
    const sock = new WebSocket(wsUrl)
    sock.onclose = finish
    sock.onerror = finish
    setTimeout(finish, 5_000)
  })
}

/**
 * `POST /api/coder/ide-session` — an IDE URL the browser can open directly.
 *
 * Body: `{ workspace, agent, app }`. The workspace must belong to the resolved
 * identity and be running; the app must exist on that agent. Returns
 * `{ url, owner, external }` — `external` marks a desktop deep link
 * (JetBrains Gateway, VS Code Desktop) rather than a browser URL.
 */
export async function handleCoderIdeSession(req: Request): Promise<Response> {
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 })
  const auth = await getRequestUser(req)

  let body: { workspace?: string; agent?: string; app?: string; kind?: 'app' | 'terminal'; folder?: string; ide?: IdeKind }
  try {
    body = (await req.json()) as typeof body
  } catch {
    return withCookie(Response.json({ error: 'invalid_json' }, { status: 400 }), auth?.refreshedCookie)
  }
  const { workspace, agent, app } = body
  // A workspace's TERMINAL is served by the same app proxy on the same domain
  // and needs the same session, so it takes the same path — it just names no
  // app. Without this the Terminal buttons opened Coder's sign-in page for
  // exactly the reason the IDE buttons used to.
  const kind = body.kind === 'terminal' ? 'terminal' : 'app'
  // `ide` asks for an editor by what it is, not by the template's app slug,
  // so the console can open a repository the same way on every template
  // version. `folder` is the repository's checkout.
  const ide = body.ide && ['code-server', 'vscode-desktop', 'intellij'].includes(body.ide) ? body.ide : undefined
  const folder = body.folder && FOLDER_RE.test(body.folder) ? body.folder : undefined
  if (body.folder && !folder) {
    return withCookie(Response.json({ error: 'invalid_folder' }, { status: 400 }), auth?.refreshedCookie)
  }
  if (!workspace || !agent || ![workspace, agent].every((v) => NAME_RE.test(v))) {
    return withCookie(Response.json({ error: 'invalid_request' }, { status: 400 }), auth?.refreshedCookie)
  }
  if (kind === 'app' && !ide && (!app || !NAME_RE.test(app))) {
    return withCookie(Response.json({ error: 'invalid_request' }, { status: 400 }), auth?.refreshedCookie)
  }

  let identity: CoderIdentity
  try {
    identity = await resolveCoderIdentity(req)
  } catch (e) {
    return withCookie(Response.json({ error: 'coder_unreachable', detail: e instanceof Error ? e.message : String(e) }, { status: 502 }), auth?.refreshedCookie)
  }
  if (!identity.owner) {
    return withCookie(Response.json({ error: 'no_coder_account', detail: identity.reason }, { status: 403 }), auth?.refreshedCookie)
  }

  // The workspace must be one this identity owns — the client asking for
  // somebody else's must not mint a token for it.
  let ws: Workspace
  try {
    ws = await coder<Workspace>(req, `/api/v2/users/${encodeURIComponent(identity.owner)}/workspace/${encodeURIComponent(workspace)}`)
  } catch (e) {
    return withCookie(Response.json({ error: 'workspace_not_found', detail: e instanceof Error ? e.message : String(e) }, { status: 404 }), auth?.refreshedCookie)
  }
  if (ws.owner_name !== identity.owner) {
    return withCookie(Response.json({ error: 'not_your_workspace' }, { status: 403 }), auth?.refreshedCookie)
  }
  if (ws.latest_build.status !== 'running') {
    return withCookie(Response.json({ error: 'workspace_not_running', detail: ws.latest_build.status }, { status: 409 }), auth?.refreshedCookie)
  }
  const agentDef = (ws.latest_build.resources ?? []).flatMap((r) => r.agents ?? []).find((a) => a.name === agent)
  if (!agentDef) {
    return withCookie(Response.json({ error: 'agent_not_found', detail: agent }, { status: 404 }), auth?.refreshedCookie)
  }
  const desktop = ide === 'vscode-desktop' || ide === 'intellij'
  const appSlug = ide === 'code-server' ? agentDef.apps?.find((a) => CODE_SERVER_RE.test(a.slug))?.slug : app
  const appDef = kind === 'app' && !desktop ? agentDef.apps?.find((a) => a.slug === appSlug) : undefined
  if (kind === 'app' && !desktop && !appDef) {
    return withCookie(
      Response.json({ error: 'app_not_found', detail: ide === 'code-server' ? `${agent} has no code-server app` : `${agent}/${app}` }, { status: 404 }),
      auth?.refreshedCookie,
    )
  }

  // Browser: a short-lived token, exchanged for a cookie by Coder on first
  // load. Desktop: a longer one, because the client keeps using it.
  const mint = (lifetime?: string) =>
    coder<{ key: string }>(req, `/api/v2/users/${encodeURIComponent(identity.owner)}/keys`, {
      method: 'POST',
      body: lifetime ? { lifetime } : {},
    })
  let key: string
  try {
    let minted: { key: string }
    if (desktop) {
      // A deployment may cap token lifetime below a week; take its default then.
      minted = await mint(DESKTOP_KEY_LIFETIME).catch(() => mint())
    } else {
      minted = await mint(`${KEY_LIFETIME_SECONDS}s`)
    }
    key = minted.key
  } catch (e) {
    return withCookie(Response.json({ error: 'token_mint_failed', detail: e instanceof Error ? e.message : String(e) }, { status: 502 }), auth?.refreshedCookie)
  }
  if (!key) return withCookie(Response.json({ error: 'token_mint_failed' }, { status: 502 }), auth?.refreshedCookie)

  const base = coderPublicUrl()
  if (!base) return withCookie(Response.json({ error: 'coder_url_unknown' }, { status: 503 }), auth?.refreshedCookie)

  if (desktop) {
    const url = desktopDeepLink(ide, {
      owner: identity.owner,
      workspace: ws.name,
      agent,
      url: base,
      token: key,
      folder: folder ?? '/home/coder',
    })
    return withCookie(Response.json({ url, owner: identity.owner, external: true, matched: identity.matched }), auth?.refreshedCookie)
  }

  if (ide === 'code-server') {
    await ensureDarkCodeServer(agentDef.id ?? '', key).catch(() => undefined)
    const who = `${base}/@${encodeURIComponent(identity.owner)}/${encodeURIComponent(ws.name)}.${encodeURIComponent(agent)}`
    // `folder` explicitly: the app's own `?folder=` only applies to links
    // Coder's dashboard builds, not to a URL handed to the browser.
    const url = `${who}/apps/${encodeURIComponent(appSlug!)}/?${folder ? `folder=${encodeURIComponent(folder)}&` : ''}coder_session_token=${encodeURIComponent(key)}`
    return withCookie(Response.json({ url, owner: identity.owner, external: false, matched: identity.matched }), auth?.refreshedCookie)
  }

  // A desktop app (JetBrains Gateway, VS Code Desktop) is a deep link the
  // template supplies; Coder's own UI fills a `$SESSION_TOKEN` placeholder in
  // it, so fill it here with the same token rather than sending the user to a
  // link that asks them to paste one.
  if (appDef?.external && appDef.url) {
    const url = appDef.url.replaceAll('$SESSION_TOKEN', encodeURIComponent(key))
    return withCookie(Response.json({ url, owner: identity.owner, external: true, matched: identity.matched }), auth?.refreshedCookie)
  }

  const who = `${base}/@${encodeURIComponent(identity.owner)}/${encodeURIComponent(ws.name)}.${encodeURIComponent(agent)}`
  const url = kind === 'terminal'
    ? `${who}/terminal?coder_session_token=${encodeURIComponent(key)}`
    : `${who}/apps/${encodeURIComponent(app!)}/?coder_session_token=${encodeURIComponent(key)}`
  return withCookie(Response.json({ url, owner: identity.owner, external: false, matched: identity.matched }), auth?.refreshedCookie)
}

/** Coder's browser-reachable origin (never an adhar-controlplane Service host). */
function coderPublicUrl(): string {
  const configured = getTool('coder')?.baseUrl
  const publicised = toPublicToolUrl(configured, 'coder', 'CODER_URL')
  const url = publicised && /^https?:/.test(publicised) ? publicised : toolPublicUrl('coder', 'CODER_URL')
  return (url ?? '').replace(/\/$/, '')
}
