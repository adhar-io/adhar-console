import { getServerAuthConfig, getValidSession } from '@adhar/auth/server'
import { getTool, type ToolDef } from './tool-registry.ts'
import { observabilityTenant, type ScopeContext, type ScopeDecision, scopeToolRequest } from './tool-scope.ts'
import { legacyTenant } from './observability-tenant.ts'
import { visibleNamespaces } from './graph/access.ts'
import { allNamespaceNames, namespaceOrgs } from './tenancy/namespace-orgs.ts'
import { projectsOfOrg } from './tenancy/org-projects.ts'
import { installBackendIds } from './public-config.ts'
import { fetchWithApiServerClient, resolveIdentity } from './k8s/gateway.ts'
import { type CachedResponse, retryAfterMs, snapshot, toolGetCache } from './tool-cache.ts'
import { getRequestContext, getRequestUser } from './request-user.ts'
import { toolPublicUrl } from './domain.ts'
import { isPlatformAdmin, orgAccess, PLATFORM_ORG_SLUG } from './tenancy/org-access.ts'
import { env } from '@adhar/utils'
import {
  accountMissing,
  auditGiteaWrite,
  bodyNamesSudo,
  invalidateGiteaIdentity,
  isGiteaApiPath,
  isGiteaWrite,
  lookupFailed,
  mapSudoFailure,
  noIdentity,
  resolveGiteaUsername,
  stripClientSudo,
  sudoParamRefused,
  writePathRefused,
} from './gitea-sudo.ts'

/** The longest a request waits on a 429 before retrying once. */
const MAX_RATE_LIMIT_WAIT_MS = 5_000
const STRIP_RESPONSE = new Set(['set-cookie', 'content-encoding', 'content-length'])

function fromSnapshot(s: CachedResponse, cache: 'hit' | 'miss' | 'stale'): Response {
  const headers = new Headers()
  for (const [k, v] of s.headers) {
    const key = k.toLowerCase()
    if (!HOP_BY_HOP.has(key) && !STRIP_RESPONSE.has(key)) headers.set(k, v)
  }
  headers.set('x-adhar-cache', cache)
  // A 204/304 must not carry a body.
  const body = s.status === 204 || s.status === 304 ? null : s.body
  return new Response(body, { status: s.status, statusText: s.statusText, headers })
}

/**
 * Same-origin reverse proxy for backing tools.
 *
 * The browser calls `/api/svc/<tool>/<upstream-path>` with the session cookie;
 * this never carries a bearer token. The server resolves the cookie, looks up
 * the tool, injects the right upstream credential (the user's Keycloak access
 * token for `user` mode, or a service token for `service` mode), and forwards
 * the request. Tokens therefore never reach the browser.
 *
 * Hop-by-hop and identity headers are stripped before forwarding so the client
 * can't smuggle its own `Authorization` or spoof `cookie`.
 */

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'cookie',
  'authorization',
  'content-length',
])

/**
 * Request headers a browser must never be able to set on a proxied call, on
 * top of HOP_BY_HOP. Every one of them is something an upstream TRUSTS from
 * whoever sits in front of it — which is the console, so a client-supplied
 * value would be believed as if the console had vouched for it:
 *   - `impersonate-*`: kube-apiserver impersonation (the console SA may hold
 *     the impersonate verb);
 *   - `x-scope-orgid`: the Loki/Mimir/Tempo tenant — the registry sets it where
 *     a tenant is configured, and leaving it client-settable elsewhere let a
 *     caller read another tenant's telemetry;
 *   - auth-proxy identity headers (Grafana `X-WEBAUTH-*`, oauth2-proxy
 *     `X-Auth-Request-*`, `X-Forwarded-User`/`-Email`, `X-Remote-*`);
 *   - `forwarded` / `x-forwarded-*` / `x-real-ip`: client IP and scheme claims
 *     upstreams use for allow-lists and redirects.
 */
const CLIENT_UNTRUSTED = /^(impersonate-|x-scope-orgid$|x-webauth-|x-auth-request-|x-forwarded-|x-real-ip$|forwarded$|x-remote-)/

/** True for a request header the proxy forwards from the client. */
export function forwardableRequestHeader(name: string): boolean {
  const key = name.toLowerCase()
  return !HOP_BY_HOP.has(key) && !CLIENT_UNTRUSTED.test(key)
}

/**
 * Reject an upstream path that climbs out of where the proxy points it.
 *
 * The router hands us an already-normalised pathname, so a literal `..` is
 * gone by the time it gets here — but a percent-encoded separator survives
 * (`a%2F..%2F..%2Fadmin`), and many upstreams decode before routing. Decoding
 * and splitting on both slash kinds catches that while still allowing an
 * encoded slash INSIDE a name (`feat%2Fx`, Harbor's `a%252Fb`).
 */
export function unsafeUpstreamPath(path: string): boolean {
  let decoded: string
  try {
    decoded = decodeURIComponent(path)
  } catch {
    return true
  }
  // Control characters (CR/LF/NUL) have no business in a path.
  // deno-lint-ignore no-control-regex
  if (/[\x00-\x1f\x7f]/.test(decoded)) return true
  return decoded.split(/[/\\]/).some((seg) => seg === '.' || seg === '..')
}

/**
 * Plane's workspace invitations, in any spelling that reaches the same route.
 *
 * People join an organisation through Keycloak now: Plane admits whoever its
 * Keycloak sign-in lets in, and the console adds them to the organisation's
 * groups. A Plane invitation would bypass all of that, and the console's Plane
 * proxy sends every request with the console's own API key — so with the
 * invitation UI gone, the route itself is closed rather than merely unlinked.
 * Decoded, slash-collapsed and case-folded first, because nginx in front of
 * Plane merges slashes and an encoded `/` must not slip past.
 */
export function planeInvitationPath(path: string): boolean {
  const p = planePath(path)
  if (p === null) return true
  // Every invitation route Plane has — workspace and PROJECT invitations, the
  // user's own invitation inbox, and the join endpoints that accept one — in
  // any of its spellings (`invitations`, `project-invitations`, …).
  return /(^|\/)[a-z-]*invitations(\/|$)/.test(p) || /(^|\/)join(\/|$)/.test(p)
}

/** Decoded, slash-collapsed, case-folded; null when it cannot be decoded. */
function planePath(path: string): string | null {
  try {
    return decodeURIComponent(path).replace(/[/\\]+/g, '/').toLowerCase()
  } catch {
    return null
  }
}

/**
 * The Plane workspace a request CHANGES the membership of — adding, removing
 * or re-roling a workspace or project member — or null for anything else
 * (reads included). The proxy holds the console's own Plane key, which can do
 * this for anyone; so only an admin of the organisation the workspace is named
 * after (or a platform admin) may, the people who can already change that
 * organisation's membership in Keycloak.
 */
export function planeMembershipWrite(method: string, path: string): string | null {
  if (['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) return null
  const p = planePath(path)
  if (p === null) return null
  const m = /(?:^|\/)workspaces\/([^/]+)\/(?:.*\/)?(members|project-members)(\/|$)/.exec(p)
  return m ? m[1] : null
}

/**
 * The refusal for a Plane membership write by someone who is not an admin of
 * that workspace's organisation, or null. `groups` null = no session to read
 * them from (a laptop without auth), where nothing is refused.
 */
export function planeMembershipDenied(groups: readonly string[] | null, method: string, path: string): Response | null {
  if (groups === null) return null
  const ws = planeMembershipWrite(method, path)
  if (ws === null || isPlatformAdmin(groups) || orgAccess(groups, ws).role === 'admin') return null
  return Response.json({
    error: 'plane_membership_requires_admin',
    detail: `Only admins of the organisation "${ws}" (or platform admins) can change who is in its Plane workspace and projects.`,
  }, { status: 403 })
}

/** Largest request body the proxy buffers (it must, to replay a login-mode retry). */
const MAX_PROXY_BODY_BYTES = 64 * 1024 * 1024

/**
 * How long the proxy waits for an upstream to START answering. Bodies are not
 * timed (SSE / large lists stream for as long as the client stays), but a tool
 * that accepts the connection and never responds no longer pins it forever.
 */
const UPSTREAM_HEADERS_TIMEOUT_MS = 60_000
/** Session-mint and identity-lookup calls are small; a stuck one fails fast. */
const AUX_FETCH_TIMEOUT_MS = 15_000

/**
 * Why the upstream could not be reached, in words that name the real fault.
 *
 * A tool configured on a loopback address is a local-dev port-forward
 * (`scripts/dev-tunnel.ts`). When that forward is not running the tool itself
 * is healthy, and "Argo CD is not reachable" sent people to look at Argo CD.
 */
export function unreachableDetail(baseUrl: string, e: unknown): string {
  const message = e instanceof Error ? e.message : ''
  let host = ''
  try {
    const u = new URL(baseUrl)
    if (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]') host = u.host
  } catch {
    // not a URL — nothing to add
  }
  if (!host) return message
  return `Nothing answered on ${host}, the local tunnel this tool is configured on. Start it with "npm run dev:tunnel" (or re-run "npm run dev:env" if the cluster changed).${message ? ` (${message})` : ''}`
}

function json(status: number, body: unknown, extra?: HeadersInit): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...(extra as Record<string, string>) },
  })
}

// ── login-mode session token cache ─────────────────────────────────────────
// Some tools (ArgoCD) authenticate with a short-lived session token minted from
// durable admin creds. The BFF mints that token on demand and caches it in this
// per-process module state (fine for the single BFF), reusing it until it nears
// expiry or an upstream 401/403 forces a re-mint. Credentials/tokens are never
// logged. The session POST uses the same `fetch` transport as every other
// proxied call, so the `DENO_CERT` trust store already configured for the
// runtime applies to it too — no per-request TLS handling needed here.

interface LoginTokenEntry {
  token: string
  /** Absolute expiry in epoch ms (from the JWT `exp` claim, or a safe default). */
  expMs: number
}

/** Cached session tokens, keyed by `tool + baseUrl`. */
const loginTokens = new Map<string, LoginTokenEntry>()
/** In-flight mints, keyed the same way, to coalesce concurrent callers. */
const loginMints = new Map<string, Promise<string>>()

/** Re-mint this many ms before the token's `exp` to avoid using a stale token. */
const LOGIN_REFRESH_SKEW_MS = 60_000
/** Fallback lifetime when the minted token carries no decodable `exp`. */
const LOGIN_DEFAULT_TTL_MS = 23 * 60 * 60 * 1000

function loginCacheKey(tool: string, baseUrl: string): string {
  // `\0` as an ESCAPE, not a raw NUL byte. A literal 0x00 in the source makes
  // this file binary to git and grep: `git diff` reported only
  // "Bin 11785 -> 12841 bytes" instead of the change, and `grep` skipped the
  // file entirely while searching for the proxy bug above. Same runtime value,
  // still a separator that cannot occur in a tool name or a URL.
  return `${tool}\0${baseUrl}`
}

/** Decode a JWT's `exp` claim to epoch ms. Returns undefined on any problem. */
function decodeJwtExpMs(token: string): number | undefined {
  const parts = token.split('.')
  if (parts.length !== 3) return undefined
  try {
    let b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    b64 += '='.repeat((4 - (b64.length % 4)) % 4)
    const payload = JSON.parse(atob(b64)) as { exp?: number }
    return typeof payload.exp === 'number' ? payload.exp * 1000 : undefined
  } catch {
    return undefined
  }
}

/** POST admin creds to the tool's session endpoint and return the fresh token. */
async function mintLoginToken(def: ToolDef): Promise<string> {
  const login = def.login ?? {
    path: '/api/v1/session',
    body: (username: string, password: string) => ({ username, password }),
    tokenField: 'token',
  }
  let res: Response
  try {
    res = await fetch(`${def.baseUrl}${login.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(login.body(def.username ?? '', def.password ?? '')),
      redirect: 'manual',
      signal: AbortSignal.timeout(AUX_FETCH_TIMEOUT_MS),
    })
  } catch (e) {
    throw new Error(`session request failed: ${e instanceof Error ? e.message : 'network error'}`)
  }
  if (!res.ok) {
    await res.body?.cancel()
    throw new Error(`session endpoint returned ${res.status}`)
  }
  let data: Record<string, unknown>
  try {
    data = await res.json()
  } catch {
    throw new Error('session response was not valid JSON')
  }
  const token = data[login.tokenField]
  if (typeof token !== 'string' || !token) throw new Error('session response had no token')
  return token
}

/**
 * Return a valid cached session token, minting one when absent, near expiry, or
 * when `forceRefresh` is set (used by the retry path after a 401/403). Concurrent
 * mints for the same key share one in-flight request (single-flight) so a burst
 * of requests doesn't stampede the session endpoint.
 */
async function getLoginToken(tool: string, def: ToolDef, forceRefresh: boolean): Promise<string> {
  const key = loginCacheKey(tool, def.baseUrl)
  if (forceRefresh) loginTokens.delete(key)

  const cached = loginTokens.get(key)
  if (cached && cached.expMs - LOGIN_REFRESH_SKEW_MS > Date.now()) return cached.token

  const inflight = loginMints.get(key)
  if (inflight) return inflight

  const p = mintLoginToken(def)
    .then((token) => {
      const expMs = decodeJwtExpMs(token) ?? Date.now() + LOGIN_DEFAULT_TTL_MS
      loginTokens.set(key, { token, expMs })
      return token
    })
    .finally(() => {
      loginMints.delete(key)
    })
  loginMints.set(key, p)
  return p
}

/**
 * Resolve the upstream credential header for a tool. Returns the header *name*
 * alongside its full value (scheme included) rather than a bare token, so each
 * mode can pick its own scheme and tools that don't speak Bearer — Metabase
 * wants `X-Metabase-Session` — are expressible. `opts.forceLoginRefresh`
 * re-mints a login-mode token.
 */
async function resolveToken(
  tool: string,
  def: ToolDef,
  request: Request,
  opts?: { forceLoginRefresh?: boolean },
): Promise<
  { authHeader?: string; authHeaderName?: string; refreshedCookie?: string } | { error: Response }
> {
  switch (def.authMode) {
    case 'none':
      return {}
    case 'service':
      // No token configured: forward the request unauthenticated rather than
      // refusing to make it.
      //
      // Most of the platform's own services need no credential adhar-controlplane —
      // Prometheus, Loki, Mimir, Tempo, the Tekton dashboard, Falco — and
      // `service` is simply the mode that lets an *optional* token through when
      // one is set. Failing closed here meant the console answered 503 Service
      // Unavailable for a service that was healthy and would have answered the
      // question, and the UI understandably reported the tool as down.
      //
      // If a tool genuinely requires auth it now says so itself, with a 401 or
      // 403 the user can act on, instead of the console guessing on its behalf.
      if (!def.serviceToken) return {}
      return { authHeader: `Bearer ${def.serviceToken}` }
    case 'basic':
      if (!def.username || !def.password) {
        return { error: json(503, { error: 'basic_credentials_missing' }) }
      }
      return { authHeader: `Basic ${btoa(`${def.username}:${def.password}`)}` }
    case 'login': {
      if (!def.username || !def.password) {
        return { error: json(503, { error: 'login_credentials_missing' }) }
      }
      try {
        const token = await getLoginToken(tool, def, opts?.forceLoginRefresh ?? false)
        const scheme = def.login?.scheme ?? 'Bearer '
        return { authHeader: `${scheme}${token}`, authHeaderName: def.login?.header }
      } catch (e) {
        // The stored password no longer signs in (rotated, or left over from
        // another cluster) but a token is configured: use it rather than
        // failing every Argo CD read. A token that is also stale then answers
        // 401 itself, which the caller reports as what it is.
        if (def.serviceToken) return { authHeader: `Bearer ${def.serviceToken}` }
        return {
          error: json(502, {
            error: 'login_session_failed',
            detail: e instanceof Error ? e.message : '',
          }),
        }
      }
    }
    default: {
      // user impersonation
      const cfg = getServerAuthConfig()
      if (!cfg) return { error: json(503, { error: 'auth_not_configured' }) }
      const result = await getValidSession(request, cfg)
      if (!result) return { error: json(401, { error: 'unauthenticated' }) }
      return {
        authHeader: `Bearer ${result.session.accessToken}`,
        refreshedCookie: result.refreshedCookie,
      }
    }
  }
}

/* ───────────────────────── Gitea: act as the user ───────────────────────── */

export interface GiteaWriteContext {
  /** Who the console says made the change (email, else id) — for the audit line. */
  actor: string
  /** The Gitea username the write runs as; absent only on a laptop without auth. */
  sudo?: string
  /** The caller's Keycloak subject — what their Gitea account is found by. */
  subject?: string
  email?: string
  username?: string
  publicUrl: string
  adminGet: (path: string) => Promise<Response>
}

/**
 * Validate a `/api/svc/gitea` request and work out who it runs as. Returns the
 * query string to forward (client `sudo` removed) and, for a write, the
 * identity to `Sudo` as — or a Response to answer with instead.
 */
export async function guardGitea(
  def: ToolDef,
  request: Request,
  method: string,
  path: string,
  body: ArrayBuffer | undefined,
  headers: Headers,
  deps: {
    authConfigured: () => boolean
    getUser: typeof getRequestUser
  } = { authConfigured: () => Boolean(getServerAuthConfig()), getUser: getRequestUser },
): Promise<Response | { search: string; write?: GiteaWriteContext; refreshedCookie?: string; readAs?: string }> {
  const search = stripClientSudo(new URL(request.url).search, headers)
  const write = isGiteaWrite(method)
  const publicUrl = toolPublicUrl('gitea', 'GITEA_URL')

  if (write) {
    if (!isGiteaApiPath(path)) return writePathRefused()
    if (await bodyNamesSudo(request.headers.get('content-type'), body)) return sudoParamRefused()
  }

  // No identity provider at all. On a laptop (`deno task dev:server`) the
  // console keeps acting as the configured Gitea account; in a cluster that
  // would hand the admin to anonymous callers, so writes are refused there.
  if (!deps.authConfigured()) {
    if (!write) return { search }
    if (env('KUBERNETES_SERVICE_HOST')) {
      return json(503, { error: 'auth_not_configured', message: 'Sign-in is not configured on this console, so it cannot make changes in Gitea.' })
    }
    return { search, write: { actor: 'local-dev', publicUrl, adminGet: adminGetter(def) } }
  }

  // Every Gitea request needs a session.
  const auth = await deps.getUser(request)
  if (!auth) return json(401, { error: 'unauthenticated', message: 'Sign in to continue.' })
  // Platform staff READ as the console's Gitea account, as before. Everyone
  // else reads as THEMSELVES: the admin can read every private repository of
  // every organisation, and a read as the admin handed all of them to any
  // signed-in user through /api/svc/gitea (2026-11-29). `Sudo` only works on
  // the REST API, so a non-API read (web routes, git smart HTTP) by a
  // non-staff caller is refused rather than run as the admin.
  const staff = isPlatformAdmin(auth.user.groups ?? [])
  if (!write && staff) return { search, refreshedCookie: auth.refreshedCookie }
  if (!write && !isGiteaApiPath(path)) {
    return json(403, {
      error: 'gitea_path_refused',
      message: 'Only Gitea\'s REST API (/api/v1/…) can be read through the console; open Gitea itself for anything else.',
    })
  }

  // The Keycloak subject is what finds the person's Gitea account (gitea-sudo.ts).
  const who = { subject: auth.user.id, email: auth.user.email, username: auth.user.username }
  const adminGet = adminGetter(def)
  const actor = auth.user.email || auth.user.id
  const resolved = await resolveGiteaUsername(who, adminGet)
  if (!resolved.ok) {
    if (write) auditGiteaWrite({ user: actor, method, path, status: 0, outcome: resolved.reason })
    const res = resolved.reason === 'no_account'
      ? accountMissing(publicUrl)
      : resolved.reason === 'no_identity'
      ? noIdentity()
      : lookupFailed('detail' in resolved ? resolved.detail : '')
    if (auth.refreshedCookie) res.headers.append('set-cookie', auth.refreshedCookie)
    return res
  }
  if (!write) return { search, refreshedCookie: auth.refreshedCookie, readAs: resolved.username }
  return {
    search,
    refreshedCookie: auth.refreshedCookie,
    write: { actor, sudo: resolved.username, ...who, publicUrl, adminGet },
  }
}

/** Plain admin `GET` against Gitea (identity lookups; never `Sudo`'d). */
function adminGetter(def: ToolDef): (path: string) => Promise<Response> {
  return async (p) => {
    const headers: Record<string, string> = { accept: 'application/json' }
    if (def.authMode === 'basic' && def.username && def.password) {
      headers.authorization = `Basic ${btoa(`${def.username}:${def.password}`)}`
    } else if (def.serviceToken) {
      headers.authorization = `Bearer ${def.serviceToken}`
    }
    return await fetch(`${def.baseUrl}${p}`, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(AUX_FETCH_TIMEOUT_MS),
    })
  }
}

/* ───────────────────────── non-staff scope ───────────────────────── */

/** Every organisation that owns a namespace (namespace labels, cached). */
async function defaultOrganisations(): Promise<Iterable<string>> {
  return (await namespaceOrgs()).values()
}

const APP_PROJECT_TTL_MS = 15_000
const appProjects = new Map<string, { at: number; project: string | null }>()

/** One admin GET against the tool with the console's own credential. */
async function adminFetchJson(tool: string, def: ToolDef, request: Request, path: string): Promise<{ status: number; body?: unknown }> {
  const auth = await resolveToken(tool, def, request)
  if ('error' in auth) return { status: auth.error.status }
  const headers: Record<string, string> = { accept: 'application/json', ...(def.headers ?? {}) }
  if (auth.authHeader) headers[auth.authHeaderName ?? 'authorization'] = auth.authHeader
  const res = await fetch(`${def.baseUrl}${path}`, { headers, redirect: 'manual', signal: AbortSignal.timeout(AUX_FETCH_TIMEOUT_MS) })
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    return { status: res.status }
  }
  return { status: res.status, body: await res.json().catch(() => undefined) }
}

/**
 * Who a non-staff caller is, for tool-scope.ts: their organisation (the one
 * the console resolved and validated for this request), what their own RBAC
 * lets them see, and the organisation's Argo CD, Harbor and Plane names.
 */
async function scopeContextFor(request: Request, def: ToolDef, tool: string): Promise<ScopeContext> {
  const rc = await getRequestContext(request).catch(() => null)
  const org = rc?.org?.slug ?? null
  const platform = org === PLATFORM_ORG_SLUG
  let namespaces: Promise<ReadonlySet<string>> | undefined
  let coderOwner: Promise<string | null> | undefined
  return {
    org,
    namespaces: () =>
      namespaces ??= (async () => {
        const id = await resolveIdentity(request).catch(() => null)
        if (!id) return new Set<string>()
        return (await visibleNamespaces(id, [...await allNamespaceNames()])).namespaces
      })(),
    argoProjects: async () => {
      if (!org) return new Set<string>()
      const list = await projectsOfOrg(org)
      if (!list) return null
      // The platform organisation owns the platform's own applications too.
      return new Set(platform ? [...list, 'default'] : list)
    },
    argoAppProject: async (name, appNamespace) => {
      const key = `${def.baseUrl}|${appNamespace ?? ''}|${name}`
      const hit = appProjects.get(key)
      if (hit && Date.now() - hit.at < APP_PROJECT_TTL_MS) return hit.project
      const q = appNamespace ? `?appNamespace=${encodeURIComponent(appNamespace)}` : ''
      const r = await adminFetchJson(tool, def, request, `/api/v1/applications/${encodeURIComponent(name)}${q}`).catch(() => ({ status: 0, body: undefined }))
      if (r.status === 404 || r.status === 403) return null
      if (r.status !== 200) return undefined
      const project = (r.body as { spec?: { project?: unknown } } | undefined)?.spec?.project
      const out = typeof project === 'string' && project ? project : null
      if (appProjects.size > 5_000) appProjects.clear()
      appProjects.set(key, { at: Date.now(), project: out })
      return out
    },
    harborProjects: new Set(org ? [org, ...(platform ? ['adhar', env('HARBOR_PROJECT') ?? 'library'] : [])] : []),
    harborProjectName: async (id) => {
      const r = await adminFetchJson(tool, def, request, `/api/v2.0/projects/${encodeURIComponent(id)}`).catch(() => ({ status: 0, body: undefined }))
      const name = (r.body as { name?: unknown } | undefined)?.name
      return r.status === 200 && typeof name === 'string' ? name : null
    },
    planeWorkspaces: new Set(org ? [org, ...(platform ? [installBackendIds().planeWorkspace] : [])] : []),
    coderOwner: () =>
      coderOwner ??= (async () => {
        // Dynamic: coder-ide.ts calls back into this module.
        const { resolveCoderIdentity } = await import('./coder-ide.ts')
        const id = await resolveCoderIdentity(request).catch(() => null)
        return id?.owner && (id.matched || id.created) ? id.owner : null
      })(),
    coderOwnerOf: async (kind, id) => {
      const r = await adminFetchJson(tool, def, request, kind === 'workspace' ? `/api/v2/workspaces/${encodeURIComponent(id)}` : `/api/v2/workspacebuilds/${encodeURIComponent(id)}`)
        .catch(() => ({ status: 0, body: undefined }))
      if (r.status !== 200) return null
      const b = r.body as { owner_name?: unknown; workspace_owner_name?: unknown } | undefined
      const owner = kind === 'workspace' ? b?.owner_name : b?.workspace_owner_name
      return typeof owner === 'string' ? owner : null
    },
  }
}

/**
 * Proxy one request. `tool` is the registry key; `splat` is the remaining
 * upstream path (e.g. `api/v1/orgs/adhar/repos`).
 */
export async function proxyToolRequest(
  request: Request,
  tool: string,
  splat: string,
  opts: {
    /**
     * The caller is server code with a FIXED path, acting for the signed-in
     * user (coder-ide.ts provisioning their own workspace) — not a path the
     * browser chose. Skips the non-staff scope gate (tool-scope.ts); never set
     * it for a path that came from a request (live.ts, prom-batch.ts do not).
     */
    trusted?: boolean
    /** Test seam: the scope context for a non-staff caller. */
    scopeContext?: (request: Request, def: ToolDef, tool: string) => Promise<ScopeContext>
    /** Test seam: every organisation that has a namespace (staff's federated tenant). */
    organisations?: () => Promise<Iterable<string>>
  } = {},
): Promise<Response> {
  // The kube-apiserver is reached through the k8s gateway (`/api/k8s/…`), which
  // forwards the USER's identity. Here it would go out with the console's own
  // ServiceAccount token (`K8S_SA_TOKEN`) to every signed-in user — the
  // console's cluster privilege, handed to anyone. No client uses this route.
  if (tool === 'k8s') {
    return json(404, { error: 'unknown_tool', tool, detail: 'Use /api/k8s/… — the Kubernetes gateway.' })
  }
  const def = getTool(tool)
  if (!def) return json(404, { error: 'unknown_tool', tool })
  if (!def.baseUrl) return json(503, { error: 'tool_not_configured', tool })

  // Every tool needs a signed-in session, whatever credential the proxy then
  // injects. Only `user` mode used to check one: tools reached with the
  // console's OWN credentials (`service` / `basic` / `login` / `none` — Argo CD,
  // Harbor, Nexus, Plane, Strapi, Grafana, Kargo, …) answered anyone who could
  // reach the console, signed in or not, with those credentials (2026-10-22).
  // Internal callers (live.ts, coder-ide.ts) forward the user's cookie. On a
  // laptop without auth configured, local development keeps working.
  // The caller's groups, when there is a session to read them from (null on a
  // laptop without auth, where every gate below stays open as before).
  let callerGroups: string[] | null = null
  if (def.authMode !== 'user') {
    const cfg = getServerAuthConfig()
    if (cfg) {
      const valid = await getValidSession(request, cfg)
      if (!valid) return json(401, { error: 'unauthenticated' })
      callerGroups = valid.session.user.groups ?? []
    } else if (env('KUBERNETES_SERVICE_HOST')) {
      return json(503, { error: 'auth_not_configured', tool })
    }
  }

  const incoming = new URL(request.url)
  // `splat` is a PATH ONLY. The query comes from the incoming URL, because that
  // is what a route splat gives us and what every HTTP caller already sets.
  //
  // Normalised rather than trusted, because a caller passing a full path+query
  // here is a silent, hard-to-see failure. `resolveCoderIdentity` did exactly
  // that: it passed `/api/v2/users?q=<email>&limit=5` as the splat AND set the
  // same query on the Request, so this line produced
  //   …/api/v2/users?q=<email>&limit=5?q=<email>&limit=5
  // and Coder answered 400 "Query param \"limit\" provided more than once".
  // The caller read that failure as "this person has no Coder account", tried to
  // create one, got 409 "User already exists" — for the account the lookup had
  // just failed to see — and told the operator to sign in to fix a problem
  // signing in could not fix. Stripping it here means no caller can reintroduce
  // that, and the leading-slash normalisation stops `//api/v2/...` too.
  const bare = splat.split('?')[0].split('#')[0].replace(/^\/+/, '')
  const path = bare ? `/${bare}` : ''
  if (unsafeUpstreamPath(path)) return json(400, { error: 'invalid_path' })
  if (tool === 'plane' && planeInvitationPath(path)) {
    return json(403, {
      error: 'plane_invitations_disabled',
      detail: 'Plane invitations are disabled: people join through Keycloak. Add them in Settings → Members.',
    })
  }
  if (tool === 'plane') {
    const denied = planeMembershipDenied(callerGroups, request.method, path)
    if (denied) return denied
  }
  const method = request.method.toUpperCase()
  const hasBody = method !== 'GET' && method !== 'HEAD'
  // Buffer the body once so a login-mode retry can resend it (a stream can't be
  // replayed; an ArrayBuffer can) — under a cap, since it is held in memory.
  if (hasBody && Number(request.headers.get('content-length') ?? '0') > MAX_PROXY_BODY_BYTES) {
    return json(413, { error: 'request_entity_too_large', maxBytes: MAX_PROXY_BODY_BYTES })
  }
  const body = hasBody ? await request.arrayBuffer() : undefined
  if (body && body.byteLength > MAX_PROXY_BODY_BYTES) {
    return json(413, { error: 'request_entity_too_large', maxBytes: MAX_PROXY_BODY_BYTES })
  }

  // Everyone but platform staff is held to what their organisation may see
  // (tool-scope.ts): the credential below is the console's, not theirs.
  let scope: ScopeDecision = { allow: true }
  const staff = callerGroups === null || isPlatformAdmin(callerGroups)
  let scopeCtx: ScopeContext | undefined
  const callerScope = async () => scopeCtx ??= await (opts.scopeContext ?? scopeContextFor)(request, def, tool)
  if (!staff && !opts.trusted && def.authMode !== 'user' && tool !== 'gitea') {
    const ctx = await callerScope()
    scope = await scopeToolRequest(tool, {
      method,
      path,
      params: incoming.searchParams,
      body,
      contentType: request.headers.get('content-type'),
      headers: request.headers,
    }, ctx)
    if (!scope.allow) return json(scope.status, { error: scope.error, detail: scope.detail, tool })
  }
  const filter = scope.allow ? scope.filter : undefined

  // Client headers minus hop-by-hop/identity/trusted-proxy headers, plus the
  // tool's static headers. The per-attempt `authorization` is layered on top
  // of a copy of this.
  const baseHeaders = new Headers()
  for (const [k, v] of request.headers) {
    if (forwardableRequestHeader(k)) baseHeaders.set(k, v)
  }
  for (const [k, v] of Object.entries(def.headers ?? {})) baseHeaders.set(k, v)

  // Mimir and Loki hold one tenant per organisation (adhar design 0030): the
  // request runs as the caller's — every tenant for platform staff, their own
  // organisation's for anyone else, whatever the tool's static header says.
  // The client's own X-Scope-OrgID never got this far (CLIENT_UNTRUSTED).
  if (def.tenancy) {
    const legacy = legacyTenant(def.tenancy)
    const tenant = observabilityTenant(
      { staff, org: staff ? null : (await callerScope()).org },
      staff ? await (opts.organisations ?? defaultOrganisations)().catch(() => []) : [],
      legacy,
    )
    if (!tenant) {
      return json(403, {
        error: 'no_organisation',
        tool,
        detail: 'Telemetry is kept per organisation; open this from an organisation you belong to.',
      })
    }
    baseHeaders.set('X-Scope-OrgID', tenant)
  }

  // Gitea is driven with ADMIN credentials: writes run as the signed-in user
  // via `Sudo`, and nobody may pick that user themselves. See gitea-sudo.ts.
  let search = incoming.search
  let giteaWrite: GiteaWriteContext | undefined
  let giteaReadAs: string | undefined
  let sessionCookie: string | undefined
  if (tool === 'gitea') {
    const g = await guardGitea(def, request, method, path, body, baseHeaders)
    if (g instanceof Response) return g
    search = g.search
    giteaWrite = g.write
    giteaReadAs = g.readAs
    sessionCookie = g.refreshedCookie
  }

  const upstreamUrl = `${def.baseUrl}${def.stripPrefix ? path.replace(def.stripPrefix, '') : path}${search}`

  const attempt = async (
    forceLoginRefresh: boolean,
  ): Promise<{ upstream: Response; refreshedCookie?: string } | { error: Response }> => {
    const auth = await resolveToken(tool, def, request, { forceLoginRefresh })
    if ('error' in auth) return { error: auth.error }
    const headers = new Headers(baseHeaders)
    if (giteaWrite?.sudo) headers.set('Sudo', giteaWrite.sudo)
    else if (giteaReadAs) headers.set('Sudo', giteaReadAs)
    if (auth.authHeader && !def.headers?.['x-api-key']) {
      headers.set(auth.authHeaderName ?? 'authorization', auth.authHeader)
    }
    // Abort when the browser goes away, or when the upstream has not started
    // answering in time; once headers arrive the body streams untimed.
    const headersTimer = new AbortController()
    const timer = setTimeout(
      () => headersTimer.abort(new DOMException('upstream did not answer in time', 'TimeoutError')),
      UPSTREAM_HEADERS_TIMEOUT_MS,
    )
    try {
      const init: RequestInit = {
        method,
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.any([request.signal, headersTimer.signal]),
      }
      // The kube-apiserver goes through the dedicated HTTP/1.1 client (+ one
      // retry on a dead pooled connection) — see k8s/gateway.ts for why an h2
      // GOAWAY otherwise takes the whole cluster view down until restart. The
      // body is an ArrayBuffer here, so the retry can safely replay it.
      const upstream = tool === 'k8s'
        ? await fetchWithApiServerClient(upstreamUrl, init)
        : await fetch(upstreamUrl, init)
      return { upstream, refreshedCookie: auth.refreshedCookie }
    } catch (e) {
      const timedOut = e instanceof DOMException && e.name === 'TimeoutError'
      return {
        error: timedOut
          ? json(504, { error: 'upstream_timeout', tool })
          : json(502, { error: 'upstream_unreachable', tool, detail: unreachableDetail(def.baseUrl, e) }),
      }
    } finally {
      clearTimeout(timer)
    }
  }

  /*
   * Shared GET cache for tools the console calls with ONE service credential
   * that the upstream rate-limits (Plane). See tool-cache.ts.
   */
  // Never for a tenanted tool: the bytes depend on whose tenant asked.
  const cacheMs = def.authMode === 'service' && !filter && !def.tenancy ? def.sharedGetCacheMs ?? 0 : 0
  const cachePrefix = `${tool}\0`
  if (cacheMs > 0 && method === 'GET') {
    const key = `${cachePrefix}${upstreamUrl}`
    const fresh = toolGetCache.get(key, cacheMs)
    if (fresh) return fromSnapshot(fresh, 'hit')
    let served: 'miss' | 'stale' = 'miss'
    const snap = await toolGetCache.coalesce(key, async () => {
      let r = await attempt(false)
      if ('error' in r) {
        // Unreachable upstream: the last good answer beats an error panel.
        const stale = toolGetCache.get(key, def.sharedGetStaleMs ?? 0)
        if (stale) {
          served = 'stale'
          return stale
        }
        return snapshot(r.error)
      }
      if (r.upstream.status === 429) {
        const stale = toolGetCache.get(key, def.sharedGetStaleMs ?? 0)
        if (stale) {
          await r.upstream.body?.cancel()
          served = 'stale'
          return stale
        }
        const wait = retryAfterMs(r.upstream.headers)
        if (wait !== undefined && wait <= MAX_RATE_LIMIT_WAIT_MS) {
          await r.upstream.body?.cancel()
          await new Promise((ok) => setTimeout(ok, wait + 100))
          r = await attempt(false)
          if ('error' in r) return snapshot(r.error)
        }
      }
      const s = await snapshot(r.upstream)
      if (s.status >= 200 && s.status < 300) toolGetCache.set(key, s)
      return s
    })
    return fromSnapshot(snap, served)
  }

  let result = await attempt(false)
  if ('error' in result) {
    if (giteaWrite) {
      auditGiteaWrite({ user: giteaWrite.actor, giteaUser: giteaWrite.sudo, method, path, status: result.error.status, outcome: 'upstream_error' })
    }
    return result.error
  }

  // A rate-limited write waits out a short window once rather than failing.
  if (cacheMs > 0 && result.upstream.status === 429) {
    const wait = retryAfterMs(result.upstream.headers)
    if (wait !== undefined && wait <= MAX_RATE_LIMIT_WAIT_MS) {
      await result.upstream.body?.cancel()
      await new Promise((ok) => setTimeout(ok, wait + 100))
      const retry = await attempt(false)
      if ('error' in retry) return retry.error
      result = retry
    }
  }
  // Any successful write makes the tool's cached reads suspect.
  if (cacheMs > 0 && result.upstream.status < 400) toolGetCache.invalidate(cachePrefix)

  // Refresh-on-failure (login mode only): a rotated/expired session token shows
  // up as an upstream 401/403. Invalidate the cache, re-mint once, and retry the
  // original request a single time.
  if (def.authMode === 'login' && (result.upstream.status === 401 || result.upstream.status === 403)) {
    await result.upstream.body?.cancel()
    const retry = await attempt(true)
    if ('error' in retry) return retry.error
    result = retry
  }

  let upstream = result.upstream
  const refreshedCookie = result.refreshedCookie ?? sessionCookie

  if (giteaWrite) {
    let status = upstream.status
    if (giteaWrite.sudo && (status === 403 || status === 404)) {
      const text = await upstream.text().catch(() => '')
      const ctx = giteaWrite
      const mapped = await mapSudoFailure(status, text, {
        giteaUser: ctx.sudo!,
        publicGiteaUrl: ctx.publicUrl,
        stillExists: async () => {
          invalidateGiteaIdentity(ctx)
          const again = await resolveGiteaUsername({ subject: ctx.subject, email: ctx.email, username: ctx.username }, ctx.adminGet)
          // Only a definite "no such account" changes the answer; a failed
          // lookup or a renamed account passes Gitea's own 404 through.
          return again.ok || again.reason !== 'no_account'
        },
      })
      upstream = mapped ?? new Response(text, { status, statusText: upstream.statusText, headers: upstream.headers })
      status = upstream.status
    }
    auditGiteaWrite({ user: giteaWrite.actor, giteaUser: giteaWrite.sudo, method, path, status })
  }

  /*
   * Pass the upstream response through, dropping hop-by-hop headers, and attach
   * a refreshed session cookie if the token was rotated mid-request.
   *
   * `content-encoding` and `content-length` are dropped as well, and that is
   * not cosmetic. `fetch` decodes a compressed upstream body for us, so
   * `upstream.body` is already plaintext — forwarding the upstream's
   * `content-encoding: gzip` therefore hands the browser a gzip header over
   * bytes that are not gzip, and it fails the response outright with
   * ERR_CONTENT_DECODING_FAILED. The page then reports "Failed to fetch",
   * which reads as the tool being unreachable when the tool answered 200.
   *
   * ArgoCD surfaced it because it is the proxied tool whose responses are
   * large enough to be compressed — a 1.4 MB application list — so Deliver's
   * Apps and Environments pages showed "Couldn't reach ArgoCD" against a
   * perfectly healthy ArgoCD.
   *
   * `content-length` goes for the same reason: it describes the compressed
   * body we no longer have. Letting the runtime set both means it negotiates
   * compression with the actual client over the actual bytes.
   */
  const respHeaders = new Headers()
  for (const [k, v] of upstream.headers) {
    const key = k.toLowerCase()
    if (!HOP_BY_HOP.has(key) && !STRIP_RESPONSE.has(key)) respHeaders.set(k, v)
  }
  if (refreshedCookie) respHeaders.append('set-cookie', refreshedCookie)

  // A scoped answer is narrowed to the caller's organisation before it leaves.
  // Only a successful JSON body can be; anything else that claims success is
  // refused rather than passed through whole.
  if (filter && upstream.ok) {
    const text = await upstream.text().catch(() => '')
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return json(502, { error: 'unfilterable_response', tool, detail: 'The upstream answer could not be narrowed to your organisation.' })
    }
    respHeaders.set('content-type', 'application/json')
    return new Response(JSON.stringify(filter(parsed)), { status: upstream.status, statusText: upstream.statusText, headers: respHeaders })
  }

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: respHeaders,
  })
}
