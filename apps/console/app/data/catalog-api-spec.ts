import { parseYaml } from '@adhar/utils'

/**
 * The service catalog's API specification: the OpenAPI (or Swagger 2.0)
 * document a service's repository ships, found and read the way the
 * templates lay it out. Pure — no React, no I/O — so the rules are tested in
 * `catalog-api-spec_test.ts`; the reading is `loadRepoApiSpec` in
 * `catalog-docs.ts`, the drawing `routes/_catalog-api-spec.tsx`.
 *
 * Every HTTP template (adhar-templates) commits the contract as
 * `api/openapi.yaml` and declares it in `catalog-info.yaml` as a `kind: API`
 * whose `spec.definition.$text` names that file. The catalog listed such a
 * service from its Deployment and its repository and never looked at either
 * file, so the one document a consumer of the service needs was a click into
 * Gitea away. The declaration wins; a repository without one is searched for
 * the conventional file names.
 */

export interface ApiSpecParameter {
  name: string
  in: string
  required: boolean
  type?: string
  description?: string
}

export interface ApiSpecResponse {
  code: string
  description?: string
}

export interface ApiSpecOperation {
  method: string
  path: string
  operationId?: string
  summary?: string
  description?: string
  tags: string[]
  deprecated: boolean
  parameters: ApiSpecParameter[]
  /** Media types the request body accepts (`application/json`). */
  requestBody: string[]
  responses: ApiSpecResponse[]
  /** Names of the security schemes the operation requires (its own, else the document's). */
  security: string[]
}

export interface ApiSpecDoc {
  format: 'openapi' | 'swagger'
  /** The document's own version field: `3.1.0`, `2.0`. */
  specVersion: string
  title?: string
  version?: string
  description?: string
  servers: string[]
  tags: Array<{ name: string; description?: string }>
  operations: ApiSpecOperation[]
  schemas: string[]
  securitySchemes: Array<{ name: string; type: string }>
}

type Obj = Record<string, unknown>

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const

function obj(v: unknown): Obj | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined
}

function str(v: unknown): string | undefined {
  if (typeof v === 'number') return String(v)
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : []
}

/** Resolve a local `$ref` (`#/components/parameters/Id`) inside the document; anything else is returned as given. */
function deref(doc: Obj, v: unknown): Obj | undefined {
  const o = obj(v)
  const ref = str(o?.$ref)
  if (!o || !ref) return o
  if (!ref.startsWith('#/')) return o
  let at: unknown = doc
  for (const part of ref.slice(2).split('/')) at = obj(at)?.[part.replace(/~1/g, '/').replace(/~0/g, '~')]
  return obj(at) ?? o
}

function schemaType(doc: Obj, schema: unknown): string | undefined {
  const s = deref(doc, schema)
  if (!s) return undefined
  const ref = str(obj(schema)?.$ref)
  if (ref) return ref.split('/').pop()
  const t = str(s.type)
  if (t === 'array') {
    const inner = schemaType(doc, s.items)
    return inner ? `${inner}[]` : 'array'
  }
  return t ? (str(s.format) ? `${t} (${str(s.format)})` : t) : undefined
}

function securityNames(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined
  return [...new Set(v.flatMap((r) => Object.keys(obj(r) ?? {})))]
}

/**
 * The text as an OpenAPI 3.x or Swagger 2.0 document, or null when it is
 * neither (an AsyncAPI, a GraphQL schema, YAML that does not parse).
 */
export function parseApiSpecText(text: string | undefined): ApiSpecDoc | null {
  if (!text?.trim()) return null
  let raw: unknown
  try {
    const t = text.trim()
    raw = t.startsWith('{') ? JSON.parse(t) : parseYaml(text)
  } catch {
    return null
  }
  const doc = obj(raw)
  if (!doc) return null
  const openapi = str(doc.openapi)
  const swagger = str(doc.swagger)
  if (!openapi && !swagger) return null
  const format: ApiSpecDoc['format'] = openapi ? 'openapi' : 'swagger'
  const info = obj(doc.info) ?? {}

  // Swagger 2.0 has no `servers`: host + basePath + schemes say the same thing.
  const schemes = list(doc.schemes).map(str).filter((s): s is string => Boolean(s))
  const host = str(doc.host)
  const basePath = str(doc.basePath)
  const servers = openapi
    ? list(doc.servers).map((s) => str(obj(s)?.url)).filter((u): u is string => Boolean(u))
    : host
    ? (schemes.length ? schemes : ['https']).map((scheme) => `${scheme}://${host}${basePath ?? ''}`)
    : basePath
    ? [basePath]
    : []

  const globalSecurity = securityNames(doc.security) ?? []
  const operations: ApiSpecOperation[] = []
  for (const [path, rawItem] of Object.entries(obj(doc.paths) ?? {})) {
    const item = deref(doc, rawItem)
    if (!item) continue
    const shared = list(item.parameters)
    for (const method of HTTP_METHODS) {
      const op = obj(item[method])
      if (!op) continue
      // Path-level parameters apply unless the operation redefines the same name+location.
      const own = list(op.parameters).map((p) => deref(doc, p)).filter((p): p is Obj => Boolean(p))
      const inherited = shared.map((p) => deref(doc, p)).filter((p): p is Obj => Boolean(p))
        .filter((p) => !own.some((o) => o.name === p.name && o.in === p.in))
      const params = [...inherited, ...own]
      const bodyParam = params.find((p) => p.in === 'body')
      const parameters = params.filter((p) => p.in !== 'body').flatMap((p): ApiSpecParameter[] => {
        const name = str(p.name)
        const where = str(p.in)
        if (!name || !where) return []
        const type = schemaType(doc, p.schema) ?? str(p.type)
        return [{ name, in: where, required: p.required === true || where === 'path', ...(type ? { type } : {}), ...(str(p.description) ? { description: str(p.description) } : {}) }]
      })
      const requestBody = openapi
        ? Object.keys(obj(deref(doc, op.requestBody)?.content) ?? {})
        : bodyParam
        ? (list(op.consumes).length ? list(op.consumes) : list(doc.consumes).length ? list(doc.consumes) : ['application/json']).map(str).filter((m): m is string => Boolean(m))
        : []
      const responses = Object.entries(obj(op.responses) ?? {}).map(([code, r]) => {
        const d = str(deref(doc, r)?.description)
        return d ? { code, description: d } : { code }
      })
      operations.push({
        method: method.toUpperCase(),
        path,
        ...(str(op.operationId) ? { operationId: str(op.operationId) } : {}),
        ...(str(op.summary) ? { summary: str(op.summary) } : {}),
        ...(str(op.description) ? { description: str(op.description) } : {}),
        tags: list(op.tags).map(str).filter((t): t is string => Boolean(t)),
        deprecated: op.deprecated === true,
        parameters,
        requestBody,
        responses,
        security: securityNames(op.security) ?? globalSecurity,
      })
    }
  }

  const schemaMap = openapi ? obj(obj(doc.components)?.schemas) : obj(doc.definitions)
  const schemeMap = openapi ? obj(obj(doc.components)?.securitySchemes) : obj(doc.securityDefinitions)
  return {
    format,
    specVersion: (openapi ?? swagger)!,
    ...(str(info.title) ? { title: str(info.title) } : {}),
    ...(str(info.version) ? { version: str(info.version) } : {}),
    ...(str(info.description) ? { description: str(info.description) } : {}),
    servers,
    tags: list(doc.tags).flatMap((t) => {
      const name = str(obj(t)?.name)
      return name ? [{ name, ...(str(obj(t)?.description) ? { description: str(obj(t)?.description) } : {}) }] : []
    }),
    operations,
    schemas: Object.keys(schemaMap ?? {}),
    securitySchemes: Object.entries(schemeMap ?? {}).map(([name, s]) => ({ name, type: str(obj(s)?.scheme) ?? str(obj(s)?.type) ?? 'unknown' })),
  }
}

/** `OpenAPI 3.1` / `Swagger 2.0`: the label a badge shows. */
export function specFormatLabel(doc: Pick<ApiSpecDoc, 'format' | 'specVersion'>): string {
  const minor = doc.specVersion.split('.').slice(0, 2).join('.')
  return doc.format === 'openapi' ? `OpenAPI ${minor}` : `Swagger ${minor}`
}

/** Operations grouped by their first tag, in the document's tag order, untagged last. */
export function operationsByTag(doc: Pick<ApiSpecDoc, 'operations' | 'tags'>): Array<{ tag: string; description?: string; operations: ApiSpecOperation[] }> {
  const groups = new Map<string, ApiSpecOperation[]>()
  for (const op of doc.operations) {
    const tag = op.tags[0] ?? ''
    groups.set(tag, [...(groups.get(tag) ?? []), op])
  }
  const order = doc.tags.map((t) => t.name)
  return [...groups.entries()]
    .sort(([a], [b]) => {
      if (a === '' || b === '') return a === '' ? 1 : -1
      const ia = order.indexOf(a)
      const ib = order.indexOf(b)
      return (ia < 0 ? Infinity : ia) - (ib < 0 ? Infinity : ib) || a.localeCompare(b)
    })
    .map(([tag, operations]) => ({ tag, ...(doc.tags.find((t) => t.name === tag)?.description ? { description: doc.tags.find((t) => t.name === tag)!.description } : {}), operations }))
}

/* ─────────── where the spec lives ─────────── */

/** `./api/openapi.yaml` beside `svc/catalog-info.yaml` → `svc/api/openapi.yaml`; null when it climbs out of the repository. */
export function resolveRepoPath(fromFile: string, target: string): string | null {
  const base = fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')).split('/') : []
  const parts = target.startsWith('/') ? [] : [...base]
  for (const seg of target.replace(/^\/+/, '').split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (!parts.length) return null
      parts.pop()
    } else parts.push(seg)
  }
  return parts.length ? parts.join('/') : null
}

export type DeclaredSpec = { name: string; path: string } | { name: string; url: string } | { name: string; inline: string }

/**
 * The API definitions a `catalog-info.yaml` declares (`kind: API`), each as a
 * repository path, a URL or inline text. Documents that do not parse are
 * skipped — one broken document must not hide the others.
 */
export function declaredApiSpecs(catalogInfo: string, catalogInfoPath = 'catalog-info.yaml'): DeclaredSpec[] {
  const out: DeclaredSpec[] = []
  for (const part of catalogInfo.replace(/\r\n?/g, '\n').split(/^---[ \t]*$/m)) {
    if (!part.trim()) continue
    let d: Obj | undefined
    try {
      d = obj(parseYaml(part))
    } catch {
      continue
    }
    if (String(d?.kind ?? '').toLowerCase() !== 'api') continue
    const name = str(obj(d?.metadata)?.name) ?? 'api'
    const spec = obj(d?.spec)
    const type = str(spec?.type)?.toLowerCase()
    if (type && type !== 'openapi' && type !== 'swagger') continue
    const def = spec?.definition
    if (typeof def === 'string' && def.trim()) {
      if (/^https?:\/\/\S+$/.test(def.trim())) out.push({ name, url: def.trim() })
      else out.push({ name, inline: def })
      continue
    }
    const sub = obj(def)
    const target = str(sub?.$text) ?? str(sub?.$yaml) ?? str(sub?.$json)
    if (!target) continue
    if (/^https?:\/\//.test(target)) out.push({ name, url: target })
    else {
      const path = resolveRepoPath(catalogInfoPath, target)
      if (path) out.push({ name, path })
    }
  }
  return out
}

const SPEC_FILE = /(^|\/)(openapi|swagger|api-?spec)\.(ya?ml|json)$/i
const NOT_SOURCE = /(^|\/)(node_modules|vendor|target|build|dist|\.git|test|tests|__tests__|testdata|fixtures?|examples?)\//i

/**
 * Conventional spec files in a repository listing, best first: inside the
 * entity's folder before elsewhere, `api/` before other folders, shallower
 * before deeper, OpenAPI before Swagger. Test fixtures and build output are
 * never candidates.
 */
export function conventionalSpecPaths(paths: readonly string[], focus = ''): string[] {
  const dir = focus.replace(/^\/+|\/+$/g, '')
  const inFocus = (p: string) => !dir || p === dir || p.startsWith(`${dir}/`)
  const rank = (p: string) => {
    const rel = dir && p.startsWith(`${dir}/`) ? p.slice(dir.length + 1) : p
    const depth = rel.split('/').length
    return [inFocus(p) ? 0 : 1, /(^|\/)api\/[^/]+$/.test(rel) ? 0 : 1, depth, /swagger/i.test(rel) ? 1 : 0] as const
  }
  return paths
    .filter((p) => SPEC_FILE.test(p) && !NOT_SOURCE.test(p))
    .sort((a, b) => {
      const ra = rank(a)
      const rb = rank(b)
      for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i]
      return a.localeCompare(b)
    })
}

/** A file the loader should try, in order: declared first, then conventional names. */
export type SpecCandidate = { kind: 'inline'; text: string; name: string } | { kind: 'path'; path: string; declared: boolean; name?: string }

/**
 * What to read, in order: every spec `catalog-info.yaml` declares (inline text
 * or a repository file; URLs are not fetched — another origin without CORS),
 * then up to `max` conventional files not already declared.
 */
export function specCandidates(declared: readonly DeclaredSpec[], paths: readonly string[], focus = '', max = 4): SpecCandidate[] {
  const out: SpecCandidate[] = []
  for (const d of declared) {
    if ('inline' in d) out.push({ kind: 'inline', text: d.inline, name: d.name })
    else if ('path' in d) out.push({ kind: 'path', path: d.path, declared: true, name: d.name })
  }
  const tried = new Set(out.flatMap((c) => (c.kind === 'path' ? [c.path] : [])))
  for (const path of conventionalSpecPaths(paths, focus).filter((p) => !tried.has(p)).slice(0, max)) out.push({ kind: 'path', path, declared: false })
  return out
}

/** Where the entity's `catalog-info.yaml` is: in its folder first, then at the root. */
export function catalogInfoPathIn(paths: readonly string[], focus = ''): string | undefined {
  const dir = focus.replace(/^\/+|\/+$/g, '')
  const names = ['catalog-info.yaml', 'catalog-info.yml']
  for (const d of dir ? [dir, ''] : ['']) {
    for (const n of names) {
      const p = d ? `${d}/${n}` : n
      if (paths.includes(p)) return p
    }
  }
  return undefined
}

/**
 * The live Swagger UI of a running service, by framework, as the templates
 * configure it: springdoc (through adhar-kit) at `/swagger-ui.html`, Quarkus
 * at `/q/swagger-ui` (`always-include`), FastAPI at `/docs`. Undefined for a
 * framework that serves none — the catalog then renders the document itself.
 */
export function swaggerUiPath(frameworkKeys: readonly string[]): string | undefined {
  const keys = new Set(frameworkKeys.map((k) => k.toLowerCase()))
  if (keys.has('spring-boot') || keys.has('springboot') || keys.has('spring')) return '/swagger-ui.html'
  if (keys.has('quarkus')) return '/q/swagger-ui'
  if (keys.has('fastapi')) return '/docs'
  return undefined
}
