import { DURABLE_RUNS_GVR, type RunView, type WorkerView, type WorkflowTypeDecl } from './workers-model.ts'

/**
 * A durable worker's page (design 0029 §8.7–§8.9, §11.7), the model: its task
 * queues and pollers, its health, the build each environment runs, its runs,
 * what a person may do to one, how its runs fail, its scorecard signals and
 * the schedules that start its workflows. No React, no requests:
 * `worker-detail-model_test.ts`.
 *
 * Reads are the user's (the BFF with their exchanged Temporal token, the
 * gateway with their kube credential). Every action is a request object the
 * user creates (`DurableRunAction`, `DurableRun`) — the namespace's interpreter
 * carries it to Temporal, and admission (P5) is the authority on who may. The
 * gates here only keep the page from offering what the platform will refuse.
 */

export const DURABLE_RUN_ACTIONS_GVR = { group: 'workflows.adhar.io', version: 'v1alpha1', resource: 'durablerunactions', namespaced: true } as const
export const DURABLE_WORKFLOWS_GVR = { group: 'workflows.adhar.io', version: 'v1alpha1', resource: 'durableworkflows', namespaced: true } as const
export const DEPLOYMENTS_GVR = { group: 'apps', version: 'v1', resource: 'deployments', namespaced: true } as const

const API_VERSION = 'workflows.adhar.io/v1alpha1'
const CREATED_BY = { 'adhar.io/created-by': 'adhar-console' }

/* ─────────────────────────── durations ─────────────────────────── */

/** protojson Duration (`"1.500s"`) or `{seconds, nanos}` → seconds. */
export function durationSec(v: unknown): number | undefined {
  if (typeof v === 'string') {
    const m = /^(-?\d+(?:\.\d+)?)s$/.exec(v.trim())
    return m ? Number(m[1]) : undefined
  }
  if (v && typeof v === 'object') {
    const d = v as { seconds?: unknown; nanos?: unknown }
    const s = Number(d.seconds ?? 0)
    const n = Number(d.nanos ?? 0)
    return Number.isFinite(s) && Number.isFinite(n) ? s + n / 1e9 : undefined
  }
  return undefined
}

/** `3.2` → `3.2 s`, `95` → `1m 35s`, `7300` → `2h 1m`. */
export function formatSeconds(s: number | undefined | null): string {
  if (s === undefined || s === null || !Number.isFinite(s)) return '—'
  if (s < 1) return `${Math.round(s * 1000)} ms`
  if (s < 60) return `${Number(s.toFixed(1))} s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`
  return `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`
}

/* ─────────────────────────── task queues ─────────────────────────── */

export interface Poller {
  identity: string
  lastAccess?: string
  ratePerSecond?: number
  /** The build the poller reports (worker versioning), when it reports one. */
  buildId?: string
  deployment?: string
  versioned: boolean
}

export interface QueueStats {
  backlog?: number
  /** How long the oldest waiting task has waited: schedule-to-start, right now. */
  backlogAgeSec?: number
  addRate?: number
  dispatchRate?: number
}

export interface QueueView {
  pollers: Poller[]
  stats?: QueueStats
  /** The deployment version new runs are routed to (`<deployment>.<build>`), when the queue is versioned. */
  current?: string
  ramping?: { version: string; percent?: number }
}

const s = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
const n = (v: unknown): number | undefined => {
  if (v === undefined || v === null || v === '') return undefined
  const x = Number(v)
  return Number.isFinite(x) ? x : undefined
}
const versionOf = (v: unknown): string | undefined => {
  const o = v as { deploymentName?: unknown; buildId?: unknown } | undefined
  if (!o || typeof o !== 'object') return s(v)
  return s(o.buildId) ? (s(o.deploymentName) ? `${s(o.deploymentName)}.${s(o.buildId)}` : s(o.buildId)) : undefined
}

/** A DescribeTaskQueue answer (DEFAULT mode, `reportStats`) → what the page shows. */
export function readTaskQueue(raw: unknown): QueueView {
  const r = (raw && typeof raw === 'object' ? raw : {}) as {
    pollers?: unknown[]
    stats?: Record<string, unknown>
    versioningInfo?: Record<string, unknown>
  }
  const pollers = (Array.isArray(r.pollers) ? r.pollers : []).flatMap((p): Poller[] => {
    const o = (p ?? {}) as {
      identity?: unknown
      lastAccessTime?: unknown
      ratePerSecond?: unknown
      workerVersionCapabilities?: { buildId?: unknown; useVersioning?: unknown }
      deploymentOptions?: { deploymentName?: unknown; buildId?: unknown; workerVersioningMode?: unknown }
    }
    const identity = s(o.identity)
    if (!identity) return []
    const buildId = s(o.deploymentOptions?.buildId) ?? s(o.workerVersionCapabilities?.buildId)
    const versioned = o.workerVersionCapabilities?.useVersioning === true || s(o.deploymentOptions?.workerVersioningMode) === 'WORKER_VERSIONING_MODE_VERSIONED'
    return [{
      identity,
      ...(s(o.lastAccessTime) ? { lastAccess: s(o.lastAccessTime) } : {}),
      ...(n(o.ratePerSecond) !== undefined ? { ratePerSecond: n(o.ratePerSecond) } : {}),
      ...(buildId ? { buildId } : {}),
      ...(s(o.deploymentOptions?.deploymentName) ? { deployment: s(o.deploymentOptions?.deploymentName) } : {}),
      versioned,
    }]
  }).sort((a, b) => (b.lastAccess ?? '').localeCompare(a.lastAccess ?? ''))
  const st = r.stats
  const stats: QueueStats | undefined = st && typeof st === 'object'
    ? {
      ...(n(st.approximateBacklogCount) !== undefined ? { backlog: n(st.approximateBacklogCount) } : {}),
      ...(durationSec(st.approximateBacklogAge) !== undefined ? { backlogAgeSec: durationSec(st.approximateBacklogAge) } : {}),
      ...(n(st.tasksAddRate) !== undefined ? { addRate: n(st.tasksAddRate) } : {}),
      ...(n(st.tasksDispatchRate) !== undefined ? { dispatchRate: n(st.tasksDispatchRate) } : {}),
    }
    : undefined
  const vi = r.versioningInfo ?? {}
  const current = versionOf(vi.currentDeploymentVersion) ?? s(vi.currentVersion)
  const ramping = versionOf(vi.rampingDeploymentVersion) ?? s(vi.rampingVersion)
  return {
    pollers,
    ...(stats ? { stats } : {}),
    ...(current && current !== '__unversioned__' ? { current } : {}),
    ...(ramping && ramping !== '__unversioned__'
      ? { ramping: { version: ramping, ...(n(vi.rampingVersionPercentage) !== undefined ? { percent: n(vi.rampingVersionPercentage) } : {}) } }
      : {}),
  }
}

/** Temporal drops a poller ~5 minutes after its last poll; one silent for 2 has stopped polling. */
export const STALE_POLLER_MS = 2 * 60_000

export const isLivePoller = (p: Poller, now: number) => {
  const t = Date.parse(p.lastAccess ?? '')
  return Number.isFinite(t) && now - t <= STALE_POLLER_MS
}

/* ─────────────────────────── health ─────────────────────────── */

/** The worker's own metrics (`/api/workflows/temporal/:ns/workers/:name/metrics`). */
export interface WorkerMetrics {
  targets?: number | null
  targetsUp?: number | null
  workflowScheduleToStartP95?: number | null
  activityScheduleToStartP95?: number | null
}

export type HealthLevel = 'healthy' | 'degraded' | 'down' | 'unknown' | 'client'

export interface Finding {
  tone: 'ok' | 'warn' | 'bad' | 'info'
  text: string
}

/**
 * Thresholds, the dashboard's own (`temporal-jvm`, compositions/apps/argocd-
 * multienv.yaml): workflow tasks yellow at 1 s and red at 5 s; activities
 * yellow at 5 s and red at 30 s (where the TemporalScheduleToStartHigh alert fires).
 */
export const LATENCY = { workflow: { warn: 1, bad: 5 }, activity: { warn: 5, bad: 30 } } as const

export interface LiveHealthInput {
  mode: 'worker' | 'client'
  taskQueue: string
  workflow?: QueueView | null
  activity?: QueueView | null
  /** The queue could not be read (and why). */
  queueError?: string
  metrics?: WorkerMetrics | null
  now: number
}

const RANK: Record<Finding['tone'], number> = { ok: 0, info: 0, warn: 1, bad: 2 }

/**
 * Is anyone serving the queue, and how long do tasks wait? Pollers present and
 * fresh, backlog age (schedule-to-start now) and, from the worker's metrics,
 * schedule-to-start p95 over 10 minutes and whether its pods are scraped.
 */
export function liveHealth(i: LiveHealthInput): { level: HealthLevel; findings: Finding[] } {
  if (i.mode === 'client') {
    return {
      level: 'client',
      findings: [{ tone: 'info', text: 'A client: it starts and signals runs and polls no task queue, so there are no pollers to judge.' }],
    }
  }
  const f: Finding[] = []
  let unserved = false
  if (!i.workflow && !i.activity) {
    return {
      level: 'unknown',
      findings: [{ tone: 'info', text: i.queueError ? `The task queue could not be read: ${i.queueError}` : 'Reading the task queue…' }],
    }
  }
  const judge = (kind: 'workflow' | 'activity', q?: QueueView | null) => {
    if (!q) return
    const live = q.pollers.filter((p) => isLivePoller(p, i.now))
    if (!live.length) {
      if (kind === 'workflow') unserved = true
      f.push({
        tone: kind === 'workflow' ? 'bad' : 'warn',
        text: q.pollers.length
          ? `No ${kind} poller has polled ${i.taskQueue} in the last 2 minutes (last seen ${q.pollers[0].lastAccess ?? 'never'}).`
          : `Nothing is polling ${kind} tasks on ${i.taskQueue}: ${
            kind === 'workflow' ? 'runs will not make progress' : 'activities will wait'
          } until a worker starts.`,
      })
    } else f.push({ tone: 'ok', text: `${live.length} ${kind} poller${live.length === 1 ? '' : 's'} on ${i.taskQueue}.` })
    const age = q.stats?.backlogAgeSec
    const backlog = q.stats?.backlog
    if (age !== undefined && age > 0) {
      const t = LATENCY[kind]
      f.push({
        tone: age >= t.bad ? 'bad' : age >= t.warn ? 'warn' : 'ok',
        text: `The oldest ${kind} task has waited ${formatSeconds(age)}${backlog ? ` (${backlog} waiting)` : ''}.`,
      })
    }
  }
  judge('workflow', i.workflow)
  judge('activity', i.activity)
  const m = i.metrics
  if (m) {
    for (const [kind, v] of [['workflow', m.workflowScheduleToStartP95], ['activity', m.activityScheduleToStartP95]] as const) {
      if (typeof v !== 'number') continue
      const t = LATENCY[kind]
      f.push({
        tone: v >= t.bad ? 'bad' : v >= t.warn ? 'warn' : 'ok',
        text: `${kind === 'workflow' ? 'Workflow' : 'Activity'} schedule-to-start p95 over 10 minutes: ${formatSeconds(v)}.`,
      })
    }
    if (typeof m.targets === 'number') {
      if (m.targets === 0) f.push({ tone: 'warn', text: 'No pod of this worker is scraped for SDK metrics (its PodMonitor matches nothing).' })
      else if (typeof m.targetsUp === 'number' && m.targetsUp < m.targets) {
        f.push({ tone: 'warn', text: `${m.targets - m.targetsUp} of ${m.targets} worker pods do not answer the metrics scrape.` })
      }
    }
  }
  const worst = Math.max(0, ...f.map((x) => RANK[x.tone]))
  // Down: nothing serves workflow tasks, so no run moves. Anything else bad is degraded.
  return { level: unserved ? 'down' : worst > 0 ? 'degraded' : 'healthy', findings: f }
}

/* ─────────────────────────── versions per environment ─────────────────────────── */

export interface DeploymentLike {
  metadata: { name: string; namespace?: string; labels?: Record<string, string> }
  spec?: { replicas?: number; template?: { spec?: { containers?: Array<{ name?: string; image?: string }> } } }
  status?: { readyReplicas?: number; updatedReplicas?: number; replicas?: number }
}

/** `repo@sha256:abcd…` → `sha256:abcd1234`, `repo:1.4.2` → `1.4.2`. */
export function imageVersion(image: string | undefined): string | undefined {
  if (!image) return undefined
  const at = image.indexOf('@')
  if (at >= 0) {
    const d = image.slice(at + 1)
    const m = /^(sha256):([0-9a-f]{12})/.exec(d)
    return m ? `${m[1]}:${m[2]}` : d
  }
  const slash = image.lastIndexOf('/')
  const colon = image.lastIndexOf(':')
  return colon > slash ? image.slice(colon + 1) : 'latest'
}

export interface EnvVersion {
  env: string
  namespace: string
  /** The worker Deployment's image version (digest or tag). */
  image?: string
  ready?: number
  replicas?: number
  /** Builds the live pollers report (only when the worker uses worker versioning). */
  buildIds: string[]
  current?: string
  ramping?: { version: string; percent?: number }
  pollers: number
  /** Against the environment before it: `same`, `differs` (a promotion is pending or diverged), `unknown`. */
  vsPrevious?: 'same' | 'differs' | 'unknown'
}

/** The worker's Deployment: the one labelled for the application, preferring the one named after it. */
export function workerDeployment(items: readonly DeploymentLike[], application: string): DeploymentLike | undefined {
  const mine = items.filter((d) => d.metadata.labels?.['adhar.io/application'] === application)
  return mine.find((d) => d.metadata.name === application) ?? mine[0]
}

export function versionRows(
  cells: ReadonlyArray<{ env: string; namespace: string; deployment?: DeploymentLike; queue?: QueueView | null; now: number }>,
): EnvVersion[] {
  const rows = cells.map((c): EnvVersion => {
    const containers = c.deployment?.spec?.template?.spec?.containers ?? []
    const image = imageVersion(containers[0]?.image)
    const live = (c.queue?.pollers ?? []).filter((p) => isLivePoller(p, c.now))
    return {
      env: c.env,
      namespace: c.namespace,
      ...(image ? { image } : {}),
      ...(c.deployment ? { ready: c.deployment.status?.readyReplicas ?? 0, replicas: c.deployment.spec?.replicas ?? c.deployment.status?.replicas ?? 0 } : {}),
      buildIds: [...new Set(live.map((p) => p.buildId).filter((b): b is string => Boolean(b)))].sort(),
      ...(c.queue?.current ? { current: c.queue.current } : {}),
      ...(c.queue?.ramping ? { ramping: c.queue.ramping } : {}),
      pollers: live.length,
    }
  })
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1].image
    const b = rows[i].image
    rows[i].vsPrevious = a && b ? (a === b ? 'same' : 'differs') : 'unknown'
  }
  return rows
}

/* ─────────────────────────── runs ─────────────────────────── */

export type RunStatus = 'Running' | 'Completed' | 'Failed' | 'Canceled' | 'Terminated' | 'ContinuedAsNew' | 'TimedOut' | 'Unknown' | 'Pending' | 'Refused'

export interface WorkerRun {
  workflowId: string
  runId?: string
  type: string
  status: RunStatus
  start?: string
  close?: string
  taskQueue?: string
  /** The DurableRun that started it, when one did (people start runs through the platform; a worker's own code may too). */
  request?: { name: string; actor?: string; phase: string; reason?: string; message?: string }
}

const STATUSES: RunStatus[] = ['Running', 'Completed', 'Failed', 'Canceled', 'Terminated', 'ContinuedAsNew', 'TimedOut']

/** The BFF's run list (`runs`, the CLI's summary shape) → rows. */
export function readRunSummaries(raw: unknown): { runs: WorkerRun[]; nextPageToken?: string } {
  const r = (raw && typeof raw === 'object' ? raw : {}) as { runs?: unknown[]; nextPageToken?: unknown }
  const runs = (Array.isArray(r.runs) ? r.runs : []).flatMap((x): WorkerRun[] => {
    const o = (x ?? {}) as Record<string, unknown>
    if (!s(o.workflowId)) return []
    const st = s(o.status) as RunStatus | undefined
    return [{
      workflowId: s(o.workflowId)!,
      ...(s(o.runId) ? { runId: s(o.runId) } : {}),
      type: s(o.type) ?? '',
      status: st && STATUSES.includes(st) ? st : 'Unknown',
      ...(s(o.startTime) ? { start: s(o.startTime) } : {}),
      ...(s(o.closeTime) ? { close: s(o.closeTime) } : {}),
      ...(s(o.taskQueue) ? { taskQueue: s(o.taskQueue) } : {}),
    }]
  })
  return { runs, ...(s(r.nextPageToken) ? { nextPageToken: s(r.nextPageToken) } : {}) }
}

/**
 * Temporal's runs beside the platform's DurableRun requests: a run started by
 * one carries who asked; a request the interpreter refused, or has not
 * picked up, never reached Temporal and is a row of its own. Newest first.
 */
export function mergeRuns(temporal: readonly WorkerRun[], requests: readonly RunView[]): WorkerRun[] {
  const byWid = new Map(requests.filter((r) => r.workflowId).map((r) => [r.workflowId!, r]))
  const out: WorkerRun[] = temporal.map((t) => {
    const r = byWid.get(t.workflowId)
    return r
      ? {
        ...t,
        request: {
          name: r.name,
          ...(r.actor ? { actor: r.actor } : {}),
          phase: r.phase,
          ...(r.reason ? { reason: r.reason } : {}),
          ...(r.message ? { message: r.message } : {}),
        },
      }
      : t
  })
  const seen = new Set(temporal.map((t) => t.workflowId))
  for (const r of requests) {
    if (r.workflowId && seen.has(r.workflowId)) continue
    if (r.phase !== 'Refused' && r.phase !== 'Pending') continue
    out.push({
      workflowId: r.workflowId ?? r.name,
      type: r.type,
      status: r.phase,
      ...(r.created ? { start: r.created } : {}),
      request: {
        name: r.name,
        ...(r.actor ? { actor: r.actor } : {}),
        phase: r.phase,
        ...(r.reason ? { reason: r.reason } : {}),
        ...(r.message ? { message: r.message } : {}),
      },
    })
  }
  return out.sort((a, b) => (b.start ?? '').localeCompare(a.start ?? ''))
}

export const isOpen = (r: Pick<WorkerRun, 'status'>) => r.status === 'Running'
export const reachedTemporal = (r: Pick<WorkerRun, 'status'>) => r.status !== 'Pending' && r.status !== 'Refused'

/** `<urlenc workflowId>/<runId>` — the open run, in the page's `?run=`. */
export function formatRunParam(r: { workflowId: string; runId?: string }): string {
  return `${encodeURIComponent(r.workflowId)}/${r.runId ?? '-'}`
}

export function parseRunParam(v: string | undefined): { workflowId: string; runId?: string } | null {
  if (!v) return null
  const i = v.lastIndexOf('/')
  if (i <= 0) return null
  let workflowId: string
  try {
    workflowId = decodeURIComponent(v.slice(0, i))
  } catch {
    return null
  }
  const rid = v.slice(i + 1)
  if (!workflowId) return null
  if (rid !== '-' && !/^[0-9a-fA-F-]{8,64}$/.test(rid)) return null
  return { workflowId, ...(rid !== '-' ? { runId: rid } : {}) }
}

/* ─────────────────────────── actions and their gates ─────────────────────────── */

export type ActionKind = 'signal' | 'cancel' | 'terminate' | 'reset' | 'retry'

export interface Caller {
  username: string
  groups: string[]
}

/**
 * Who may terminate or reset in a prod-tier namespace — the third rule of P5
 * (`adhar-durable-request-actor`): a platform group, or the organisation's
 * admins (`oidc:org-<org>-admin`, `<org>` the namespace's
 * `adhar.io/organisation`).
 */
export function staffOrOrgAdmin(groups: readonly string[], org: string | undefined): boolean {
  return groups.some((g) => g === 'oidc:platform-admin' || g === 'oidc:platform-engineer' || (Boolean(org) && g === `oidc:org-${org}-admin`))
}

/**
 * The tier and organisation P5 reads, from the namespace's labels; when they
 * cannot be read the environment's name stands in for the tier (so `prod` is
 * still judged as prod) and no organisation is assumed (so only platform
 * groups pass the prod rule — the stricter reading).
 */
export function namespaceScope(labels: Record<string, string> | null | undefined, env: string): { tier: string; org?: string } {
  const tier = labels?.['adhar.io/tier'] || env
  const org = labels?.['adhar.io/organisation']
  return { tier, ...(org ? { org } : {}) }
}

export interface GateInput {
  action: ActionKind
  run: Pick<WorkerRun, 'status'>
  /** The namespace's `adhar.io/tier` (or the environment's name when the label cannot be read). */
  tier?: string
  org?: string
  /** Who the API server says the caller is; undefined while asking. */
  caller?: Caller | null
  /** SSARs as the user; undefined while unknown. */
  can: { createAction?: boolean; createRun?: boolean; workflowsAdmin?: boolean }
  /** Signals the run's type declares (a signal must name one, the interpreter refuses others). */
  signals?: number
  /** The run's input can be read back, so it can be started again with it (undefined: still reading). */
  retryable?: boolean
}

export interface Gate {
  allowed: boolean
  /** Why not, in words a person can act on. */
  reason?: string
  /** `typed`: type the workflow id; `simple`: one more click. */
  confirm: 'none' | 'simple' | 'typed'
  /** A reason is required (it is written into the run's history as the identity's reason). */
  needsReason: boolean
}

const DESTRUCTIVE: ReadonlySet<ActionKind> = new Set(['terminate', 'reset'])

/**
 * May the page offer this action on this run, and how carefully? Every action
 * is a request object; this mirrors what admission and the design require so
 * that a refused request is the exception, never the way a person finds out:
 *
 * - every action needs `create durablerunactions` (retry: `create durableruns`);
 * - signal and cancel only reach a running run; signal only names a declared signal;
 * - terminate and reset also need the console's `workflowsAdmin` (§8.7), a typed
 *   confirmation and a reason, and in a prod-tier namespace a platform group or
 *   the organisation's admins (P5) — checked against the caller's groups;
 * - retry ("start again with the same input") only for a closed run whose input is readable.
 */
export function actionGate(i: GateInput): Gate {
  const no = (reason: string): Gate => ({ allowed: false, reason, confirm: 'none', needsReason: false })
  const destructive = DESTRUCTIVE.has(i.action)
  const running = i.run.status === 'Running'
  if (!reachedTemporal(i.run)) return no('This request never reached Temporal: there is no run to act on.')
  if (i.action === 'retry') {
    if (running) return no('The run is still running.')
    if (i.retryable === undefined) return no('Reading the run’s input…')
    if (!i.retryable) return no('Its input cannot be read back (not JSON), so it cannot be started again from here.')
    if (i.can.createRun === undefined) return no('Checking your access…')
    if (!i.can.createRun) return no('Starting a run needs create durableruns in this namespace.')
    return { allowed: true, confirm: 'simple', needsReason: false }
  }
  if ((i.action === 'signal' || i.action === 'cancel' || i.action === 'terminate') && !running) return no('The run has closed.')
  if (i.action === 'signal' && !i.signals) return no('Its workflow type declares no signals.')
  if (i.can.createAction === undefined) return no('Checking your access…')
  if (!i.can.createAction) return no('Acting on a run needs create durablerunactions in this namespace.')
  if (destructive) {
    if (i.can.workflowsAdmin === undefined) return no('Checking your access…')
    if (!i.can.workflowsAdmin) return no(`${i.action === 'terminate' ? 'Terminate' : 'Reset'} is for holders of the console's workflows-admin permission.`)
    if (i.tier === 'prod') {
      if (i.caller === undefined) return no('Checking who you are…')
      if (!i.caller || !staffOrOrgAdmin(i.caller.groups, i.org)) {
        return no(
          `In a prod namespace only platform staff or the ${i.org ? `${i.org} ` : ''}organisation's admins may ${i.action} a run (admission policy P5).`,
        )
      }
    }
    return { allowed: true, confirm: 'typed', needsReason: true }
  }
  return { allowed: true, confirm: i.action === 'cancel' ? 'simple' : 'none', needsReason: false }
}

export type RunAction =
  | { action: 'cancel' }
  | { action: 'terminate' }
  | { action: 'signal'; name: string; payload?: Record<string, unknown> }
  | { action: 'reset'; to: 'first' | 'last-completed' | 'event'; eventId?: number; excludeSignals?: boolean }

export interface RequestObj {
  apiVersion: string
  kind: 'DurableRun' | 'DurableRunAction'
  metadata: { name?: string; generateName?: string; namespace: string; labels?: Record<string, string>; creationTimestamp?: string }
  spec: Record<string, unknown> & { actor: { username: string; groups?: string[] } }
  status?: { phase?: string; reason?: string; message?: string; workflowId?: string; runId?: string }
}

export const REASON_MAX = 2048

/** A DNS-1123 `generateName` stem (a workflow id may carry `/`, `:`, capitals). */
export function nameStem(v: string, suffix: string): string {
  const stem = v.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'run'
  return `${stem}-${suffix}-`
}

/**
 * The DurableRunAction for an action on one of the worker's (code-first) runs.
 * The actor is the caller exactly as the API server authenticated them (P5
 * refuses anything else); `spec` is immutable once created.
 */
export function buildRunAction(
  o: { namespace: string; actor: Caller; run: { workflowId: string; runId?: string }; act: RunAction; reason?: string },
): RequestObj {
  const a = o.act
  const reason = (o.reason ?? '').trim().slice(0, REASON_MAX)
  if (a.action === 'reset' && a.to === 'event' && !(Number.isInteger(a.eventId) && (a.eventId ?? 0) > 0)) {
    throw new Error('A reset to an event names that event.')
  }
  if (a.action === 'signal' && !a.name.trim()) throw new Error('A signal needs a name.')
  if ((a.action === 'terminate' || a.action === 'reset') && !reason) throw new Error(`A ${a.action} needs a reason: it is written into the run's history.`)
  const extra = a.action === 'signal'
    ? { signal: { name: a.name.trim(), ...(a.payload ? { payload: a.payload } : {}) } }
    : a.action === 'reset'
    ? { reset: { to: a.to, ...(a.to === 'event' ? { eventId: a.eventId } : {}), ...(a.excludeSignals ? { excludeSignals: true } : {}) } }
    : {}
  return {
    apiVersion: API_VERSION,
    kind: 'DurableRunAction',
    metadata: { generateName: nameStem(o.run.workflowId, a.action), namespace: o.namespace, labels: { ...CREATED_BY } },
    spec: {
      actor: { username: o.actor.username, groups: [...o.actor.groups] },
      run: { scope: 'code', workflowId: o.run.workflowId, ...(o.run.runId ? { runId: o.run.runId } : {}) },
      action: a.action,
      ...extra,
      ...(reason ? { reason } : {}),
    },
  }
}

/** "Start again with the same input": a new DurableRun of the same declared type, on the worker's queue. */
export function buildCodeRun(o: { namespace: string; actor: Caller; type: string; taskQueue?: string; input?: Record<string, unknown> }): RequestObj {
  if (!o.type) throw new Error('A run needs its workflow type.')
  return {
    apiVersion: API_VERSION,
    kind: 'DurableRun',
    metadata: { generateName: nameStem(o.type, 'run'), namespace: o.namespace, labels: { ...CREATED_BY } },
    spec: {
      actor: { username: o.actor.username, groups: [...o.actor.groups] },
      workflow: { type: o.type, ...(o.taskQueue ? { taskQueue: o.taskQueue } : {}) },
      ...(o.input ? { input: o.input } : {}),
    },
  }
}

/** The GVR a request object goes to. */
export const gvrOfRequest = (kind: RequestObj['kind']) => (kind === 'DurableRun' ? DURABLE_RUNS_GVR : DURABLE_RUN_ACTIONS_GVR)

/** A DurableRunAction as the worker page lists it. */
export interface ActionView {
  name: string
  action: string
  workflowId?: string
  actor?: string
  reason?: string
  signal?: string
  phase: string
  statusReason?: string
  message?: string
  created?: string
}

export interface DurableRunActionObj {
  metadata: { name?: string; namespace?: string; creationTimestamp?: string }
  spec?: { actor?: { username?: string }; run?: { scope?: string; workflowId?: string }; action?: string; reason?: string; signal?: { name?: string } }
  status?: { phase?: string; reason?: string; message?: string }
}

/** The actions taken on these runs (code scope), newest first. */
export function actionsOn(actions: readonly DurableRunActionObj[], workflowIds: ReadonlySet<string>): ActionView[] {
  return actions
    .filter((a) => a.spec?.run?.scope === 'code' && workflowIds.has(a.spec?.run?.workflowId ?? ''))
    .map((a): ActionView => ({
      name: a.metadata.name ?? '',
      action: a.spec?.action ?? '?',
      ...(a.spec?.run?.workflowId ? { workflowId: a.spec.run.workflowId } : {}),
      ...(a.spec?.actor?.username ? { actor: a.spec.actor.username } : {}),
      ...(a.spec?.reason ? { reason: a.spec.reason } : {}),
      ...(a.spec?.signal?.name ? { signal: a.spec.signal.name } : {}),
      phase: a.status?.phase ?? 'Pending',
      ...(a.status?.reason ? { statusReason: a.status.reason } : {}),
      ...(a.status?.message ? { message: a.status.message } : {}),
      ...(a.metadata.creationTimestamp ? { created: a.metadata.creationTimestamp } : {}),
    }))
    .sort((a, b) => (b.created ?? '').localeCompare(a.created ?? ''))
}

/* ─────────────────────────── signal payloads ─────────────────────────── */

type Schema = Record<string, unknown>

/** A `$ref: '#/schemas/<Name>'` resolved against the DurableWorker's `spec.parameters.schemas`. */
export function resolveSchema(schema: unknown, schemas: Record<string, unknown> = {}, depth = 0): Schema | undefined {
  if (!schema || typeof schema !== 'object' || depth > 8) return undefined
  const ref = (schema as { $ref?: unknown }).$ref
  if (typeof ref === 'string') {
    const m = /^#\/schemas\/(.+)$/.exec(ref)
    return m ? resolveSchema(schemas[m[1]], schemas, depth + 1) : undefined
  }
  return schema as Schema
}

/**
 * A payload checked against a declared schema — the subset the platform's
 * catalogue uses (type, required, properties, enum, string length, number
 * bounds, items). The interpreter validates again and is the authority; this
 * only keeps an obviously wrong payload from becoming a refused request.
 */
export function validatePayload(value: unknown, schema: unknown, schemas: Record<string, unknown> = {}, path = '$'): string[] {
  const sc = resolveSchema(schema, schemas)
  if (!sc) return []
  const errs: string[] = []
  const type = sc.type
  const is = (t: string) => {
    switch (t) {
      case 'object':
        return value !== null && typeof value === 'object' && !Array.isArray(value)
      case 'array':
        return Array.isArray(value)
      case 'string':
        return typeof value === 'string'
      case 'integer':
        return typeof value === 'number' && Number.isInteger(value)
      case 'number':
        return typeof value === 'number' && Number.isFinite(value)
      case 'boolean':
        return typeof value === 'boolean'
      case 'null':
        return value === null
      default:
        return true
    }
  }
  if (typeof type === 'string' && !is(type)) return [`${path} must be ${type === 'integer' ? 'an integer' : `a${/^[aeiou]/.test(type) ? 'n' : ''} ${type}`}`]
  if (Array.isArray(sc.enum) && !sc.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    errs.push(`${path} must be one of ${sc.enum.map((e) => JSON.stringify(e)).join(', ')}`)
  }
  if (typeof value === 'string') {
    if (typeof sc.minLength === 'number' && value.length < sc.minLength) errs.push(`${path} must be at least ${sc.minLength} characters`)
    if (typeof sc.maxLength === 'number' && value.length > sc.maxLength) errs.push(`${path} must be at most ${sc.maxLength} characters`)
  }
  if (typeof value === 'number') {
    if (typeof sc.minimum === 'number' && value < sc.minimum) errs.push(`${path} must be ≥ ${sc.minimum}`)
    if (typeof sc.maximum === 'number' && value > sc.maximum) errs.push(`${path} must be ≤ ${sc.maximum}`)
    if (typeof sc.exclusiveMinimum === 'number' && value <= sc.exclusiveMinimum) errs.push(`${path} must be > ${sc.exclusiveMinimum}`)
    if (typeof sc.exclusiveMaximum === 'number' && value >= sc.exclusiveMaximum) errs.push(`${path} must be < ${sc.exclusiveMaximum}`)
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const o = value as Record<string, unknown>
    for (const r of Array.isArray(sc.required) ? sc.required : []) if (typeof r === 'string' && !(r in o)) errs.push(`${path}.${r} is required`)
    const props = (sc.properties && typeof sc.properties === 'object' ? sc.properties : {}) as Record<string, unknown>
    for (const [k, v] of Object.entries(o)) if (k in props) errs.push(...validatePayload(v, props[k], schemas, `${path}.${k}`))
    if (sc.additionalProperties === false) { for (const k of Object.keys(o)) if (!(k in props)) errs.push(`${path}.${k} is not allowed`) }
  }
  if (Array.isArray(value) && sc.items) value.forEach((v, idx) => errs.push(...validatePayload(v, sc.items, schemas, `${path}[${idx}]`)))
  return errs
}

/** The declared type of a run, and the signals it accepts. */
export function typeOfRun(w: Pick<WorkerView, 'types'>, run: Pick<WorkerRun, 'type'>): WorkflowTypeDecl | undefined {
  return w.types.find((t) => t.name === run.type)
}

/* ─────────────────────────── failure analysis ─────────────────────────── */

export interface FailureLink {
  kind: string
  message: string
  type?: string
  nonRetryable?: boolean
  timeoutType?: string
  activity?: string
  childWorkflow?: string
}

export interface FailedRunIn {
  workflowId: string
  runId?: string
  type?: string
  status?: string
  closeTime?: string
  startTime?: string
  close: { eventType: string; chain: FailureLink[]; terminatedBy?: string; reason?: string; retryState?: string } | null
  error?: string
}

/**
 * A message with what differs between runs of the same cause taken out — ids,
 * UUIDs, hex, numbers, quoted values, each becoming `…` — so one cause is one
 * group, not one group per order.
 */
export function normaliseMessage(m: string): string {
  return m
    .replace(/"[^"]{1,200}"|'[^']{1,200}'/g, '…')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '…')
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/gi, '…')
    .replace(/\d+(\.\d+)?/g, '…')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300)
}

export interface Cause {
  key: string
  kind: 'application' | 'timeout' | 'terminated' | 'activity' | 'child' | 'canceled' | 'server' | 'unknown' | 'unreadable'
  /** A short title: `PaymentDeclined in ChargeCard`. */
  title: string
  /** The normalised message. */
  message: string
  nonRetryable?: boolean
  /** Terminate: who, from the interpreter's identity text (`terminate by <actor> (DurableRunAction …)`). */
  actor?: string
}

const TERMINATE_REASON = /^terminate by (\S+) \(DurableRunAction [^)]+\)(?:: ([\s\S]*))?$/

/**
 * The cause of one failed run: the INNERMOST application error (the exception
 * the code raised), else the innermost timeout, else the outermost link — with
 * the activity or child workflow it happened in. A terminated run is one cause
 * however its reasons differ, carrying who terminated it.
 */
export function causeOf(r: FailedRunIn): Cause {
  if (!r.close) return { key: 'unreadable', kind: 'unreadable', title: 'How it ended could not be read', message: r.error ?? '' }
  const chain = r.close.chain
  if (r.close.eventType === 'WorkflowExecutionTerminated' || chain[0]?.kind === 'terminated') {
    const m = TERMINATE_REASON.exec(r.close.reason ?? chain[0]?.message ?? '')
    return {
      key: 'terminated',
      kind: 'terminated',
      title: 'Terminated',
      message: normaliseMessage(m?.[2] ?? r.close.reason ?? ''),
      ...(m?.[1] ? { actor: m[1] } : {}),
    }
  }
  if (r.close.eventType === 'WorkflowExecutionTimedOut') {
    return { key: 'timeout|Workflow', kind: 'timeout', title: 'The run timed out (execution or run timeout)', message: '' }
  }
  const pick = [...chain].reverse().find((l) => l.kind === 'application') ?? [...chain].reverse().find((l) => l.kind === 'timeout') ?? chain[0]
  if (!pick) return { key: `unknown|${r.close.eventType}`, kind: 'unknown', title: r.close.eventType, message: '' }
  const idx = chain.indexOf(pick)
  const where = chain.slice(0, idx + 1).reverse().find((l) => l.kind === 'activity' || l.kind === 'child')
  const at = where?.activity ?? where?.childWorkflow
  const message = normaliseMessage(pick.message)
  const kind = (['application', 'timeout', 'activity', 'child', 'canceled', 'server'].includes(pick.kind) ? pick.kind : 'unknown') as Cause['kind']
  const what = pick.kind === 'application'
    ? (pick.type ?? 'Application error')
    : pick.kind === 'timeout'
    ? `${pick.timeoutType ?? ''} timeout`.trim()
    : pick.kind
  return {
    key: [kind, pick.type ?? pick.timeoutType ?? '', at ?? '', message].join('|'),
    kind,
    title: at ? `${what} in ${at}` : what,
    message,
    ...(pick.nonRetryable ? { nonRetryable: true } : {}),
  }
}

export interface FailureGroup {
  cause: Cause
  count: number
  runs: FailedRunIn[]
  /** Workflow types affected, with counts. */
  types: Record<string, number>
  statuses: Record<string, number>
  actors: string[]
  first?: string
  last?: string
}

/** Failed, timed-out and terminated runs grouped by cause, the largest (then most recent) first. */
export function groupFailures(runs: readonly FailedRunIn[]): FailureGroup[] {
  const groups = new Map<string, FailureGroup>()
  for (const r of runs) {
    const c = causeOf(r)
    const g = groups.get(c.key) ?? { cause: c, count: 0, runs: [], types: {}, statuses: {}, actors: [] }
    g.count++
    g.runs.push(r)
    if (r.type) g.types[r.type] = (g.types[r.type] ?? 0) + 1
    if (r.status) g.statuses[r.status] = (g.statuses[r.status] ?? 0) + 1
    if (c.actor && !g.actors.includes(c.actor)) g.actors.push(c.actor)
    const at = r.closeTime ?? r.startTime
    if (at) {
      if (!g.first || at < g.first) g.first = at
      if (!g.last || at > g.last) g.last = at
    }
    groups.set(c.key, g)
  }
  for (const g of groups.values()) g.runs.sort((a, b) => (b.closeTime ?? '').localeCompare(a.closeTime ?? ''))
  return [...groups.values()].sort((a, b) => b.count - a.count || (b.last ?? '').localeCompare(a.last ?? ''))
}

/** The runs of these types (the worker's), ignoring everything else in the namespace. */
export function failuresOfWorker(runs: readonly FailedRunIn[], w: Pick<WorkerView, 'types' | 'taskQueue'>): FailedRunIn[] {
  const types = new Set(w.types.map((t) => t.name))
  return types.size ? runs.filter((r) => !r.type || types.has(r.type)) : [...runs]
}

/* ─────────────────────────── scorecard ─────────────────────────── */

/** The scorer's durable signals (adhar-scorecards `temporal-signals.yaml`), and what each asks. */
export const DURABLE_SIGNALS: Record<string, { label: string; means: string }> = {
  durable_failure_ratio: { label: 'Failure ratio', means: 'Failed and timed-out runs are at most 5% of the runs closed in 7 days.' },
  durable_nondeterminism: { label: 'Deterministic', means: 'No NonDeterminismError workflow-task failure in 7 days (the workers’ SDK metrics).' },
  durable_steps_bounded: { label: 'Steps bounded', means: 'Every container, script and HTTP step has a deadline, or its definition a default timeout.' },
  durable_schedules_active: { label: 'Schedules active', means: 'No declared schedule has been paused for more than 7 days.' },
  durable_no_terminate: { label: 'No terminate in prod', means: 'No terminate DurableRunAction in a prod namespace in 30 days.' },
  durable_worker_metrics: { label: 'Worker metrics', means: 'Every DurableWorker’s pods export SDK metrics (up on its PodMonitor job).' },
  durable_compensation: { label: 'Compensates', means: 'A definition that calls out (HTTP steps or Argo delegations) compensates at least one task.' },
}

export interface ScoredSignal {
  name: string
  label: string
  means: string
  applicable: boolean
  /** 0..1 */
  score: number
  detail?: string
}

export interface ScorecardLike {
  configured?: boolean
  lastRun?: string
  error?: string
  services?: Array<
    {
      name: string
      kind?: string
      score?: number
      grade?: string
      environment?: string
      signals?: Array<{ name: string; applicable?: boolean; score?: number; detail?: string }>
    }
  >
}

export interface DurableScore {
  state: 'scored' | 'not-scored' | 'no-scorer'
  grade?: string
  score?: number
  /** The environment the scorer graded the application on (its most promoted). */
  environment?: string
  signals: ScoredSignal[]
  lastRun?: string
}

/**
 * The application's durable signals from the platform scorer's results. The
 * scorer appends `byNs[<environment namespace>]` to an application's signals,
 * so a service with none has no durable workflows on its graded environment.
 */
export function durableScore(sc: ScorecardLike | undefined, application: string): DurableScore {
  if (!sc || sc.configured === false) return { state: 'no-scorer', signals: [] }
  const svc = (sc.services ?? []).find((x) => x.name === application && (x.kind ?? 'application') === 'application')
  if (!svc) return { state: 'not-scored', signals: [], ...(sc.lastRun ? { lastRun: sc.lastRun } : {}) }
  const signals = (svc.signals ?? []).filter((x) => x.name.startsWith('durable_')).map((x): ScoredSignal => ({
    name: x.name,
    label: DURABLE_SIGNALS[x.name]?.label ?? x.name.replace(/^durable_/, '').replace(/_/g, ' '),
    means: DURABLE_SIGNALS[x.name]?.means ?? '',
    applicable: x.applicable !== false,
    score: typeof x.score === 'number' ? Math.max(0, Math.min(1, x.score)) : 0,
    ...(x.detail ? { detail: x.detail } : {}),
  }))
  return {
    state: 'scored',
    ...(svc.grade ? { grade: svc.grade } : {}),
    ...(typeof svc.score === 'number' ? { score: svc.score } : {}),
    ...(svc.environment ? { environment: svc.environment } : {}),
    signals,
    ...(sc.lastRun ? { lastRun: sc.lastRun } : {}),
  }
}

/**
 * Where a person reads the whole scorecard. The Scorecards page takes no
 * selection from its URL today, so this opens the list (the application is
 * named beside the link).
 */
export const SCORECARDS_HREF = '/scorecards'

/* ─────────────────────────── schedules ─────────────────────────── */

export interface DurableWorkflowObj {
  metadata: { name: string; namespace?: string; annotations?: Record<string, string>; labels?: Record<string, string> }
  spec?: {
    templates?: Array<{ name?: string; dag?: { tasks?: Array<{ name?: string; workflow?: { type?: string; taskQueue?: string } }> }; steps?: unknown }>
    schedules?: unknown[]
  }
}

export interface ScheduleDecl {
  name: string
  cron?: string[]
  calendar?: Array<Record<string, string>>
  interval?: Array<{ every?: string; offset?: string }>
  timezone?: string
  overlap?: string
  paused?: boolean
  parameters?: Record<string, string>
}

/** The declared types of `w` a definition starts (a code-workflow task on the worker's queue, or naming none). */
export function startsWorkerTypes(def: DurableWorkflowObj, w: Pick<WorkerView, 'types' | 'taskQueue'>): string[] {
  const types = new Set(w.types.map((t) => t.name))
  const out = new Set<string>()
  const visit = (t: { workflow?: { type?: string; taskQueue?: string } } | undefined) => {
    const wf = t?.workflow
    if (wf?.type && types.has(wf.type) && (!wf.taskQueue || wf.taskQueue === w.taskQueue)) out.add(wf.type)
  }
  for (const tpl of def.spec?.templates ?? []) {
    for (const t of tpl.dag?.tasks ?? []) visit(t)
    if (Array.isArray(tpl.steps)) {
      for (const group of tpl.steps) for (const t of Array.isArray(group) ? group : [group]) visit(t as { workflow?: { type?: string; taskQueue?: string } })
    }
  }
  return [...out].sort()
}

export function readScheduleDecl(raw: unknown): ScheduleDecl | null {
  if (!raw || typeof raw !== 'object') return null
  const d = raw as Record<string, unknown>
  if (typeof d.name !== 'string' || !d.name) return null
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined)
  return {
    name: d.name,
    ...(strs(d.cron)?.length ? { cron: strs(d.cron) } : {}),
    ...(Array.isArray(d.calendar) ? { calendar: d.calendar.filter((c) => c && typeof c === 'object') as Array<Record<string, string>> } : {}),
    ...(Array.isArray(d.interval) ? { interval: d.interval.filter((c) => c && typeof c === 'object') as Array<{ every?: string; offset?: string }> } : {}),
    ...(typeof d.timezone === 'string' ? { timezone: d.timezone } : {}),
    ...(typeof d.overlap === 'string' ? { overlap: d.overlap } : {}),
    ...(d.paused === true ? { paused: true } : {}),
    ...(d.parameters && typeof d.parameters === 'object'
      ? {
        parameters: Object.fromEntries(Object.entries(d.parameters as Record<string, unknown>).filter(([, v]) => typeof v === 'string')) as Record<
          string,
          string
        >,
      }
      : {}),
  }
}

/** How a declaration reads: `cron 0 2 * * 1-5`, `every 6h (offset 15m)`, `at hour 2 minute 0`. */
export function describeTiming(d: ScheduleDecl): string[] {
  const out: string[] = []
  for (const c of d.cron ?? []) out.push(`cron ${c}`)
  for (const i of d.interval ?? []) if (i.every) out.push(`every ${i.every}${i.offset ? ` (offset ${i.offset})` : ''}`)
  for (const c of d.calendar ?? []) {
    const parts = ['year', 'month', 'dayOfMonth', 'dayOfWeek', 'hour', 'minute', 'second'].filter((k) => c[k] !== undefined && c[k] !== '').map((k) =>
      `${k} ${c[k]}`
    )
    out.push(c.comment ? c.comment : parts.length ? `at ${parts.join(', ')}` : 'at midnight')
  }
  return out
}

export interface ServerSchedule {
  scheduleId: string
  paused: boolean
  next: string[]
  last?: { at?: string; workflowId?: string; runId?: string }
  specHash?: string
}

/** A ListSchedules entry (Temporal's JSON, as the BFF passes it) → what the page shows. */
export function readServerSchedule(raw: unknown): ServerSchedule | null {
  const e = (raw && typeof raw === 'object' ? raw : {}) as {
    scheduleId?: unknown
    info?: { paused?: unknown; notes?: unknown; futureActionTimes?: unknown; recentActions?: unknown }
  }
  const id = s(e.scheduleId)
  if (!id) return null
  const recent = Array.isArray(e.info?.recentActions)
    ? e.info!.recentActions as Array<{ scheduleTime?: unknown; actualTime?: unknown; startWorkflowResult?: { workflowId?: unknown; runId?: unknown } }>
    : []
  const last = recent.at(-1)
  const note = s(e.info?.notes)
  return {
    scheduleId: id,
    paused: e.info?.paused === true,
    next: (Array.isArray(e.info?.futureActionTimes) ? e.info!.futureActionTimes as unknown[] : []).filter((x): x is string => typeof x === 'string'),
    ...(last
      ? {
        last: {
          ...(s(last.actualTime) ?? s(last.scheduleTime) ? { at: s(last.actualTime) ?? s(last.scheduleTime) } : {}),
          ...(s(last.startWorkflowResult?.workflowId) ? { workflowId: s(last.startWorkflowResult?.workflowId) } : {}),
          ...(s(last.startWorkflowResult?.runId) ? { runId: s(last.startWorkflowResult?.runId) } : {}),
        },
      }
      : {}),
    ...(note?.startsWith('adhar.io/spec-hash=') ? { specHash: note.slice('adhar.io/spec-hash='.length) } : {}),
  }
}

export interface WorkerSchedule {
  /** `adhar-<definition>-<schedule>`, the id the interpreter keeps (durable/schedules.go ScheduleID). */
  id: string
  definition: string
  name: string
  starts: string[]
  timing: string[]
  timezone: string
  overlap: string
  declaredPaused: boolean
  parameters?: Record<string, string>
  /** The definition's `adhar.io/spec-hash` — what "Trigger now" pins. */
  specHash?: string
  /** Git owns the definition (Argo CD tracks it): pausing is a change to `spec.schedules[].paused` there. */
  gitOwned: boolean
  server?: ServerSchedule
  /** `missing`: declared, not on the server (it does not fire); `stale`: on the server from an older spec hash. */
  drift?: 'missing' | 'stale'
}

const SPEC_HASH = /^sha256:[0-9a-f]{64}$/

/**
 * The schedules that start this worker's workflows: every schedule declared by
 * a DurableWorkflow in its namespace whose tasks start one of its types, beside
 * what Temporal holds for it (`serverRead` false: nothing is judged).
 */
export function workerSchedules(
  defs: readonly DurableWorkflowObj[],
  server: readonly unknown[] | null,
  w: Pick<WorkerView, 'types' | 'taskQueue'>,
): WorkerSchedule[] {
  const byId = new Map((server ?? []).map(readServerSchedule).filter((x): x is ServerSchedule => x !== null).map((x) => [x.scheduleId, x]))
  const out: WorkerSchedule[] = []
  for (const d of defs) {
    const starts = startsWorkerTypes(d, w)
    if (!starts.length) continue
    const hash = d.metadata.annotations?.['adhar.io/spec-hash']
    for (const decl of (d.spec?.schedules ?? []).map(readScheduleDecl)) {
      if (!decl) continue
      const id = `adhar-${d.metadata.name}-${decl.name}`
      const srv = byId.get(id)
      const specHash = hash && SPEC_HASH.test(hash) ? hash : undefined
      out.push({
        id,
        definition: d.metadata.name,
        name: decl.name,
        starts,
        timing: describeTiming(decl),
        timezone: decl.timezone || 'UTC',
        overlap: decl.overlap || 'Skip',
        declaredPaused: decl.paused === true,
        ...(decl.parameters && Object.keys(decl.parameters).length ? { parameters: decl.parameters } : {}),
        ...(specHash ? { specHash } : {}),
        gitOwned: Boolean(d.metadata.annotations?.['argocd.argoproj.io/tracking-id']),
        ...(srv ? { server: srv } : {}),
        ...(server && !srv ? { drift: 'missing' as const } : srv?.specHash && specHash && srv.specHash !== specHash ? { drift: 'stale' as const } : {}),
      })
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id))
}

/** "Trigger now": a DurableRun of the definition pinned to its spec hash, with the schedule's parameters — or why not. */
export function triggerNow(
  row: WorkerSchedule,
): { ok: true; definition: string; specHash: string; parameters?: Record<string, string> } | { ok: false; reason: string } {
  if (!row.specHash) {
    return { ok: false, reason: `${row.definition} carries no adhar.io/spec-hash: a run must pin the exact definition it starts, so publish it again first.` }
  }
  return { ok: true, definition: row.definition, specHash: row.specHash, ...(row.parameters ? { parameters: { ...row.parameters } } : {}) }
}

/** The DurableRun "Trigger now" creates (canvas: the definition, pinned). */
export function buildDefinitionRun(
  o: { namespace: string; actor: Caller; definition: string; specHash: string; parameters?: Record<string, string> },
): RequestObj {
  if (!SPEC_HASH.test(o.specHash)) throw new Error('A run must name the spec hash of the definition it starts.')
  return {
    apiVersion: API_VERSION,
    kind: 'DurableRun',
    metadata: { generateName: nameStem(o.definition, 'run'), namespace: o.namespace, labels: { ...CREATED_BY } },
    spec: {
      actor: { username: o.actor.username, groups: [...o.actor.groups] },
      definition: { name: o.definition, specHash: o.specHash },
      ...(o.parameters && Object.keys(o.parameters).length ? { parameters: { ...o.parameters } } : {}),
    },
  }
}

/** The run view in Platform → Workflows (Queries, Logs, the full run page). */
export const fullRunHref = (namespace: string, r: { workflowId: string; runId?: string }) =>
  `/platform?section=workflow-runs&run=${encodeURIComponent(`temporal:${namespace}/code/${encodeURIComponent(r.workflowId)}${r.runId ? `/${r.runId}` : ''}`)}`
