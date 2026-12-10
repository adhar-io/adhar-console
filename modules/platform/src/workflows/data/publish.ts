import { parseAllDocuments } from 'yaml'
import { bff } from './api.ts'
import type { ScopeNamespace } from './scope.ts'

/**
 * Publishing a definition to Git (design 0026 §6.4; W3-C1): the client half
 * of `POST /api/workflows/publish` and `GET /api/workflows/history`.
 *
 * The BFF commits AS THE PERSON (Gitea `Sudo`), opens the pull request in
 * their name, refuses CI paths and makes no commit when nothing changed; this
 * module only shapes the request, reads the answer, and suggests where the
 * definition lives.
 */

export type PublishMode = 'pr' | 'commit'

export interface PublishRequest {
  home: string
  yaml: string
  mode: PublishMode
  title?: string
  description?: string
  dryRun?: boolean
}

export interface PublishedFile {
  path: string
  action: 'create' | 'update'
  kind?: string
  name?: string
  specHash?: string
}

export interface PullRef {
  number: number
  title?: string
  url?: string
  author?: string
  head?: string
  createdAt?: string
}

export interface PublishResult {
  home: string
  branch: string
  /** `none`: nothing changed (or a dry run) and nothing was written. */
  mode: PublishMode | 'none'
  dryRun: boolean
  files: PublishedFile[]
  unchanged: string[]
  warnings: string[]
  commit?: string
  commitUrl?: string
  pullRequest?: PullRef
  /** The same change already had an open pull request: it was reused. */
  reused?: boolean
}

export interface HistoryCommit {
  sha: string
  message: string
  author?: string
  date?: string
  url?: string
}

export interface DefinitionHistory {
  home: string
  path: string
  branch: string
  commits: HistoryCommit[]
  open: PullRef[]
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

function readPull(v: unknown): PullRef | undefined {
  if (!isObj(v) || typeof v.number !== 'number') return undefined
  const out: PullRef = { number: v.number }
  for (const k of ['title', 'url', 'author', 'head', 'createdAt'] as const) {
    const s = str(v[k])
    if (s) out[k] = s
  }
  return out
}

export function readPublishResult(raw: unknown): PublishResult {
  const r = isObj(raw) ? raw : {}
  const mode = r.mode === 'pr' || r.mode === 'commit' ? r.mode : 'none'
  const files = (Array.isArray(r.files) ? r.files : []).flatMap((f): PublishedFile[] =>
    isObj(f) && typeof f.path === 'string'
      ? [{ path: f.path, action: f.action === 'update' ? 'update' : 'create', ...(str(f.kind) ? { kind: f.kind as string } : {}), ...(str(f.name) ? { name: f.name as string } : {}), ...(str(f.specHash) ? { specHash: f.specHash as string } : {}) }]
      : []
  )
  const pr = readPull(r.pullRequest)
  return {
    home: str(r.home) ?? '',
    branch: str(r.branch) ?? '',
    mode,
    dryRun: r.dryRun === true,
    files,
    unchanged: strs(r.unchanged),
    warnings: strs(r.warnings),
    ...(str(r.commit) ? { commit: r.commit as string } : {}),
    ...(str(r.commitUrl) ? { commitUrl: r.commitUrl as string } : {}),
    ...(pr ? { pullRequest: pr } : {}),
    ...(r.reused === true ? { reused: true } : {}),
  }
}

export function readHistory(raw: unknown): DefinitionHistory {
  const r = isObj(raw) ? raw : {}
  const commits = (Array.isArray(r.commits) ? r.commits : []).flatMap((c): HistoryCommit[] =>
    isObj(c) && typeof c.sha === 'string'
      ? [{ sha: c.sha, message: typeof c.message === 'string' ? c.message : '', ...(str(c.author) ? { author: c.author as string } : {}), ...(str(c.date) ? { date: c.date as string } : {}), ...(str(c.url) ? { url: c.url as string } : {}) }]
      : []
  )
  return { home: str(r.home) ?? '', path: str(r.path) ?? '', branch: str(r.branch) ?? '', commits, open: (Array.isArray(r.open) ? r.open : []).flatMap((p) => readPull(p) ?? []) }
}

export async function publishDefinitions(body: PublishRequest, cluster?: string): Promise<PublishResult> {
  return readPublishResult(await bff<unknown>('POST', '/publish', { body, cluster }))
}

export async function getDefinitionHistory(q: { home: string; kind: string; name: string; branch?: string; limit?: number }, cluster?: string): Promise<DefinitionHistory> {
  const query = new URLSearchParams({ home: q.home, kind: q.kind, name: q.name })
  if (q.branch) query.set('branch', q.branch)
  if (q.limit) query.set('limit', String(q.limit))
  return readHistory(await bff<unknown>('GET', '/history', { query, cluster }))
}

/* ─────────────────────────── where a definition lives ─────────────────────────── */

/** The kinds the BFF publishes (publish.go PublishSuffix). */
export const PUBLISHABLE_KINDS = ['WorkflowTemplate', 'CronWorkflow', 'WorkflowEventBinding', 'DurableWorkflow'] as const

export interface DefinitionHead {
  kind?: string
  name?: string
  namespace?: string
  /** `adhar.io/source`: `<owner>/<repo>@<path>`, stamped by an earlier publish. */
  source?: string
}

/** The first document's kind, name, namespace and recorded source; {} when the text does not parse. */
export function definitionHead(text: string): DefinitionHead {
  try {
    const doc = parseAllDocuments(text).map((d) => d.toJS() as unknown).find(isObj)
    if (!doc) return {}
    const md = isObj(doc.metadata) ? doc.metadata : {}
    const anns = isObj(md.annotations) ? md.annotations : {}
    return {
      ...(str(doc.kind) ? { kind: doc.kind as string } : {}),
      ...(str(md.name) ? { name: md.name as string } : {}),
      ...(str(md.namespace) ? { namespace: md.namespace as string } : {}),
      ...(str(anns['adhar.io/source']) ? { source: anns['adhar.io/source'] as string } : {}),
    }
  } catch {
    return {}
  }
}

/** The home an `adhar.io/source` names, from its path: `deploy/base/workflows` is an app's, `automation/workflows` a project's. */
export function homeFromSource(source: string | undefined): string | undefined {
  const m = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\/([A-Za-z0-9][A-Za-z0-9_.-]*)@(.+)$/.exec(source ?? '')
  if (!m || m[1].includes('..') || m[2].includes('..')) return undefined
  if (m[3].startsWith('deploy/base/workflows/')) return `app:${m[1]}/${m[2]}`
  if (m[3].startsWith('automation/workflows/')) return `project:${m[1]}/${m[2]}`
  return undefined
}

/**
 * Homes to offer, best first: the one the definition was published to before,
 * then the project owning its namespace, then the projects in scope. The
 * person may always type another; the server resolves and checks it.
 */
export function suggestHomes(head: DefinitionHead, namespaces: readonly ScopeNamespace[]): string[] {
  const out: string[] = []
  const add = (h: string | undefined) => {
    if (h && !out.includes(h)) out.push(h)
  }
  add(homeFromSource(head.source))
  const owning = namespaces.find((n) => n.namespace === head.namespace)?.project
  add(owning ? `project:${owning}` : undefined)
  for (const n of namespaces) if (n.project) add(`project:${n.project}`)
  return out
}

/** A home the server would parse (the same grammar as publish.ts parseHome), for an early hint only. */
export function homeLooksValid(home: string): boolean {
  if (home.includes('..')) return false
  return /^app:[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(home) || /^project:([A-Za-z0-9][A-Za-z0-9_.-]*\/)?[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(home)
}

/** Why Publish is not offered (null: it is). */
export function publishBlocker(o: { signedIn: boolean; frozen: boolean; errors: number; kind?: string }): string | null {
  if (!o.signedIn) return 'Sign in to publish: the commit is made as you'
  if (o.frozen) return 'The YAML has errors: fix them first'
  if (o.errors > 0) return `Fix ${o.errors} error${o.errors === 1 ? '' : 's'} first`
  if (!o.kind || !(PUBLISHABLE_KINDS as readonly string[]).includes(o.kind)) return `${o.kind ?? 'This document'} is not published to Git from here`
  return null
}
