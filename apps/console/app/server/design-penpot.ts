import { env } from '@adhar/utils'
import { getRequestContext } from './request-user.ts'
import { getTool } from './tool-registry.ts'
import { toolPublicUrl } from './domain.ts'
import { isPlatformAdmin, PLATFORM_ORG_SLUG } from './tenancy/org-access.ts'

/**
 * Design → Design Files: the organisation's Penpot work, read and created
 * through Penpot's RPC API (`/api/rpc/command/<name>`) with ONE install-wide
 * credential, either:
 *
 *   - an access token (`PENPOT_TOKEN`, header `Authorization: Token …`; needs
 *     Penpot's `enable-access-tokens` flag). The platform's penpot package
 *     provisions it: its penpot-console-token Job registers an "Adhar Console"
 *     robot, mints the token and writes Secret `penpot-api-token`, which the
 *     Deployment reads by key and late-config.ts picks up without a restart; or
 *   - an account (`PENPOT_EMAIL` + `PENPOT_PASSWORD`, plain env, for an install
 *     without that package): the console signs in with `login-with-password`
 *     and sends the session cookie, registering the account first when it does
 *     not exist and Penpot allows registration.
 *
 * Because the credential is the console's, not the caller's, every answer is
 * narrowed to the Penpot teams of the caller's organisation: a team whose name
 * is the organisation's name or slug. Platform staff working in the platform
 * organisation (or without one) see every team. A file, a project or a
 * thumbnail outside those teams answers 404, exactly as if it did not exist.
 *
 *   GET  /api/design/penpot/status                → configured / authenticated / public URL
 *   GET  /api/design/penpot/library               → teams → projects → files
 *   POST /api/design/penpot/teams                 → create the organisation's team
 *   POST /api/design/penpot/teams/<id>/join       → an invitation link for the caller
 *   POST /api/design/penpot/projects {teamId,name}
 *   POST /api/design/penpot/files {projectId,name}
 *   GET  /api/design/penpot/files/<id>            → pages, boards, links, comments
 *   POST /api/design/penpot/files/<id>/share      → a view-only share link
 *   GET  /api/design/penpot/thumbnails/<media>?file=<id>
 */

const ZERO_UUID = '00000000-0000-0000-0000-000000000000'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KEBAB_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)+\??$/
const RPC_TIMEOUT_MS = 15_000
const LIBRARY_TTL_MS = 30_000

/* ───────────────────────────── pure helpers ───────────────────────────── */

/**
 * Penpot answers JSON with camelCase keys in current releases and kebab-case
 * in older ones; read both as camelCase. UUID keys (pages-index, objects) are
 * data, not names, and are left exactly as they are.
 */
export function camelize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelize)
  if (!value || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const key = !UUID_RE.test(k) && KEBAB_RE.test(k) ? k.replace(/\?$/, '').replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase()) : k
    out[key] = camelize(v)
  }
  return out
}

export function slugify(s: string): string {
  return s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

export interface PenpotTeam {
  id: string
  name: string
  isDefault?: boolean
}

/**
 * The Penpot teams one caller may see. `all` = platform staff in the platform organisation.
 *
 * Never a personal team (`isDefault`): `get-teams` answers as the console's own
 * Penpot account, so its personal "Default" team is that bot's private drafts,
 * not anything an organisation shares. Listing it for staff told every admin
 * to join it, and joining would have put them in a bot's personal space.
 */
export function teamsFor(teams: PenpotTeam[], org: { slug: string; name: string } | null, all: boolean): PenpotTeam[] {
  const shared = teams.filter((t) => !t.isDefault)
  if (all) return shared
  if (!org) return []
  const names = new Set([org.slug, slugify(org.name)])
  return shared.filter((t) => names.has(slugify(t.name)))
}

/** Penpot's own address for a file — the workspace (edit) or the viewer (present). */
export function penpotLinks(publicUrl: string, f: { id: string; teamId?: string; projectId?: string; pageId?: string; shareId?: string }) {
  const base = publicUrl.replace(/\/$/, '')
  const q = (o: Record<string, string | undefined>) =>
    Object.entries(o).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v!)}`).join('&')
  return {
    workspace: base ? `${base}/#/workspace?${q({ 'team-id': f.teamId, 'file-id': f.id, 'page-id': f.pageId })}` : '',
    view: base ? `${base}/#/view?${q({ 'file-id': f.id, 'page-id': f.pageId, 'share-id': f.shareId, section: 'interactions', index: '0' })}` : '',
  }
}

export interface PenpotBoard {
  id: string
  name: string
  width?: number
  height?: number
}
export interface PenpotPage {
  id: string
  name: string
  boards: PenpotBoard[]
}

/** Pages (in their order) and each page's top-level boards, from a file's `data`. */
export function pagesOf(data: unknown): PenpotPage[] {
  const d = (data ?? {}) as { pages?: unknown; pagesIndex?: Record<string, unknown> }
  const index = d.pagesIndex && typeof d.pagesIndex === 'object' ? d.pagesIndex : {}
  const order = Array.isArray(d.pages) ? (d.pages as unknown[]).map(String) : Object.keys(index)
  return order
    .map((id): PenpotPage | null => {
      const p = index[id] as { name?: string; objects?: Record<string, unknown> } | undefined
      if (!p) return null
      const boards = Object.values(p.objects && typeof p.objects === 'object' ? p.objects : {})
        .map((o) => o as { id?: string; name?: string; type?: string; parentId?: string; frameId?: string; width?: number; height?: number })
        .filter((o) => o.type === 'frame' && o.id !== ZERO_UUID && (o.parentId ?? o.frameId) === ZERO_UUID)
        .map((o): PenpotBoard => ({ id: String(o.id), name: o.name ?? 'Board', width: o.width, height: o.height }))
      return { id, name: p.name ?? 'Page', boards }
    })
    .filter((p): p is PenpotPage => !!p)
}

/* ───────────────────────────── upstream ───────────────────────────── */

export class PenpotError extends Error {
  constructor(public status: number, message: string, public code = 'penpot_error') {
    super(message)
  }
}

interface Upstream {
  base: string
  token: string
  email: string
  password: string
  publicUrl: string
}

function upstream(): Upstream {
  const tool = getTool('penpot')
  return {
    base: (tool?.baseUrl ?? '').replace(/\/$/, ''),
    token: env('PENPOT_TOKEN') ?? '',
    email: env('PENPOT_EMAIL') ?? '',
    password: env('PENPOT_PASSWORD') ?? '',
    publicUrl: toolPublicUrl('penpot', 'PENPOT_URL'),
  }
}

/** How the console authenticates to Penpot, or null when it has no credential. */
export function authMode(u: Pick<Upstream, 'token' | 'email' | 'password'>): 'token' | 'account' | null {
  if (u.token) return 'token'
  if (u.email && u.password) return 'account'
  return null
}

/**
 * The session cookie(s) from a login response, as a `Cookie` header. Penpot's
 * cookie name is configurable (`auth-token` by default), so every `name=value`
 * it sets is sent back.
 */
export function sessionFrom(setCookies: string[]): string | undefined {
  const pairs = setCookies
    .map((c) => c.split(';')[0].trim())
    .filter((kv) => /^[^=\s]+=[^\s]+$/.test(kv))
  return pairs.length ? pairs.join('; ') : undefined
}

interface Raw {
  status: number
  body: unknown
  code?: string
  detail: string
  setCookies: string[]
}

async function post(u: Upstream, command: string, params: Record<string, unknown>, headers: Record<string, string> = {}): Promise<Raw> {
  let res: Response
  try {
    res = await fetch(`${u.base}/api/rpc/command/${command}`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', ...headers },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    })
  } catch (e) {
    throw new PenpotError(502, `Penpot did not answer: ${e instanceof Error ? e.message : String(e)}`, 'unreachable')
  }
  const text = await res.text()
  let body: unknown = null
  try {
    body = text ? camelize(JSON.parse(text)) : null
  } catch { /* not JSON */ }
  const j = (body ?? {}) as { hint?: string; code?: string; type?: string }
  return {
    status: res.status,
    body,
    code: res.ok ? undefined : j.code,
    detail: res.ok ? '' : (j.hint ?? j.code ?? j.type ?? text.slice(0, 300)) || `HTTP ${res.status}`,
    setCookies: res.headers.getSetCookie?.() ?? [],
  }
}

function fail(r: Raw, code?: string): never {
  const unauthorized = r.status === 401 || r.status === 403
  throw new PenpotError(unauthorized ? 401 : r.status >= 500 ? 502 : r.status, r.detail, code ?? (unauthorized ? 'unauthorized' : 'penpot_error'))
}

/* Service-account session — one per credential, shared by every request. */
let session: { key: string; cookie: string } | null = null
let signingIn: { key: string; job: Promise<string> } | null = null

async function login(u: Upstream): Promise<Raw> {
  return await post(u, 'login-with-password', { email: u.email, password: u.password })
}

/**
 * Create the service account. Penpot registers in two steps (prepare → register);
 * with email verification disabled the profile is active at once.
 */
async function register(u: Upstream): Promise<void> {
  const prep = await post(u, 'prepare-register-profile', { fullname: 'Adhar Console', email: u.email, password: u.password, acceptNewsletterUpdates: false })
  if (prep.status >= 400) fail(prep, prep.code === 'email-already-exists' ? 'login_failed' : prep.code === 'registration-disabled' ? 'registration_disabled' : undefined)
  const token = (prep.body as { token?: string } | null)?.token
  if (!token) throw new PenpotError(502, 'Penpot did not return a registration token', 'penpot_error')
  const reg = await post(u, 'register-profile', { token, acceptNewsletterUpdates: false })
  if (reg.status >= 400) fail(reg)
}

async function signIn(u: Upstream): Promise<string> {
  let r = await login(u)
  if (r.status >= 400 && r.code === 'wrong-credentials') {
    // Penpot answers `wrong-credentials` for an unknown email too. Assume the
    // first run and register; a wrong password for an existing account then
    // surfaces as `email-already-exists` → `login_failed`.
    await register(u)
    r = await login(u)
  }
  if (r.status >= 400) fail(r, 'login_failed')
  const cookie = sessionFrom(r.setCookies)
  if (!cookie) throw new PenpotError(502, 'Penpot signed in but set no session cookie', 'login_failed')
  return cookie
}

async function sessionCookie(u: Upstream, force = false): Promise<string> {
  const key = `${u.base}\n${u.email}\n${u.password}`
  if (!force && session?.key === key) return session.cookie
  if (signingIn?.key === key) return await signingIn.job
  const job = signIn(u).finally(() => {
    if (signingIn?.job === job) signingIn = null
  })
  signingIn = { key, job }
  const cookie = await job
  session = { key, cookie }
  return cookie
}

/** Headers that authenticate a plain (non-RPC) request, e.g. an asset. */
async function authHeaders(u: Upstream): Promise<Record<string, string>> {
  const mode = authMode(u)
  if (mode === 'token') return { authorization: `Token ${u.token}` }
  if (mode === 'account') return { cookie: await sessionCookie(u) }
  return {}
}

async function rpc<T>(u: Upstream, command: string, params: Record<string, unknown> = {}): Promise<T> {
  const mode = authMode(u)
  if (mode === 'token') {
    const r = await post(u, command, params, { authorization: `Token ${u.token}` })
    if (r.status >= 400) fail(r)
    return r.body as T
  }
  if (mode === 'account') {
    let r = await post(u, command, params, { cookie: await sessionCookie(u) })
    // Sessions expire; sign in again once before giving up.
    if (r.status === 401 || r.status === 403) r = await post(u, command, params, { cookie: await sessionCookie(u, true) })
    if (r.status >= 400) fail(r)
    return r.body as T
  }
  throw new PenpotError(503, 'Penpot is not configured', 'penpot_not_configured')
}

/* ───────────────────────────── library ───────────────────────────── */

export interface LibraryFile {
  id: string
  name: string
  projectId: string
  teamId: string
  createdAt?: string
  modifiedAt?: string
  revn?: number
  isShared?: boolean
  thumbnailId?: string
  links: { workspace: string; view: string }
}
export interface LibraryProject {
  id: string
  name: string
  teamId: string
  isDefault?: boolean
  files: LibraryFile[]
}
export interface Library {
  teams: { id: string; name: string; projects: LibraryProject[] }[]
  /** The organisation has no Penpot team yet (offer to create one). */
  missingTeam: boolean
  orgName: string | null
  all: boolean
}

const libraryCache = new Map<string, { at: number; data: Library }>()
/** Member emails per team — server-side only, never sent to the browser. */
const memberCache = new Map<string, Set<string>>()

/** Whether `email` belongs to each team, from the member lists read with the library. */
export function membership(teamIds: string[], members: Map<string, Set<string>>, email: string | undefined): Record<string, boolean | null> {
  const out: Record<string, boolean | null> = {}
  const e = email?.trim().toLowerCase()
  for (const id of teamIds) {
    const set = members.get(id)
    out[id] = !e || !set ? null : set.has(e)
  }
  return out
}

/**
 * The teams a caller belongs in: their organisation's team. Platform staff SEE
 * every team, but belong only in their own organisation's — they are not put
 * into (or told to join) every other organisation's team.
 */
export function ownTeamIds(teams: PenpotTeam[], org: { slug: string; name: string } | null): Set<string> {
  return new Set(teamsFor(teams, org, false).map((t) => t.id))
}

/** Recent attempts to put someone in a team they do not have a Penpot account for yet. */
const ensureCache = new Map<string, { at: number; url: string | null }>()
const ENSURE_RETRY_MS = 10 * 60_000

/**
 * Put `email` in `teamId` as an editor, as the console's account (it owns the
 * team). Penpot runs here with email verification off, so someone who already
 * has a Penpot profile is added straight away; someone who has none gets an
 * invitation, and its link — opened before their first Keycloak sign-in to
 * Penpot — carries that sign-in into the team. `url` is that link.
 */
async function ensureMember(u: Upstream, teamId: string, email: string, publicUrl: string): Promise<{ joined: boolean; url: string | null }> {
  const created = await rpc<{ invitations?: string[] }>(u, 'create-team-invitations', { teamId, emails: [email], role: 'editor' })
    .catch(() => null)
  const members = await rpc<{ email?: string }[]>(u, 'get-team-members', { teamId }).catch(() => null)
  if (members) {
    const set = new Set(members.map((m) => (m.email ?? '').toLowerCase()).filter(Boolean))
    memberCache.set(teamId, set)
    if (set.has(email.toLowerCase())) return { joined: true, url: null }
  }
  let token = created?.invitations?.[0]
  if (!token) {
    const inv = await rpc<{ token?: string }>(u, 'get-team-invitation-token', { teamId, email }).catch(() => null)
    token = inv?.token
  }
  if (!token && !created) throw new PenpotError(502, 'Penpot could not create the invitation — the console’s account must be an admin of the team.', 'penpot_error')
  const base = publicUrl.replace(/\/$/, '')
  return { joined: false, url: token && base ? `${base}/#/auth/verify-token?token=${encodeURIComponent(token)}` : null }
}

/**
 * Membership of every team the library lists, with the caller put into their
 * own organisation's team when they are not in it yet. At most one attempt per
 * person and team every ten minutes while they have no Penpot account.
 */
async function membershipEnsured(u: Upstream, lib: Library, who: Who): Promise<Record<string, { joined: boolean | null; inviteUrl?: string }>> {
  const joined = membership(lib.teams.map((t) => t.id), memberCache, who.email)
  const own = ownTeamIds(lib.teams, who.org)
  const out: Record<string, { joined: boolean | null; inviteUrl?: string }> = {}
  for (const t of lib.teams) out[t.id] = { joined: joined[t.id] }
  if (!who.email) return out
  await Promise.all(lib.teams.filter((t) => own.has(t.id) && joined[t.id] === false).map(async (t) => {
    const key = `${t.id}\0${who.email!.toLowerCase()}`
    const hit = ensureCache.get(key)
    if (hit && Date.now() - hit.at < ENSURE_RETRY_MS) {
      out[t.id] = { joined: false, inviteUrl: hit.url ?? undefined }
      return
    }
    try {
      const r = await ensureMember(u, t.id, who.email!, u.publicUrl)
      if (r.joined) ensureCache.delete(key)
      else ensureCache.set(key, { at: Date.now(), url: r.url })
      out[t.id] = { joined: r.joined, inviteUrl: r.url ?? undefined }
    } catch (e) {
      console.warn(`[penpot] could not add ${who.user} to team ${t.name}: ${e instanceof Error ? e.message : e}`)
    }
  }))
  return out
}

async function pool<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let i = 0
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const k = i++
      out[k] = await fn(items[k])
    }
  }))
  return out
}

async function readLibrary(u: Upstream, who: Who, fresh = false): Promise<Library> {
  const key = who.all ? '*' : who.org?.slug ?? '-'
  const hit = libraryCache.get(key)
  if (!fresh && hit && Date.now() - hit.at < LIBRARY_TTL_MS) return hit.data
  const teams = teamsFor(await rpc<PenpotTeam[]>(u, 'get-teams'), who.org, who.all)
  const withProjects = await pool(teams, 4, async (t) => {
    const projects = await rpc<{ id: string; name: string; isDefault?: boolean }[]>(u, 'get-projects', { teamId: t.id })
    const filled = await pool(projects, 4, async (p) => {
      const files = await rpc<Omit<LibraryFile, 'links' | 'teamId'>[]>(u, 'get-project-files', { projectId: p.id })
      return {
        id: p.id,
        name: p.isDefault ? 'Drafts' : p.name,
        teamId: t.id,
        isDefault: p.isDefault,
        files: files.map((f) => ({
          id: f.id,
          name: f.name,
          projectId: p.id,
          teamId: t.id,
          createdAt: f.createdAt,
          modifiedAt: f.modifiedAt,
          revn: f.revn,
          isShared: f.isShared,
          thumbnailId: f.thumbnailId ?? undefined,
          links: penpotLinks(u.publicUrl, { id: f.id, teamId: t.id }),
        })),
      }
    })
    const members = await rpc<{ email?: string }[]>(u, 'get-team-members', { teamId: t.id }).catch(() => null)
    if (members) memberCache.set(t.id, new Set(members.map((m) => (m.email ?? '').toLowerCase()).filter(Boolean)))
    return { id: t.id, name: t.name, projects: filled }
  })
  const data: Library = { teams: withProjects, missingTeam: !who.all && teams.length === 0, orgName: who.org?.name ?? null, all: who.all }
  libraryCache.set(key, { at: Date.now(), data })
  return data
}

function findFile(lib: Library, id: string): LibraryFile | undefined {
  for (const t of lib.teams) for (const p of t.projects) for (const f of p.files) if (f.id === id) return f
  return undefined
}

/* ───────────────────────────── handler ───────────────────────────── */

interface Who {
  org: { slug: string; name: string } | null
  all: boolean
  user: string
  email?: string
}

function reply(body: unknown, status = 200, cookie?: string): Response {
  const res = Response.json(body, { status })
  if (cookie) res.headers.append('set-cookie', cookie)
  return res
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    const j = await req.json()
    return j && typeof j === 'object' ? j as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

function cleanName(v: unknown, fallback: string): string {
  const s = typeof v === 'string' ? v.trim().slice(0, 250) : ''
  return s || fallback
}

export async function handlePenpot(req: Request, rest: string): Promise<Response> {
  const rc = await getRequestContext(req).catch(() => null)
  if (!rc) return reply({ error: 'unauthenticated' }, 401)
  const cookie = rc.refreshedCookie
  const method = req.method.toUpperCase()
  const staff = isPlatformAdmin(rc.user.groups ?? [])
  const who: Who = {
    org: rc.org ? { slug: rc.org.slug, name: rc.org.name } : null,
    all: staff && (!rc.org || rc.org.slug === PLATFORM_ORG_SLUG),
    user: rc.user.username ?? rc.user.email ?? 'someone',
    email: rc.user.email ?? undefined,
  }
  const u = upstream()
  const path = rest.replace(/^\/+|\/+$/g, '')

  if (path === 'status' && method === 'GET') {
    if (!u.base) return reply({ configured: false, authenticated: false, publicUrl: u.publicUrl || null, reason: 'not_installed' }, 200, cookie)
    const mode = authMode(u)
    if (!mode) return reply({ configured: true, authenticated: false, publicUrl: u.publicUrl || null, reason: 'no_token' }, 200, cookie)
    try {
      const me = await rpc<{ fullname?: string; email?: string }>(u, 'get-profile')
      const anonymous = !me || (me as { id?: string }).id === ZERO_UUID
      return reply({
        configured: true,
        authenticated: !anonymous,
        publicUrl: u.publicUrl || null,
        account: anonymous ? null : { name: me.fullname ?? '', email: me.email ?? '' },
        reason: anonymous ? (mode === 'account' ? 'login_failed' : 'token_rejected') : undefined,
        auth: mode,
        org: who.org?.name ?? null,
        all: who.all,
      }, 200, cookie)
    } catch (e) {
      const err = e as PenpotError
      const reason = err.code === 'unreachable'
        ? 'unreachable'
        : err.code === 'registration_disabled' || err.code === 'login_failed'
        ? err.code
        : err.code === 'unauthorized'
        ? (mode === 'account' ? 'login_failed' : 'token_rejected')
        : 'unreachable'
      return reply({ configured: true, authenticated: false, publicUrl: u.publicUrl || null, reason, auth: mode, detail: err.message }, 200, cookie)
    }
  }

  if (!u.base || !authMode(u)) return reply({ error: 'penpot_not_configured' }, 503, cookie)

  try {
    if (path === 'library' && method === 'GET') {
      const fresh = new URL(req.url).searchParams.has('fresh')
      const lib = await readLibrary(u, who, fresh)
      const joined = await membershipEnsured(u, lib, who)
      return reply({ ...lib, teams: lib.teams.map((t) => ({ ...t, ...joined[t.id] })) }, 200, cookie)
    }

    // Join a team in Penpot: invite the caller's own email and hand back the
    // invitation link, so joining needs no email delivery (this Penpot may
    // have no SMTP). Only for a team the caller may already see.
    const join = path.match(/^teams\/([0-9a-f-]{36})\/join$/i)
    if (join && method === 'POST') {
      const lib = await readLibrary(u, who)
      const team = lib.teams.find((t) => t.id === join[1])
      if (!team) return reply({ error: 'not_found' }, 404, cookie)
      if (!who.email) return reply({ error: 'no_email', detail: 'Your account has no email address to invite.' }, 400, cookie)
      const r = await ensureMember(u, team.id, who.email, u.publicUrl)
      return reply({ team: team.name, ...r }, 200, cookie)
    }

    if (path === 'teams' && method === 'POST') {
      if (who.all) return reply({ error: 'not_needed', detail: 'Platform staff see every Penpot team.' }, 400, cookie)
      if (!who.org) return reply({ error: 'no_organisation', detail: 'A personal workspace has no Penpot team.' }, 400, cookie)
      const lib = await readLibrary(u, who, true)
      if (!lib.missingTeam) return reply({ error: 'exists', detail: 'Your organisation already has a Penpot team.' }, 409, cookie)
      const team = await rpc<{ id: string; name: string }>(u, 'create-team', { name: who.org.name })
      libraryCache.clear()
      return reply({ team }, 201, cookie)
    }

    if (path === 'projects' && method === 'POST') {
      const body = await readJson(req)
      const lib = await readLibrary(u, who)
      const team = lib.teams.find((t) => t.id === body.teamId)
      if (!team) return reply({ error: 'not_found' }, 404, cookie)
      const project = await rpc<{ id: string; name: string }>(u, 'create-project', { teamId: team.id, name: cleanName(body.name, 'New project') })
      libraryCache.clear()
      return reply({ project }, 201, cookie)
    }

    if (path === 'files' && method === 'POST') {
      const body = await readJson(req)
      const lib = await readLibrary(u, who)
      const project = lib.teams.flatMap((t) => t.projects).find((p) => p.id === body.projectId)
      if (!project) return reply({ error: 'not_found' }, 404, cookie)
      const file = await rpc<{ id: string; name: string }>(u, 'create-file', { projectId: project.id, name: cleanName(body.name, 'Untitled design') })
      libraryCache.clear()
      return reply({ file: { ...file, links: penpotLinks(u.publicUrl, { id: file.id, teamId: project.teamId }) } }, 201, cookie)
    }

    const thumb = path.match(/^thumbnails\/([0-9a-f-]{36})$/i)
    if (thumb && method === 'GET') {
      const fileId = new URL(req.url).searchParams.get('file') ?? ''
      const file = findFile(await readLibrary(u, who), fileId)
      if (!file || file.thumbnailId !== thumb[1]) return new Response(null, { status: 404 })
      const res = await fetch(`${u.base}/assets/by-id/${thumb[1]}`, {
        headers: await authHeaders(u),
        redirect: 'follow',
        signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
      }).catch(() => null)
      const type = res?.headers.get('content-type') ?? ''
      if (!res?.ok || !type.startsWith('image/')) return new Response(null, { status: 404 })
      return new Response(res.body, { status: 200, headers: { 'content-type': type, 'cache-control': 'private, max-age=300' } })
    }

    const one = path.match(/^files\/([0-9a-f-]{36})(\/share)?$/i)
    if (one) {
      const lib = await readLibrary(u, who)
      const file = findFile(lib, one[1])
      if (!file) return reply({ error: 'not_found' }, 404, cookie)
      const pages = await readPages(u, file.id)

      if (one[2] && method === 'POST') {
        const link = await rpc<{ id: string }>(u, 'create-share-link', {
          fileId: file.id,
          whoComment: 'team',
          whoInspect: 'team',
          pages: pages.map((p) => p.id),
        })
        return reply({ shareId: link.id, url: penpotLinks(u.publicUrl, { id: file.id, pageId: pages[0]?.id, shareId: link.id }).view }, 201, cookie)
      }
      if (!one[2] && method === 'GET') {
        const threads = await rpc<{ isResolved?: boolean }[]>(u, 'get-comment-threads', { fileId: file.id }).catch(() => null)
        return reply({
          ...file,
          pages: pages.map((p) => ({ ...p, links: penpotLinks(u.publicUrl, { id: file.id, teamId: file.teamId, pageId: p.id }) })),
          comments: threads ? { total: threads.length, open: threads.filter((t) => !t.isResolved).length } : null,
        }, 200, cookie)
      }
    }

    return reply({ error: 'not_found' }, 404, cookie)
  } catch (e) {
    const err = e instanceof PenpotError ? e : new PenpotError(500, e instanceof Error ? e.message : String(e))
    return reply({ error: err.code, detail: err.message }, err.status, cookie)
  }
}

/**
 * A file's pages and boards. `get-file` holds them; a file stored with
 * features this client did not announce can refuse it, so the viewer bundle
 * (which always resolves the data) is the fallback. Neither = no outline.
 */
async function readPages(u: Upstream, fileId: string): Promise<PenpotPage[]> {
  try {
    const f = await rpc<{ data?: unknown }>(u, 'get-file', { id: fileId })
    const pages = pagesOf(f?.data)
    if (pages.length) return pages
  } catch { /* fall through */ }
  try {
    const b = await rpc<{ file?: { data?: unknown } }>(u, 'get-view-only-bundle', { fileId })
    return pagesOf(b?.file?.data)
  } catch {
    return []
  }
}
