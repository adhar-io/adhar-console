import { env } from '@adhar/utils'
import { apiServerFetch, type K8sIdentity } from '../k8s/gateway.ts'
import type { ToolDef } from './provider.ts'
import { isName, isNamespace, nodesOf, podNameFor, type WfNode, type WfObject } from '../workflows/model.ts'
import {
  analysisRunRow,
  type AnalysisRunLike,
  appAttention,
  appCounts,
  appRow,
  type ArgoApp,
  clip,
  cronWorkflowRow,
  type CronWorkflowLike,
  duration,
  failingStep,
  type KargoFreight,
  type KargoPromotion,
  type KargoStage,
  freightRow,
  historyRows,
  isProblemResource,
  managedUpdates,
  type KMeta,
  ms,
  newestFirst,
  pipelineOf,
  pipelineRunRow,
  promotionFailed,
  promotionRow,
  pushedCommit,
  replicaSetRevision,
  type ReplicaSetLike,
  resourceRow,
  rolloutAttention,
  rolloutDetail,
  type RolloutLike,
  rolloutSummary,
  shortRev,
  sourceText,
  stageNeedsAttention,
  stageRow,
  stepContainer,
  succeededCondition,
  taskRunRow,
  tektonState,
  type TektonPipelineRun,
  type TektonTaskRun,
  workflowRow,
  type WorkflowLike,
} from './tools-delivery-shapes.ts'

/**
 * Delivery tools — Argo CD, Tekton, Kargo, Argo Workflows and Argo Rollouts,
 * read as the CALLER.
 *
 * ---------------------------------------------------------------------------
 * WHY CRDs AND NOT EACH SYSTEM'S OWN API
 * ---------------------------------------------------------------------------
 * Every system here stores its state in Kubernetes custom resources, and the
 * apiserver is the one place the console can read them as the signed-in user
 * (`apiServerFetch(identity, …)` — their token, or SA + impersonation on a
 * managed control plane). Argo CD's REST API and argo-server are reached with
 * a console-held token, so answering from them would let an agent see past
 * the caller's RBAC. The cost is that a few things only those servers know are
 * missing (Argo CD's field-level diff, its live resource tree of pods), and
 * the tools say so rather than pretending.
 *
 * ---------------------------------------------------------------------------
 * FAILURE IS NEVER EMPTY
 * ---------------------------------------------------------------------------
 * A 401/403 is `{error, denied: true}` — "you cannot see these", never "there
 * are none". A 404 on a LIST path means the CRD is not served on this cluster
 * (`{error, unavailable: true}`); a 404 on one object is `{error, notFound}`.
 * A list with no namespace tries cluster-wide first and, when that is denied,
 * falls back to a narrower namespace the platform defines — it never widens.
 *
 * ---------------------------------------------------------------------------
 * SIZE
 * ---------------------------------------------------------------------------
 * The model's context is small. Every list is capped (and says when it cut),
 * every message is clipped, and logs are a bounded tail.
 */

/* ─────────────────────────── definitions ─────────────────────────── */

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []): ToolDef => ({
  type: 'function',
  function: {
    name,
    description,
    parameters: { type: 'object', properties, ...(required.length ? { required } : {}) },
  },
})

const NS = { type: 'string', description: 'Namespace. Omit to search every namespace you can read.' }
const LIMIT = (def: number, cap: number) => ({ type: 'number', description: `Max rows (default ${def}, cap ${cap})` })
const ARGO_APP_PARAMS = {
  name: { type: 'string', description: 'Argo CD Application name' },
  namespace: { type: 'string', description: "The Application's own namespace (where the CR lives). Omit to look it up." },
}

export const DELIVERY_TOOL_DEFS: ToolDef[] = [
  fn(
    'argocd_apps_list',
    'List Argo CD Applications with sync and health, worst first, plus totals. Filter by Argo CD project, destination namespace, label, or only the out-of-sync/unhealthy ones. Start here for "what is broken in delivery".',
    {
      project: { type: 'string', description: 'Argo CD project (spec.project)' },
      namespace: { type: 'string', description: 'Namespace the Application CRs live in. Omit for all you can read.' },
      destinationNamespace: { type: 'string', description: 'Only apps deploying INTO this namespace' },
      labelSelector: { type: 'string' },
      outOfSync: { type: 'boolean', description: 'Only OutOfSync apps' },
      unhealthy: { type: 'boolean', description: 'Only apps not Healthy, or whose last sync failed' },
      limit: LIMIT(30, 100),
    },
  ),
  fn(
    'argocd_app_history',
    'Deployment history of one Argo CD Application: each synced revision, when, how long it took and who/what triggered it, newest first, plus any sync running now. Use for "when did this last deploy and what changed".',
    { ...ARGO_APP_PARAMS, limit: LIMIT(10, 25) },
    ['name'],
  ),
  fn(
    'argocd_app_resources',
    "The resources an Argo CD Application manages, with each one's sync and health. Only the problem ones (out of sync, unhealthy, needing prune) unless all=true. Pods are not included — follow a Deployment with k8s_workload_health.",
    {
      ...ARGO_APP_PARAMS,
      all: { type: 'boolean', description: 'Include healthy, synced resources too' },
      kind: { type: 'string', description: 'Only this kind, e.g. Deployment' },
      limit: LIMIT(40, 150),
    },
    ['name'],
  ),
  fn(
    'argocd_app_diff',
    'Why an Argo CD Application is out of sync: which managed resources drift from Git (and which need pruning), the revision compared against, comparison/sync errors, per-resource results of the last sync, and the auto-sync policy. Field-level diffs are not available here.',
    ARGO_APP_PARAMS,
    ['name'],
  ),
  fn(
    'pipelineruns_list',
    'Recent Tekton PipelineRuns (CI builds), newest first, with state, duration, task progress and the failure message. Filter by pipeline, namespace, state and age.',
    {
      namespace: NS,
      pipeline: { type: 'string', description: 'Pipeline name' },
      state: { type: 'string', enum: ['failed', 'running', 'succeeded', 'cancelled', 'all'], description: "Default 'all'" },
      sinceHours: { type: 'number', description: 'Only runs started in the last N hours' },
      limit: LIMIT(20, 50),
    },
  ),
  fn(
    'pipelinerun_get',
    'One Tekton PipelineRun broken down by task: each TaskRun\'s state and duration, the failing step with exit code and reason, skipped tasks and results. Follow with taskrun_logs to read the failing step.',
    { namespace: { type: 'string' }, name: { type: 'string', description: 'PipelineRun name' } },
    ['namespace', 'name'],
  ),
  fn(
    'taskrun_logs',
    "Tail of a Tekton step's container log. Give a pipelineRun (its failing TaskRun is chosen) or a taskRun; the failing step is chosen unless you name one. Bounded; pods of old runs may have been pruned.",
    {
      namespace: { type: 'string' },
      pipelineRun: { type: 'string' },
      taskRun: { type: 'string' },
      step: { type: 'string', description: 'Step name (without the step- prefix)' },
      tailLines: { type: 'number', description: 'Default 80, cap 300' },
    },
    ['namespace'],
  ),
  fn(
    'kargo_stages',
    'Kargo promotion stages: the freight (image/commit) each holds now, health, verification result and last promotion, problem stages first. A Kargo project is a namespace.',
    {
      project: { type: 'string', description: 'Kargo project (namespace). Omit for all you can read.' },
      stage: { type: 'string', description: 'Only this stage' },
      unhealthy: { type: 'boolean', description: 'Only stages that are unhealthy or whose verification/promotion failed' },
      limit: LIMIT(40, 100),
    },
  ),
  fn(
    'kargo_freight',
    'Freight available in Kargo — the images, commits and charts a warehouse discovered — newest first, with the stages each is verified in and approved for.',
    {
      project: { type: 'string', description: 'Kargo project (namespace). Omit for all you can read.' },
      warehouse: { type: 'string' },
      limit: LIMIT(15, 40),
    },
  ),
  fn(
    'kargo_promotions',
    'Recent Kargo promotions — which freight moved to which stage, by whom, the commit it pushed, and why it failed — newest first.',
    {
      project: { type: 'string', description: 'Kargo project (namespace). Omit for all you can read.' },
      stage: { type: 'string' },
      failed: { type: 'boolean', description: 'Only failed/errored/aborted promotions' },
      limit: LIMIT(15, 50),
    },
  ),
  fn(
    'workflows_list',
    'Recent Argo Workflows, newest first: phase, template, cron owner, duration, progress and the failure message.',
    {
      namespace: NS,
      phase: { type: 'string', enum: ['Pending', 'Running', 'Succeeded', 'Failed', 'Error', 'all'], description: "Default 'all'" },
      labelSelector: { type: 'string' },
      limit: LIMIT(20, 50),
    },
  ),
  fn(
    'workflow_get',
    "One Argo Workflow: phase and message, node counts, the failing nodes with their messages and pod names (read them with k8s_logs, container 'main'), and what is running now.",
    { namespace: { type: 'string' }, name: { type: 'string' } },
    ['namespace', 'name'],
  ),
  fn(
    'cronworkflows_list',
    'Argo CronWorkflows: schedule, suspended or not, last run time, active runs, success/failure counters and submission errors.',
    { namespace: NS, limit: LIMIT(30, 100) },
  ),
  fn(
    'rollout_status',
    'Argo Rollouts progressive delivery. With a name: strategy, current step, canary weight, stable vs new revision, images, pause reasons, and the AnalysisRuns with each metric\'s result. Without: every Rollout in the namespace, problem ones first.',
    { namespace: { type: 'string' }, name: { type: 'string', description: 'Rollout name; omit to list' } },
    ['namespace'],
  ),
  fn(
    'what_changed',
    'What changed in a namespace in a time window, as one timeline: Argo CD syncs (and failed syncs), new ReplicaSet revisions (Deployments and Rollouts, with images), Kargo promotions, and direct edits to Deployments/ConfigMaps by a person or tool. The first question in any incident.',
    {
      namespace: { type: 'string', description: 'The namespace the app runs in' },
      app: { type: 'string', description: 'Only changes whose name contains this' },
      sinceMinutes: { type: 'number', description: 'Window size, default 180, cap 10080 (7 days)' },
      kargoProject: { type: 'string', description: 'Kargo project to read promotions from; default guessed from the namespace (<project>-<env>)' },
    },
    ['namespace'],
  ),
]

export const DELIVERY_TOOL_NAMES: string[] = DELIVERY_TOOL_DEFS.map((d) => d.function.name)

export const DELIVERY_TOOL_TITLES: Record<string, string> = {
  argocd_apps_list: 'Argo CD applications',
  argocd_app_history: 'Argo CD deployment history',
  argocd_app_resources: 'Argo CD managed resources',
  argocd_app_diff: 'Argo CD drift summary',
  pipelineruns_list: 'Tekton pipeline runs',
  pipelinerun_get: 'Tekton pipeline run breakdown',
  taskrun_logs: 'Tekton step logs',
  kargo_stages: 'Kargo stages',
  kargo_freight: 'Kargo freight',
  kargo_promotions: 'Kargo promotions',
  workflows_list: 'Argo Workflows',
  workflow_get: 'Argo Workflow detail',
  cronworkflows_list: 'Argo CronWorkflows',
  rollout_status: 'Argo Rollouts status',
  what_changed: 'What changed (deploy timeline)',
}

const ALL = DELIVERY_TOOL_NAMES
const CI = ['pipelineruns_list', 'pipelinerun_get', 'taskrun_logs']

/** Which console agents (agui/agents.ts ids) get which tools. */
export const DELIVERY_TOOL_AGENTS: Record<string, string[]> = {
  // Owns GitOps delivery end to end.
  delivery: ALL,
  // Incident triage: "what changed", failed syncs, stuck rollouts, failed jobs.
  sre: ALL,
  // Explains how things get shipped; read the inventory, not the logs.
  platform: ['argocd_apps_list', 'pipelineruns_list', 'kargo_stages', 'kargo_freight', 'workflows_list', 'cronworkflows_list', 'rollout_status', 'what_changed'],
  // A PR's CI result and what it would land on.
  review: [...CI, 'argocd_app_history', 'what_changed'],
  // Scan gates run in Tekton CI; a failed scan task is a security finding.
  security: CI,
  design: ['argocd_apps_list', 'kargo_stages', 'rollout_status'],
}

/** Input patterns for the MCP catalog (values reaching apiserver URL paths). */
const K8S_NAME = '^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$'
export const DELIVERY_TOOL_PATTERNS: Record<string, Record<string, string>> = {
  argocd_apps_list: { namespace: K8S_NAME, destinationNamespace: K8S_NAME },
  argocd_app_history: { name: K8S_NAME, namespace: K8S_NAME },
  argocd_app_resources: { name: K8S_NAME, namespace: K8S_NAME },
  argocd_app_diff: { name: K8S_NAME, namespace: K8S_NAME },
  pipelineruns_list: { namespace: K8S_NAME },
  pipelinerun_get: { namespace: K8S_NAME, name: K8S_NAME },
  taskrun_logs: { namespace: K8S_NAME, pipelineRun: K8S_NAME, taskRun: K8S_NAME },
  kargo_stages: { project: K8S_NAME },
  kargo_freight: { project: K8S_NAME },
  kargo_promotions: { project: K8S_NAME },
  workflows_list: { namespace: K8S_NAME },
  workflow_get: { namespace: K8S_NAME, name: K8S_NAME },
  cronworkflows_list: { namespace: K8S_NAME },
  rollout_status: { namespace: K8S_NAME, name: K8S_NAME },
  what_changed: { namespace: K8S_NAME, kargoProject: K8S_NAME },
}

/* ─────────────────────────── reading ─────────────────────────── */

/** One GET against the apiserver as the caller. Injected in tests. */
export type ApiGet = (path: string, search?: string) => Promise<Response>

export interface DeliveryDeps {
  api?: ApiGet
  now?: () => number
  /** Where the platform's Argo CD Applications live (ARGOCD_NAMESPACE). */
  argocdNamespace?: string
}

type Fail = { ok: false; error: string; status: number; denied?: boolean; unavailable?: boolean; notFound?: boolean }
type Read<T> = { ok: true; body: T; scope?: string; note?: string } | Fail

const ARGO = '/apis/argoproj.io/v1alpha1'
const KARGO = '/apis/kargo.akuity.io/v1alpha1'
const TEKTON_VERSIONS = ['v1', 'v1beta1']

const SYSTEM: Record<string, string> = {
  'argoproj.io': 'Argo (CD / Workflows / Rollouts)',
  'kargo.akuity.io': 'Kargo',
  'tekton.dev': 'Tekton Pipelines',
}

function systemOf(path: string): string {
  const g = /^\/apis\/([^/]+)\//.exec(path)?.[1]
  return g ? SYSTEM[g] ?? g : 'Kubernetes'
}

async function statusBody(res: Response): Promise<{ message?: string; details?: { name?: string } } | null> {
  try {
    return (await res.json()) as { message?: string; details?: { name?: string } }
  } catch {
    return null
  }
}

/**
 * GET + JSON with the failure taxonomy above. `kind` decides what a 404 means:
 * on a list path the resource type is not served (CRD missing); on an object
 * path it is the object, unless the Status says the TYPE is unknown.
 */
async function readJson<T>(api: ApiGet, path: string, search: string, what: string, kind: 'list' | 'get'): Promise<Read<T>> {
  const res = await api(path, search)
  if (res.ok) {
    try {
      return { ok: true, body: (await res.json()) as T }
    } catch {
      return { ok: false, status: res.status, error: `${what}: the apiserver answered with something that is not JSON` }
    }
  }
  const body = await statusBody(res)
  const reason = body?.message ? `: ${clip(body.message, 300)}` : ''
  if (res.status === 401 || res.status === 403) {
    return { ok: false, status: res.status, denied: true, error: `${what} failed (HTTP ${res.status})${reason}` }
  }
  if (res.status === 404) {
    const objectMissing = kind === 'get' && (!!body?.details?.name || /"[^"]+" not found/.test(body?.message ?? ''))
    if (objectMissing) return { ok: false, status: 404, notFound: true, error: `${what}: not found` }
    return {
      ok: false,
      status: 404,
      unavailable: true,
      error: `${what}: ${systemOf(path)} is not installed on this cluster (its API is not served).`,
    }
  }
  return { ok: false, status: res.status, error: `${what} failed (HTTP ${res.status})${reason}` }
}

function failJson(f: Fail, hint?: string): string {
  return JSON.stringify({
    error: f.error,
    ...(f.denied
      ? { denied: true, hint: hint ?? 'The caller lacks permission for this; say so rather than reporting it as empty.' }
      : {}),
    ...(f.unavailable ? { unavailable: true } : {}),
    ...(f.notFound ? { notFound: true, ...(hint ? { hint } : {}) } : {}),
  })
}

interface KList<T> {
  items?: T[]
  metadata?: { continue?: string }
}

/** Upper bound read per list — enough for "recent", bounded for memory. */
const LIST_LIMIT = 500

/**
 * List a namespaced resource. With a namespace: that namespace. Without:
 * cluster-wide, and when THAT is denied, the `fallbackNs` (a namespace the
 * platform defines, never one the model invents) — narrower, never wider.
 */
async function listScoped<T>(
  api: ApiGet,
  base: string,
  resource: string,
  what: string,
  opts: { namespace?: string; fallbackNs?: string[]; labelSelector?: string; fieldSelector?: string } = {},
): Promise<Read<{ items: T[]; truncated: boolean }>> {
  const q = new URLSearchParams({ limit: String(LIST_LIMIT) })
  if (opts.labelSelector) q.set('labelSelector', opts.labelSelector)
  if (opts.fieldSelector) q.set('fieldSelector', opts.fieldSelector)
  const search = `?${q}`
  const one = async (ns: string | undefined) => {
    const path = ns ? `${base}/namespaces/${encodeURIComponent(ns)}/${resource}` : `${base}/${resource}`
    const r = await readJson<KList<T>>(api, path, search, `list ${what}${ns ? ` in ${ns}` : ''}`, 'list')
    if (!r.ok) return r
    return {
      ok: true as const,
      body: { items: r.body.items ?? [], truncated: !!r.body.metadata?.continue },
      scope: ns ? `namespace ${ns}` : 'all namespaces',
    }
  }
  if (opts.namespace) return await one(opts.namespace)
  const wide = await one(undefined)
  if (wide.ok || !wide.denied || !opts.fallbackNs?.length) return wide
  const items: T[] = []
  const scopes: string[] = []
  let truncated = false
  let lastFail: Fail = wide
  for (const ns of [...new Set(opts.fallbackNs)]) {
    const r = await one(ns)
    if (r.ok) {
      items.push(...r.body.items)
      truncated ||= r.body.truncated
      scopes.push(ns)
    } else lastFail = r
  }
  if (!scopes.length) return lastFail.denied ? wide : lastFail
  return {
    ok: true,
    body: { items, truncated },
    scope: `namespace ${scopes.join(', ')}`,
    note: 'You cannot list this across all namespaces, so only the namespaces above were read.',
  }
}

function clamp(v: unknown, def: number, cap: number): number {
  const n = Math.trunc(Number(v))
  return Number.isFinite(n) && n > 0 ? Math.min(n, cap) : def
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

/** Label selectors go in a query string, so only bound them and keep the selector grammar. */
function selector(v: unknown): string | undefined | null {
  const s = str(v)
  if (!s) return undefined
  return s.length <= 500 && /^[A-Za-z0-9._/=!,()\- ]+$/.test(s) ? s : null
}

const invalid = (field: string, value: unknown) =>
  JSON.stringify({ error: `invalid ${field}: ${JSON.stringify(value)} (must be a Kubernetes name)` })

/** Validate optional/required name-like args up front; a `..` must never reach a URL path. */
function checkNames(args: Record<string, unknown>, fields: string[], required: string[] = []): string | null {
  for (const f of [...new Set([...fields, ...required])]) {
    const v = args[f]
    if (v === undefined || v === null || v === '') {
      if (required.includes(f)) return JSON.stringify({ error: `${f} is required` })
      continue
    }
    const ok = f === 'namespace' || f === 'project' || f === 'destinationNamespace' || f === 'kargoProject' ? isNamespace(v) : isName(v)
    if (!ok) return invalid(f, v)
  }
  return null
}

function truncNote(shown: number, total: number, sourceCut: boolean): Record<string, unknown> {
  if (shown >= total && !sourceCut) return {}
  return {
    truncated: true,
    note: sourceCut
      ? `Only the first ${LIST_LIMIT} objects were read from the cluster; narrow by namespace for a complete answer.`
      : `Showing ${shown} of ${total}; narrow the filters or raise limit to see more.`,
  }
}

/* ─────────────────────────── Argo CD ─────────────────────────── */

function argocdNs(deps: DeliveryDeps): string {
  return deps.argocdNamespace ?? (env('ARGOCD_NAMESPACE') || 'argocd')
}

/**
 * Find one Application: in the given namespace; else the platform's Argo CD
 * namespace; else by name across every namespace the caller can list.
 */
async function findApp(api: ApiGet, name: string, ns: string | undefined, deps: DeliveryDeps): Promise<Read<ArgoApp>> {
  const get = (n: string) =>
    readJson<ArgoApp>(api, `${ARGO}/namespaces/${encodeURIComponent(n)}/applications/${encodeURIComponent(name)}`, '', `get Argo CD Application ${n}/${name}`, 'get')
  if (ns) return await get(ns)
  const home = await get(argocdNs(deps))
  if (home.ok || !home.notFound) return home
  const q = new URLSearchParams({ fieldSelector: `metadata.name=${name}`, limit: '10' })
  const wide = await readJson<KList<ArgoApp>>(api, `${ARGO}/applications`, `?${q}`, `find Argo CD Application ${name}`, 'list')
  if (!wide.ok) return home
  const hits = wide.body.items ?? []
  if (hits.length === 1) return { ok: true, body: hits[0] }
  if (hits.length > 1) {
    return {
      ok: false,
      status: 409,
      error: `Several Applications are named ${name} (in ${hits.map((h) => h.metadata?.namespace).join(', ')}); pass namespace.`,
    }
  }
  return home
}

const APP_NOT_FOUND_HINT = 'Check the name with argocd_apps_list, or pass the namespace the Application lives in.'

async function argocdAppsList(api: ApiGet, args: Record<string, unknown>, deps: DeliveryDeps): Promise<string> {
  const bad = checkNames(args, ['namespace', 'destinationNamespace'])
  if (bad) return bad
  const labelSelector = selector(args.labelSelector)
  if (labelSelector === null) return JSON.stringify({ error: 'invalid labelSelector' })
  const limit = clamp(args.limit, 30, 100)
  const r = await listScoped<ArgoApp>(api, ARGO, 'applications', 'Argo CD Applications', {
    namespace: str(args.namespace),
    fallbackNs: [argocdNs(deps)],
    labelSelector,
  })
  if (!r.ok) return failJson(r, r.denied ? 'You cannot read Argo CD Applications here. Try passing the namespace your team’s Applications live in.' : undefined)
  const project = str(args.project)
  const dest = str(args.destinationNamespace)
  const scoped = r.body.items.filter((a) => (!project || a.spec?.project === project) && (!dest || a.spec?.destination?.namespace === dest))
  const filtered = scoped.filter((a) => {
    if (args.outOfSync === true && a.status?.sync?.status !== 'OutOfSync') return false
    if (args.unhealthy === true) {
      const op = a.status?.operationState?.phase
      if (a.status?.health?.status === 'Healthy' && op !== 'Failed' && op !== 'Error') return false
    }
    return true
  })
  filtered.sort((a, b) => appAttention(a) - appAttention(b) || (a.metadata?.name ?? '').localeCompare(b.metadata?.name ?? ''))
  const shown = filtered.slice(0, limit)
  return JSON.stringify({
    scope: r.scope,
    ...(r.note ? { scopeNote: r.note } : {}),
    total: scoped.length,
    counts: appCounts(scoped),
    matched: filtered.length,
    apps: shown.map(appRow),
    ...truncNote(shown.length, filtered.length, r.body.truncated),
  })
}

async function argocdAppHistory(api: ApiGet, args: Record<string, unknown>, deps: DeliveryDeps, now: number): Promise<string> {
  const bad = checkNames(args, ['namespace'], ['name'])
  if (bad) return bad
  const r = await findApp(api, String(args.name), str(args.namespace), deps)
  if (!r.ok) return failJson(r, APP_NOT_FOUND_HINT)
  const app = r.body
  const limit = clamp(args.limit, 10, 25)
  const all = app.status?.history ?? []
  const op = app.status?.operationState
  return JSON.stringify({
    application: app.metadata?.name,
    namespace: app.metadata?.namespace,
    source: sourceText(app.spec?.source ?? app.spec?.sources?.[0]),
    currentRevision: shortRev(app.status?.sync?.revision ?? app.status?.sync?.revisions?.[0]),
    sync: app.status?.sync?.status,
    health: app.status?.health?.status,
    ...(op
      ? {
        lastOperation: {
          phase: op.phase,
          startedAt: op.startedAt,
          finishedAt: op.finishedAt,
          ...(op.startedAt ? { took: duration(op.startedAt, op.finishedAt, now) } : {}),
          revision: shortRev(op.syncResult?.revision ?? op.operation?.sync?.revision),
          initiatedBy: op.operation?.initiatedBy?.username ?? (op.operation?.initiatedBy?.automated ? 'automated sync' : undefined),
          ...(op.message && op.phase !== 'Succeeded' ? { message: clip(op.message, 300) } : {}),
        },
      }
      : {}),
    count: all.length,
    history: historyRows(app, limit, now),
    ...(all.length > limit ? { truncated: true, note: `Showing the ${limit} newest of ${all.length} entries.` } : {}),
    authors:
      'Argo CD records who triggered a sync (initiatedBy), not who wrote the commit. For commit authors and messages, read the source repo with git_commits. Failed syncs never appear in history — see lastOperation.',
  })
}

async function argocdAppResources(api: ApiGet, args: Record<string, unknown>, deps: DeliveryDeps): Promise<string> {
  const bad = checkNames(args, ['namespace'], ['name'])
  if (bad) return bad
  const r = await findApp(api, String(args.name), str(args.namespace), deps)
  if (!r.ok) return failJson(r, APP_NOT_FOUND_HINT)
  const app = r.body
  const limit = clamp(args.limit, 40, 150)
  const kind = str(args.kind)?.toLowerCase()
  const all = (app.status?.resources ?? []).filter((x) => !kind || (x.kind ?? '').toLowerCase() === kind)
  const byHealth: Record<string, number> = {}
  for (const x of all) {
    const h = x.health?.status ?? 'n/a'
    byHealth[h] = (byHealth[h] ?? 0) + 1
  }
  const rows = (args.all === true ? all : all.filter(isProblemResource))
    .sort((a, b) => Number(isProblemResource(b)) - Number(isProblemResource(a)) || `${a.kind}/${a.name}`.localeCompare(`${b.kind}/${b.name}`))
  const shown = rows.slice(0, limit)
  return JSON.stringify({
    application: app.metadata?.name,
    namespace: app.metadata?.namespace,
    sync: app.status?.sync?.status,
    health: app.status?.health?.status,
    counts: {
      total: all.length,
      outOfSync: all.filter((x) => x.status === 'OutOfSync').length,
      requiresPruning: all.filter((x) => x.requiresPruning).length,
      byHealth,
    },
    showing: args.all === true ? 'all' : 'problems only',
    resources: shown.map(resourceRow),
    ...(rows.length > shown.length ? { truncated: true, note: `Showing ${shown.length} of ${rows.length}.` } : {}),
    ...(args.all !== true && rows.length === 0 ? { summary: 'Every managed resource is synced and healthy.' } : {}),
  })
}

async function argocdAppDiff(api: ApiGet, args: Record<string, unknown>, deps: DeliveryDeps): Promise<string> {
  const bad = checkNames(args, ['namespace'], ['name'])
  if (bad) return bad
  const r = await findApp(api, String(args.name), str(args.namespace), deps)
  if (!r.ok) return failJson(r, APP_NOT_FOUND_HINT)
  const app = r.body
  const st = app.status ?? {}
  const drift = (st.resources ?? []).filter((x) => x.status === 'OutOfSync' || x.requiresPruning)
  const op = st.operationState
  const failedResults = (op?.syncResult?.resources ?? []).filter((x) => x.status && x.status !== 'Synced' && x.status !== 'Pruned')
  const comparedTo = st.sync?.comparedTo?.source ?? st.sync?.comparedTo?.sources?.[0]
  const auto = app.spec?.syncPolicy?.automated
  return JSON.stringify({
    application: app.metadata?.name,
    namespace: app.metadata?.namespace,
    sync: st.sync?.status,
    health: st.health?.status,
    comparedTo: {
      source: sourceText(comparedTo),
      revision: shortRev(st.sync?.revision ?? st.sync?.revisions?.[0]),
      ...(st.reconciledAt ? { at: st.reconciledAt } : {}),
    },
    autoSync: auto ? { enabled: true, prune: !!auto.prune, selfHeal: !!auto.selfHeal } : { enabled: false },
    ...(app.spec?.ignoreDifferences?.length ? { ignoreDifferencesRules: app.spec.ignoreDifferences.length } : {}),
    drifted: drift.slice(0, 40).map((x) => ({
      resource: `${x.kind}/${x.name}`,
      ...(x.namespace ? { namespace: x.namespace } : {}),
      ...(x.requiresPruning ? { change: 'exists live but not in Git (prune)' } : x.health?.status === 'Missing' ? { change: 'in Git but missing live' } : { change: 'live differs from Git' }),
    })),
    driftCount: drift.length,
    ...((st.conditions ?? []).length ? { conditions: (st.conditions ?? []).slice(0, 8).map((c) => `${c.type}: ${clip(c.message, 240) ?? ''}`) } : {}),
    ...(op
      ? {
        lastSync: {
          phase: op.phase,
          finishedAt: op.finishedAt,
          revision: shortRev(op.syncResult?.revision),
          ...(op.message && op.phase !== 'Succeeded' ? { message: clip(op.message, 300) } : {}),
          ...(failedResults.length
            ? { failedResources: failedResults.slice(0, 15).map((x) => ({ resource: `${x.kind}/${x.name}`, status: x.status, message: clip(x.message, 200) })) }
            : {}),
        },
      }
      : {}),
    note: 'Field-level diffs come from Argo CD\'s own API, which is not read as you; this lists WHICH resources drift. Read the live object with k8s_get and the desired one from Git (git_file) to compare fields.',
  })
}

/* ─────────────────────────── Tekton ─────────────────────────── */

/** Tekton v1 first, v1beta1 for older installs. */
async function tektonList<T>(api: ApiGet, resource: string, what: string, opts: Parameters<typeof listScoped>[4]) {
  let r: Awaited<ReturnType<typeof listScoped<T>>> | undefined
  for (const v of TEKTON_VERSIONS) {
    r = await listScoped<T>(api, `/apis/tekton.dev/${v}`, resource, what, opts)
    if (r.ok || !r.unavailable) return r
  }
  return r!
}

async function tektonGet<T>(api: ApiGet, ns: string, resource: string, name: string, what: string): Promise<Read<T>> {
  let r: Read<T> | undefined
  for (const v of TEKTON_VERSIONS) {
    r = await readJson<T>(api, `/apis/tekton.dev/${v}/namespaces/${encodeURIComponent(ns)}/${resource}/${encodeURIComponent(name)}`, '', what, 'get')
    if (r.ok || !(r as Fail).unavailable) return r
  }
  return r!
}

async function pipelineRunsList(api: ApiGet, args: Record<string, unknown>, now: number): Promise<string> {
  const bad = checkNames(args, ['namespace'])
  if (bad) return bad
  const limit = clamp(args.limit, 20, 50)
  const r = await tektonList<TektonPipelineRun>(api, 'pipelineruns', 'Tekton PipelineRuns', { namespace: str(args.namespace) })
  if (!r.ok) return failJson(r, r.denied ? 'You cannot list PipelineRuns across the cluster; pass the namespace your pipelines run in.' : undefined)
  const pipeline = str(args.pipeline)
  const want = ['failed', 'running', 'succeeded', 'cancelled'].includes(String(args.state)) ? String(args.state) : 'all'
  const since = Number(args.sinceHours) > 0 ? now - Number(args.sinceHours) * 3_600_000 : undefined
  const inScope = r.body.items.filter((p) => {
    if (pipeline && pipelineOf(p) !== pipeline && p.spec?.pipelineRef?.name !== pipeline) return false
    if (since !== undefined && (ms(p.status?.startTime ?? p.metadata?.creationTimestamp) ?? 0) < since) return false
    return true
  })
  const counts: Record<string, number> = { succeeded: 0, failed: 0, running: 0, cancelled: 0, pending: 0 }
  for (const p of inScope) counts[tektonState(p.status?.conditions)]++
  const matched = inScope.filter((p) => {
    const s = tektonState(p.status?.conditions)
    return want === 'all' || s === want || (want === 'running' && s === 'pending')
  }).sort(newestFirst)
  const shown = matched.slice(0, limit)
  return JSON.stringify({
    scope: r.scope,
    total: inScope.length,
    counts,
    matched: matched.length,
    runs: shown.map((p) => pipelineRunRow(p, now)),
    ...truncNote(shown.length, matched.length, r.body.truncated),
  })
}

async function listTaskRuns(api: ApiGet, ns: string, pipelineRun: string) {
  return await tektonList<TektonTaskRun>(api, 'taskruns', `TaskRuns of ${pipelineRun}`, {
    namespace: ns,
    labelSelector: `tekton.dev/pipelineRun=${pipelineRun}`,
  })
}

async function pipelineRunGet(api: ApiGet, args: Record<string, unknown>, now: number): Promise<string> {
  const bad = checkNames(args, [], ['namespace', 'name'])
  if (bad) return bad
  const ns = String(args.namespace)
  const name = String(args.name)
  const r = await tektonGet<TektonPipelineRun>(api, ns, 'pipelineruns', name, `get PipelineRun ${ns}/${name}`)
  if (!r.ok) return failJson(r, r.notFound ? 'List recent runs with pipelineruns_list.' : undefined)
  const run = r.body
  const trs = await listTaskRuns(api, ns, name)
  const order = (tr: TektonTaskRun) => ms(tr.status?.startTime ?? tr.metadata?.creationTimestamp) ?? 0
  const tasks = trs.ok ? [...trs.body.items].sort((a, b) => order(a) - order(b)) : []
  const failed = tasks.filter((t) => tektonState(t.status?.conditions) === 'failed')
  const c = succeededCondition(run.status?.conditions)
  const params = (run.spec?.params ?? []).slice(0, 12).map((p) => ({
    name: p.name,
    value: clip(typeof p.value === 'string' ? p.value : JSON.stringify(p.value), 120),
  }))
  return JSON.stringify({
    ...pipelineRunRow(run, now),
    ...(c?.message ? { message: clip(c.message, 400) } : {}),
    ...(params.length ? { params } : {}),
    ...(trs.ok
      ? { tasks: tasks.slice(0, 30).map((t) => taskRunRow(t, now)), ...(tasks.length > 30 ? { tasksTruncated: tasks.length } : {}) }
      : { tasksError: trs.error, ...(trs.denied ? { denied: true } : {}) }),
    ...(run.status?.skippedTasks?.length ? { skipped: run.status.skippedTasks.slice(0, 15).map((s) => `${s.name}${s.reason ? ` (${s.reason})` : ''}`) } : {}),
    ...(run.status?.results?.length
      ? { results: run.status.results.slice(0, 10).map((x) => ({ name: x.name, value: clip(typeof x.value === 'string' ? x.value : JSON.stringify(x.value), 160) })) }
      : {}),
    ...(failed.length ? { next: `Read the failing step with taskrun_logs (namespace ${ns}, taskRun ${failed[0].metadata?.name}).` } : {}),
  })
}

const MAX_LOG_CHARS = 6000

async function taskRunLogs(api: ApiGet, args: Record<string, unknown>): Promise<string> {
  const bad = checkNames(args, ['pipelineRun', 'taskRun'], ['namespace'])
  if (bad) return bad
  if (!args.pipelineRun && !args.taskRun) return JSON.stringify({ error: 'Pass pipelineRun or taskRun.' })
  const ns = String(args.namespace)
  let tr: TektonTaskRun | undefined
  if (args.taskRun) {
    const r = await tektonGet<TektonTaskRun>(api, ns, 'taskruns', String(args.taskRun), `get TaskRun ${ns}/${args.taskRun}`)
    if (!r.ok) return failJson(r)
    tr = r.body
  } else {
    const r = await listTaskRuns(api, ns, String(args.pipelineRun))
    if (!r.ok) return failJson(r)
    const all = r.body.items
    if (!all.length) return JSON.stringify({ error: `No TaskRuns found for PipelineRun ${ns}/${args.pipelineRun}.`, notFound: true })
    tr = all.find((t) => tektonState(t.status?.conditions) === 'failed') ??
      all.find((t) => tektonState(t.status?.conditions) === 'running') ??
      [...all].sort(newestFirst)[0]
  }
  const steps = tr.status?.steps ?? []
  const wanted = str(args.step)?.replace(/^step-/, '')
  const step = wanted ? steps.find((s) => s.name === wanted) : failingStep(tr) ?? steps.at(-1)
  if (!step) {
    return JSON.stringify({
      error: wanted ? `TaskRun ${tr.metadata?.name} has no step ${wanted}; steps: ${steps.map((s) => s.name).join(', ')}` : `TaskRun ${tr.metadata?.name} has not started any steps.`,
    })
  }
  const pod = tr.status?.podName
  const container = stepContainer(step)
  if (!pod || !container) return JSON.stringify({ error: `TaskRun ${tr.metadata?.name} has no pod yet.` })
  const tail = clamp(args.tailLines, 80, 300)
  const q = new URLSearchParams({ container, tailLines: String(tail) })
  const res = await api(`/api/v1/namespaces/${encodeURIComponent(ns)}/pods/${encodeURIComponent(pod)}/log`, `?${q}`)
  const header = {
    taskRun: tr.metadata?.name,
    task: tr.metadata?.labels?.['tekton.dev/pipelineTask'],
    step: step.name,
    pod,
    container,
    ...(step.terminated ? { exitCode: step.terminated.exitCode, reason: step.terminated.reason } : {}),
  }
  if (!res.ok) {
    if (res.status === 404 || res.status === 400) {
      return JSON.stringify({
        ...header,
        error: `The logs for this step are gone (HTTP ${res.status}): the pod was pruned or the container never started.`,
        gone: true,
        hint: 'Tekton prunes old pods. Look at the failed step\'s exit code and the TaskRun message from pipelinerun_get instead.',
      })
    }
    const body = await statusBody(res)
    const denied = res.status === 401 || res.status === 403
    return JSON.stringify({
      ...header,
      error: `read logs failed (HTTP ${res.status})${body?.message ? `: ${clip(body.message, 200)}` : ''}`,
      ...(denied ? { denied: true, hint: 'The caller lacks permission to read pod logs here; say so.' } : {}),
    })
  }
  const text = await res.text()
  const cut = text.length > MAX_LOG_CHARS
  return JSON.stringify({
    ...header,
    tailLines: tail,
    ...(cut ? { truncated: true, note: `Only the last ${MAX_LOG_CHARS} characters are shown.` } : {}),
    log: (cut ? text.slice(-MAX_LOG_CHARS) : text) || '(no output)',
  })
}

/* ─────────────────────────── Kargo ─────────────────────────── */

async function kargoStages(api: ApiGet, args: Record<string, unknown>): Promise<string> {
  const bad = checkNames(args, ['project', 'stage'])
  if (bad) return bad
  const project = str(args.project)
  const limit = clamp(args.limit, 40, 100)
  const r = await listScoped<KargoStage>(api, KARGO, 'stages', 'Kargo Stages', { namespace: project })
  if (!r.ok) return failJson(r, r.denied ? 'You cannot list Kargo stages across projects; pass project (the Kargo project namespace).' : undefined)
  const freights = await listScoped<KargoFreight>(api, KARGO, 'freights', 'Kargo Freight', { namespace: project })
  const byId = new Map<string, KargoFreight>()
  if (freights.ok) for (const f of freights.body.items) if (f.metadata?.name) byId.set(f.metadata.name, f)
  const stage = str(args.stage)
  const scoped = r.body.items.filter((s) => !stage || s.metadata?.name === stage)
  const matched = scoped.filter((s) => args.unhealthy !== true || stageNeedsAttention(s))
  matched.sort((a, b) =>
    Number(stageNeedsAttention(b)) - Number(stageNeedsAttention(a)) ||
    `${a.metadata?.namespace}/${a.metadata?.name}`.localeCompare(`${b.metadata?.namespace}/${b.metadata?.name}`)
  )
  const shown = matched.slice(0, limit)
  return JSON.stringify({
    scope: r.scope,
    total: scoped.length,
    needingAttention: scoped.filter(stageNeedsAttention).length,
    stages: shown.map((s) => stageRow(s, byId)),
    ...truncNote(shown.length, matched.length, r.body.truncated),
    ...(!freights.ok ? { freightNote: `Freight details unavailable: ${freights.error}` } : {}),
  })
}

async function kargoFreight(api: ApiGet, args: Record<string, unknown>): Promise<string> {
  const bad = checkNames(args, ['project', 'warehouse'])
  if (bad) return bad
  const limit = clamp(args.limit, 15, 40)
  const r = await listScoped<KargoFreight>(api, KARGO, 'freights', 'Kargo Freight', { namespace: str(args.project) })
  if (!r.ok) return failJson(r, r.denied ? 'You cannot list Kargo freight across projects; pass project.' : undefined)
  const wh = str(args.warehouse)
  const matched = r.body.items.filter((f) => !wh || (f.warehouse ?? f.origin?.name) === wh).sort(newestFirst)
  const shown = matched.slice(0, limit)
  return JSON.stringify({
    scope: r.scope,
    total: matched.length,
    freight: shown.map(freightRow),
    ...truncNote(shown.length, matched.length, r.body.truncated),
  })
}

async function kargoPromotions(api: ApiGet, args: Record<string, unknown>, now: number): Promise<string> {
  const bad = checkNames(args, ['project', 'stage'])
  if (bad) return bad
  const limit = clamp(args.limit, 15, 50)
  const r = await listScoped<KargoPromotion>(api, KARGO, 'promotions', 'Kargo Promotions', { namespace: str(args.project) })
  if (!r.ok) return failJson(r, r.denied ? 'You cannot list Kargo promotions across projects; pass project.' : undefined)
  const stage = str(args.stage)
  const scoped = r.body.items.filter((p) => !stage || p.spec?.stage === stage)
  const matched = scoped.filter((p) => args.failed !== true || promotionFailed(p)).sort(newestFirst)
  const shown = matched.slice(0, limit)
  const counts: Record<string, number> = {}
  for (const p of scoped) counts[p.status?.phase ?? 'Pending'] = (counts[p.status?.phase ?? 'Pending'] ?? 0) + 1
  return JSON.stringify({
    scope: r.scope,
    total: scoped.length,
    counts,
    promotions: shown.map((p) => promotionRow(p, now)),
    ...truncNote(shown.length, matched.length, r.body.truncated),
  })
}

/* ─────────────────────────── Argo Workflows ─────────────────────────── */

async function workflowsList(api: ApiGet, args: Record<string, unknown>, now: number): Promise<string> {
  const bad = checkNames(args, ['namespace'])
  if (bad) return bad
  const labelSelector = selector(args.labelSelector)
  if (labelSelector === null) return JSON.stringify({ error: 'invalid labelSelector' })
  const limit = clamp(args.limit, 20, 50)
  const r = await listScoped<WorkflowLike>(api, ARGO, 'workflows', 'Argo Workflows', { namespace: str(args.namespace), labelSelector })
  if (!r.ok) return failJson(r, r.denied ? 'You cannot list Workflows across the cluster; pass the namespace.' : undefined)
  const phase = ['Pending', 'Running', 'Succeeded', 'Failed', 'Error'].includes(String(args.phase)) ? String(args.phase) : undefined
  const counts: Record<string, number> = {}
  for (const w of r.body.items) counts[w.status?.phase ?? 'Pending'] = (counts[w.status?.phase ?? 'Pending'] ?? 0) + 1
  const matched = r.body.items.filter((w) => !phase || (w.status?.phase ?? 'Pending') === phase).sort(newestFirst)
  const shown = matched.slice(0, limit)
  return JSON.stringify({
    scope: r.scope,
    total: r.body.items.length,
    counts,
    workflows: shown.map((w) => workflowRow(w, now)),
    ...truncNote(shown.length, matched.length, r.body.truncated),
  })
}

const NODE_FAILED = new Set(['Failed', 'Error'])
const LEAF_TYPES = new Set(['Pod', 'Container', 'HTTP', 'Plugin', 'Suspend'])

async function workflowGet(api: ApiGet, args: Record<string, unknown>, now: number): Promise<string> {
  const bad = checkNames(args, [], ['namespace', 'name'])
  if (bad) return bad
  const ns = String(args.namespace)
  const name = String(args.name)
  const r = await readJson<WfObject & WorkflowLike>(
    api,
    `${ARGO}/namespaces/${encodeURIComponent(ns)}/workflows/${encodeURIComponent(name)}`,
    '',
    `get Workflow ${ns}/${name}`,
    'get',
  )
  if (!r.ok) return failJson(r, r.notFound ? 'It may have been archived or garbage-collected; list recent runs with workflows_list.' : undefined)
  const w = r.body
  const nodes = await nodesOf(w)
  const base = workflowRow(w, now)
  if (nodes === null) {
    return JSON.stringify({
      ...base,
      ...(w.status?.message ? { message: clip(w.status.message, 400) } : {}),
      nodesNote: 'This workflow\'s node status is offloaded to the workflow archive, which is not read as you; only the summary is available.',
    })
  }
  const list = Object.values(nodes)
  const byPhase: Record<string, number> = {}
  for (const n of list) byPhase[n.phase ?? 'Pending'] = (byPhase[n.phase ?? 'Pending'] ?? 0) + 1
  const format = w.metadata?.annotations?.['workflows.argoproj.io/pod-name-format']
  const row = (n: WfNode) => {
    const pod = n.type === 'Pod' ? podNameFor(name, n, format) : null
    return {
      node: n.displayName ?? n.name,
      type: n.type,
      phase: n.phase,
      template: n.templateName ?? n.templateRef?.template,
      ...(n.startedAt ? { duration: duration(n.startedAt, n.finishedAt, now) } : {}),
      ...(n.message ? { message: clip(n.message, 240) } : {}),
      ...(pod ? { pod } : {}),
    }
  }
  const failing = list.filter((n) => NODE_FAILED.has(n.phase ?? '') && LEAF_TYPES.has(n.type ?? ''))
    .sort((a, b) => (ms(a.finishedAt) ?? 0) - (ms(b.finishedAt) ?? 0))
  const running = list.filter((n) => n.phase === 'Running' && LEAF_TYPES.has(n.type ?? ''))
  return JSON.stringify({
    ...base,
    ...(w.status?.message ? { message: clip(w.status.message, 400) } : {}),
    nodes: { total: list.length, byPhase },
    ...(failing.length ? { failing: failing.slice(0, 10).map(row), ...(failing.length > 10 ? { failingTruncated: failing.length } : {}) } : {}),
    ...(running.length ? { running: running.slice(0, 10).map(row) } : {}),
    ...(failing.some((n) => n.type === 'Pod') ? { next: "Read a failing pod's output with k8s_logs (container 'main'); its pod may already be deleted." } : {}),
  })
}

async function cronWorkflowsList(api: ApiGet, args: Record<string, unknown>): Promise<string> {
  const bad = checkNames(args, ['namespace'])
  if (bad) return bad
  const limit = clamp(args.limit, 30, 100)
  const r = await listScoped<CronWorkflowLike>(api, ARGO, 'cronworkflows', 'Argo CronWorkflows', { namespace: str(args.namespace) })
  if (!r.ok) return failJson(r, r.denied ? 'You cannot list CronWorkflows across the cluster; pass the namespace.' : undefined)
  const rows = r.body.items.map(cronWorkflowRow)
    .sort((a, b) => Number(!!b.errors) - Number(!!a.errors) || String(a.name).localeCompare(String(b.name)))
  const shown = rows.slice(0, limit)
  return JSON.stringify({
    scope: r.scope,
    total: rows.length,
    suspended: rows.filter((x) => x.suspended).length,
    cronWorkflows: shown,
    ...truncNote(shown.length, rows.length, r.body.truncated),
  })
}

/* ─────────────────────────── Argo Rollouts ─────────────────────────── */

async function rolloutStatus(api: ApiGet, args: Record<string, unknown>): Promise<string> {
  const bad = checkNames(args, ['name'], ['namespace'])
  if (bad) return bad
  const ns = String(args.namespace)
  const name = str(args.name)
  if (!name) {
    const r = await listScoped<RolloutLike>(api, ARGO, 'rollouts', 'Argo Rollouts', { namespace: ns })
    if (!r.ok) return failJson(r)
    const sorted = [...r.body.items].sort((a, b) => rolloutAttention(a) - rolloutAttention(b) || (a.metadata?.name ?? '').localeCompare(b.metadata?.name ?? ''))
    return JSON.stringify({
      namespace: ns,
      total: sorted.length,
      rollouts: sorted.slice(0, 30).map(rolloutSummary),
      ...truncNote(Math.min(30, sorted.length), sorted.length, r.body.truncated),
    })
  }
  const r = await readJson<RolloutLike>(api, `${ARGO}/namespaces/${encodeURIComponent(ns)}/rollouts/${encodeURIComponent(name)}`, '', `get Rollout ${ns}/${name}`, 'get')
  if (!r.ok) return failJson(r, r.notFound ? 'List the namespace\'s Rollouts with rollout_status without a name.' : undefined)
  const runs = await listScoped<AnalysisRunLike>(api, ARGO, 'analysisruns', `AnalysisRuns in ${ns}`, { namespace: ns })
  const mine = runs.ok
    ? runs.body.items.filter((a) => (a.metadata?.ownerReferences ?? []).some((o) => o.kind === 'Rollout' && o.name === name)).sort(newestFirst)
    : []
  return JSON.stringify({
    ...rolloutDetail(r.body),
    ...(runs.ok
      ? { analysisRuns: mine.slice(0, 5).map(analysisRunRow), ...(mine.length > 5 ? { olderAnalysisRuns: mine.length - 5 } : {}) }
      : { analysisRunsError: runs.error, ...(runs.denied ? { denied: true } : {}) }),
  })
}

/* ─────────────────────────── what_changed ─────────────────────────── */

interface Change {
  at: string
  source: 'argocd' | 'replicaset' | 'kargo' | 'edit'
  what: string
  detail?: Record<string, unknown>
}

type SourceState = 'ok' | 'denied' | 'unavailable' | 'error'

function stateOf<T>(r: Read<T>): SourceState {
  if (r.ok) return 'ok'
  return r.denied ? 'denied' : r.unavailable ? 'unavailable' : 'error'
}

async function whatChanged(api: ApiGet, args: Record<string, unknown>, deps: DeliveryDeps, now: number): Promise<string> {
  const bad = checkNames(args, ['kargoProject'], ['namespace'])
  if (bad) return bad
  const ns = String(args.namespace)
  const app = str(args.app)?.toLowerCase()
  const minutes = clamp(args.sinceMinutes, 180, 10_080)
  const from = now - minutes * 60_000
  const inWindow = (t: string | undefined) => {
    const v = ms(t)
    return v !== undefined && v >= from && v <= now
  }
  const named = (...names: Array<string | undefined>) => !app || names.some((n) => (n ?? '').toLowerCase().includes(app))
  // `<project>-<env>` is how the platform names a project's environments.
  const guessedProject = ns.includes('-') ? ns.slice(0, ns.lastIndexOf('-')) : ns
  const kargoNs = str(args.kargoProject)

  const [apps, rss, promos, deploys, cms] = await Promise.all([
    listScoped<ArgoApp>(api, ARGO, 'applications', 'Argo CD Applications', { fallbackNs: [argocdNs(deps), ns] }),
    listScoped<ReplicaSetLike>(api, '/apis/apps/v1', 'replicasets', `ReplicaSets in ${ns}`, { namespace: ns }),
    listScoped<KargoPromotion>(api, KARGO, 'promotions', 'Kargo Promotions', { namespace: kargoNs, fallbackNs: [guessedProject] }),
    listScoped<{ metadata?: KMeta }>(api, '/apis/apps/v1', 'deployments', `Deployments in ${ns}`, { namespace: ns }),
    listScoped<{ metadata?: KMeta }>(api, '/api/v1', 'configmaps', `ConfigMaps in ${ns}`, { namespace: ns }),
  ])

  const changes: Change[] = []

  if (apps.ok) {
    for (const a of apps.body.items) {
      if (a.spec?.destination?.namespace !== ns || !named(a.metadata?.name)) continue
      for (const h of a.status?.history ?? []) {
        if (!inWindow(h.deployedAt)) continue
        changes.push({
          at: h.deployedAt!,
          source: 'argocd',
          what: `Argo CD synced ${a.metadata?.name} to ${shortRev(h.revision ?? h.revisions?.[0]) ?? '?'}`,
          detail: {
            application: a.metadata?.name,
            ...(h.initiatedBy?.username ? { by: h.initiatedBy.username } : h.initiatedBy?.automated ? { by: 'automated sync' } : {}),
            source: sourceText(h.source ?? h.sources?.[0]),
          },
        })
      }
      const op = a.status?.operationState
      if (op && (op.phase === 'Failed' || op.phase === 'Error') && inWindow(op.finishedAt ?? op.startedAt)) {
        changes.push({
          at: (op.finishedAt ?? op.startedAt)!,
          source: 'argocd',
          what: `Argo CD sync of ${a.metadata?.name} ${op.phase === 'Error' ? 'errored' : 'failed'}`,
          detail: { application: a.metadata?.name, message: clip(op.message, 240), revision: shortRev(op.syncResult?.revision ?? op.operation?.sync?.revision) },
        })
      }
    }
  }

  if (rss.ok) {
    for (const rs of rss.body.items) {
      const owner = rs.metadata?.ownerReferences?.[0]
      if (!inWindow(rs.metadata?.creationTimestamp) || !named(owner?.name, rs.metadata?.name)) continue
      changes.push({
        at: rs.metadata!.creationTimestamp!,
        source: 'replicaset',
        what: `New revision ${replicaSetRevision(rs) ?? '?'} of ${owner ? `${owner.kind}/${owner.name}` : `ReplicaSet/${rs.metadata?.name}`}`,
        detail: {
          replicaSet: rs.metadata?.name,
          images: (rs.spec?.template?.spec?.containers ?? []).map((c) => c.image).filter(Boolean).slice(0, 5),
        },
      })
    }
  }

  if (promos.ok) {
    for (const p of promos.body.items) {
      const pns = p.metadata?.namespace ?? ''
      // Promotions of THIS namespace's Kargo project: the one named, or the `<project>-<env>` guess.
      const ours = kargoNs ? pns === kargoNs : pns === guessedProject || pns === ns
      const t = p.status?.finishedAt ?? p.metadata?.creationTimestamp
      if (!ours || !inWindow(t) || !named(p.spec?.stage, p.status?.freight?.origin?.name, p.metadata?.name)) continue
      changes.push({
        at: t!,
        source: 'kargo',
        what: `Kargo promotion to ${p.spec?.stage ?? '?'} ${(p.status?.phase ?? 'Pending').toLowerCase()}`,
        detail: {
          promotion: p.metadata?.name,
          project: pns,
          freight: p.spec?.freight?.slice(0, 12),
          ...(p.status?.freight?.origin?.name ? { origin: p.status.freight.origin.name } : {}),
          ...(p.metadata?.annotations?.['kargo.akuity.io/create-actor'] ? { by: p.metadata.annotations['kargo.akuity.io/create-actor'] } : {}),
          ...(pushedCommit(p.status?.state) ? { commit: pushedCommit(p.status?.state) } : {}),
          ...(promotionFailed(p) && p.status?.message ? { message: clip(p.status.message, 200) } : {}),
        },
      })
    }
  }

  for (const [r, kind] of [[deploys, 'Deployment'], [cms, 'ConfigMap']] as const) {
    if (!r.ok) continue
    for (const o of r.body.items) {
      if (!named(o.metadata?.name)) continue
      for (const u of managedUpdates(o.metadata, from, now)) {
        changes.push({
          at: u.time,
          source: 'edit',
          what: `${kind}/${o.metadata?.name} changed by ${u.manager}`,
          detail: { operation: u.operation },
        })
      }
    }
  }

  const sources = {
    argocd: stateOf(apps),
    replicasets: stateOf(rss),
    kargo: stateOf(promos),
    deployments: stateOf(deploys),
    configmaps: stateOf(cms),
  }
  const states = Object.values(sources)
  if (!states.includes('ok')) {
    const denied = states.includes('denied')
    return JSON.stringify({
      error: `Could not read anything about namespace ${ns}.`,
      sources,
      ...(denied ? { denied: true, hint: 'The caller lacks permission to read this namespace; say so rather than reporting no changes.' } : {}),
    })
  }
  changes.sort((a, b) => (ms(b.at) ?? 0) - (ms(a.at) ?? 0))
  const cap = 40
  return JSON.stringify({
    namespace: ns,
    window: { from: new Date(from).toISOString(), to: new Date(now).toISOString(), minutes },
    ...(app ? { filter: app } : {}),
    sources,
    count: changes.length,
    changes: changes.slice(0, cap),
    ...(changes.length > cap ? { truncated: true, note: `Showing the ${cap} newest of ${changes.length}; narrow the window or filter by app.` } : {}),
    ...(states.some((s) => s !== 'ok')
      ? { caveat: 'Some sources could not be read (see sources); the timeline is incomplete, not empty for those.' }
      : {}),
    ...(changes.length === 0 ? { summary: `Nothing changed in ${ns} in the last ${minutes} minutes in the sources read.` } : {}),
  })
}

/* ─────────────────────────── dispatch ─────────────────────────── */

/**
 * Run one delivery tool as the caller. Returns null for anything it does not
 * own (the caller falls through), and a JSON string otherwise — never throws.
 */
export async function executeDeliveryTool(
  name: string,
  args: Record<string, unknown>,
  identity: K8sIdentity | string,
  deps: DeliveryDeps = {},
): Promise<string | null> {
  if (!DELIVERY_TOOL_NAMES.includes(name)) return null
  const api: ApiGet = deps.api ?? ((path, search) => apiServerFetch(identity, path, { search: search ?? '' }))
  const now = (deps.now ?? Date.now)()
  try {
    switch (name) {
      case 'argocd_apps_list': return await argocdAppsList(api, args, deps)
      case 'argocd_app_history': return await argocdAppHistory(api, args, deps, now)
      case 'argocd_app_resources': return await argocdAppResources(api, args, deps)
      case 'argocd_app_diff': return await argocdAppDiff(api, args, deps)
      case 'pipelineruns_list': return await pipelineRunsList(api, args, now)
      case 'pipelinerun_get': return await pipelineRunGet(api, args, now)
      case 'taskrun_logs': return await taskRunLogs(api, args)
      case 'kargo_stages': return await kargoStages(api, args)
      case 'kargo_freight': return await kargoFreight(api, args)
      case 'kargo_promotions': return await kargoPromotions(api, args, now)
      case 'workflows_list': return await workflowsList(api, args, now)
      case 'workflow_get': return await workflowGet(api, args, now)
      case 'cronworkflows_list': return await cronWorkflowsList(api, args)
      case 'rollout_status': return await rolloutStatus(api, args)
      case 'what_changed': return await whatChanged(api, args, deps, now)
      default: return JSON.stringify({ error: `unknown delivery tool ${name}` })
    }
  } catch (e) {
    return JSON.stringify({ error: e instanceof Error ? e.message : String(e) })
  }
}
