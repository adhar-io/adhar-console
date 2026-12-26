import { env } from '@adhar/utils'
import { getRequestContext } from './request-user.ts'
import { getTool } from './tool-registry.ts'
import { toolPublicUrl } from './domain.ts'
import { isPlatformAdmin, PLATFORM_ORG_SLUG } from './tenancy/org-access.ts'

/**
 * Design → Design Files: the organisation's Penpot work, read and created
 * through Penpot's RPC API (`/api/rpc/command/<name>`) with one install-wide
 * personal access token (`PENPOT_TOKEN`, header `Authorization: Token …`).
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

/** The Penpot teams one caller may see. `all` = platform staff in the platform organisation. */
export function teamsFor(teams: PenpotTeam[], org: { slug: string; name: string } | null, all: boolean): PenpotTeam[] {
  if (all) return teams
  if (!org) return []
  const names = new Set([org.slug, slugify(org.name)])
  return teams.filter((t) => !t.isDefault && names.has(slugify(t.name)))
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
  publicUrl: string
}

function upstream(): Upstream {
  const tool = getTool('penpot')
  return {
    base: (tool?.baseUrl ?? '').replace(/\/$/, ''),
    token: env('PENPOT_TOKEN') ?? '',
    publicUrl: toolPublicUrl('penpot', 'PENPOT_URL'),
  }
}

async function rpc<T>(u: Upstream, command: string, params: Record<string, unknown> = {}): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${u.base}/api/rpc/command/${command}`, {
      method: 'POST',
      headers: { authorization: `Token ${u.token}`, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    })
  } catch (e) {
    throw new PenpotError(502, `Penpot did not answer: ${e instanceof Error ? e.message : String(e)}`, 'unreachable')
  }
  const text = await res.text()
  if (!res.ok) {
    let detail = text.slice(0, 300)
    try {
      const j = camelize(JSON.parse(text)) as { hint?: string; code?: string; type?: string }
      detail = j.hint ?? j.code ?? j.type ?? detail
    } catch { /* not JSON */ }
    throw new PenpotError(res.status === 401 || res.status === 403 ? 401 : res.status >= 500 ? 502 : res.status, detail || `HTTP ${res.status}`, res.status === 401 || res.status === 403 ? 'unauthorized' : 'penpot_error')
  }
  return camelize(text ? JSON.parse(text) : null) as T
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
  }
  const u = upstream()
  const path = rest.replace(/^\/+|\/+$/g, '')

  if (path === 'status' && method === 'GET') {
    if (!u.base) return reply({ configured: false, authenticated: false, publicUrl: u.publicUrl || null, reason: 'not_installed' }, 200, cookie)
    if (!u.token) return reply({ configured: true, authenticated: false, publicUrl: u.publicUrl || null, reason: 'no_token' }, 200, cookie)
    try {
      const me = await rpc<{ fullname?: string; email?: string }>(u, 'get-profile')
      const anonymous = !me || (me as { id?: string }).id === ZERO_UUID
      return reply({
        configured: true,
        authenticated: !anonymous,
        publicUrl: u.publicUrl || null,
        account: anonymous ? null : { name: me.fullname ?? '', email: me.email ?? '' },
        reason: anonymous ? 'token_rejected' : undefined,
        org: who.org?.name ?? null,
        all: who.all,
      }, 200, cookie)
    } catch (e) {
      const err = e as PenpotError
      return reply({ configured: true, authenticated: false, publicUrl: u.publicUrl || null, reason: err.code === 'unauthorized' ? 'token_rejected' : 'unreachable', detail: err.message }, 200, cookie)
    }
  }

  if (!u.base || !u.token) return reply({ error: 'penpot_not_configured' }, 503, cookie)

  try {
    if (path === 'library' && method === 'GET') {
      const fresh = new URL(req.url).searchParams.has('fresh')
      return reply(await readLibrary(u, who, fresh), 200, cookie)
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
        headers: { authorization: `Token ${u.token}` },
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
