/**
 * Pure summarisers for the delivery tools (tools-delivery.ts).
 *
 * Every function here turns one raw CRD object — an Argo CD Application, a
 * Tekton PipelineRun/TaskRun, a Kargo Stage/Freight/Promotion, an Argo
 * Workflow, an Argo Rollout/AnalysisRun, a ReplicaSet — into the few fields a
 * model needs to reason about delivery. No I/O, so every shape is unit-tested
 * against a literal object.
 *
 * The shapes mirror what the console's own views already parse
 * (modules/deliver/src/data/argocd-api.ts, rollout-state.ts,
 * packages/api-clients/src/kargo, modules/platform/src/views/tekton.tsx,
 * server/workflows/model.ts) so the agent and the UI never disagree about
 * what a status means.
 */

/* ─────────────────────────── common ─────────────────────────── */

export interface KMeta {
  name?: string
  namespace?: string
  uid?: string
  creationTimestamp?: string
  labels?: Record<string, string>
  annotations?: Record<string, string>
  ownerReferences?: Array<{ kind?: string; name?: string }>
  managedFields?: Array<{ manager?: string; operation?: string; time?: string; subresource?: string }>
}

export interface KCondition {
  type?: string
  status?: string
  reason?: string
  message?: string
  lastTransitionTime?: string
}

/** Cut a string to `n` characters, marking the cut. */
export function clip(s: unknown, n = 200): string | undefined {
  if (typeof s !== 'string' || !s) return undefined
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > n ? `${one.slice(0, n - 1)}…` : one
}

/** First line of a commit message, clipped. */
export function firstLine(s: unknown, n = 100): string | undefined {
  if (typeof s !== 'string' || !s) return undefined
  return clip(s.split('\n')[0], n)
}

/** A git SHA shortened for display; anything that is not a SHA (a tag, a chart version) is kept. */
export function shortRev(rev: unknown): string | undefined {
  if (typeof rev !== 'string' || !rev) return undefined
  return /^[0-9a-f]{40}$/i.test(rev) ? rev.slice(0, 8) : rev
}

export function ms(t: string | undefined): number | undefined {
  if (!t) return undefined
  const v = Date.parse(t)
  return Number.isFinite(v) ? v : undefined
}

/** Human duration between two timestamps; `end` absent → until `now` (still running). */
export function duration(start: string | undefined, end: string | undefined, now: number): string | undefined {
  const s = ms(start)
  if (s === undefined) return undefined
  const e = ms(end) ?? now
  let sec = Math.max(0, Math.floor((e - s) / 1000))
  const h = Math.floor(sec / 3600)
  sec -= h * 3600
  const m = Math.floor(sec / 60)
  sec -= m * 60
  if (h) return `${h}h ${m}m`
  if (m) return `${m}m ${sec}s`
  return `${sec}s`
}

export function newestFirst<T extends { metadata?: KMeta }>(a: T, b: T): number {
  return (ms(b.metadata?.creationTimestamp) ?? 0) - (ms(a.metadata?.creationTimestamp) ?? 0)
}

/** The tail of a repo URL — `org/repo` — enough to name it without the host. */
export function repoShort(url: unknown): string | undefined {
  if (typeof url !== 'string' || !url) return undefined
  const clean = url.replace(/\.git$/, '').replace(/\/+$/, '')
  const parts = clean.split(/[/:]/).filter(Boolean)
  return parts.slice(-2).join('/')
}

/* ─────────────────────────── Argo CD ─────────────────────────── */

export interface ArgoSource {
  repoURL?: string
  path?: string
  chart?: string
  targetRevision?: string
}

export interface ArgoResource {
  group?: string
  version?: string
  kind?: string
  namespace?: string
  name?: string
  status?: string
  hook?: boolean
  requiresPruning?: boolean
  health?: { status?: string; message?: string }
}

export interface ArgoHistory {
  id?: number
  revision?: string
  revisions?: string[]
  deployedAt?: string
  deployStartedAt?: string
  source?: ArgoSource
  sources?: ArgoSource[]
  initiatedBy?: { username?: string; automated?: boolean }
}

export interface ArgoApp {
  metadata?: KMeta
  spec?: {
    project?: string
    source?: ArgoSource
    sources?: ArgoSource[]
    destination?: { namespace?: string; server?: string; name?: string }
    syncPolicy?: { automated?: { prune?: boolean; selfHeal?: boolean } | null; syncOptions?: string[] }
    ignoreDifferences?: unknown[]
  }
  status?: {
    sync?: { status?: string; revision?: string; revisions?: string[]; comparedTo?: { source?: ArgoSource; sources?: ArgoSource[] } }
    health?: { status?: string; message?: string }
    operationState?: {
      phase?: string
      message?: string
      startedAt?: string
      finishedAt?: string
      operation?: { initiatedBy?: { username?: string; automated?: boolean }; sync?: { revision?: string } }
      syncResult?: {
        revision?: string
        resources?: Array<{ kind?: string; name?: string; namespace?: string; status?: string; message?: string; hookPhase?: string; syncPhase?: string }>
      }
    }
    conditions?: Array<{ type?: string; message?: string; lastTransitionTime?: string }>
    resources?: ArgoResource[]
    history?: ArgoHistory[]
    reconciledAt?: string
  }
}

export function sourceText(s: ArgoSource | undefined): string | undefined {
  if (!s?.repoURL) return undefined
  const where = s.chart ? `chart ${s.chart}` : s.path ? s.path : ''
  return `${repoShort(s.repoURL)}${where ? ` ${where}` : ''}${s.targetRevision ? ` @ ${s.targetRevision}` : ''}`
}

export function appSourceText(app: ArgoApp): string | undefined {
  const sources = app.spec?.sources ?? []
  if (sources.length) {
    const first = sourceText(sources[0])
    return sources.length > 1 ? `${first ?? '?'} (+${sources.length - 1} more source${sources.length > 2 ? 's' : ''})` : first
  }
  return sourceText(app.spec?.source)
}

/** Lower = needs attention sooner. */
export function appAttention(app: ArgoApp): number {
  const h = app.status?.health?.status
  const s = app.status?.sync?.status
  const op = app.status?.operationState?.phase
  if (h === 'Degraded' || h === 'Missing') return 0
  if (op === 'Failed' || op === 'Error') return 1
  if (s === 'OutOfSync') return 2
  if (h === 'Progressing' || op === 'Running') return 3
  if (h === 'Suspended' || h === 'Unknown' || s === 'Unknown' || !h) return 4
  return 5
}

export function appRow(app: ArgoApp): Record<string, unknown> {
  const st = app.status ?? {}
  const op = st.operationState
  const issue = (st.conditions ?? []).find((c) => /Error|Warning/.test(c.type ?? ''))
  return {
    name: app.metadata?.name,
    namespace: app.metadata?.namespace,
    project: app.spec?.project,
    sync: st.sync?.status ?? 'Unknown',
    health: st.health?.status ?? 'Unknown',
    revision: shortRev(st.sync?.revision ?? st.sync?.revisions?.[0]),
    source: appSourceText(app),
    destination: app.spec?.destination?.namespace,
    ...(op ? { lastOperation: { phase: op.phase, finishedAt: op.finishedAt ?? op.startedAt } } : {}),
    ...(issue ? { issue: `${issue.type}: ${clip(issue.message, 160) ?? ''}` } : st.health?.message ? { issue: clip(st.health.message, 160) } : {}),
  }
}

export interface AppCounts {
  synced: number
  outOfSync: number
  healthy: number
  degraded: number
  progressing: number
  missing: number
  suspended: number
  unknown: number
  operationFailed: number
}

export function appCounts(apps: ArgoApp[]): AppCounts {
  const c: AppCounts = { synced: 0, outOfSync: 0, healthy: 0, degraded: 0, progressing: 0, missing: 0, suspended: 0, unknown: 0, operationFailed: 0 }
  for (const a of apps) {
    const s = a.status?.sync?.status
    if (s === 'Synced') c.synced++
    else if (s === 'OutOfSync') c.outOfSync++
    switch (a.status?.health?.status) {
      case 'Healthy': c.healthy++; break
      case 'Degraded': c.degraded++; break
      case 'Progressing': c.progressing++; break
      case 'Missing': c.missing++; break
      case 'Suspended': c.suspended++; break
      default: c.unknown++
    }
    const op = a.status?.operationState?.phase
    if (op === 'Failed' || op === 'Error') c.operationFailed++
  }
  return c
}

export function historyRows(app: ArgoApp, limit: number, now: number): Array<Record<string, unknown>> {
  const current = app.status?.sync?.revision ?? app.status?.sync?.revisions?.[0]
  const hist = [...(app.status?.history ?? [])].sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
  const maxId = hist[0]?.id
  return hist.slice(0, limit).map((h) => {
    const rev = h.revision ?? h.revisions?.[0]
    const by = h.initiatedBy?.username ? h.initiatedBy.username : h.initiatedBy?.automated ? 'automated sync' : undefined
    return {
      id: h.id,
      revision: shortRev(rev),
      ...(h.revisions && h.revisions.length > 1 ? { revisions: h.revisions.map(shortRev) } : {}),
      deployedAt: h.deployedAt,
      ...(h.deployStartedAt && h.deployedAt ? { took: duration(h.deployStartedAt, h.deployedAt, now) } : {}),
      ...(by ? { initiatedBy: by } : {}),
      source: sourceText(h.source ?? h.sources?.[0]),
      ...((current ? rev === current : h.id === maxId) ? { current: true } : {}),
    }
  })
}

export function isProblemResource(r: ArgoResource): boolean {
  return (!!r.status && r.status !== 'Synced') ||
    (!!r.health?.status && r.health.status !== 'Healthy') ||
    !!r.requiresPruning
}

export function resourceRow(r: ArgoResource): Record<string, unknown> {
  return {
    resource: `${r.kind}/${r.name}`,
    ...(r.group ? { group: r.group } : {}),
    ...(r.namespace ? { namespace: r.namespace } : {}),
    sync: r.status,
    ...(r.health?.status ? { health: r.health.status } : {}),
    ...(r.health?.message ? { message: clip(r.health.message, 200) } : {}),
    ...(r.requiresPruning ? { requiresPruning: true } : {}),
    ...(r.hook ? { hook: true } : {}),
  }
}

/* ─────────────────────────── Tekton ─────────────────────────── */

export interface TektonStep {
  name?: string
  container?: string
  terminated?: { exitCode?: number; reason?: string; message?: string; startedAt?: string; finishedAt?: string }
  running?: { startedAt?: string }
  waiting?: { reason?: string; message?: string }
}

export interface TektonPipelineRun {
  metadata?: KMeta
  spec?: { pipelineRef?: { name?: string }; pipelineSpec?: unknown; params?: Array<{ name?: string; value?: unknown }>; status?: string }
  status?: {
    startTime?: string
    completionTime?: string
    conditions?: KCondition[]
    childReferences?: Array<{ name?: string; kind?: string; pipelineTaskName?: string }>
    skippedTasks?: Array<{ name?: string; reason?: string }>
    results?: Array<{ name?: string; value?: unknown }>
    pipelineSpec?: { tasks?: unknown[]; finally?: unknown[] }
  }
}

export interface TektonTaskRun {
  metadata?: KMeta
  spec?: { taskRef?: { name?: string } }
  status?: {
    conditions?: KCondition[]
    podName?: string
    startTime?: string
    completionTime?: string
    steps?: TektonStep[]
  }
}

export type RunState = 'succeeded' | 'failed' | 'cancelled' | 'running' | 'pending'

const CANCELLED = new Set(['Cancelled', 'PipelineRunCancelled', 'TaskRunCancelled', 'StoppedRunFinally', 'CancelledRunFinally'])

export function succeededCondition(conds: KCondition[] | undefined): KCondition | undefined {
  return (conds ?? []).find((c) => c.type === 'Succeeded') ?? (conds ?? [])[0]
}

export function tektonState(conds: KCondition[] | undefined): RunState {
  const c = succeededCondition(conds)
  if (!c) return 'pending'
  if (c.status === 'True') return 'succeeded'
  if (c.status === 'False') return CANCELLED.has(c.reason ?? '') ? 'cancelled' : 'failed'
  return c.reason === 'Pending' || c.reason === 'PipelineRunPending' ? 'pending' : 'running'
}

export function pipelineOf(run: TektonPipelineRun): string {
  return run.metadata?.labels?.['tekton.dev/pipeline'] ?? run.spec?.pipelineRef?.name ?? (run.spec?.pipelineSpec ? 'inline' : 'unknown')
}

/** `done/total` from the controller's own tally in the Succeeded message. */
export function taskProgress(run: TektonPipelineRun): string | undefined {
  const msg = succeededCondition(run.status?.conditions)?.message ?? ''
  const n = (label: string) => {
    const m = new RegExp(`${label}:?\\s*(\\d+)`).exec(msg)
    return m ? Number(m[1]) : undefined
  }
  const completed = n('Tasks Completed')
  if (completed === undefined) return undefined
  const failed = n('Failed') ?? 0
  const skipped = n('Skipped') ?? 0
  const incomplete = n('Incomplete') ?? 0
  return `${completed}/${completed + incomplete + skipped} done${failed ? `, ${failed} failed` : ''}${skipped ? `, ${skipped} skipped` : ''}`
}

export function pipelineRunRow(run: TektonPipelineRun, now: number): Record<string, unknown> {
  const state = tektonState(run.status?.conditions)
  const c = succeededCondition(run.status?.conditions)
  const labels = run.metadata?.labels ?? {}
  const trigger = labels['triggers.tekton.dev/eventlistener'] ?? labels['triggers.tekton.dev/trigger']
  return {
    name: run.metadata?.name,
    namespace: run.metadata?.namespace,
    pipeline: pipelineOf(run),
    state,
    ...(c?.reason ? { reason: c.reason } : {}),
    started: run.status?.startTime ?? run.metadata?.creationTimestamp,
    duration: duration(run.status?.startTime, run.status?.completionTime, now),
    ...(taskProgress(run) ? { tasks: taskProgress(run) } : {}),
    ...(trigger ? { trigger } : {}),
    ...(state === 'failed' && c?.message ? { message: clip(c.message, 200) } : {}),
  }
}

/** The step that broke a TaskRun: first non-zero exit, else the first still waiting with a reason. */
export function failingStep(tr: TektonTaskRun): TektonStep | undefined {
  const steps = tr.status?.steps ?? []
  return steps.find((s) => s.terminated && (s.terminated.exitCode ?? 0) !== 0) ??
    steps.find((s) => s.waiting?.reason && s.waiting.reason !== 'PodInitializing')
}

export function stepContainer(s: TektonStep): string | undefined {
  return s.container ?? (s.name ? `step-${s.name}` : undefined)
}

export function taskRunRow(tr: TektonTaskRun, now: number): Record<string, unknown> {
  const state = tektonState(tr.status?.conditions)
  const c = succeededCondition(tr.status?.conditions)
  const step = state === 'succeeded' ? undefined : failingStep(tr)
  return {
    task: tr.metadata?.labels?.['tekton.dev/pipelineTask'] ?? tr.metadata?.name,
    taskRun: tr.metadata?.name,
    state,
    ...(c?.reason && state !== 'succeeded' ? { reason: c.reason } : {}),
    duration: duration(tr.status?.startTime, tr.status?.completionTime, now),
    ...(step
      ? {
        failedStep: {
          name: step.name,
          container: stepContainer(step),
          ...(step.terminated ? { exitCode: step.terminated.exitCode, reason: step.terminated.reason } : {}),
          ...(step.waiting ? { waiting: step.waiting.reason, message: clip(step.waiting.message, 200) } : {}),
        },
      }
      : {}),
    ...(state === 'failed' && c?.message ? { message: clip(c.message, 300) } : {}),
    ...(tr.status?.podName ? { pod: tr.status.podName } : {}),
  }
}

/* ─────────────────────────── Kargo ─────────────────────────── */

type Origin = { kind?: string; name?: string }

export interface KargoStage {
  metadata?: KMeta
  spec?: {
    requestedFreight?: Array<{ origin?: Origin; sources?: { direct?: boolean; stages?: string[] } }>
    subscriptions?: { warehouse?: string; upstreamStages?: Array<{ name?: string }> }
  }
  status?: {
    phase?: string
    message?: string
    health?: { status?: string; issues?: string[] }
    currentFreight?: { name?: string }
    freightHistory?: Array<{
      items?: Record<string, { name?: string; origin?: Origin }>
      verificationHistory?: Array<{ phase?: string; message?: string; startTime?: string; finishTime?: string; analysisRun?: { name?: string } }>
    }>
    lastPromotion?: { name?: string; finishedAt?: string; status?: { phase?: string; message?: string }; freight?: { name?: string; origin?: Origin } }
    currentPromotion?: { name?: string; freight?: { name?: string } }
    conditions?: KCondition[]
  }
}

export interface KargoFreight {
  metadata?: KMeta
  alias?: string
  warehouse?: string
  origin?: Origin
  images?: Array<{ repoURL?: string; tag?: string; digest?: string }>
  commits?: Array<{ repoURL?: string; id?: string; message?: string; branch?: string; tag?: string }>
  charts?: Array<{ repoURL?: string; name?: string; version?: string }>
  status?: { verifiedIn?: Record<string, unknown>; approvedFor?: Record<string, unknown> }
}

export interface KargoPromotion {
  metadata?: KMeta
  spec?: { stage?: string; freight?: string }
  status?: { phase?: string; message?: string; finishedAt?: string; state?: Record<string, unknown>; freight?: { name?: string; origin?: Origin } }
}

export function freightLabel(f: KargoFreight | undefined, id?: string): string | undefined {
  if (!f) return id ? id.slice(0, 12) : undefined
  const img = f.images?.[0]
  if (img?.repoURL) return `${repoShort(img.repoURL)}:${img.tag ?? (img.digest ? img.digest.slice(0, 19) : 'latest')}`
  const commit = f.commits?.[0]
  if (commit?.id) return `${repoShort(commit.repoURL)}@${commit.id.slice(0, 8)}`
  return f.alias ?? f.metadata?.labels?.['kargo.akuity.io/alias'] ?? f.metadata?.name?.slice(0, 12)
}

export function stageHealth(s: KargoStage): string {
  const h = s.status?.health?.status
  if (h) return h
  const ready = (s.status?.conditions ?? []).find((c) => c.type === 'Ready')
  if (ready) return ready.status === 'True' ? 'Healthy' : 'Unhealthy'
  return 'Unknown'
}

export function stageNeedsAttention(s: KargoStage): boolean {
  const h = stageHealth(s)
  const v = s.status?.freightHistory?.[0]?.verificationHistory?.[0]?.phase
  const last = s.status?.lastPromotion?.status?.phase
  return h === 'Unhealthy' || v === 'Failed' || v === 'Error' || last === 'Failed' || last === 'Errored' ||
    s.status?.phase === 'Failed' || s.status?.phase === 'Erroring'
}

export function stageRow(s: KargoStage, freightById: Map<string, KargoFreight>): Record<string, unknown> {
  const st = s.status ?? {}
  const latest = st.freightHistory?.[0]
  const items = Object.values(latest?.items ?? {})
  const currentIds = items.length ? items.map((i) => i.name).filter((x): x is string => !!x) : st.currentFreight?.name ? [st.currentFreight.name] : []
  const verification = latest?.verificationHistory?.[0]
  const upstream = [
    ...(s.spec?.subscriptions?.upstreamStages ?? []).map((u) => u.name),
    ...(s.spec?.requestedFreight ?? []).flatMap((r) => r.sources?.stages ?? []),
  ].filter(Boolean)
  const warehouses = [
    ...(s.spec?.subscriptions?.warehouse ? [s.spec.subscriptions.warehouse] : []),
    ...(s.spec?.requestedFreight ?? []).filter((r) => r.sources?.direct && r.origin?.name).map((r) => r.origin!.name!),
  ]
  const issues = [
    ...(st.health?.issues ?? []),
    ...(st.conditions ?? [])
      .filter((c) => (c.type === 'Healthy' || c.type === 'Ready') && c.status === 'False')
      .map((c) => `${c.type}${c.reason ? ` (${c.reason})` : ''}${c.message ? `: ${c.message}` : ''}`),
  ]
  return {
    name: s.metadata?.name,
    project: s.metadata?.namespace,
    ...(s.metadata?.labels?.['adhar.io/application'] ? { application: s.metadata.labels['adhar.io/application'] } : {}),
    ...(s.metadata?.labels?.['adhar.io/environment'] ? { environment: s.metadata.labels['adhar.io/environment'] } : {}),
    health: stageHealth(s),
    ...(st.phase && st.phase !== 'NotApplicable' ? { phase: st.phase } : {}),
    currentFreight: currentIds.slice(0, 4).map((id) => ({ id: id.slice(0, 12), artifact: freightLabel(freightById.get(id), id) })),
    ...(verification?.phase
      ? { verification: { phase: verification.phase, ...(verification.message ? { message: clip(verification.message, 200) } : {}), at: verification.finishTime ?? verification.startTime, ...(verification.analysisRun?.name ? { analysisRun: verification.analysisRun.name } : {}) } }
      : {}),
    ...(st.lastPromotion?.name
      ? { lastPromotion: { name: st.lastPromotion.name, phase: st.lastPromotion.status?.phase, finishedAt: st.lastPromotion.finishedAt, ...(st.lastPromotion.status?.message ? { message: clip(st.lastPromotion.status.message, 200) } : {}) } }
      : {}),
    ...(st.currentPromotion?.name ? { promoting: st.currentPromotion.name } : {}),
    ...(upstream.length ? { upstream: [...new Set(upstream)] } : {}),
    ...(warehouses.length ? { warehouses: [...new Set(warehouses)] } : {}),
    ...(issues.length ? { issues: [...new Set(issues)].slice(0, 3).map((i) => clip(i, 200)) } : {}),
  }
}

export function freightRow(f: KargoFreight): Record<string, unknown> {
  return {
    id: f.metadata?.name?.slice(0, 12),
    ...(f.alias ?? f.metadata?.labels?.['kargo.akuity.io/alias'] ? { alias: f.alias ?? f.metadata?.labels?.['kargo.akuity.io/alias'] } : {}),
    project: f.metadata?.namespace,
    warehouse: f.warehouse ?? f.origin?.name,
    created: f.metadata?.creationTimestamp,
    ...(f.images?.length ? { images: f.images.slice(0, 5).map((i) => `${i.repoURL}:${i.tag ?? i.digest?.slice(0, 19) ?? 'latest'}`) } : {}),
    ...(f.commits?.length
      ? { commits: f.commits.slice(0, 5).map((c) => ({ repo: repoShort(c.repoURL), id: c.id?.slice(0, 8), ...(c.branch ? { branch: c.branch } : {}), ...(c.tag ? { tag: c.tag } : {}), ...(c.message ? { message: firstLine(c.message) } : {}) })) }
      : {}),
    ...(f.charts?.length ? { charts: f.charts.slice(0, 5).map((c) => `${c.name ?? repoShort(c.repoURL)}@${c.version ?? '?'}`) } : {}),
    verifiedIn: Object.keys(f.status?.verifiedIn ?? {}),
    ...(Object.keys(f.status?.approvedFor ?? {}).length ? { approvedFor: Object.keys(f.status!.approvedFor!) } : {}),
  }
}

/** The commit a promotion's git-push step recorded in `status.state`. */
export function pushedCommit(state: Record<string, unknown> | undefined): string | undefined {
  for (const v of Object.values(state ?? {})) {
    const c = v && typeof v === 'object' ? (v as { commit?: unknown }).commit : undefined
    if (typeof c === 'string' && /^[0-9a-f]{7,40}$/i.test(c)) return c.slice(0, 8)
  }
  return undefined
}

export function promotionFailed(p: KargoPromotion): boolean {
  return ['Failed', 'Errored', 'Aborted'].includes(p.status?.phase ?? '')
}

export function promotionRow(p: KargoPromotion, now: number): Record<string, unknown> {
  const actor = p.metadata?.annotations?.['kargo.akuity.io/create-actor']
  const commit = pushedCommit(p.status?.state)
  return {
    name: p.metadata?.name,
    project: p.metadata?.namespace,
    stage: p.spec?.stage,
    freight: p.spec?.freight?.slice(0, 12),
    ...(p.status?.freight?.origin?.name ? { origin: p.status.freight.origin.name } : {}),
    phase: p.status?.phase ?? 'Pending',
    created: p.metadata?.creationTimestamp,
    ...(p.status?.finishedAt ? { finished: p.status.finishedAt, took: duration(p.metadata?.creationTimestamp, p.status.finishedAt, now) } : {}),
    ...(actor ? { actor } : {}),
    ...(commit ? { commit } : {}),
    ...(p.status?.message && p.status.phase !== 'Succeeded' ? { message: clip(p.status.message, 240) } : {}),
  }
}

/* ─────────────────────────── Argo Workflows ─────────────────────────── */

export interface WorkflowLike {
  metadata?: KMeta
  spec?: { workflowTemplateRef?: { name?: string; clusterScope?: boolean }; entrypoint?: string; suspend?: boolean }
  status?: { phase?: string; startedAt?: string; finishedAt?: string; message?: string; progress?: string }
}

export function workflowRow(w: WorkflowLike, now: number): Record<string, unknown> {
  const l = w.metadata?.labels ?? {}
  const template = w.spec?.workflowTemplateRef?.name ?? l['workflows.argoproj.io/workflow-template'] ?? l['workflows.argoproj.io/cluster-workflow-template']
  const cron = l['workflows.argoproj.io/cron-workflow']
  const phase = w.status?.phase ?? 'Pending'
  return {
    name: w.metadata?.name,
    namespace: w.metadata?.namespace,
    phase,
    ...(template ? { template } : {}),
    ...(cron ? { cronWorkflow: cron } : {}),
    started: w.status?.startedAt ?? w.metadata?.creationTimestamp,
    ...(w.status?.startedAt ? { duration: duration(w.status.startedAt, w.status.finishedAt, now) } : {}),
    ...(w.status?.progress ? { progress: w.status.progress } : {}),
    ...(w.spec?.suspend ? { suspended: true } : {}),
    ...(w.status?.message && phase !== 'Succeeded' ? { message: clip(w.status.message, 200) } : {}),
  }
}

export interface CronWorkflowLike {
  metadata?: KMeta
  spec?: {
    schedule?: string
    schedules?: string[]
    timezone?: string
    suspend?: boolean
    concurrencyPolicy?: string
    workflowSpec?: { workflowTemplateRef?: { name?: string } }
  }
  status?: {
    lastScheduledTime?: string
    active?: unknown[]
    succeeded?: number
    failed?: number
    phase?: string
    conditions?: KCondition[]
  }
}

export function cronWorkflowRow(c: CronWorkflowLike): Record<string, unknown> {
  const schedules = c.spec?.schedules?.length ? c.spec.schedules : c.spec?.schedule ? [c.spec.schedule] : []
  const errors = (c.status?.conditions ?? []).filter((x) => x.status === 'True' && /Error/.test(x.type ?? ''))
  return {
    name: c.metadata?.name,
    namespace: c.metadata?.namespace,
    schedule: schedules.join(', '),
    ...(c.spec?.timezone ? { timezone: c.spec.timezone } : {}),
    suspended: !!c.spec?.suspend,
    ...(c.spec?.workflowSpec?.workflowTemplateRef?.name ? { template: c.spec.workflowSpec.workflowTemplateRef.name } : {}),
    ...(c.spec?.concurrencyPolicy ? { concurrencyPolicy: c.spec.concurrencyPolicy } : {}),
    lastScheduled: c.status?.lastScheduledTime,
    active: (c.status?.active ?? []).length,
    ...(typeof c.status?.succeeded === 'number' ? { succeeded: c.status.succeeded } : {}),
    ...(typeof c.status?.failed === 'number' ? { failed: c.status.failed } : {}),
    ...(c.status?.phase ? { phase: c.status.phase } : {}),
    ...(errors.length ? { errors: errors.map((e) => `${e.type}: ${clip(e.message, 200) ?? ''}`) } : {}),
  }
}

/* ─────────────────────────── Argo Rollouts ─────────────────────────── */

export interface RolloutLike {
  metadata?: KMeta & { generation?: number }
  spec?: {
    replicas?: number
    paused?: boolean
    workloadRef?: { kind?: string; name?: string }
    template?: { spec?: { containers?: Array<{ name?: string; image?: string }> } }
    strategy?: {
      canary?: { steps?: Array<Record<string, unknown>>; analysis?: { templates?: Array<{ templateName?: string }> } }
      blueGreen?: { activeService?: string; previewService?: string; autoPromotionEnabled?: boolean }
    }
  }
  status?: {
    phase?: string
    message?: string
    abort?: boolean
    currentStepIndex?: number
    currentPodHash?: string
    stableRS?: string
    replicas?: number
    updatedReplicas?: number
    readyReplicas?: number
    availableReplicas?: number
    pauseConditions?: Array<{ reason?: string; startTime?: string }>
    conditions?: Array<KCondition & { lastUpdateTime?: string }>
    canary?: {
      weights?: { canary?: { weight?: number; podTemplateHash?: string }; stable?: { weight?: number; podTemplateHash?: string } }
      currentStepAnalysisRunStatus?: { name?: string; status?: string; message?: string }
      currentBackgroundAnalysisRunStatus?: { name?: string; status?: string; message?: string }
    }
    blueGreen?: {
      activeSelector?: string
      previewSelector?: string
      prePromotionAnalysisRunStatus?: { name?: string; status?: string; message?: string }
      postPromotionAnalysisRunStatus?: { name?: string; status?: string; message?: string }
    }
  }
}

/** One canary step in the words the spec used (as rollout-state.ts describes it). */
export function describeStep(s: Record<string, unknown> | undefined): string | undefined {
  if (!s) return undefined
  if ('setWeight' in s) return `setWeight ${s.setWeight}%`
  if ('pause' in s) {
    const p = s.pause as { duration?: string | number } | null
    return p?.duration !== undefined && p?.duration !== null ? `pause ${p.duration}` : 'pause until promoted'
  }
  if ('analysis' in s) return 'analysis'
  if ('experiment' in s) return 'experiment'
  if ('setCanaryScale' in s) return 'scale canary'
  return Object.keys(s)[0] ?? 'step'
}

export function rolloutPhase(r: RolloutLike): string {
  if (r.status?.phase) return r.status.phase
  if (r.status?.abort) return 'Degraded'
  if (r.spec?.paused || r.status?.pauseConditions?.length) return 'Paused'
  return 'Unknown'
}

export function rolloutAttention(r: RolloutLike): number {
  if (r.status?.abort) return -1
  return ({ Degraded: 0, Paused: 1, Progressing: 2, Unknown: 3, Healthy: 4 } as Record<string, number>)[rolloutPhase(r)] ?? 3
}

export function rolloutSummary(r: RolloutLike): Record<string, unknown> {
  const st = r.status ?? {}
  const strategy = r.spec?.strategy?.canary ? 'canary' : r.spec?.strategy?.blueGreen ? 'blueGreen' : 'none'
  const steps = r.spec?.strategy?.canary?.steps ?? []
  const idx = st.currentStepIndex
  const w = st.canary?.weights
  return {
    name: r.metadata?.name,
    namespace: r.metadata?.namespace,
    strategy,
    phase: rolloutPhase(r),
    ...(st.abort ? { aborted: true } : {}),
    ...(st.message ? { message: clip(st.message, 200) } : {}),
    ...(strategy === 'canary' && steps.length
      ? { step: `${Math.min(idx ?? 0, steps.length)}/${steps.length}`, ...(idx !== undefined && idx < steps.length ? { currentStep: describeStep(steps[idx]) } : {}) }
      : {}),
    ...(w?.canary?.weight !== undefined ? { canaryWeight: w.canary.weight, stableWeight: w.stable?.weight ?? Math.max(0, 100 - w.canary.weight) } : {}),
    replicas: {
      desired: r.spec?.replicas ?? st.replicas ?? 0,
      updated: st.updatedReplicas ?? 0,
      ready: st.readyReplicas ?? 0,
      available: st.availableReplicas ?? 0,
    },
    ...(st.pauseConditions?.length ? { pausedBecause: st.pauseConditions.map((p) => p.reason).filter(Boolean) } : {}),
  }
}

export function rolloutDetail(r: RolloutLike): Record<string, unknown> {
  const st = r.status ?? {}
  const steps = r.spec?.strategy?.canary?.steps ?? []
  const idx = st.currentStepIndex ?? 0
  const live = [
    st.canary?.currentStepAnalysisRunStatus && { kind: 'step', ...st.canary.currentStepAnalysisRunStatus },
    st.canary?.currentBackgroundAnalysisRunStatus && { kind: 'background', ...st.canary.currentBackgroundAnalysisRunStatus },
    st.blueGreen?.prePromotionAnalysisRunStatus && { kind: 'prePromotion', ...st.blueGreen.prePromotionAnalysisRunStatus },
    st.blueGreen?.postPromotionAnalysisRunStatus && { kind: 'postPromotion', ...st.blueGreen.postPromotionAnalysisRunStatus },
  ].filter(Boolean) as Array<Record<string, unknown>>
  const badConditions = (st.conditions ?? []).filter((c) => c.status === 'False' || c.type === 'InvalidSpec')
  return {
    ...rolloutSummary(r),
    ...(steps.length ? { steps: steps.slice(0, 20).map((s, i) => `${i < idx ? '✓' : i === idx ? '→' : ' '} ${i}: ${describeStep(s)}`) } : {}),
    images: (r.spec?.template?.spec?.containers ?? []).map((c) => c.image).filter(Boolean),
    ...(r.spec?.workloadRef?.name ? { workloadRef: `${r.spec.workloadRef.kind}/${r.spec.workloadRef.name}` } : {}),
    stableHash: st.stableRS,
    currentHash: st.currentPodHash,
    ...(st.blueGreen?.activeSelector ? { activeHash: st.blueGreen.activeSelector, previewHash: st.blueGreen.previewSelector } : {}),
    ...(live.length ? { liveAnalysis: live.map((a) => ({ ...a, message: clip(a.message, 200) })) } : {}),
    ...(badConditions.length ? { conditions: badConditions.map((c) => `${c.type}=${c.status}${c.reason ? ` (${c.reason})` : ''}${c.message ? `: ${clip(c.message, 160)}` : ''}`) } : {}),
  }
}

export interface AnalysisRunLike {
  metadata?: KMeta
  status?: {
    phase?: string
    message?: string
    startedAt?: string
    metricResults?: Array<{
      name?: string
      phase?: string
      count?: number
      successful?: number
      failed?: number
      error?: number
      inconclusive?: number
      message?: string
      measurements?: Array<{ phase?: string; value?: string; message?: string; finishedAt?: string }>
    }>
  }
}

export function analysisRunRow(a: AnalysisRunLike): Record<string, unknown> {
  const l = a.metadata?.labels ?? {}
  return {
    name: a.metadata?.name,
    phase: a.status?.phase ?? 'Pending',
    created: a.metadata?.creationTimestamp,
    ...(l['rollout-type'] ? { type: l['rollout-type'] } : {}),
    ...(l['step-index'] ? { stepIndex: Number(l['step-index']) } : {}),
    ...(a.status?.message ? { message: clip(a.status.message, 200) } : {}),
    metrics: (a.status?.metricResults ?? []).slice(0, 8).map((m) => {
      const last = (m.measurements ?? []).at(-1)
      return {
        name: m.name,
        phase: m.phase,
        successful: m.successful ?? 0,
        failed: m.failed ?? 0,
        ...(m.error ? { error: m.error } : {}),
        ...(m.inconclusive ? { inconclusive: m.inconclusive } : {}),
        ...(last?.value !== undefined ? { lastValue: clip(last.value, 80) } : {}),
        ...(m.message ?? last?.message ? { message: clip(m.message ?? last?.message, 160) } : {}),
      }
    }),
  }
}

/* ─────────────────────────── ReplicaSets / manual edits ─────────────────────────── */

export interface ReplicaSetLike {
  metadata?: KMeta
  spec?: { replicas?: number; template?: { spec?: { containers?: Array<{ name?: string; image?: string }> } } }
}

export function replicaSetRevision(rs: ReplicaSetLike): string | undefined {
  const a = rs.metadata?.annotations ?? {}
  return a['deployment.kubernetes.io/revision'] ?? a['rollout.argoproj.io/revision']
}

/** Controllers that update objects as part of normal operation — not a human or GitOps change. */
const ROUTINE_MANAGERS = /^(kube-controller-manager|rollouts-controller|argo-rollouts|kube-scheduler|kubelet|hpa|vpa|keda|cluster-autoscaler)/i

/** Spec/data updates recorded in managedFields inside the window (not status writes, not routine controllers). */
export function managedUpdates(meta: KMeta | undefined, from: number, to: number): Array<{ manager: string; time: string; operation: string }> {
  return (meta?.managedFields ?? [])
    .filter((f) => !f.subresource && f.time && f.manager && !ROUTINE_MANAGERS.test(f.manager))
    .filter((f) => {
      const t = ms(f.time)
      return t !== undefined && t >= from && t <= to
    })
    .map((f) => ({ manager: f.manager!, time: f.time!, operation: f.operation ?? 'Update' }))
}
