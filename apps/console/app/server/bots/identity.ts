import type { K8sIdentity } from '../k8s/gateway.ts'
import type { BotConfig } from './config.ts'

/**
 * Who a chat message runs as.
 *
 * In the console every agent run carries the signed-in person's identity, and
 * the cluster reads it makes are evaluated against THEIR RBAC. A chat message
 * has no session and no user token, so the bot rebuilds the same identity:
 *
 *   chat user ──(provider API: verified email)──▶ Keycloak user (by email,
 *   enabled, email verified) ──▶ username + top-level groups ──▶ K8sIdentity
 *
 * and the k8s gateway then reaches the cluster with the console's
 * ServiceAccount + `Impersonate-User`/`Impersonate-Group` for that person —
 * the same headers a console session on a managed (no-OIDC) apiserver uses.
 * The run is therefore bounded by the person's RBAC, never by the console's
 * own (broad) ServiceAccount rights.
 *
 * WHEN IT REFUSES — and why each one matters:
 *
 *   - `K8S_AUTH_MODE=service`: the gateway sends NO impersonation headers in
 *     that mode, so every call would run with the console SA's full rights.
 *   - impersonation not active (mode `user`, or `auto` before the apiserver
 *     has rejected a user token): the gateway would send `identity.token` as
 *     the apiserver bearer — and a chat identity has no user token to send.
 *     Never trip the `auto` latch from here: on an OIDC apiserver that would
 *     flip EVERY console user onto impersonation. Set K8S_AUTH_MODE=impersonate.
 *   - the console SA may not impersonate (missing console-impersonator RBAC).
 *   - the chat user is a bot, deactivated, a guest (unless allowed), from
 *     another organisation (Slack Connect), has no email, an email outside
 *     the allowed domains, or no enabled + verified Keycloak account.
 *
 * LIMITS (documented, deliberate):
 *   - Groups are the user's TOP-LEVEL Keycloak groups. A RoleBinding that only
 *     names a subgroup does not apply in chat — chat can see less than the
 *     console, never more.
 *   - The LLM call is authenticated as the BOT (a Keycloak client-credentials
 *     token, `BOT_OIDC_CLIENT_ID`), not the person: agentgateway meters chat
 *     under that client. The bot token is never sent to the apiserver (only
 *     impersonation mode is accepted, where the gateway ignores it).
 *   - Resolution is cached for 5 minutes: an off-boarded user loses chat
 *     access within that window, and their RBAC is re-read by the apiserver on
 *     every call regardless.
 *
 * FALLBACK (off unless `BOT_FALLBACK_K8S_USER` is set): a chat user with no
 * platform account can be answered as a fixed, operator-bound principal —
 * impersonated `<prefix><BOT_FALLBACK_K8S_USER>` with `BOT_FALLBACK_K8S_GROUPS`
 * — which the operator binds to a read-only ClusterRole. A user whose account
 * exists but is disabled or unverified never falls back.
 */

export interface ChatPrincipal {
  provider: string
  /** Team/workspace the message came from. */
  workspace: string
  userId: string
  /** The user's own home team (Slack Connect users differ from `workspace`). */
  homeTeam?: string
  email?: string
  displayName?: string
  isBot?: boolean
  isGuest?: boolean
  deleted?: boolean
}

export interface AuthStateLike {
  mode: string
  effective: string
  impersonationDenied: boolean
  serviceAccount: boolean
}

export interface DirectoryLike {
  findUserByEmail(email: string): Promise<{ id: string; username: string; email?: string; firstName?: string; lastName?: string; enabled?: boolean; emailVerified?: boolean } | null>
  getUserGroups(id: string, opts?: { timeoutMs?: number }): Promise<string[]>
}

export type IdentityRefusal =
  | 'service_mode'
  | 'no_impersonation'
  | 'no_service_account'
  | 'impersonation_denied'
  | 'bot_user'
  | 'deactivated'
  | 'guest'
  | 'external_user'
  | 'no_email'
  | 'email_domain'
  | 'unknown_user'
  | 'account_disabled'
  | 'email_unverified'
  | 'directory_unavailable'

export type IdentityResult =
  | { ok: true; identity: K8sIdentity; mode: 'user' | 'fallback'; label: string }
  | { ok: false; code: IdentityRefusal; message: string }

export interface IdentityDeps {
  authState(): AuthStateLike
  directory(): DirectoryLike | null
  /** Bearer for the LLM endpoint (agentgateway). Never sent to the apiserver. */
  llmBearer(): Promise<string>
  now?(): number
}

const CACHE_TTL_MS = 5 * 60_000
const REFUSAL_TTL_MS = 30_000

/** Refusal wording shown in chat. Fixed text; Keycloak/apiserver detail goes to the log. */
export const REFUSAL_TEXT: Record<IdentityRefusal, string> = {
  service_mode:
    'Chat is disabled on this console: it runs the cluster as its own service account (K8S_AUTH_MODE=service), so it cannot answer with your permissions.',
  no_impersonation:
    'Chat needs the console to reach the cluster by impersonating users (K8S_AUTH_MODE=impersonate). Ask your platform team to enable it.',
  no_service_account: 'Chat cannot reach the cluster: the console has no service account token to impersonate with.',
  impersonation_denied:
    'Chat cannot reach the cluster: the console service account is not allowed to impersonate users (console-impersonator RBAC is missing).',
  bot_user: 'Bots cannot ask Adhar AI.',
  deactivated: 'Your chat account is deactivated.',
  guest: 'Guest accounts cannot use Adhar AI from chat.',
  external_user: 'Adhar AI only answers members of this workspace, not users from connected organisations.',
  no_email:
    'Adhar AI could not read your email address from chat, so it cannot tell which platform account is yours.',
  email_domain: 'Your email domain is not allowed to use Adhar AI from chat.',
  unknown_user: 'No Adhar platform account matches your chat email address. Sign in to the console once, or ask your admin.',
  account_disabled: 'Your Adhar platform account is disabled.',
  email_unverified: 'Your Adhar platform account email is not verified, so chat cannot match it to you.',
  directory_unavailable: 'The identity service is unavailable right now. Try again in a minute.',
}

export class ChatIdentityResolver {
  #cache = new Map<string, { until: number; result: IdentityResult }>()
  constructor(private readonly deps: IdentityDeps) {}

  #now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  /** The cluster-side gate, checked on EVERY run (not cached): auth mode can change at runtime. */
  gate(): IdentityResult | null {
    const s = this.deps.authState()
    if (s.mode === 'service') return refuse('service_mode')
    if (s.effective !== 'impersonate') return refuse('no_impersonation')
    if (!s.serviceAccount) return refuse('no_service_account')
    if (s.impersonationDenied) return refuse('impersonation_denied')
    return null
  }

  async resolve(p: ChatPrincipal, cfg: BotConfig): Promise<IdentityResult> {
    const gated = this.gate()
    if (gated) return gated
    const key = `${p.provider}:${p.workspace}:${p.userId}`
    const hit = this.#cache.get(key)
    if (hit && hit.until > this.#now()) return this.#withBearer(hit.result)
    const result = await this.#resolveUncached(p, cfg)
    const ttl = result.ok ? CACHE_TTL_MS : REFUSAL_TTL_MS
    if (!(!result.ok && result.code === 'directory_unavailable')) {
      if (this.#cache.size > 5_000) this.#cache.clear()
      this.#cache.set(key, { until: this.#now() + ttl, result })
    }
    return this.#withBearer(result)
  }

  /** The LLM bearer is fetched fresh (it has its own cache and expiry), never stored with the identity. */
  async #withBearer(r: IdentityResult): Promise<IdentityResult> {
    if (!r.ok) return r
    const token = await this.deps.llmBearer()
    return { ...r, identity: { ...r.identity, user: { ...r.identity.user }, token } }
  }

  async #resolveUncached(p: ChatPrincipal, cfg: BotConfig): Promise<IdentityResult> {
    if (p.isBot) return refuse('bot_user')
    if (p.deleted) return refuse('deactivated')
    if (p.isGuest && !cfg.allowGuests) return refuse('guest')
    if (p.homeTeam && p.homeTeam !== p.workspace) {
      const listed = cfg.allowedTeams !== '*' && cfg.allowedTeams.has(p.homeTeam)
      if (!listed) return refuse('external_user')
    }

    const email = (p.email ?? '').trim().toLowerCase()
    if (!email) return this.#fallbackOr('no_email', cfg)
    const domain = email.split('@')[1] ?? ''
    if (cfg.emailDomains && !cfg.emailDomains.has(domain)) return refuse('email_domain')

    const dir = this.deps.directory()
    if (!dir) return this.#fallbackOr('unknown_user', cfg)
    let user: Awaited<ReturnType<DirectoryLike['findUserByEmail']>>
    let groups: string[]
    try {
      user = await dir.findUserByEmail(email)
      if (!user) return this.#fallbackOr('unknown_user', cfg)
      // Never fall back for these: the account exists and is not usable.
      if (user.enabled === false) return refuse('account_disabled')
      if (cfg.requireVerifiedEmail && user.emailVerified !== true) return refuse('email_unverified')
      groups = await dir.getUserGroups(user.id, { timeoutMs: 5_000 })
    } catch (e) {
      console.error(`[bots] identity lookup failed for ${p.provider} user ${p.userId}: ${e instanceof Error ? e.message : e}`)
      return refuse('directory_unavailable')
    }
    const name = [user.firstName, user.lastName].filter(Boolean).join(' ') || p.displayName || user.username
    return {
      ok: true,
      mode: 'user',
      label: user.email ?? email,
      identity: {
        // Filled per run by #withBearer; the apiserver never sees it (impersonation only).
        token: '',
        // `id` is the Keycloak subject, exactly as a console session has it,
        // so `K8S_IMPERSONATE_USERNAME_CLAIM=sub` impersonates the same name.
        user: { id: user.id, name, email: user.email ?? email, username: user.username, groups },
      },
    }
  }

  #fallbackOr(code: IdentityRefusal, cfg: BotConfig): IdentityResult {
    if (!cfg.fallback) return refuse(code)
    const u = cfg.fallback.user
    return {
      ok: true,
      mode: 'fallback',
      label: `${u} (shared read-only identity)`,
      // Every claim the gateway may impersonate by (sub / email / username)
      // resolves to the same fixed principal.
      identity: { token: '', user: { id: u, name: 'Adhar chat (read-only)', email: u, username: u, groups: [...cfg.fallback.groups] } },
    }
  }
}

function refuse(code: IdentityRefusal): IdentityResult {
  return { ok: false, code, message: REFUSAL_TEXT[code] }
}

/* ───────────────────── the LLM bearer for chat runs ───────────────────── */

export interface ClientCredentials {
  tokenUrl: string
  clientId: string
  clientSecret: string
}

/**
 * Bearer for the LLM endpoint: a Keycloak client-credentials token for the
 * dedicated chat client when configured (agentgateway validates a Keycloak
 * JWT), else the static `AI_API_KEY` for a plain OpenAI-compatible endpoint,
 * else nothing.
 */
export function makeLlmBearer(opts: {
  credentials: () => ClientCredentials | null
  staticKey: () => string | undefined
  fetch?: typeof fetch
  now?: () => number
}): () => Promise<string> {
  let cached: { value: string; until: number } | null = null
  const f = opts.fetch ?? ((i, init) => fetch(i, init))
  const now = opts.now ?? Date.now
  return async () => {
    const creds = opts.credentials()
    if (!creds) return opts.staticKey() ?? ''
    if (cached && cached.until > now() + 5_000) return cached.value
    const res = await f(creds.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: creds.clientId, client_secret: creds.clientSecret }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      throw new Error(`Keycloak refused the chat bot's client credentials (HTTP ${res.status}) — check BOT_OIDC_CLIENT_ID/SECRET.`)
    }
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number }
    if (!body.access_token) throw new Error('Keycloak answered the chat bot token request without a token.')
    cached = { value: body.access_token, until: now() + Math.max(30, (body.expires_in ?? 60) - 10) * 1000 }
    return cached.value
  }
}
