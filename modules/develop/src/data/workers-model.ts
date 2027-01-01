/**
 * Develop → Durable workers (design 0029 §6.5, §6.6, §8.7, §10.4), the model.
 * No React, no requests: `workers-model_test.ts`.
 *
 * A durable worker is an Application labelled `adhar.io/workload:
 * durable-worker` whose overlays declare a `DurableWorker` (platform.adhar.io)
 * in each environment's namespace. That XR is the worker's identity on the
 * platform's Temporal: its Temporal namespace (the Kubernetes namespace — a
 * worker never chooses it), its task queue, its credential Secret
 * `temporal-w-<name>`, and the catalogue of workflow types it may be asked to
 * run. People act on its runs only through request objects (workflows.adhar.io):
 * a `DurableRun` starts one, a `DurableApproval` approves or rejects one. The
 * console never writes to Temporal; the namespace's interpreter settles the
 * request and the admission policy P5 checks that `spec.actor` is the caller.
 */

export interface Gvr {
  group: string
  version: string
  resource: string
  namespaced: boolean
}

export const DURABLE_WORKERS_GVR = { group: 'platform.adhar.io', version: 'v1alpha1', resource: 'durableworkers', namespaced: true } as const
export const DURABLE_RUNS_GVR = { group: 'workflows.adhar.io', version: 'v1alpha1', resource: 'durableruns', namespaced: true } as const
export const DURABLE_APPROVALS_GVR = { group: 'workflows.adhar.io', version: 'v1alpha1', resource: 'durableapprovals', namespaced: true } as const
/** Who the API server says the caller is: what P5 compares `spec.actor` with. */
export const SELF_SUBJECT_REVIEWS_GVR = { group: 'authentication.k8s.io', version: 'v1', resource: 'selfsubjectreviews', namespaced: false } as const

export const WORKLOAD_LABEL = 'adhar.io/workload'
export const DURABLE_WORKER = 'durable-worker'
/** The dashboard type the Application composition gives a durable worker. */
export const TEMPORAL_DASHBOARD = 'temporal-jvm'
/** Where a worker's Application is created from: the Temporal worker templates. */
export const NEW_WORKER_HREF = '/catalog?section=create&q=temporal'

interface Meta {
  name: string
  namespace?: string
  uid?: string
  labels?: Record<string, string>
  annotations?: Record<string, string>
  creationTimestamp?: string
  deletionTimestamp?: string
}

interface Condition {
  type?: string
  status?: string
  reason?: string
  message?: string
  lastTransitionTime?: string
}

export interface Handler {
  name: string
  schema?: Record<string, unknown>
}

export interface WorkflowTypeDecl {
  name: string
  description?: string
  input?: Record<string, unknown>
  signals?: Handler[]
  updates?: Handler[]
}

export interface DurableWorkerXR {
  apiVersion?: string
  kind?: string
  metadata: Meta
  spec?: {
    parameters?: {
      application?: string
      mode?: 'worker' | 'client'
      taskQueue?: string
      workflowTypes?: WorkflowTypeDecl[]
      versioning?: string
      /** Named JSON Schemas the types' `$ref: '#/schemas/<Name>'` point at. */
      schemas?: Record<string, unknown>
    }
  }
  status?: {
    catalog?: { taskQueue?: string; temporalNamespace?: string; workflowTypes?: WorkflowTypeDecl[] }
    credentialSecret?: string
    ready?: boolean
    message?: string
    conditions?: Condition[]
  }
}

export interface Actor {
  username: string
  groups?: string[]
}

export type RequestPhase = 'Pending' | 'Accepted' | 'Refused' | 'Done'

interface RequestStatus {
  phase?: RequestPhase
  reason?: string
  message?: string
  workflowId?: string
  runId?: string
  temporalNamespace?: string
  settledAt?: string
}

export interface DurableRunObj {
  metadata: Meta
  spec?: {
    actor?: Actor
    definition?: { name?: string; specHash?: string }
    parameters?: Record<string, string>
    workflow?: { type?: string; taskQueue?: string }
    input?: Record<string, unknown>
  }
  status?: RequestStatus
}

export interface DurableApprovalObj {
  apiVersion?: string
  kind?: string
  metadata: Omit<Meta, 'name'> & { name?: string; generateName?: string }
  spec?: {
    actor?: Actor
    run?: { scope?: 'canvas' | 'code'; workflowId?: string; runId?: string }
    node?: string
    decision?: 'approve' | 'reject'
    comment?: string
  }
  status?: RequestStatus
}

export interface ApplicationLike {
  metadata: Meta
  spec?: { parameters?: { project?: string; type?: string; displayName?: string; source?: { repoURL?: string } } }
}

/* ─────────────────────────── the worker ─────────────────────────── */

/** Is this Application XR a durable worker? The label, as the composition reads it. */
export function isDurableWorkerApp(app: Pick<ApplicationLike, 'metadata'>): boolean {
  return app.metadata.labels?.[WORKLOAD_LABEL] === DURABLE_WORKER
}

export type WorkerHealth = 'ready' | 'not-ready' | 'pending' | 'deleting'

export interface WorkerView {
  key: string
  namespace: string
  name: string
  application: string
  mode: 'worker' | 'client'
  /** The Temporal namespace: the Kubernetes namespace (§6.5), as the composition publishes it. */
  temporalNamespace: string
  taskQueue: string
  /** The Secret holding the worker's Keycloak client secret; `derived` when status has not said yet. */
  credential: { secret: string; derived: boolean }
  health: WorkerHealth
  /** Why it is not ready (the Ready condition's message), when it says. */
  message?: string
  types: WorkflowTypeDecl[]
  /** `spec.parameters.schemas`, what a signal's `$ref` resolves against. */
  schemas?: Record<string, unknown>
  created?: string
  /** `spec.parameters.versioning`, when the worker declares how its builds are versioned. */
  versioning?: string
  /** The XR's conditions as the control plane reports them (Synced, Ready). */
  conditions?: WorkerCondition[]
}

export interface WorkerCondition {
  type: string
  status: string
  reason?: string
  message?: string
  since?: string
}

const condition = (w: DurableWorkerXR, type: string) => w.status?.conditions?.find((c) => c.type === type)

export function workerView(w: DurableWorkerXR): WorkerView {
  const ns = w.metadata.namespace ?? ''
  const p = w.spec?.parameters ?? {}
  const application = p.application || w.metadata.labels?.['adhar.io/application'] || w.metadata.name
  const ready = condition(w, 'Ready')
  const synced = condition(w, 'Synced')
  const health: WorkerHealth = w.metadata.deletionTimestamp
    ? 'deleting'
    : ready?.status === 'True' || (ready === undefined && w.status?.ready === true)
    ? 'ready'
    : ready?.status === 'False' || synced?.status === 'False'
    ? 'not-ready'
    : 'pending'
  const message = synced?.status === 'False' ? (synced.message || synced.reason) : ready?.status === 'False' ? (ready.message || ready.reason) : w.status?.message
  return {
    key: `${ns}/${w.metadata.name}`,
    namespace: ns,
    name: w.metadata.name,
    application,
    mode: p.mode === 'client' ? 'client' : 'worker',
    temporalNamespace: w.status?.catalog?.temporalNamespace || ns,
    taskQueue: w.status?.catalog?.taskQueue || p.taskQueue || application,
    credential: w.status?.credentialSecret ? { secret: w.status.credentialSecret, derived: false } : { secret: `temporal-w-${w.metadata.name}`, derived: true },
    health,
    message: message || undefined,
    types: w.status?.catalog?.workflowTypes?.length ? w.status.catalog.workflowTypes : p.workflowTypes ?? [],
    ...(p.schemas && typeof p.schemas === 'object' ? { schemas: p.schemas } : {}),
    created: w.metadata.creationTimestamp,
    ...(p.versioning ? { versioning: p.versioning } : {}),
    ...(w.status?.conditions?.length
      ? {
        conditions: w.status.conditions.filter((c) => c.type).map((c) => ({
          type: c.type!,
          status: c.status ?? 'Unknown',
          ...(c.reason ? { reason: c.reason } : {}),
          ...(c.message ? { message: c.message } : {}),
          ...(c.lastTransitionTime ? { since: c.lastTransitionTime } : {}),
        })),
      }
      : {}),
  }
}

export const HEALTH_LABEL: Record<WorkerHealth, string> = {
  ready: 'Ready',
  'not-ready': 'Not ready',
  pending: 'Provisioning',
  deleting: 'Deleting',
}

/** shell-ui StatusBadge kinds. */
export type BadgeKind = 'healthy' | 'degraded' | 'progressing' | 'paused' | 'failed' | 'unknown' | 'info'

export const HEALTH_BADGE: Record<WorkerHealth, BadgeKind> = {
  ready: 'healthy',
  'not-ready': 'failed',
  pending: 'progressing',
  deleting: 'paused',
}

/* ─────────────────────────── grouping ─────────────────────────── */

export interface WorkerCell {
  env: string
  worker: WorkerView
}

export interface WorkerGroup {
  key: string
  application: string
  project?: string
  cells: WorkerCell[]
  /** An Application labelled durable-worker with no DurableWorker anywhere yet (never promoted). */
  pendingApp: boolean
  /** The application's repository (`spec.parameters.source.repoURL`), when its Application says. */
  repoUrl?: string
}

/**
 * One group per application: its DurableWorkers across environments (named by
 * `envByNamespace`, else the namespace), plus every durable-worker Application
 * that has none yet.
 */
export function groupWorkers(
  workers: readonly DurableWorkerXR[],
  opts: { envByNamespace?: ReadonlyMap<string, string>; applications?: readonly ApplicationLike[] } = {},
): WorkerGroup[] {
  const groups = new Map<string, WorkerGroup>()
  const project = new Map<string, string | undefined>()
  for (const a of opts.applications ?? []) {
    if (isDurableWorkerApp(a)) project.set(a.metadata.name, a.spec?.parameters?.project)
  }
  for (const w of workers) {
    const v = workerView(w)
    const g = groups.get(v.application) ?? { key: `app:${v.application}`, application: v.application, project: project.get(v.application), cells: [], pendingApp: false }
    g.cells.push({ env: opts.envByNamespace?.get(v.namespace) ?? v.namespace, worker: v })
    groups.set(v.application, g)
  }
  for (const [app, proj] of project) {
    if (!groups.has(app)) groups.set(app, { key: `app:${app}`, application: app, project: proj, cells: [], pendingApp: true })
  }
  for (const a of opts.applications ?? []) {
    const g = isDurableWorkerApp(a) ? groups.get(a.metadata.name) : undefined
    const url = a.spec?.parameters?.source?.repoURL
    if (g && url) g.repoUrl = url
  }
  for (const g of groups.values()) g.cells.sort((a, b) => envRank(a.env) - envRank(b.env) || a.env.localeCompare(b.env))
  return [...groups.values()].sort((a, b) => a.application.localeCompare(b.application))
}

const ENV_ORDER = ['dev', 'test', 'staging', 'prod']
function envRank(env: string): number {
  const i = ENV_ORDER.indexOf(env)
  return i < 0 ? ENV_ORDER.length : i
}

/** `<namespace>/<name>` of an open worker, or null. */
export function parseWorkerRef(ref: string | undefined): { namespace: string; name: string } | null {
  if (!ref || ref.startsWith('app:')) return null
  const i = ref.indexOf('/')
  if (i <= 0 || i === ref.length - 1) return null
  return { namespace: ref.slice(0, i), name: ref.slice(i + 1) }
}

/* ─────────────────────────── runs ─────────────────────────── */

export interface RunView {
  name: string
  namespace: string
  type: string
  actor?: string
  phase: RequestPhase
  reason?: string
  message?: string
  workflowId?: string
  runId?: string
  created?: string
  settledAt?: string
  /** Started and not settled: the only runs an approval can still reach. */
  active: boolean
}

export function runView(r: DurableRunObj): RunView {
  const phase = r.status?.phase ?? 'Pending'
  return {
    name: r.metadata.name,
    namespace: r.metadata.namespace ?? '',
    type: r.spec?.workflow?.type ?? r.spec?.definition?.name ?? '—',
    actor: r.spec?.actor?.username,
    phase,
    reason: r.status?.reason,
    message: r.status?.message,
    workflowId: r.status?.workflowId,
    runId: r.status?.runId,
    created: r.metadata.creationTimestamp,
    settledAt: r.status?.settledAt,
    active: phase === 'Accepted' && Boolean(r.status?.workflowId),
  }
}

/**
 * The code-first runs of a worker: in its namespace, of a type it declares,
 * on its task queue when the run names one (the interpreter's own rule,
 * `declared` in platform/workflows/durable/watcher.go). Newest first.
 */
export function runsOfWorker(w: WorkerView, runs: readonly DurableRunObj[]): RunView[] {
  const types = new Set(w.types.map((t) => t.name))
  return runs
    .filter((r) => (r.metadata.namespace ?? '') === w.namespace)
    .filter((r) => {
      const t = r.spec?.workflow?.type
      const q = r.spec?.workflow?.taskQueue
      return Boolean(t) && types.has(t!) && (!q || q === w.taskQueue)
    })
    .map(runView)
    .sort((a, b) => (b.created ?? '').localeCompare(a.created ?? ''))
}

export function runBadge(r: Pick<RunView, 'phase' | 'reason'>): { kind: BadgeKind; label: string } {
  if (r.phase === 'Refused') return { kind: 'failed', label: `Refused${r.reason ? `: ${r.reason}` : ''}` }
  if (r.phase === 'Accepted') return { kind: 'progressing', label: 'Running' }
  if (r.phase === 'Done') {
    if (!r.reason || r.reason === 'Succeeded') return { kind: 'healthy', label: 'Succeeded' }
    if (r.reason === 'Failed' || r.reason === 'TimedOut') return { kind: 'failed', label: r.reason === 'TimedOut' ? 'Timed out' : 'Failed' }
    return { kind: 'paused', label: r.reason }
  }
  return { kind: 'unknown', label: 'Waiting for the interpreter' }
}

/** How a decision reads: waiting, carried to the run, or refused and why. */
export function approvalBadge(a: Pick<ApprovalView, 'phase' | 'reason'>): { kind: BadgeKind; label: string } {
  if (a.phase === 'Refused') return { kind: 'failed', label: `Refused${a.reason ? `: ${a.reason}` : ''}` }
  if (a.phase === 'Accepted' || a.phase === 'Done') return { kind: 'healthy', label: 'Recorded' }
  return { kind: 'progressing', label: 'Pending' }
}

/* ─────────────────────────── approvals ─────────────────────────── */

/**
 * The Updates of a workflow type that take a decision: a declared schema with a
 * `decision` enum holding approve and reject (the template's `approveOrder`),
 * else a name that says so. These are the steps a DurableApproval can answer.
 */
export function approvalUpdates(t: WorkflowTypeDecl): Handler[] {
  return (t.updates ?? []).filter((u) => {
    const decision = (u.schema?.properties as Record<string, { enum?: unknown[] }> | undefined)?.decision
    if (Array.isArray(decision?.enum)) return decision.enum.includes('approve') && decision.enum.includes('reject')
    return /approv|decid|decision/i.test(u.name)
  })
}

/** The decision steps a run of this worker can be asked to answer, by its type. */
export function decisionStepsFor(w: WorkerView, run: Pick<RunView, 'type'>): string[] {
  const t = w.types.find((x) => x.name === run.type)
  return t ? approvalUpdates(t).map((u) => u.name) : []
}

export interface ApprovalView {
  name: string
  namespace: string
  node: string
  decision: 'approve' | 'reject'
  comment?: string
  actor?: string
  workflowId?: string
  runId?: string
  phase: RequestPhase
  reason?: string
  message?: string
  created?: string
  /** Not settled yet: the interpreter has not carried it to the run. */
  pending: boolean
}

export function approvalView(a: DurableApprovalObj): ApprovalView {
  const phase = a.status?.phase ?? 'Pending'
  return {
    name: a.metadata.name ?? '',
    namespace: a.metadata.namespace ?? '',
    node: a.spec?.node ?? '—',
    decision: a.spec?.decision === 'reject' ? 'reject' : 'approve',
    comment: a.spec?.comment,
    actor: a.spec?.actor?.username,
    workflowId: a.spec?.run?.workflowId,
    runId: a.spec?.run?.runId,
    phase,
    reason: a.status?.reason,
    message: a.status?.message,
    created: a.metadata.creationTimestamp,
    pending: phase === 'Pending',
  }
}

/**
 * The approvals that belong to a worker: code-first (`run.scope: code`), in its
 * namespace, answering one of its runs or one of its declared decision steps.
 * Pending first, then newest.
 */
export function approvalsOfWorker(w: WorkerView, approvals: readonly DurableApprovalObj[], runs: readonly RunView[]): ApprovalView[] {
  const wids = new Set(runs.map((r) => r.workflowId).filter(Boolean))
  const steps = new Set(w.types.flatMap((t) => approvalUpdates(t).map((u) => u.name)))
  return approvals
    .filter((a) => (a.metadata.namespace ?? '') === w.namespace && a.spec?.run?.scope === 'code')
    .filter((a) => wids.has(a.spec?.run?.workflowId) || steps.has(a.spec?.node ?? ''))
    .map(approvalView)
    .sort((a, b) => Number(b.pending) - Number(a.pending) || (b.created ?? '').localeCompare(a.created ?? ''))
}

export const COMMENT_MAX = 2048

/**
 * The DurableApproval a person's decision becomes (§6.6). The actor is the
 * caller exactly as the API server authenticated them — P5 refuses any other
 * username or any other SET of groups — so it comes from a SelfSubjectReview,
 * never from the session. `generateName`: a person may decide, be refused and
 * decide again, and each decision is its own immutable request.
 */
export function buildApproval(o: {
  namespace: string
  actor: Actor
  run: { workflowId: string; runId?: string }
  node: string
  decision: 'approve' | 'reject'
  comment?: string
}): DurableApprovalObj {
  const comment = (o.comment ?? '').trim().slice(0, COMMENT_MAX)
  const stem = o.run.workflowId.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'run'
  return {
    apiVersion: `${DURABLE_APPROVALS_GVR.group}/${DURABLE_APPROVALS_GVR.version}`,
    kind: 'DurableApproval',
    metadata: { generateName: `${stem}-${o.decision}-`, namespace: o.namespace, labels: { 'adhar.io/created-by': 'adhar-console' } },
    spec: {
      actor: { username: o.actor.username, ...(o.actor.groups ? { groups: [...o.actor.groups] } : {}) },
      run: { scope: 'code', workflowId: o.run.workflowId, ...(o.run.runId ? { runId: o.run.runId } : {}) },
      node: o.node,
      decision: o.decision,
      ...(comment ? { comment } : {}),
    },
  }
}

/** The caller from a SelfSubjectReview (`status.userInfo`), or null when it names nobody. */
export function actorFromReview(review: unknown): Actor | null {
  const u = (review as { status?: { userInfo?: { username?: unknown; groups?: unknown } } } | null)?.status?.userInfo
  if (typeof u?.username !== 'string' || !u.username) return null
  const groups = Array.isArray(u.groups) ? u.groups.filter((g): g is string => typeof g === 'string') : []
  return { username: u.username, groups }
}

/* ─────────────────────────── links ─────────────────────────── */

/**
 * The worker's dashboard: `app-<application>`, the uid the Application
 * composition stamps per application, which for a durable worker is the
 * `temporal-jvm` template, with the environment's namespace as `env`.
 */
export function workerDashboardUrl(grafana: string, o: { application: string; namespace: string }): string | undefined {
  if (!grafana) return undefined
  return `${grafana.replace(/\/$/, '')}/d/app-${encodeURIComponent(o.application)}?var-env=${encodeURIComponent(o.namespace)}`
}
