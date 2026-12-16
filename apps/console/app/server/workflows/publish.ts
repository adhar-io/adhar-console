import { parseAllDocuments, stringify } from 'yaml'
import type { K8sIdentity } from '../k8s/gateway.ts'

/**
 * GitOps publishing (design 0026 §4.5, §6.4; W3-C1): a workflow definition
 * reaches a test or prod namespace only through Git, so "publish" is a commit —
 * by default a pull request AUTHORED BY THE USER (every Gitea call carries
 * `Sudo: <their Gitea username>`, `tenancy/repo-scope.ts` giteaAsUser) — into
 * the definition's HOME:
 *
 *   app      <org>/<repo>     deploy/base/workflows/<file>, listed by that
 *                             directory's kustomization.yaml, which
 *                             deploy/base/kustomization.yaml includes once
 *   project  <org>/<project>  automation/workflows/<file>, synced by the
 *                             Project's `<project>-automation` Application
 *
 * The rules — which kinds, where each lands, what is stripped and stamped, and
 * when a publish is a no-op — are the adhar repo's `platform/workflows/
 * publish.go`, which the CLI (`adhar workflow template publish`) applies; the
 * file names, the stamps and the branch-naming rule are the contract between
 * the two. (The two YAML printers differ, so the same change published from
 * each lands on differently-hashed branches; a later re-publish of identical
 * content is a no-op from either, because comparison is of the parsed object.)
 * DurableWorkflow (design 0029) publishes through the same homes.
 */

/* ─────────────────────────── homes and paths ─────────────────────────── */

export type HomeKind = 'app' | 'project'

export interface Home {
  kind: HomeKind
  /** Gitea organisation (or user); empty for `project:NAME` until resolved. */
  owner: string
  repo: string
  project?: string
}

const REPO_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/
const DNS1123_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/

export function homeString(h: Home): string {
  if (h.kind === 'project') return `project:${h.owner ? `${h.owner}/` : ''}${h.project ?? h.repo}`
  return `app:${h.owner}/${h.repo}`
}

/** `app:ORG/REPO`, `project:NAME` or `project:ORG/NAME` (publish.go ParseHome). */
export function parseHome(s: string): { ok: true; home: Home } | { ok: false; detail: string } {
  const raw = (s ?? '').trim()
  const i = raw.indexOf(':')
  const kind = i > 0 ? raw.slice(0, i) : ''
  const rest = i > 0 ? raw.slice(i + 1) : ''
  if (!rest) return { ok: false, detail: `home ${JSON.stringify(s)}: expected app:ORG/REPO or project:NAME` }
  const j = rest.indexOf('/')
  const [owner, name] = j >= 0 ? [rest.slice(0, j), rest.slice(j + 1)] : ['', rest]
  for (const seg of [owner, name]) {
    if (seg && (!REPO_SEGMENT.test(seg) || seg.includes('..'))) return { ok: false, detail: `home ${JSON.stringify(s)}: ${JSON.stringify(seg)} is not a repository or organisation name` }
  }
  if (kind === 'app') {
    if (j < 0 || !owner || !name) return { ok: false, detail: `home ${JSON.stringify(s)}: an app home is app:ORG/REPO (the application's repository)` }
    return { ok: true, home: { kind: 'app', owner, repo: name } }
  }
  if (kind === 'project') {
    if (!DNS1123_LABEL.test(name)) return { ok: false, detail: `home ${JSON.stringify(s)}: ${JSON.stringify(name)} is not a project name` }
    return { ok: true, home: { kind: 'project', owner, repo: name, project: name } }
  }
  return { ok: false, detail: `home ${JSON.stringify(s)}: expected app:ORG/REPO or project:NAME` }
}

export const homeDir = (h: Home) => (h.kind === 'project' ? 'automation/workflows' : 'deploy/base/workflows')

/** The kinds a publish carries and the suffix of each one's file. */
export const PUBLISH_SUFFIX: Record<string, string> = {
  WorkflowTemplate: '',
  CronWorkflow: '.cron',
  WorkflowEventBinding: '.trigger',
  DurableWorkflow: '.durable',
}

const PUBLISH_API_VERSION: Record<string, string> = {
  WorkflowTemplate: 'argoproj.io/v1alpha1',
  CronWorkflow: 'argoproj.io/v1alpha1',
  WorkflowEventBinding: 'argoproj.io/v1alpha1',
  DurableWorkflow: 'workflows.adhar.io/v1alpha1',
}

export const publishPath = (h: Home, kind: string, name: string) => `${homeDir(h)}/${name}${PUBLISH_SUFFIX[kind]}.yaml`

/** A file a CI system executes: a workflow author's commit never changes how the repository is built. */
export const CI_PATH = /^(\.gitea|\.github|\.forgejo|\.tekton|\.woodpecker|\.circleci)\/|^(\.drone\.yml|\.gitlab-ci\.yml|\.woodpecker\.yml|Jenkinsfile)$/i

export function allowedPublishPath(h: Home, path: string): boolean {
  if (!path || path.startsWith('/') || path.includes('..') || path.includes('\\') || CI_PATH.test(path)) return false
  if (h.kind === 'app' && path === 'deploy/base/kustomization.yaml') return true
  const dir = `${homeDir(h)}/`
  if (!path.startsWith(dir)) return false
  const rest = path.slice(dir.length)
  return rest !== '' && !rest.includes('/') && rest.endsWith('.yaml')
}

/* ─────────────────────────── canonical JSON and the spec hash ─────────────────────────── */

/**
 * The canonical JSON both engines hash (adhar `durable.CanonicalJSON`): object
 * keys sorted, no insignificant whitespace, HTML characters NOT escaped, and —
 * as Go's encoder does — U+2028/U+2029 escaped.
 */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`
  const o = v as Record<string, unknown>
  const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${keys.map((k) => `${canonicalJson(k)}:${canonicalJson(o[k])}`).join(',')}}`
}

export async function specHash(spec: unknown): Promise<string> {
  const sum = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(spec))))
  return `sha256:${[...sum].map((b) => b.toString(16).padStart(2, '0')).join('')}`
}

/* ─────────────────────────── preparing a definition ─────────────────────────── */

const STRIPPED_METADATA = ['namespace', 'resourceVersion', 'uid', 'creationTimestamp', 'generation', 'managedFields', 'ownerReferences', 'selfLink', 'deletionTimestamp', 'deletionGracePeriodSeconds', 'finalizers']
const STRIPPED_LABELS = ['adhar.io/workflow-draft', 'adhar.io/submitter']
const STRIPPED_ANNOTATIONS = ['adhar.io/draft-expires', 'kubectl.kubernetes.io/last-applied-configuration', 'adhar.io/submitted-by']
const DNS1123_SUBDOMAIN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/

export interface PreparedDefinition {
  kind: string
  name: string
  path: string
  specHash: string
  content: string
  warnings: string[]
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

/**
 * One object as it is committed: cluster and draft metadata stripped, the
 * namespace dropped (the home's sync decides where it lands), and
 * `adhar.io/source` (`<owner>/<repo>@<path>`) and `adhar.io/spec-hash` stamped.
 */
export async function prepareDefinition(h: Home, obj: Obj): Promise<PreparedDefinition | { error: string }> {
  const kind = typeof obj.kind === 'string' ? obj.kind : ''
  if (!(kind in PUBLISH_SUFFIX)) return { error: `kind ${JSON.stringify(kind)} is not publishable (publish carries ${Object.keys(PUBLISH_SUFFIX).sort().join(', ')})` }
  if (obj.apiVersion !== PUBLISH_API_VERSION[kind]) return { error: `${kind} has apiVersion ${JSON.stringify(obj.apiVersion)}; want ${PUBLISH_API_VERSION[kind]}` }
  const meta = isObj(obj.metadata) ? obj.metadata : {}
  const name = typeof meta.name === 'string' ? meta.name : ''
  if (!name) return { error: typeof meta.generateName === 'string' && meta.generateName ? `${kind} uses generateName ${JSON.stringify(meta.generateName)}; a definition in Git needs a fixed name` : `${kind} has no metadata.name` }
  if (!DNS1123_SUBDOMAIN.test(name) || name.length > 63) return { error: `${kind} name ${JSON.stringify(name)} is not a DNS-1123 name of at most 63 characters` }
  const spec = isObj(obj.spec) ? obj.spec : {}
  if (!Object.keys(spec).length) return { error: `${kind} ${name} has no spec` }
  if (kind === 'WorkflowTemplate' && !(Array.isArray(spec.templates) && spec.templates.length) && spec.workflowTemplateRef == null) return { error: `WorkflowTemplate ${name} defines no templates` }
  if (kind === 'CronWorkflow') {
    if ('schedule' in spec) return { error: `CronWorkflow ${name} sets spec.schedule, which Argo Workflows v4 removed; use spec.schedules: [ ... ]` }
    if (!(Array.isArray(spec.schedules) && spec.schedules.length)) return { error: `CronWorkflow ${name} has no spec.schedules` }
    if (!isObj(spec.workflowSpec) || spec.workflowSpec.workflowTemplateRef == null) return { error: `CronWorkflow ${name} must start a saved template (spec.workflowSpec.workflowTemplateRef); team namespaces refuse inline schedules` }
  }
  if (kind === 'WorkflowEventBinding' && !(isObj(spec.submit) && spec.submit.workflowTemplateRef != null)) return { error: `WorkflowEventBinding ${name} must submit a saved template (spec.submit.workflowTemplateRef)` }

  const out = structuredClone(obj) as Obj
  delete out.status
  const m = (isObj(out.metadata) ? out.metadata : {}) as Obj
  out.metadata = m
  const warnings: string[] = []
  if (typeof m.namespace === 'string' && m.namespace) warnings.push(`dropped metadata.namespace ${JSON.stringify(m.namespace)}: the home's sync places it`)
  for (const k of STRIPPED_METADATA) delete m[k]
  const labels = isObj(m.labels) ? m.labels : {}
  for (const k of STRIPPED_LABELS) {
    if (k in labels) {
      if (k === 'adhar.io/workflow-draft') warnings.push('dropped the draft label: the published copy is the reviewed definition')
      delete labels[k]
    }
  }
  if (Object.keys(labels).length) m.labels = labels
  else delete m.labels
  const anns = isObj(m.annotations) ? m.annotations : {}
  for (const k of STRIPPED_ANNOTATIONS) delete anns[k]
  const path = publishPath(h, kind, name)
  const hash = await specHash(spec)
  anns['adhar.io/source'] = `${h.owner}/${h.repo}@${path}`
  anns['adhar.io/spec-hash'] = hash
  m.annotations = anns
  if (name.includes('-draft-')) warnings.push(`the name ${JSON.stringify(name)} looks like a draft's; the published template keeps it — rename it first if that is not the name you want in Git`)
  return { kind, name, path, specHash: hash, content: stringify(out, { lineWidth: 0 }), warnings }
}

/** Every YAML document of a text, `List` objects flattened. */
export function readDefinitions(text: string): { ok: true; objects: Obj[] } | { ok: false; detail: string } {
  const out: Obj[] = []
  for (const doc of parseAllDocuments(text ?? '')) {
    if (doc.errors.length) return { ok: false, detail: doc.errors[0].message }
    const v = doc.toJS()
    if (!isObj(v) || !Object.keys(v).length) continue
    if (Array.isArray(v.items) && typeof v.kind === 'string' && v.kind.endsWith('List')) out.push(...v.items.filter(isObj))
    else out.push(v)
  }
  return out.length ? { ok: true, objects: out } : { ok: false, detail: 'No objects in the YAML.' }
}

/** Two committed files hold the same object — parsed, so formatting, key order and comments never make a commit. */
export function sameDefinition(a: string, b: string): boolean {
  try {
    const x = parseAllDocuments(a).map((d) => d.toJS())
    const y = parseAllDocuments(b).map((d) => d.toJS())
    return canonicalJson(x) === canonicalJson(y)
  } catch {
    return false
  }
}

/** kustomization.yaml (existing, possibly empty) listing every resource in `add`; `changed` false when it already did. */
export function ensureKustomizationResources(existing: string, add: readonly string[]): { content: string; changed: boolean } | { error: string } {
  let k: Obj = {}
  if (existing.trim()) {
    const docs = parseAllDocuments(existing)
    if (docs[0]?.errors.length) return { error: `kustomization.yaml does not parse: ${docs[0].errors[0].message}` }
    const v = docs[0]?.toJS()
    if (isObj(v)) k = v
  }
  if (!Object.keys(k).length) {
    k.apiVersion = 'kustomize.config.k8s.io/v1beta1'
    k.kind = 'Kustomization'
  }
  const res = Array.isArray(k.resources) ? [...k.resources] : []
  const have = new Set(res.map(String))
  let changed = existing.length === 0
  for (const a of add) {
    if (!have.has(a)) {
      res.push(a)
      have.add(a)
      changed = true
    }
  }
  if (!changed) return { content: existing, changed: false }
  k.resources = res
  return { content: stringify(k, { lineWidth: 0 }), changed: true }
}

/* ─────────────────────────── the plan ─────────────────────────── */

export interface PlannedFile {
  path: string
  action: 'create' | 'update'
  kind?: string
  name?: string
  specHash?: string
  content: string
  sha?: string
}

export interface PublishPlan {
  home: string
  branch: string
  files: PlannedFile[]
  unchanged: string[]
  warnings: string[]
}

/** Reads one file of the base branch: null when absent. */
export type ReadFile = (path: string) => Promise<{ content: string; sha: string } | null>

export async function planPublish(h: Home, branch: string, objects: Obj[], read: ReadFile): Promise<PublishPlan | { error: string; status: number }> {
  const plan: PublishPlan = { home: homeString(h), branch, files: [], unchanged: [], warnings: [] }
  const seen = new Set<string>()
  const names: string[] = []
  for (const o of objects) {
    const d = await prepareDefinition(h, o)
    if ('error' in d) return { error: d.error, status: 400 }
    if (!allowedPublishPath(h, d.path)) return { error: `refusing to write ${d.path} in ${homeString(h)}`, status: 400 }
    if (seen.has(d.path)) return { error: `${d.kind} ${d.name} appears twice in the input`, status: 400 }
    seen.add(d.path)
    plan.warnings.push(...d.warnings)
    names.push(d.path.slice(homeDir(h).length + 1))
    const cur = await read(d.path)
    if (cur && sameDefinition(cur.content, d.content)) {
      plan.unchanged.push(d.path)
      continue
    }
    plan.files.push({ path: d.path, action: cur ? 'update' : 'create', kind: d.kind, name: d.name, specHash: d.specHash, content: d.content, ...(cur ? { sha: cur.sha } : {}) })
  }
  if (h.kind !== 'app') return plan
  const dir = homeDir(h)
  for (const k of [{ path: `${dir}/kustomization.yaml`, entry: '' }, { path: 'deploy/base/kustomization.yaml', entry: 'workflows' }]) {
    const cur = await read(k.path)
    if (!cur && k.entry) {
      return { error: `${h.owner}/${h.repo} has no ${k.path} on ${branch}, so nothing would deploy deploy/base/workflows; an application repository keeps its manifests under deploy/base (the golden-path templates do)`, status: 409 }
    }
    const r = ensureKustomizationResources(cur?.content ?? '', k.entry ? [k.entry] : names)
    if ('error' in r) return { error: `${k.path}: ${r.error}`, status: 409 }
    if (!r.changed) continue
    if (!plan.files.length && !k.entry) plan.warnings.push(`${k.path} did not list every published file`)
    plan.files.push({ path: k.path, action: cur ? 'update' : 'create', content: r.content, ...(cur ? { sha: cur.sha } : {}) })
  }
  return plan
}

/** A branch named by what it carries (the CLI's name): publishing the same change twice finds the first pull request. */
export async function publishBranch(plan: Pick<PublishPlan, 'files'>): Promise<string> {
  const parts: Uint8Array[] = []
  const enc = new TextEncoder()
  const names: string[] = []
  for (const f of plan.files) {
    parts.push(enc.encode(f.path), new Uint8Array([0]), enc.encode(f.content), new Uint8Array([0]))
    if (f.name) names.push(f.name)
  }
  const buf = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    buf.set(p, at)
    at += p.length
  }
  const hex = [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map((b) => b.toString(16).padStart(2, '0')).join('')
  names.sort()
  const first = (names[0] ?? 'definitions').slice(0, 40).replace(/-+$/, '')
  return `adhar/publish/${first}-${hex.slice(0, 8)}`
}

export function publishMessage(plan: Pick<PublishPlan, 'files' | 'home'>, title?: string, description?: string, who?: string): { title: string; body: string } {
  const names = plan.files.filter((f) => f.name).map((f) => `${(f.kind ?? '').toLowerCase()} ${f.name}`)
  const t = (title ?? '').trim() || `Publish ${names.join(', ') || 'workflow definitions'}`
  const lines = plan.files.map((f) => `- ${f.action} \`${f.path}\`${f.specHash ? ` (${f.specHash.slice(0, 15)}…)` : ''}`)
  const body = `${description?.trim() ? `${description.trim()}\n\n` : ''}${lines.join('\n')}\n\nPublished from the Adhar console${who ? ` by ${who}` : ''} to ${plan.home}.`
  return { title: t.slice(0, 250), body }
}

/* ─────────────────────────── the routes ─────────────────────────── */

export type GiteaApi = (path: string, init?: RequestInit) => Promise<Response>

export interface PublishDeps {
  identity(req: Request): Promise<K8sIdentity | null>
  /** A Gitea client acting AS the caller (Sudo), or why not. */
  giteaAs(who: { subject?: string; email?: string; username?: string }): Promise<{ ok: true; username: string; fetch: GiteaApi } | { ok: false; detail: string; status?: number }>
  /** The organisations of projects named `project` that the caller can see (Project XRs, read as the user). */
  projectOrgs(id: K8sIdentity, project: string): Promise<string[]>
  record(req: Request, id: K8sIdentity, action: string, target: string, meta: Record<string, unknown>, outcome: 'success' | 'failure'): Promise<void>
}

const MAX_BODY_OBJECTS = 20
const MAX_YAML_BYTES = 512 * 1024

const json = (body: unknown, status = 200) => Response.json(body, { status })
const fail = (status: number, error: string, detail: string, extra: Record<string, unknown> = {}) => json({ error, detail, ...extra }, status)
const encPath = (p: string) => p.split('/').map(encodeURIComponent).join('/')

async function errText(r: Response): Promise<string> {
  const t = await r.text().catch(() => '')
  try {
    const j = JSON.parse(t) as { message?: string }
    return j.message || t.slice(0, 300)
  } catch {
    return t.slice(0, 300) || `HTTP ${r.status}`
  }
}

async function resolveHome(id: K8sIdentity, raw: string, deps: PublishDeps): Promise<{ ok: true; home: Home } | { ok: false; status: number; detail: string }> {
  const p = parseHome(raw)
  if (!p.ok) return { ok: false, status: 400, detail: p.detail }
  const h = p.home
  if (h.kind !== 'project' || h.owner) return { ok: true, home: h }
  const owners = [...new Set(await deps.projectOrgs(id, h.project!).catch(() => []))]
  if (owners.length === 1) return { ok: true, home: { ...h, owner: owners[0] } }
  return {
    ok: false,
    status: owners.length ? 409 : 404,
    detail: owners.length ? `Project ${h.project} exists in more than one organisation (${owners.join(', ')}); say which: project:ORG/${h.project}` : `No project ${h.project} that you can see; name its organisation: project:ORG/${h.project}`,
  }
}

function fileReader(api: GiteaApi, repoPath: string, branch: string): ReadFile {
  return async (path) => {
    const r = await api(`${repoPath}/contents/${encPath(path)}?ref=${encodeURIComponent(branch)}`)
    if (r.status === 404) {
      await r.body?.cancel()
      return null
    }
    if (!r.ok) throw new GiteaError(r.status, `reading ${path}: ${await errText(r)}`)
    const b = (await r.json()) as { type?: string; content?: string; encoding?: string; sha?: string }
    if (b.type && b.type !== 'file') throw new GiteaError(409, `${path} is a ${b.type}, not a file`)
    const content = b.content && b.encoding === 'base64' ? new TextDecoder().decode(Uint8Array.from(atob(b.content.replace(/\s/g, '')), (c) => c.charCodeAt(0))) : (b.content ?? '')
    return { content, sha: b.sha ?? '' }
  }
}

class GiteaError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

const b64 = (s: string) => {
  const bytes = new TextEncoder().encode(s)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

export interface PublishBody {
  home: string
  yaml: string
  mode: 'pr' | 'commit'
  branch?: string
  title?: string
  description?: string
  dryRun?: boolean
}

export function parsePublishBody(b: unknown): { ok: true; value: PublishBody } | { ok: false; detail: string } {
  if (!isObj(b)) return { ok: false, detail: 'The body must be a JSON object.' }
  if (typeof b.home !== 'string' || !b.home) return { ok: false, detail: 'home is required: app:ORG/REPO or project:NAME.' }
  if (typeof b.yaml !== 'string' || !b.yaml.trim()) return { ok: false, detail: 'yaml is required: the definition(s) to publish.' }
  if (new TextEncoder().encode(b.yaml).length > MAX_YAML_BYTES) return { ok: false, detail: `yaml is over ${MAX_YAML_BYTES / 1024} KiB.` }
  const mode = b.mode ?? 'pr'
  if (mode !== 'pr' && mode !== 'commit') return { ok: false, detail: 'mode is pr or commit.' }
  if (b.branch !== undefined && (typeof b.branch !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(b.branch) || b.branch.includes('..'))) return { ok: false, detail: 'branch is not a branch name.' }
  for (const k of ['title', 'description'] as const) if (b[k] !== undefined && typeof b[k] !== 'string') return { ok: false, detail: `${k} must be a string.` }
  return { ok: true, value: { home: b.home, yaml: b.yaml, mode, ...(b.branch ? { branch: b.branch as string } : {}), ...(b.title ? { title: String(b.title).slice(0, 250) } : {}), ...(b.description ? { description: String(b.description).slice(0, 8000) } : {}), ...(b.dryRun === true ? { dryRun: true } : {}) } }
}

/** `POST /api/workflows/publish` — §6.4. */
export async function handlePublish(req: Request, deps: PublishDeps): Promise<Response> {
  if (req.method !== 'POST') return fail(405, 'method_not_allowed', 'Use POST.')
  const id = await deps.identity(req)
  if (!id) return fail(401, 'unauthenticated', 'Sign in to continue.')
  const body = parsePublishBody(await req.json().catch(() => null))
  if (!body.ok) return fail(400, 'invalid', body.detail)
  const p = body.value
  const defs = readDefinitions(p.yaml)
  if (!defs.ok) return fail(400, 'invalid', defs.detail)
  if (defs.objects.length > MAX_BODY_OBJECTS) return fail(400, 'invalid', `At most ${MAX_BODY_OBJECTS} definitions per publish.`)
  const home = await resolveHome(id, p.home, deps)
  if (!home.ok) return fail(home.status, home.status === 400 ? 'invalid' : 'home_unresolved', home.detail)
  const h = home.home

  const as = await deps.giteaAs({ subject: id.user.id, email: id.user.email, username: id.user.username })
  if (!as.ok) return fail(as.status ?? 409, 'gitea_account_missing', `Publishing commits as you, and ${as.detail}.`)
  const api = as.fetch
  const repoPath = `/repos/${encodeURIComponent(h.owner)}/${encodeURIComponent(h.repo)}`
  const target = `${h.owner}/${h.repo}`
  try {
    // Read as the user: a repository they cannot see is a 404 to them.
    const repoRes = await api(repoPath)
    if (repoRes.status === 404 || repoRes.status === 403) {
      await repoRes.body?.cancel()
      return fail(404, 'not_found', `Repository ${target} not found, or you cannot see it.`)
    }
    if (!repoRes.ok) return fail(502, 'gitea_unavailable', `Gitea: ${await errText(repoRes)}`)
    const repo = (await repoRes.json()) as { default_branch?: string; archived?: boolean; mirror?: boolean }
    if (repo.archived) return fail(409, 'archived', `${target} is archived.`)
    if (repo.mirror) return fail(409, 'mirror', `${target} is a pull mirror; publish to the repository it mirrors.`)
    const branch = p.branch || repo.default_branch || 'main'

    const plan = await planPublish(h, branch, defs.objects, fileReader(api, repoPath, branch))
    if ('error' in plan) return fail(plan.status, plan.status === 400 ? 'invalid' : 'conflict', plan.error)
    if (p.dryRun || !plan.files.length) {
      // W3 acceptance 4: re-saving unchanged makes no commit and no pull request.
      return json({ ...publicPlan(plan), mode: 'none', dryRun: p.dryRun === true })
    }
    const msg = publishMessage(plan, p.title, p.description, as.username)
    const files = plan.files.map((f) => ({ operation: f.sha ? 'update' : 'create', path: f.path, content: b64(f.content), ...(f.sha ? { sha: f.sha } : {}) }))

    if (p.mode === 'commit') {
      const c = await api(`${repoPath}/contents`, { method: 'POST', body: JSON.stringify({ branch, message: `${msg.title}\n\n${msg.body}`, files }) })
      if (!c.ok) {
        const detail = await errText(c)
        await deps.record(req, id, 'workflow.publish', target, { mode: 'commit', branch, detail }, 'failure')
        return fail(c.status === 403 ? 403 : c.status === 409 || c.status === 422 ? 409 : 502, 'commit_refused', `Gitea refused the commit: ${detail}`)
      }
      const done = (await c.json().catch(() => ({}))) as { commit?: { sha?: string; html_url?: string } }
      await deps.record(req, id, 'workflow.publish', target, { mode: 'commit', branch, files: plan.files.map((f) => f.path), commit: done.commit?.sha }, 'success')
      return json({ ...publicPlan(plan), mode: 'commit', commit: done.commit?.sha, commitUrl: done.commit?.html_url })
    }

    const head = await publishBranch(plan)
    const existing = await api(`${repoPath}/branches/${encPath(head)}`)
    if (existing.ok) {
      await existing.body?.cancel()
      // The same change, published again while its pull request is open: point at it.
      const open = await openPulls(api, repoPath)
      const pr = open.find((x) => x.head === head)
      if (pr) return json({ ...publicPlan(plan), mode: 'pr', pullRequest: pr, reused: true })
      return fail(409, 'branch_exists', `Branch ${head} already exists in ${target} with no open pull request; delete it, or publish with different content.`)
    }
    await existing.body?.cancel()
    const c = await api(`${repoPath}/contents`, { method: 'POST', body: JSON.stringify({ branch, new_branch: head, message: `${msg.title}\n\n${msg.body}`, files }) })
    if (!c.ok) {
      const detail = await errText(c)
      await deps.record(req, id, 'workflow.publish', target, { mode: 'pr', branch: head, detail }, 'failure')
      return fail(c.status === 403 ? 403 : c.status === 409 || c.status === 422 ? 409 : 502, 'commit_refused', `Gitea refused the commit: ${detail}`)
    }
    const committed = (await c.json().catch(() => ({}))) as { commit?: { sha?: string } }
    const prRes = await api(`${repoPath}/pulls`, { method: 'POST', body: JSON.stringify({ head, base: branch, title: msg.title, body: msg.body }) })
    if (!prRes.ok) {
      const detail = await errText(prRes)
      await deps.record(req, id, 'workflow.publish', target, { mode: 'pr', branch: head, commit: committed.commit?.sha, detail }, 'failure')
      return fail(502, 'pr_failed', `The change is committed on branch ${head}, but opening the pull request failed: ${detail}`, { branch: head })
    }
    const pr = toPull((await prRes.json()) as GiteaPull)
    await deps.record(req, id, 'workflow.publish', target, { mode: 'pr', branch: head, files: plan.files.map((f) => f.path), pr: pr.number }, 'success')
    return json({ ...publicPlan(plan), mode: 'pr', commit: committed.commit?.sha, pullRequest: pr })
  } catch (e) {
    if (e instanceof GiteaError) return fail(e.status === 404 ? 404 : e.status === 409 ? 409 : 502, 'gitea_unavailable', `Gitea: ${e.message}`)
    throw e
  }
}

const publicPlan = (p: PublishPlan) => ({
  home: p.home,
  branch: p.branch,
  files: p.files.map(({ content: _c, sha: _s, ...f }) => f),
  unchanged: p.unchanged,
  warnings: p.warnings,
})

type GiteaPull = { number: number; title?: string; html_url?: string; user?: { login?: string }; head?: { ref?: string }; created_at?: string }
export interface PullRef {
  number: number
  title?: string
  url?: string
  author?: string
  head?: string
  createdAt?: string
}
const toPull = (p: GiteaPull): PullRef => ({ number: p.number, ...(p.title ? { title: p.title } : {}), ...(p.html_url ? { url: p.html_url } : {}), ...(p.user?.login ? { author: p.user.login } : {}), ...(p.head?.ref ? { head: p.head.ref } : {}), ...(p.created_at ? { createdAt: p.created_at } : {}) })

async function openPulls(api: GiteaApi, repoPath: string): Promise<PullRef[]> {
  const r = await api(`${repoPath}/pulls?state=open&limit=50`)
  if (!r.ok) {
    await r.body?.cancel()
    return []
  }
  const list = (await r.json().catch(() => [])) as GiteaPull[]
  return Array.isArray(list) ? list.map(toPull) : []
}

export interface HistoryCommit {
  sha: string
  message: string
  author?: string
  date?: string
  url?: string
}

/** `GET /api/workflows/history?home=&kind=&name=[&branch=&limit=]` — §6.4: the definition's commits and the open pull requests touching it, read as the user. */
export async function handleHistory(req: Request, deps: PublishDeps): Promise<Response> {
  if (req.method !== 'GET') return fail(405, 'method_not_allowed', 'Use GET.')
  const id = await deps.identity(req)
  if (!id) return fail(401, 'unauthenticated', 'Sign in to continue.')
  const q = new URL(req.url).searchParams
  const kind = q.get('kind') ?? 'WorkflowTemplate'
  const name = q.get('name') ?? ''
  if (!(kind in PUBLISH_SUFFIX)) return fail(400, 'invalid', `kind is one of ${Object.keys(PUBLISH_SUFFIX).join(', ')}.`)
  if (!DNS1123_SUBDOMAIN.test(name) || name.length > 63) return fail(400, 'invalid', 'name is a DNS-1123 name.')
  const limit = Math.min(100, Math.max(1, Number(q.get('limit') ?? 20) || 20))
  const home = await resolveHome(id, q.get('home') ?? '', deps)
  if (!home.ok) return fail(home.status, home.status === 400 ? 'invalid' : 'home_unresolved', home.detail)
  const h = home.home
  const as = await deps.giteaAs({ subject: id.user.id, email: id.user.email, username: id.user.username })
  if (!as.ok) return fail(as.status ?? 409, 'gitea_account_missing', `History is read as you, and ${as.detail}.`)
  const repoPath = `/repos/${encodeURIComponent(h.owner)}/${encodeURIComponent(h.repo)}`
  const repoRes = await as.fetch(repoPath)
  if (!repoRes.ok) {
    await repoRes.body?.cancel()
    return fail(repoRes.status === 404 || repoRes.status === 403 ? 404 : 502, repoRes.status === 404 || repoRes.status === 403 ? 'not_found' : 'gitea_unavailable', `Repository ${h.owner}/${h.repo} is not readable to you.`)
  }
  const repo = (await repoRes.json()) as { default_branch?: string }
  const branch = q.get('branch') || repo.default_branch || 'main'
  const path = publishPath(h, kind, name)
  const cr = await as.fetch(`${repoPath}/commits?sha=${encodeURIComponent(branch)}&path=${encodeURIComponent(path)}&limit=${limit}&stat=false&verification=false&files=false`)
  const raw = cr.ok ? ((await cr.json().catch(() => [])) as Array<{ sha?: string; html_url?: string; commit?: { message?: string; author?: { name?: string; date?: string } } }>) : (await cr.body?.cancel(), [])
  const commits: HistoryCommit[] = (Array.isArray(raw) ? raw : []).flatMap((c) =>
    c.sha ? [{ sha: c.sha, message: (c.commit?.message ?? '').trim().split('\n')[0], ...(c.commit?.author?.name ? { author: c.commit.author.name } : {}), ...(c.commit?.author?.date ? { date: c.commit.author.date } : {}), ...(c.html_url ? { url: c.html_url } : {}) }] : []
  )
  const open: PullRef[] = []
  for (const pr of await openPulls(as.fetch, repoPath)) {
    const fr = await as.fetch(`${repoPath}/pulls/${pr.number}/files?limit=100`)
    if (!fr.ok) {
      await fr.body?.cancel()
      continue
    }
    const files = (await fr.json().catch(() => [])) as Array<{ filename?: string }>
    if (Array.isArray(files) && files.some((f) => f.filename === path)) open.push(pr)
  }
  return json({ home: homeString(h), path, branch, commits, open })
}
