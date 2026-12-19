/**
 * What a caller who is NOT platform staff may do through `/api/svc/<tool>`.
 *
 * ---------------------------------------------------------------------------
 * WHY
 * ---------------------------------------------------------------------------
 * The tool proxy (proxy.ts) reaches most backing tools with the CONSOLE's own
 * credential: Argo CD's admin session, Harbor's and Grafana's admin Basic
 * auth, Nexus's admin, Metabase's admin session, Plane's API key, Strapi's
 * full-access token, Coder's owner — and Loki, Mimir, Tempo and OpenCost
 * answer for the whole install with no credential at all. Until 2026-11-29 the
 * only check was "has a session", so any self-registered user read every
 * organisation's applications, images, logs, metrics, traces and costs, and
 * could sync, delete or push in Argo CD and Harbor as the admin.
 *
 * Platform staff (`platform-admin`, `platform-engineer`, `super-admin` —
 * `isPlatformAdmin`) keep exactly the old behaviour: they are the people those
 * credentials belong to. Everyone else gets, per tool, either a path scoped to
 * their own organisation or a 403 that says why:
 *
 *   argocd      Applications and AppProjects of the caller's organisation's
 *               Projects only (Project XRs, `spec.parameters.organisation`;
 *               the platform organisation also owns `default`). Reads, sync
 *               (never with inline `manifests`), rollback and terminating an
 *               operation. Everything else — editing or deleting an app,
 *               resource actions, clusters' credentials, repositories,
 *               accounts, the all-apps stream — is refused.
 *   harbor      Read-only, the organisation's own project `<slug>` (the
 *               Organisation composition creates it).
 *   nexus       Read-only package browsing (repositories, components, assets,
 *               search, status) of the shared repositories and of the
 *               organisation's own, `<slug>.…` (adhar:
 *               application/nexus/manifests/config-job.yaml creates them).
 *   grafana,    Dashboard list, a dashboard's definition, health. Datasource
 *   lgtm        proxies and queries (every tenant's data) are refused.
 *   prometheus, Queries must select ONLY namespaces the caller can list pods
 *   mimir, loki in (their own RBAC, asked of the API server): every selector
 *               needs a `namespace="…"` / `namespace=~"a|b"` matcher naming
 *               such namespaces, and a bare metric name is refused. Active
 *               alerts are filtered to those namespaces. Mimir and Loki ALSO
 *               run as the caller's organisation's tenant (adhar design 0030,
 *               `observabilityTenant` below, set by the proxy): the tenant is
 *               the organisation boundary, the namespace matcher the team
 *               boundary inside it. Mimir accepts `k8s_namespace_name` as the
 *               namespace too — the label OTLP series carry. Prometheus has
 *               no tenants: there the matcher is the only boundary.
 *   opencost    Allocation by namespace, filtered to those namespaces.
 *   plane       The organisation's own workspace only.
 *   strapi      Read-only content; the users API is refused.
 *   coder       The caller's OWN workspaces and builds (by their Coder
 *               account), plus the shared template catalogue. Users, other
 *               people's workspaces and the owner's identity are refused.
 *   tempo       Refused. Tempo keeps one tenant per organisation (design 0030
 *               §10) and the proxy would send the caller's, but TraceQL and
 *               trace-by-id cannot be held to the TEAM's namespaces inside it,
 *               so traces stay with platform staff here.
 *   anything    Refused when the console would call it with an install-wide
 *   else        credential or the tool has no per-organisation view
 *               (Metabase, PostHog, Airbyte, Tekton,
 *               Falco, Trivy, OpenBao, RustFS, …).
 *
 * Tools in `user` mode (Kargo) already call the upstream AS the user and are
 * not gated here; Gitea is gated by `guardGitea` (reads and writes run as the
 * user through `Sudo`).
 */

export interface ScopeContext {
  /** The organisation the caller is working in (null: a personal tenant). */
  org: string | null
  /** Namespaces the caller may list pods in, per the API server. */
  namespaces(): Promise<ReadonlySet<string>>
  /** Argo CD AppProjects of the caller's organisation; null = cannot tell. */
  argoProjects(): Promise<ReadonlySet<string> | null>
  /** The AppProject of Argo CD Application `name`; null = no such app, undefined = cannot tell. */
  argoAppProject(name: string, appNamespace?: string): Promise<string | null | undefined>
  /** Harbor projects the caller's organisation owns. */
  harborProjects: ReadonlySet<string>
  /** Name of Harbor project id `id`; null when it cannot be resolved. */
  harborProjectName(id: string): Promise<string | null>
  /** Plane workspaces the caller's organisation owns. */
  planeWorkspaces: ReadonlySet<string>
  /** The caller's own Coder username; null when they have none. */
  coderOwner(): Promise<string | null>
  /** Owner of a Coder workspace (`kind: workspace`) or of a build's workspace (`kind: build`); null when unknown. */
  coderOwnerOf(kind: 'workspace' | 'build', id: string): Promise<string | null>
}

export interface ScopedRequest {
  method: string
  /** Upstream path, leading slash, no query. */
  path: string
  params: URLSearchParams
  body?: ArrayBuffer
  contentType?: string | null
  headers?: Headers
}

export type ScopeDecision =
  | { allow: true; filter?: (body: unknown) => unknown }
  | { allow: false; status: number; error: string; detail: string }

const ALLOW: ScopeDecision = { allow: true }

function deny(status: number, error: string, detail: string): ScopeDecision {
  return { allow: false, status, error, detail }
}

const staffOnly = (tool: string, why: string): ScopeDecision =>
  deny(
    403,
    'requires_platform_staff',
    `Only platform staff can use ${tool} through the console: ${why}`,
  )

const notFound = (): ScopeDecision => deny(404, 'not_found', 'Not found.')

const READS = new Set(['GET', 'HEAD'])

/* ───────────────────────── PromQL / LogQL ───────────────────────── */

/** Is `q` scoped: every selector names only `allowed` namespaces (and, for PromQL, no bare metric)? */
export function queryScoped(
  q: string,
  allowed: ReadonlySet<string>,
  lang: 'promql' | 'logql',
  scopeLabels: readonly string[] = NAMESPACE_ONLY,
): { ok: true } | { ok: false; reason: string } {
  const scanned = scanSelectors(q)
  if (!scanned) return { ok: false, reason: 'the query could not be parsed' }
  for (const sel of scanned.selectors) {
    const why = selectorProblem(sel, allowed, scopeLabels)
    if (why) return { ok: false, reason: why }
  }
  if (lang === 'logql' && scanned.selectors.length === 0) {
    return { ok: false, reason: 'a log query needs a stream selector' }
  }
  if (lang === 'promql') {
    const bare = bareMetric(scanned.rest)
    if (bare) return { ok: false, reason: `\`${bare}\` has no {namespace="…"} selector` }
  }
  return { ok: true }
}

const SEL = '__adhar_sel__'

/** The labels that name a series' namespace, per backend. */
const NAMESPACE_ONLY: readonly string[] = ['namespace']
/**
 * Mimir also holds OTLP series, whose namespace is `k8s_namespace_name`. Safe
 * to accept because a Mimir query runs inside the caller's organisation's
 * tenant: a label an OTLP sender wrote can only point at its own
 * organisation's data (design 0030 D13).
 */
const MIMIR_NAMESPACE_LABELS: readonly string[] = ['namespace', 'k8s_namespace_name']

/** Pull out `{…}` selectors (outside strings) and blank strings, or null when unbalanced. */
function scanSelectors(q: string): { selectors: string[]; rest: string } | null {
  const selectors: string[] = []
  let rest = ''
  let i = 0
  const readString = (from: number): number => {
    const quote = q[from]
    let j = from + 1
    while (j < q.length) {
      if (quote !== '`' && q[j] === '\\') {
        j += 2
        continue
      }
      if (q[j] === quote) return j + 1
      j++
    }
    return -1
  }
  while (i < q.length) {
    const ch = q[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = readString(i)
      if (end < 0) return null
      rest += '""'
      i = end
      continue
    }
    if (ch === '}') return null
    if (ch === '{') {
      let j = i + 1
      while (j < q.length && q[j] !== '}') {
        if (q[j] === '{') return null
        if (q[j] === '"' || q[j] === "'" || q[j] === '`') {
          const end = readString(j)
          if (end < 0) return null
          j = end
          continue
        }
        j++
      }
      if (j >= q.length) return null
      selectors.push(q.slice(i + 1, j))
      rest += ` ${SEL} `
      i = j + 1
      continue
    }
    rest += ch
    i++
  }
  return { selectors, rest }
}

function unquote(raw: string): string | null {
  const quote = raw[0]
  const inner = raw.slice(1, -1)
  if (quote === '`') return inner
  try {
    return quote === '"'
      ? JSON.parse(raw) as string
      : JSON.parse(`"${inner.replace(/\\'/g, "'").replace(/"/g, '\\"')}"`) as string
  } catch {
    return null
  }
}

const MATCHER =
  /^\s*([A-Za-z_][A-Za-z0-9_.]*)\s*(=~|!~|!=|=)\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`)\s*$/

/** Why a selector body does not stay inside `allowed`, or null when it does. */
function selectorProblem(
  body: string,
  allowed: ReadonlySet<string>,
  scopeLabels: readonly string[],
): string | null {
  const parts: string[] = []
  let cur = ''
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1
      while (j < body.length && body[j] !== ch) j += ch !== '`' && body[j] === '\\' ? 2 : 1
      cur += body.slice(i, j + 1)
      i = j
      continue
    }
    if (ch === ',') {
      parts.push(cur)
      cur = ''
      continue
    }
    cur += ch
  }
  if (cur.trim()) parts.push(cur)
  let scoped = false
  for (const part of parts) {
    if (!part.trim()) continue
    const m = MATCHER.exec(part)
    if (!m) return 'a selector could not be read'
    const [, label, op, raw] = m
    if (!scopeLabels.includes(label)) continue
    const value = unquote(raw)
    if (value === null) return 'a selector could not be read'
    if (op === '=') {
      if (!allowed.has(value)) return `namespace "${value}" is not one you can see`
      scoped = true
    } else if (op === '=~') {
      if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\|[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(value)) {
        return 'a namespace regex must be a plain list (a|b|c)'
      }
      const names = value.split('|')
      const outside = names.find((n) => !allowed.has(n))
      if (outside) return `namespace "${outside}" is not one you can see`
      scoped = true
    }
    // `!=` / `!~` only narrow further; they never scope on their own.
  }
  return scoped ? null : 'every selector needs a namespace="…" matcher'
}

const PROMQL_KEYWORDS = new Set([
  'and',
  'or',
  'unless',
  'by',
  'without',
  'on',
  'ignoring',
  'group_left',
  'group_right',
  'offset',
  'bool',
  'start',
  'end',
  'inf',
  'nan',
  'Inf',
  'NaN',
  SEL,
])
const GROUPING = new Set(['by', 'without', 'on', 'ignoring', 'group_left', 'group_right'])

/** The first metric name used without a selector, or null. `rest` has strings and selectors blanked. */
function bareMetric(rest: string): string | null {
  // Range and subquery durations: `[5m]`, `[1h:30s]`.
  const text = rest.replace(/\[[^\]]*\]/g, ' ')
  const ident = /[A-Za-z_:][A-Za-z0-9_:]*/g
  let m: RegExpExecArray | null
  while ((m = ident.exec(text)) !== null) {
    const word = m[0]
    // A number's exponent or a duration's unit (`1e3`, `5m`) follows a digit.
    const before = text[m.index - 1]
    if (before && /[0-9.]/.test(before)) continue
    let k = m.index + word.length
    while (k < text.length && /\s/.test(text[k])) k++
    const next = text[k]
    if (GROUPING.has(word) && next === '(') {
      const close = text.indexOf(')', k)
      if (close < 0) return word
      ident.lastIndex = close + 1
      continue
    }
    if (PROMQL_KEYWORDS.has(word)) continue
    if (next === '(') continue // a function or aggregation
    // `metric {…}` — the selector follows the name.
    if (text.startsWith(SEL, k)) continue
    return word
  }
  return null
}

/** Every value of `key` in the query string and, for a form POST, the body. */
function values(req: ScopedRequest, key: string): string[] | null {
  const out = req.params.getAll(key)
  if (req.body && req.body.byteLength > 0) {
    const ct = (req.contentType ?? '').toLowerCase()
    if (!ct.startsWith('application/x-www-form-urlencoded')) return null
    out.push(...new URLSearchParams(new TextDecoder().decode(req.body)).getAll(key))
  }
  return out
}

function checkQueries(
  req: ScopedRequest,
  keys: string[],
  allowed: ReadonlySet<string>,
  lang: 'promql' | 'logql',
  required: boolean,
  scopeLabels: readonly string[] = NAMESPACE_ONLY,
): ScopeDecision | null {
  const all: string[] = []
  for (const key of keys) {
    const v = values(req, key)
    if (v === null) return deny(403, 'query_not_scoped', 'Send the query as a form or in the URL.')
    all.push(...v)
  }
  if (required && all.length === 0) {
    return deny(
      403,
      'query_not_scoped',
      'Name the namespaces you are asking about with a selector — {namespace="…"}.',
    )
  }
  for (const q of all) {
    const r = queryScoped(q, allowed, lang, scopeLabels)
    if (!r.ok) {
      return deny(
        403,
        'query_not_scoped',
        `Queries through the console must stay inside namespaces you can see: ${r.reason}.`,
      )
    }
  }
  return null
}

/* ───────────────────────── per tool ───────────────────────── */

async function prometheus(
  req: ScopedRequest,
  ctx: ScopeContext,
  path: string,
  scopeLabels: readonly string[] = NAMESPACE_ONLY,
): Promise<ScopeDecision> {
  const p = path.replace(/\/+$/, '')
  if (p === '/api/v1/status/buildinfo' || p === '/api/v1/metadata') {
    return READS.has(req.method) ? ALLOW : staffOnly('Prometheus', 'it changes the install.')
  }
  if (!READS.has(req.method) && req.method !== 'POST') {
    return staffOnly('Prometheus', 'only queries are open to organisations.')
  }
  if (['/api/v1/query', '/api/v1/query_range', '/api/v1/query_exemplars'].includes(p)) {
    return checkQueries(req, ['query'], await ctx.namespaces(), 'promql', true, scopeLabels) ?? ALLOW
  }
  if (p === '/api/v1/series') {
    return checkQueries(req, ['match[]'], await ctx.namespaces(), 'promql', true, scopeLabels) ?? ALLOW
  }
  if (p === '/api/v1/labels') {
    return checkQueries(req, ['match[]'], await ctx.namespaces(), 'promql', false, scopeLabels) ?? ALLOW
  }
  const lv = /^\/api\/v1\/label\/([^/]+)\/values$/.exec(p)
  if (lv) {
    if (decodeURIComponent(lv[1]) === '__name__') return ALLOW
    return checkQueries(req, ['match[]'], await ctx.namespaces(), 'promql', true, scopeLabels) ?? ALLOW
  }
  if (p === '/api/v1/alerts' && READS.has(req.method)) {
    const ns = await ctx.namespaces()
    return {
      allow: true,
      filter: (body) => {
        const b = body as { data?: { alerts?: Array<{ labels?: Record<string, string> }> } }
        const alerts = (b?.data?.alerts ?? []).filter((a) =>
          scopeLabels.some((l) => typeof a.labels?.[l] === 'string' && ns.has(a.labels[l]))
        )
        return { ...b, data: { ...(b?.data ?? {}), alerts } }
      },
    }
  }
  return staffOnly('Prometheus', 'rules, targets and status span every organisation.')
}

async function loki(req: ScopedRequest, ctx: ScopeContext, path: string): Promise<ScopeDecision> {
  const p = path.replace(/\/+$/, '')
  if (p === '/ready' || p === '/loki/api/v1/status/buildinfo') return ALLOW
  if (!READS.has(req.method) && req.method !== 'POST') {
    return staffOnly('Loki', 'only queries are open to organisations.')
  }
  const queried = [
    'query',
    'query_range',
    'tail',
    'index/stats',
    'index/volume',
    'index/volume_range',
    'patterns',
    'detected_fields',
    'detected_labels',
  ]
  if (queried.some((q) => p === `/loki/api/v1/${q}`)) {
    return checkQueries(req, ['query'], await ctx.namespaces(), 'logql', true) ?? ALLOW
  }
  if (p === '/loki/api/v1/labels') {
    return checkQueries(req, ['query'], await ctx.namespaces(), 'logql', false) ?? ALLOW
  }
  if (/^\/loki\/api\/v1\/label\/[^/]+\/values$/.test(p)) {
    return checkQueries(req, ['query'], await ctx.namespaces(), 'logql', true) ?? ALLOW
  }
  if (p === '/loki/api/v1/series') {
    return checkQueries(req, ['match[]'], await ctx.namespaces(), 'logql', true) ?? ALLOW
  }
  return staffOnly('Loki', "it serves every organisation's logs.")
}

async function argocd(req: ScopedRequest, ctx: ScopeContext, path: string): Promise<ScopeDecision> {
  const p = path.replace(/\/+$/, '')
  const read = READS.has(req.method)
  if (read && (p === '/api/version' || p === '/api/v1/settings' || p === '/api/v1/clusters')) {
    return ALLOW
  }
  const unavailable = deny(
    503,
    'scope_unavailable',
    "Your organisation's Argo CD projects could not be read; try again shortly.",
  )
  if (p === '/api/v1/applications' && read) {
    const allowed = await ctx.argoProjects()
    if (!allowed) return unavailable
    return {
      allow: true,
      filter: (body) => {
        const b = body as { items?: Array<{ spec?: { project?: string } }> | null }
        return {
          ...b,
          items: (b?.items ?? []).filter((a) =>
            typeof a.spec?.project === 'string' && allowed.has(a.spec.project)
          ),
        }
      },
    }
  }
  const app = /^\/api\/v1\/applications\/([^/]+)(\/.*)?$/.exec(p)
  if (app) {
    const name = decodeURIComponent(app[1])
    const sub = app[2] ?? ''
    const allowed = await ctx.argoProjects()
    if (!allowed) return unavailable
    const project = await ctx.argoAppProject(name, req.params.get('appNamespace') ?? undefined)
    if (project === undefined) {
      return deny(
        503,
        'scope_unavailable',
        'The application could not be checked; try again shortly.',
      )
    }
    if (project === null || !allowed.has(project)) return notFound()
    if (read) return ALLOW
    if (req.method === 'POST' && sub === '/sync') {
      try {
        const body = req.body && req.body.byteLength
          ? JSON.parse(new TextDecoder().decode(req.body)) as Record<string, unknown>
          : {}
        if (body && typeof body === 'object' && 'manifests' in body) {
          return staffOnly('Argo CD', 'syncing inline manifests bypasses the repository.')
        }
      } catch {
        return deny(400, 'invalid_json', 'The sync request is not JSON.')
      }
      return ALLOW
    }
    if (req.method === 'POST' && sub === '/rollback') return ALLOW
    if (req.method === 'DELETE' && sub === '/operation') return ALLOW
    return staffOnly(
      'Argo CD',
      'organisations change applications through Git and the control plane, not by editing them in Argo CD.',
    )
  }
  if (p === '/api/v1/projects' && read) {
    const allowed = await ctx.argoProjects()
    if (!allowed) return unavailable
    return {
      allow: true,
      filter: (body) => {
        const b = body as { items?: Array<{ metadata?: { name?: string } }> | null }
        return {
          ...b,
          items: (b?.items ?? []).filter((x) =>
            typeof x.metadata?.name === 'string' && allowed.has(x.metadata.name)
          ),
        }
      },
    }
  }
  const proj = /^\/api\/v1\/projects\/([^/]+)(\/.*)?$/.exec(p)
  if (proj && read) {
    const allowed = await ctx.argoProjects()
    if (!allowed) return unavailable
    return allowed.has(decodeURIComponent(proj[1])) ? ALLOW : notFound()
  }
  return staffOnly(
    'Argo CD',
    'the console reaches it as the administrator, and this part of it spans every organisation.',
  )
}

async function harbor(req: ScopedRequest, ctx: ScopeContext, path: string): Promise<ScopeDecision> {
  const p = path.replace(/\/+$/, '')
  if (!READS.has(req.method)) {
    return staffOnly(
      'Harbor',
      'the console reaches it as the administrator; push and delete images with your own Harbor account.',
    )
  }
  if (p === '/api/v2.0/health' || p === '/api/v2.0/systeminfo' || p === '/api/v2.0/ping') {
    return ALLOW
  }
  const mine = ctx.harborProjects
  if (p === '/api/v2.0/projects') {
    return {
      allow: true,
      filter: (
        body,
      ) => (Array.isArray(body)
        ? body.filter((x: { name?: string }) => typeof x?.name === 'string' && mine.has(x.name))
        : []),
    }
  }
  if (p === '/api/v2.0/repositories') {
    return {
      allow: true,
      filter: (
        body,
      ) => (Array.isArray(body)
        ? body.filter((x: { name?: string }) =>
          typeof x?.name === 'string' && [...mine].some((m) => x.name!.startsWith(`${m}/`))
        )
        : []),
    }
  }
  const proj = /^\/api\/v2\.0\/projects\/([^/]+)(\/.*)?$/.exec(p)
  if (proj) {
    const ref = decodeURIComponent(proj[1])
    let name: string | null = ref
    if (/^\d+$/.test(ref)) {
      // A numeric reference is an id — unless the client says it is a name.
      if ((req.headers?.get('x-is-resource-name') ?? '').toLowerCase() === 'true') {
        return notFound()
      }
      name = await ctx.harborProjectName(ref)
    }
    return name !== null && mine.has(name) ? ALLOW : notFound()
  }
  return staffOnly('Harbor', "this part of it spans every organisation's projects.")
}

/**
 * An organisation's repositories are named `<slug>.…`, and a slug holds no dot;
 * a name without one is shared. `nuget.org-proxy` is Nexus's own default.
 */
function nexusVisible(name: unknown, org: string | null): boolean {
  if (typeof name !== 'string') return false
  return !name.includes('.') || name === 'nuget.org-proxy' || (org !== null && name.startsWith(`${org}.`))
}

function nexus(req: ScopedRequest, ctx: ScopeContext, path: string): ScopeDecision {
  if (!READS.has(req.method)) {
    return staffOnly(
      'Nexus',
      'the console reaches it as the administrator; publish with your own credentials.',
    )
  }
  if (/^\/service\/rest\/v1\/status(\/|$)/.test(path)) return ALLOW
  // `search/assets` lists; anything deeper (`search/assets/download`) streams a file.
  const route = path.match(/^\/service\/rest\/v1\/(repositories|components|assets|search)(?:\/([^/]+))?\/?$/)
  if (!route || (route[1] === 'search' && route[2] && route[2] !== 'assets')) {
    return staffOnly('Nexus', 'only package browsing is open to organisations.')
  }
  const mine = (name: unknown) => nexusVisible(name, ctx.org)
  if (req.params.getAll('repository').some((n) => n && !mine(n))) return notFound()
  if (route[1] === 'repositories' && route[2] && !mine(decodeURIComponent(route[2]))) return notFound()
  // The answer is narrowed too: a search that names no repository covers them all,
  // and a component's id does not say whose it is.
  return {
    allow: true,
    filter: (body) => {
      if (Array.isArray(body)) return body.filter((r) => mine(r?.name))
      const b = (body ?? {}) as { items?: unknown; repository?: unknown; name?: unknown }
      if (Array.isArray(b.items)) return { ...b, items: b.items.filter((c) => mine(c?.repository)) }
      return mine(route[1] === 'repositories' ? b.name : b.repository) ? body : {}
    },
  }
}

function grafana(req: ScopedRequest, path: string): ScopeDecision {
  if (
    READS.has(req.method) &&
    (path === '/api/search' || path === '/api/health' ||
      /^\/api\/dashboards\/uid\/[^/]+$/.test(path))
  ) return ALLOW
  return staffOnly(
    'Grafana',
    'the console reaches it as the administrator, and its data sources answer for every organisation.',
  )
}

async function opencost(
  req: ScopedRequest,
  ctx: ScopeContext,
  path: string,
): Promise<ScopeDecision> {
  if (
    !READS.has(req.method) ||
    !['/allocation', '/allocation/compute'].includes(path.replace(/\/+$/, ''))
  ) {
    return staffOnly('OpenCost', 'only cost by namespace is open to organisations.')
  }
  if (req.params.get('aggregate') !== 'namespace') {
    return deny(
      403,
      'requires_platform_staff',
      'Only platform staff can break costs down by anything but namespace.',
    )
  }
  const ns = await ctx.namespaces()
  return {
    allow: true,
    filter: (body) => {
      const b = body as { data?: unknown }
      const sets = Array.isArray(b?.data) ? b.data : []
      return {
        ...b,
        data: sets.map((set) =>
          set && typeof set === 'object'
            ? Object.fromEntries(
              Object.entries(set as Record<string, unknown>).filter(([k]) => ns.has(k)),
            )
            : {}
        ),
      }
    },
  }
}

function plane(path: string, ctx: ScopeContext): ScopeDecision {
  const p = path.toLowerCase()
  if (p === '/api/v1/users/me' || p === '/api/v1/users/me/') return ALLOW
  const ws = /^\/api\/v1\/workspaces\/([^/]+)(\/|$)/.exec(p)
  if (ws && ctx.planeWorkspaces.has(decodeURIComponent(ws[1]))) return ALLOW
  return ws ? notFound() : staffOnly('Plane', "only your organisation's workspace is open to it.")
}

function strapi(req: ScopedRequest, path: string): ScopeDecision {
  if (!READS.has(req.method)) {
    return staffOnly(
      'Strapi',
      'the console reaches it with a full-access token; edit content in Strapi itself.',
    )
  }
  const p = path.toLowerCase()
  if (/^\/api\/(users|users-permissions|admin)(\/|$)/.test(p) || !p.startsWith('/api/')) {
    return staffOnly('Strapi', 'its accounts and admin API are not content.')
  }
  return ALLOW
}

async function coder(req: ScopedRequest, ctx: ScopeContext, path: string): Promise<ScopeDecision> {
  const p = path.replace(/\/+$/, '')
  const read = READS.has(req.method)
  if (
    read &&
    (p === '/api/v2/buildinfo' || p === '/api/v2/templates' || p === '/api/v2/organizations' ||
      /^\/api\/v2\/templateversions\/[^/]+\/rich-parameters$/.test(p))
  ) {
    return ALLOW
  }
  const why = 'only your own workspaces are open to you.'
  const me = await ctx.coderOwner()
  if (!me) {
    return deny(
      403,
      'coder_account_missing',
      'Your Coder account could not be resolved; open Develop → Workspaces once to create it.',
    )
  }
  if (p === '/api/v2/workspaces' && read) {
    return {
      allow: true,
      filter: (body) => {
        const b = body as { workspaces?: Array<{ owner_name?: string }> | null }
        const workspaces = (b?.workspaces ?? []).filter((w) => w.owner_name === me)
        return { ...b, workspaces, count: workspaces.length }
      },
    }
  }
  const member = /^\/api\/v2\/organizations\/[^/]+\/members\/([^/]+)\/workspaces$/.exec(p)
  if (member) return decodeURIComponent(member[1]) === me ? ALLOW : staffOnly('Coder', why)
  const ws = /^\/api\/v2\/workspaces\/([^/]+)(\/.*)?$/.exec(p)
  if (ws) {
    return (await ctx.coderOwnerOf('workspace', decodeURIComponent(ws[1]))) === me
      ? ALLOW
      : notFound()
  }
  const build = /^\/api\/v2\/workspacebuilds\/([^/]+)(\/.*)?$/.exec(p)
  if (build) {
    return (await ctx.coderOwnerOf('build', decodeURIComponent(build[1]))) === me
      ? ALLOW
      : notFound()
  }
  return staffOnly('Coder', `the console reaches it as the owner; ${why}`)
}

/**
 * The decision for one proxied request from someone who is not platform staff.
 * `path` is the decoded-safe upstream path the proxy is about to call.
 */
export async function scopeToolRequest(
  tool: string,
  req: ScopedRequest,
  ctx: ScopeContext,
): Promise<ScopeDecision> {
  const method = req.method.toUpperCase()
  const r = { ...req, method }
  // Collapse duplicate slashes: upstream routers do, and a check must see what they see.
  const path = req.path.replace(/\/{2,}/g, '/')
  switch (tool) {
    case 'argocd':
      return await argocd(r, ctx, path)
    case 'harbor':
      return await harbor(r, ctx, path)
    case 'nexus':
      return nexus(r, ctx, path)
    case 'grafana':
    case 'lgtm':
      return grafana(r, path)
    case 'prometheus':
      return await prometheus(r, ctx, path)
    case 'mimir':
      return path.startsWith('/prometheus/')
        ? await prometheus(r, ctx, path.slice('/prometheus'.length), MIMIR_NAMESPACE_LABELS)
        : staffOnly('Mimir', 'only its Prometheus query API is open to organisations.')
    case 'loki':
      return await loki(r, ctx, path)
    case 'opencost':
      return await opencost(r, ctx, path)
    case 'plane':
      return plane(path, ctx)
    case 'strapi':
      return strapi(r, path)
    case 'coder':
      return await coder(r, ctx, path)
    case 'tempo':
      return staffOnly('Tempo', "traces cannot yet be narrowed to your team's namespaces.")
    default:
      return staffOnly(
        tool,
        'the console reaches it with an install-wide credential, and it has no per-organisation view.',
      )
  }
}

/* ───────────────────────── observability tenants ───────────────────────── */

/** The platform organisation's tenant in Mimir and Loki (adhar design 0030 D1). */
export const OBSERVABILITY_PLATFORM_TENANT = 'adhar'

/** A tenant id is an organisation slug: a DNS label, never containing `|`. */
const TENANT_SLUG = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/

/**
 * The `X-Scope-OrgID` a proxied Mimir or Loki request runs as, or null when
 * the caller has no organisation to read as (refuse the request).
 *
 * Mimir and Loki keep one tenant per ORGANISATION, named by its slug, and the
 * backend answers for that tenant only — so this, not the query, is what keeps
 * one organisation out of another's telemetry. A member reads their own
 * organisation's tenant. Platform staff read every tenant through federation:
 * the platform's, the `legacy` one (`anonymous` / `fake`: every organisation's
 * history from before the split, design 0030 D6) and each organisation's.
 * `organisations` comes from the namespaces' labels; anything that is not a
 * slug is left out, because it is about to become a header.
 */
export function observabilityTenant(
  caller: { staff: boolean; org: string | null },
  organisations: Iterable<string>,
  legacy: string,
): string | null {
  if (!caller.staff) {
    return caller.org && TENANT_SLUG.test(caller.org) ? caller.org : null
  }
  const head = [OBSERVABILITY_PLATFORM_TENANT, ...(TENANT_SLUG.test(legacy) ? [legacy] : [])]
  const rest = [...new Set(organisations)].filter((o) => TENANT_SLUG.test(o) && !head.includes(o)).sort()
  return [...head, ...rest].join('|')
}
