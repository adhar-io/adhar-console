import { env } from '@adhar/utils'
import { getRequestUser, unauthorized } from './request-user.ts'
import { getTool } from './tool-registry.ts'
import { toolPublicUrl } from './domain.ts'
import { giteaConn, giteaFetcher } from './gitea-auth.ts'
import { parseYaml } from './yaml-lite.ts'
import type { YamlValue } from './yaml-lite.ts'

/**
 * Software-template discovery — the real source behind Catalog → Create New.
 *
 * `GET /api/templates` lists the platform's **Backstage Software Templates**
 * hosted in Gitea, so platform teams curate the golden paths in git rather than
 * in the console bundle. The model is Backstage's, NOT Gitea "template repos":
 *
 *   - `adhar/adhar-templates/catalog-info.yaml` is a Backstage `kind: Location`
 *     whose `spec.targets` point at `./templates/<name>/template.yaml`.
 *   - Each `template.yaml` is a `kind: Template` with `metadata` (name/title/
 *     description/tags), `spec.parameters` (the wizard's parameter schema) and
 *     `spec.steps` (a `fetch:template` that renders a `skeleton/` tree).
 *
 * Discovery fetches the Location, reads its targets, then fetches + parses each
 * `template.yaml`. The org/repo are configurable via `GITEA_TEMPLATES_ORG` /
 * `GITEA_ORG` (default org `adhar`) and `GITEA_TEMPLATES_REPO` (default
 * `adhar-templates`); the real defaults work out of the box.
 *
 * Each template maps to a Create-New card. The Backstage `spec.parameters` are
 * translated into the wizard's `steps`/`fields` model so the Create wizard
 * renders the real form, and the parameter schema is carried through verbatim
 * on `parameters` for callers that want it. The card's `scaffold` block records
 * where the skeleton lives so `/api/scaffold` can render + commit it.
 *
 * When Gitea isn't configured the endpoint returns `configured: false` with an
 * empty list; when it's configured but unreachable it returns
 * `error: 'gitea_unreachable'`. The client then falls back to seed templates.
 */

const TONES = ['brand', 'emerald', 'sky', 'amber', 'violet', 'rose', 'slate'] as const

function withCookie(res: Response, cookie?: string): Response {
  if (cookie) res.headers.append('set-cookie', cookie)
  return res
}

function humanize(name: string): string {
  return name
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim()
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'step'
}

function glyphOf(name: string): string {
  const letters = name.replace(/[^a-zA-Z]/g, '')
  return (letters.slice(0, 2) || 'GT').toUpperCase()
}

function toneOf(key: string): (typeof TONES)[number] {
  let h = 0
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0
  return TONES[h % TONES.length]
}

/**
 * A template that scaffolds a serverless Function: tagged `function`, or named
 * `function-*` (the curated collection's `function-nodejs-service` and kin).
 * Checked before everything else in `inferFamily`, because every one of those
 * names also says "service" and would otherwise land among the backends.
 */
export function isFunctionTemplate(name: string, tags: readonly string[]): boolean {
  return /^function(-|$)/.test(name.trim().toLowerCase()) || tags.some((t) => t.trim().toLowerCase() === 'function')
}

/** The label a template declares what it deploys with. The CLI reads it too (`cmd/apps/deploy.go`). */
const WORKLOAD_LABEL = 'adhar.io/workload'

/**
 * A template that scaffolds a Spring Batch job: labelled `adhar.io/workload:
 * batch`, named `springboot-batch-*`, or tagged `batch`. Checked before the name
 * regexes in `inferFamily`, because a batch template is routinely tagged `etl`,
 * which would land it among Data & ML, and named `*-service` or `*-worker`,
 * which would land it among the backends (design 0025 §7.5).
 */
export function isBatchTemplate(name: string, tags: readonly string[], labels: Readonly<Record<string, unknown>> = {}): boolean {
  return labels[WORKLOAD_LABEL] === 'batch' ||
    /^springboot-batch(-|$)/.test(name.trim().toLowerCase()) ||
    tags.some((t) => t.trim().toLowerCase() === 'batch')
}

/**
 * A template that scaffolds a Temporal worker (design 0029 §10.3): labelled
 * `adhar.io/workload: durable-worker`, or named `*temporal-worker*` (the
 * wizard's fallback, when only the template id is known). Its app deploys like
 * a service, so its family stays `service`; what differs is the Application it
 * registers (`scaffoldWorkload`).
 */
export function isDurableWorkerTemplate(name: string, labels: Readonly<Record<string, unknown>> = {}): boolean {
  return labels[WORKLOAD_LABEL] === 'durable-worker' || /(^|-)temporal-worker(-|$)/.test(name.trim().toLowerCase())
}

/**
 * Infer a template family from its name + tags (all are `spec.type: service`).
 * What a template DECLARES comes first: its `adhar.io/workload` label beats
 * anything its name happens to say.
 */
export function inferFamily(name: string, tags: string[], labels: Readonly<Record<string, unknown>> = {}): string {
  if (labels[WORKLOAD_LABEL] === 'function') return 'function'
  if (isBatchTemplate(name, tags, labels)) return 'batch'
  if (isFunctionTemplate(name, tags)) return 'function'
  const hay = `${name} ${tags.join(' ')}`.toLowerCase()
  // Backend services FIRST — otherwise "*-web-service" gets mis-caught by the
  // frontend "web" match and lands under Frontends & websites (it shouldn't).
  if (/\b(service|microservice|backend|worker|daemon)\b/.test(hay)) return 'service'
  // Real frontend signals only (no bare "web", which appears in "web-service").
  if (/\b(frontend|spa|webapp|website|site|ui|react|vue|angular|svelte|next|nuxt|tanstack|fullstack)\b/.test(hay)) {
    return 'website'
  }
  if (/\b(lib|library|sdk|package)\b/.test(hay)) return 'library'
  if (/\b(api|openapi|graphql|grpc|proto|contract)\b/.test(hay)) return 'api'
  if (/\b(mobile|ios|android|expo|flutter)\b/.test(hay)) return 'mobile'
  if (/\b(data|ml|pipeline|etl|spark|notebook|model)\b/.test(hay)) return 'data'
  if (/\b(infra|terraform|helm|chart|iac|module)\b/.test(hay)) return 'infra'
  if (/\b(docs|documentation)\b/.test(hay)) return 'docs'
  return 'service'
}

/** Infer the display language from name + tags. */
function inferLanguage(name: string, tags: string[]): string {
  const hay = `${name} ${tags.join(' ')}`.toLowerCase()
  if (/\b(nodejs|node|express|javascript)\b/.test(hay)) return 'javascript'
  if (/\b(react|angular|vue|tanstack|typescript|spa)\b/.test(hay)) return 'typescript'
  if (/\bgo\b|golang/.test(hay)) return 'go'
  if (/\b(springboot|spring|quarkus|java|hexagon)\b/.test(hay)) return 'java'
  if (/\bkotlin\b/.test(hay)) return 'kotlin'
  if (/\bpython\b/.test(hay)) return 'python'
  if (/\brust\b/.test(hay)) return 'rust'
  if (/\b(helm|chart)\b/.test(hay)) return 'helm'
  if (/\b(terraform|hcl|iac)\b/.test(hay)) return 'hcl'
  return 'mixed'
}

/** Progress-log actions mirroring the real scaffolder steps (display only). */
function defaultActions() {
  return [
    { title: 'Create repository', duration: 0.8 },
    { title: 'Render template skeleton', duration: 0.9 },
    { title: 'Commit rendered files', duration: 0.7 },
    { title: 'Register catalog-info.yaml', duration: 0.3 },
    { title: 'Create kpack build (buildpacks → Harbor)', duration: 0.6 },
    { title: 'Create Argo CD Application (GitOps)', duration: 0.6 },
  ]
}

/** What a function template's scaffold actually does (display only, like `defaultActions`). */
function functionActions() {
  return [
    { title: 'Create repository', duration: 0.8 },
    { title: 'Render template skeleton', duration: 0.9 },
    { title: 'Commit rendered files', duration: 0.7 },
    { title: 'Register catalog-info.yaml', duration: 0.3 },
    { title: 'Build the image on push (app-ci: buildpacks → Harbor)', duration: 0.6 },
    { title: 'Register the Application (type function): a Function per environment, scale-to-zero', duration: 0.6 },
  ]
}

function batchActions() {
  return [
    { title: 'Create repository', duration: 0.8 },
    { title: 'Render template skeleton', duration: 0.9 },
    { title: 'Commit rendered files', duration: 0.7 },
    { title: 'Register catalog-info.yaml', duration: 0.3 },
    { title: 'Build the image on push (app-ci: buildpacks → Harbor)', duration: 0.6 },
    { title: 'Register the Application (type batch): a BatchJob per environment, run on its schedule or on demand', duration: 0.6 },
  ]
}

const asObj = (v: YamlValue | undefined): Record<string, YamlValue> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, YamlValue>) : {}

/**
 * The family of a parsed `template.yaml` (`metadata.name` + `metadata.tags`),
 * or undefined when the document names no template. The scaffolder reads the
 * template itself rather than trusting the wizard's copy of it.
 */
export function templateFamilyOf(doc: unknown): string | undefined {
  const metadata = asObj(asObj(doc as YamlValue).metadata)
  const name = typeof metadata.name === 'string' ? metadata.name : undefined
  if (!name) return undefined
  const tags = Array.isArray(metadata.tags) ? metadata.tags.map(String) : []
  return inferFamily(name, tags, asObj(metadata.labels))
}

/** Translate one Backstage parameter property into a wizard field. */
function buildField(key: string, spec: Record<string, YamlValue>, required: boolean): Record<string, unknown> | null {
  const uiField = spec['ui:field']
  // The console creates the repo itself from `name`; a RepoUrlPicker has no
  // place in the wizard (the scaffolder derives owner/repo from the org + name).
  if (uiField === 'RepoUrlPicker') return null

  const label = typeof spec.title === 'string' ? spec.title : humanize(key)
  const help = typeof spec.description === 'string' ? spec.description : undefined
  const base: Record<string, unknown> = { key, label }
  if (help) base.help = help
  if (required) base.required = true

  if (uiField === 'OwnerPicker') return { kind: 'owner', ...base }

  if (Array.isArray(spec.enum)) {
    const names = Array.isArray(spec.enumNames) ? spec.enumNames : []
    return {
      kind: 'select',
      ...base,
      options: spec.enum.map((v, i) => ({ value: String(v), label: String(names[i] ?? v) })),
      ...(spec.default != null ? { default: String(spec.default) } : {}),
    }
  }

  const type = spec.type
  if (type === 'boolean') return { kind: 'boolean', ...base, default: Boolean(spec.default) }

  if (type === 'integer' || type === 'number') {
    return {
      kind: 'string',
      ...base,
      ...(spec.default != null ? { default: String(spec.default) } : {}),
      pattern: {
        regex: type === 'integer' ? '^-?\\d+$' : '^-?\\d*\\.?\\d+$',
        message: 'Enter a number.',
      },
    }
  }

  if (type === 'array') {
    const items = asObj(spec.items)
    if (Array.isArray(items.enum)) {
      return {
        kind: 'multiselect',
        ...base,
        options: items.enum.map((v) => ({ value: String(v), label: String(v) })),
        ...(Array.isArray(spec.default) ? { default: spec.default.map(String) } : {}),
      }
    }
  }

  // Default: a string field, carrying JSON-schema pattern + maxLength hints.
  const field: Record<string, unknown> = { kind: 'string', ...base }
  if (spec.default != null) field.default = String(spec.default)
  if (typeof spec.pattern === 'string') {
    field.pattern = { regex: spec.pattern, message: 'Value does not match the required format.' }
  }
  if (typeof spec.maxLength === 'number') {
    field.help = `${help ? `${help} ` : ''}Max ${spec.maxLength} characters.`
  }
  return field
}

/** Turn Backstage `spec.parameters` (a page, or an array of pages) into wizard steps. */
function buildSteps(parameters: YamlValue | undefined): Array<Record<string, unknown>> {
  const pages: YamlValue[] = Array.isArray(parameters)
    ? parameters
    : parameters && typeof parameters === 'object'
    ? [parameters]
    : []

  const steps: Array<Record<string, unknown>> = []
  pages.forEach((pageRaw, i) => {
    const page = asObj(pageRaw)
    const props = asObj(page.properties)
    const required = Array.isArray(page.required) ? page.required.map(String) : []
    const fields: Array<Record<string, unknown>> = []
    for (const [key, spec] of Object.entries(props)) {
      const f = buildField(key, asObj(spec), required.includes(key))
      if (f) fields.push(f)
    }
    if (!fields.length) return
    const title = typeof page.title === 'string' ? page.title : `Step ${i + 1}`
    steps.push({
      key: slug(title),
      title,
      description: typeof page.description === 'string' ? page.description : '',
      fields,
    })
  })
  return steps
}

/** Build one CatalogTemplate-shaped object from a parsed `template.yaml`. */
function buildTemplate(
  doc: YamlValue,
  templateDir: string,
  org: string,
  templatesRepo: string,
  browseBase: string,
): Record<string, unknown> | null {
  const root = asObj(doc)
  const metadata = asObj(root.metadata)
  const spec = asObj(root.spec)
  const name = typeof metadata.name === 'string' ? metadata.name : undefined
  if (!name) return null

  const tags = Array.isArray(metadata.tags) ? metadata.tags.map(String) : []
  const family = inferFamily(name, tags, asObj(metadata.labels))
  const language = inferLanguage(name, tags)
  const specType = typeof spec.type === 'string' ? spec.type : 'service'
  const steps = buildSteps(spec.parameters)

  return {
    id: name,
    title: typeof metadata.title === 'string' ? metadata.title : humanize(name),
    description: typeof metadata.description === 'string' ? metadata.description : '',
    produces: {
      kind: family === 'api' ? 'API' : family === 'infra' ? 'Resource' : 'Component',
      type: specType,
    },
    family,
    language,
    tags: tags.length ? tags : ['gitea'],
    owner: typeof spec.owner === 'string' ? spec.owner : org,
    glyph: glyphOf(name),
    tone: toneOf(name),
    estimateMinutes: 2,
    popular: tags.includes('recommended'),
    isNew: true,
    source: 'gitea',
    repoUrl: `${browseBase}/${org}/${templatesRepo}/src/branch/main/${templateDir}`,
    // Carry the Backstage parameter schema through verbatim (additive), and the
    // wizard-native translation the Create form actually renders.
    parameters: spec.parameters ?? [],
    steps,
    actions: family === 'function' ? functionActions() : family === 'batch' ? batchActions() : defaultActions(),
    scaffold: {
      // Backstage templates own their catalog descriptor + deploy/ + GitOps, so
      // GitOps is ON: generate repo → render skeleton → kpack build → Argo CD.
      gitops: true,
      manifestPath: 'deploy',
      catalogInfoPath: 'catalog-info.yaml',
      // Where the scaffolder finds the skeleton to render + commit.
      templatesRepo: `${org}/${templatesRepo}`,
      templatePath: templateDir,
    },
  }
}

/** Read `spec.targets` from a parsed catalog-info Location. */
function extractTargets(doc: YamlValue): string[] {
  const spec = asObj(asObj(doc).spec)
  const targets = spec.targets
  if (!Array.isArray(targets)) return []
  return targets
    .map(String)
    .map((t) => t.replace(/^\.\//, ''))
    .filter((t) => t.endsWith('template.yaml'))
}

/**
 * Where Backstage templates live in Gitea — the single source of truth, used
 * by discovery here and by the scaffolder when it renders a skeleton.
 *
 * `adhar/adhar-templates` is the platform's curated template collection: it is
 * mirrored from github.com/adhar-io/adhar-templates by the `adhar-libraries`
 * package, and its templates sit in `templates/<id>/template.yaml` alongside
 * the `skeleton/` tree each one renders.
 *
 * This deliberately does NOT read the copies nested in the `packages` repo
 * (`application/adhar-templates/...`). That tree is the stack package that
 * SHIPS the mirror job; treating it as the catalogue meant the console listed a
 * stale in-repo snapshot while the real, maintained collection — nine
 * templates — never appeared. One collection, one location, and it is the
 * upstream one.
 */
export function templatesLocation(): { org: string; repo: string; path: string } {
  return {
    org: env('GITEA_TEMPLATES_ORG') || env('GITEA_ORG') || 'adhar',
    repo: env('GITEA_TEMPLATES_REPO') || 'adhar-templates',
    path: env('GITEA_TEMPLATES_PATH') ?? 'templates',
  }
}

type Api = (path: string, init?: RequestInit) => Promise<Response>

/**
 * Discovery by EXISTENCE: every directory under the templates path that
 * contains a `template.yaml` is a template.
 *
 * This is the primary path, not a fallback, and that is the whole fix. The
 * old primary was `catalog-info.yaml`'s `spec.targets` — a hand-maintained
 * list that has to be edited whenever anyone adds a template directory, and
 * which had silently gone stale: the packages repo carried seven template
 * directories and the list named three, so `data-pipeline`, `frontend`,
 * `microservice` and `ml` were complete, valid templates that simply never
 * appeared in the console. Nothing failed; they were just never asked for.
 *
 * `catalog-info.yaml` is still read and unioned in, because it can legitimately
 * point outside this directory, but it is no longer the only way to be seen.
 */
async function listTargetsFromContents(
  api: Api,
  org: string,
  repo: string,
  basePath: string,
): Promise<string[]> {
  const path = basePath ? `/${basePath.replace(/^\/+|\/+$/g, '')}` : ''
  const r = await api(`/repos/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/contents${path}`)
  if (!r.ok) return []
  const entries = (await r.json().catch(() => [])) as Array<{ type?: string; name?: string; path?: string }>
  if (!Array.isArray(entries)) return []
  return entries
    .filter((e) => e?.type === 'dir' && e.name)
    // `organization/` holds Backstage User/Group entities, not a template, and
    // it has no template.yaml — the per-target fetch below drops it anyway,
    // but naming it here keeps the intent obvious.
    .map((e) => joinPath(basePath, `${e.name}/template.yaml`))
}

/** Join without producing `//` or a leading slash. */
function joinPath(base: string, rest: string): string {
  const b = base.replace(/^\/+|\/+$/g, '')
  return b ? `${b}/${rest}` : rest
}

/** How long a successful discovery is served from memory. */
const DISCOVERY_TTL_MS = 60_000
/** Concurrent `template.yaml` reads against Gitea. */
const READ_CONCURRENCY = 6

type Discovery =
  | { ok: true; templates: Array<Record<string, unknown>> }
  | { ok: false; detail: string }

/**
 * Successful discoveries, per templates location, for {@link DISCOVERY_TTL_MS}.
 * The collection changes when someone pushes to the templates repo — rare —
 * while the Create New page asks on every visit; each discovery is 2 + N
 * Gitea reads, every one basic-auth hashed by Gitea. `?refresh=1` (the page's
 * Retry) bypasses and replaces the entry. Failures are never cached.
 */
const discoveryCache = new Map<string, { at: number; templates: Array<Record<string, unknown>> }>()
/** One discovery per location at a time — concurrent page loads share it. */
const discoveryInFlight = new Map<string, Promise<Discovery>>()

/** Drop cached discoveries (tests, or after the templates repo changes). */
export function invalidateTemplateDiscovery(): void {
  discoveryCache.clear()
}

async function discover(
  api: Api,
  org: string,
  templatesRepo: string,
  templatesPath: string,
  browseBase: string,
): Promise<Discovery> {
  let targets: string[] = []
  try {
    // Directory enumeration and the curated list are independent — read both
    // at once. The curated list is unioned in so it can still point outside
    // the templates directory.
    const [listed, ci] = await Promise.all([
      listTargetsFromContents(api, org, templatesRepo, templatesPath),
      api(
        `/repos/${encodeURIComponent(org)}/${encodeURIComponent(templatesRepo)}/raw/${joinPath(templatesPath, 'catalog-info.yaml')}`,
      ),
    ])
    targets = listed
    if (ci.ok) {
      const fromCi = extractTargets(parseYaml(await ci.text())).map((t) => joinPath(templatesPath, t))
      targets = [...new Set([...targets, ...fromCi])]
    } else {
      await ci.body?.cancel()
    }
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) }
  }

  // Every template.yaml at once (bounded), keeping discovery order. These
  // used to be read one after another — N round trips in series.
  const built: Array<Record<string, unknown> | null> = new Array(targets.length).fill(null)
  let next = 0
  const worker = async () => {
    while (next < targets.length) {
      const i = next++
      const target = targets[i]
      const dir = target.replace(/\/template\.yaml$/, '')
      try {
        const r = await api(
          `/repos/${encodeURIComponent(org)}/${encodeURIComponent(templatesRepo)}/raw/${target}`,
        )
        if (!r.ok) {
          await r.body?.cancel()
          continue
        }
        built[i] = buildTemplate(parseYaml(await r.text()), dir, org, templatesRepo, browseBase)
      } catch {
        /* skip a single malformed template — the rest still list */
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, targets.length) }, worker))
  return { ok: true, templates: built.filter((t): t is Record<string, unknown> => t !== null) }
}

export async function handleListTemplates(req: Request): Promise<Response> {
  const auth = await getRequestUser(req)
  if (!auth) return unauthorized()

  const conn = giteaConn()
  if (!conn) {
    return withCookie(
      Response.json({ configured: false, source: 'gitea', templates: [] }),
      auth.refreshedCookie,
    )
  }

  const { org, repo: templatesRepo, path: templatesPath } = templatesLocation()
  const browseBase = getTool('gitea')?.baseUrl ?? ''
  const key = `${conn.base}\0${org}/${templatesRepo}/${templatesPath}`
  const refresh = new URL(req.url).searchParams.has('refresh')

  const cached = discoveryCache.get(key)
  let result: Discovery
  if (!refresh && cached && Date.now() - cached.at < DISCOVERY_TTL_MS) {
    result = { ok: true, templates: cached.templates }
  } else {
    let flight = discoveryInFlight.get(key)
    if (!flight) {
      flight = discover(giteaFetcher(conn), org, templatesRepo, templatesPath, browseBase)
        .then((d) => {
          if (d.ok) discoveryCache.set(key, { at: Date.now(), templates: d.templates })
          return d
        })
        .finally(() => discoveryInFlight.delete(key))
      discoveryInFlight.set(key, flight)
    }
    result = await flight
  }

  if (!result.ok) {
    return withCookie(
      Response.json(
        {
          configured: true,
          source: 'gitea',
          org,
          repo: templatesRepo,
          templates: [],
          error: 'gitea_unreachable',
          detail: result.detail,
        },
        { status: 502 },
      ),
      auth.refreshedCookie,
    )
  }

  return withCookie(
    Response.json({ configured: true, source: 'gitea', org, repo: templatesRepo, templates: result.templates }),
    auth.refreshedCookie,
  )
}

/* ─────────── import one template.yaml by its URL ─────────── */

/** A `template.yaml` larger than this is not a template. */
const IMPORT_MAX_BYTES = 256 * 1024

export type GiteaFileRef = { owner: string; repo: string; ref?: string; path: string }

const SEGMENT = /^[A-Za-z0-9._-]+$/
const safeSegment = (s: string) => SEGMENT.test(s) && s !== '.' && s !== '..'

/**
 * Read a Gitea browser link to a file as owner / repo / ref / path.
 *
 * Accepted shapes, all under the platform's own Gitea:
 *   /{owner}/{repo}/src/branch/{ref}/{path}     (also `tag`, `commit`)
 *   /{owner}/{repo}/raw/branch/{ref}/{path}
 *   /{owner}/{repo}/blob/{ref}/{path}           (the GitHub spelling people paste)
 *   /{owner}/{repo}                             (the default branch's template.yaml)
 * A link to a directory means the `template.yaml` inside it. Anything on
 * another host is refused: the console reads only the Gitea it is wired to,
 * so this can never be pointed at an arbitrary address.
 */
export function parseGiteaFileUrl(raw: string, giteaBases: readonly string[]): GiteaFileRef | { error: 'invalid_url' | 'unsupported_host' | 'invalid_path' } {
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return { error: 'invalid_url' }
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { error: 'invalid_url' }
  const base = giteaBases
    .map((b) => {
      try {
        return new URL(b)
      } catch {
        return null
      }
    })
    .find((b) => b && b.host.toLowerCase() === u.host.toLowerCase())
  if (!base) return { error: 'unsupported_host' }
  // Gitea may be served under a sub-path; the link has to sit below it.
  const prefix = base.pathname.replace(/\/+$/, '')
  if (prefix && !(u.pathname === prefix || u.pathname.startsWith(`${prefix}/`))) return { error: 'invalid_path' }
  let segs: string[]
  try {
    segs = u.pathname.slice(prefix.length).split('/').filter(Boolean).map(decodeURIComponent)
  } catch {
    return { error: 'invalid_path' }
  }
  if (segs.length < 2 || !segs.every(safeSegment)) return { error: 'invalid_path' }
  const [owner, repoRaw, verb, ...rest] = segs
  const repo = repoRaw.replace(/\.git$/, '')
  let ref: string | undefined
  let parts: string[] = []
  if (verb === undefined) parts = []
  else if ((verb === 'src' || verb === 'raw') && ['branch', 'tag', 'commit'].includes(rest[0]) && rest.length >= 2) {
    ref = rest[1]
    parts = rest.slice(2)
  } else if (verb === 'blob' || verb === 'tree') {
    if (!rest.length) return { error: 'invalid_path' }
    ref = rest[0]
    parts = rest.slice(1)
  } else return { error: 'invalid_path' }
  const isYaml = parts.length > 0 && /\.ya?ml$/i.test(parts[parts.length - 1])
  const path = isYaml ? parts.join('/') : [...parts, 'template.yaml'].join('/')
  return { owner, repo, ref, path }
}

/**
 * `GET /api/templates/import?url=` — read one Backstage `template.yaml` from
 * the platform's Gitea and answer with the same card `/api/templates` builds,
 * so a registered template carries its real parameters and skeleton location.
 */
export async function handleImportTemplate(req: Request): Promise<Response> {
  const auth = await getRequestUser(req)
  if (!auth) return unauthorized()
  const fail = (error: string, status: number, detail?: string) => withCookie(Response.json({ error, detail }, { status }), auth.refreshedCookie)

  const conn = giteaConn()
  if (!conn) return fail('gitea_not_configured', 503)
  const internal = getTool('gitea')?.baseUrl ?? ''
  const browseBase = toolPublicUrl('gitea', 'GITEA_URL') || internal
  const parsed = parseGiteaFileUrl(new URL(req.url).searchParams.get('url') ?? '', [browseBase, internal].filter(Boolean))
  if ('error' in parsed) return fail(parsed.error, 400)

  const { owner, repo, ref, path } = parsed
  const enc = (s: string) => s.split('/').map(encodeURIComponent).join('/')
  let text: string
  try {
    const r = await giteaFetcher(conn)(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/raw/${enc(path)}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`)
    if (!r.ok) {
      await r.body?.cancel()
      return fail(r.status === 404 ? 'not_found' : 'gitea_error', r.status === 404 ? 404 : 502, `Gitea answered ${r.status}.`)
    }
    if (Number(r.headers.get('content-length') ?? 0) > IMPORT_MAX_BYTES) {
      await r.body?.cancel()
      return fail('too_large', 413)
    }
    text = await r.text()
  } catch (e) {
    return fail('gitea_unreachable', 502, e instanceof Error ? e.message : String(e))
  }
  if (text.length > IMPORT_MAX_BYTES) return fail('too_large', 413)

  let doc: YamlValue
  try {
    doc = parseYaml(text)
  } catch (e) {
    return fail('invalid_yaml', 422, e instanceof Error ? e.message : String(e))
  }
  if (asObj(doc).kind !== 'Template') return fail('not_a_template', 422)
  const dir = path.includes('/') ? path.replace(/\/[^/]*$/, '') : ''
  const template = buildTemplate(doc, dir, owner, repo, browseBase)
  if (!template) return fail('not_a_template', 422)
  if (ref) template.repoUrl = `${browseBase}/${owner}/${repo}/src/branch/${ref}${dir ? `/${dir}` : ''}`
  return withCookie(Response.json({ template, source: { owner, repo, ref: ref ?? null, path } }), auth.refreshedCookie)
}
