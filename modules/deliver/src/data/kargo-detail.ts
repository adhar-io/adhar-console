import type { kargo } from '@adhar/api-clients'

/**
 * Pure readers over raw Kargo objects (kargo.akuity.io/v1alpha1, checked
 * against the v1.12 CRDs the platform installs) for the parts of the Stages
 * screen the flattened `kargo.Stage` / `kargo.Promotion` model does not carry:
 * a stage's configuration, its freight and verification history, a promotion's
 * steps, the plan behind "promote downstream", a freight's journey through the
 * chain, Kargo's events, and the exact patch each annotation action sends.
 *
 * JSX-free — tested in `kargo-detail_test.ts`.
 */

/* ─────────── raw shapes (subset) ─────────── */

interface Ref {
  kind?: string
  name?: string
}

export interface RawVerification {
  id?: string
  phase?: string
  message?: string
  startTime?: string
  finishTime?: string
  actor?: string
  analysisRun?: { name?: string; namespace?: string; phase?: string }
}

export interface RawStageFull {
  metadata: { name: string; namespace?: string; labels?: Record<string, string>; annotations?: Record<string, string>; creationTimestamp?: string }
  spec?: {
    requestedFreight?: Array<{
      origin?: Ref
      sources?: {
        direct?: boolean
        stages?: string[]
        availabilityStrategy?: string
        requiredSoakTime?: string
        autoPromotionOptions?: { selectionPolicy?: string }
      }
    }>
    promotionTemplate?: { spec?: { steps?: RawStep[]; vars?: unknown[] } }
    verification?: { analysisTemplates?: Ref[]; args?: unknown[] }
  }
  status?: {
    autoPromotionEnabled?: boolean
    freightHistory?: Array<{
      id?: string
      items?: Record<string, { name?: string; origin?: Ref }>
      verificationHistory?: RawVerification[]
    }>
    conditions?: Array<{ type?: string; status?: string; reason?: string; message?: string; lastTransitionTime?: string }>
    lastHandledRefresh?: string
  }
}

interface RawStep {
  uses?: string
  as?: string
  task?: Ref
  continueOnError?: boolean
}

export interface RawPromotionFull {
  metadata: { name: string; namespace?: string; creationTimestamp?: string; annotations?: Record<string, string> }
  spec?: { stage?: string; freight?: string; steps?: RawStep[] }
  status?: {
    phase?: string
    message?: string
    startedAt?: string
    finishedAt?: string
    currentStep?: number
    stepExecutionMetadata?: Array<{ alias?: string; status?: string; message?: string; startedAt?: string; finishedAt?: string; errorCount?: number; continueOnError?: boolean }>
  }
}

/* ─────────── stage configuration ─────────── */

export interface RequestedFreight {
  /** The Warehouse (= application) the freight comes from. */
  origin: string
  /** Accepted straight from the warehouse. */
  direct: boolean
  /** Upstream stages it must have been verified in first. */
  stages: string[]
  /** `All` = verified in every listed stage; otherwise any one of them. */
  all: boolean
  soak?: string
  /** How auto-promotion picks freight: `NewestFreight` or `MatchUpstream`. */
  selectionPolicy?: string
}

export interface StepSpec {
  index: number
  alias: string
  /** The step runner (`git-clone`, `argocd-update`, …) or the task it expands. */
  uses: string
  task: boolean
  continueOnError: boolean
}

export interface StageConfig {
  requested: RequestedFreight[]
  steps: StepSpec[]
  vars: number
  verification?: { templates: string[]; args: number }
  /** Kargo's own answer (status), from the ProjectConfig promotion policies. Undefined on a Kargo that doesn't report it. */
  autoPromotion?: boolean
  lastHandledRefresh?: string
}

const stepSpec = (s: RawStep, index: number): StepSpec => ({
  index,
  alias: s.as || `step-${index}`,
  uses: s.task?.name ? `${s.task.kind === 'ClusterPromotionTask' ? 'cluster task' : 'task'} ${s.task.name}` : (s.uses ?? 'unknown'),
  task: !!s.task?.name,
  continueOnError: !!s.continueOnError,
})

export function stageConfig(raw: RawStageFull | undefined): StageConfig {
  const spec = raw?.spec ?? {}
  const v = spec.verification
  return {
    requested: (spec.requestedFreight ?? [])
      .filter((r) => r.origin?.name)
      .map((r) => ({
        origin: r.origin!.name!,
        direct: !!r.sources?.direct,
        stages: r.sources?.stages ?? [],
        all: r.sources?.availabilityStrategy === 'All',
        ...(r.sources?.requiredSoakTime ? { soak: r.sources.requiredSoakTime } : {}),
        ...(r.sources?.autoPromotionOptions?.selectionPolicy ? { selectionPolicy: r.sources.autoPromotionOptions.selectionPolicy } : {}),
      })),
    steps: (spec.promotionTemplate?.spec?.steps ?? []).map(stepSpec),
    vars: spec.promotionTemplate?.spec?.vars?.length ?? 0,
    ...(v?.analysisTemplates?.length ? { verification: { templates: v.analysisTemplates.map((t) => t.name ?? '').filter(Boolean), args: v.args?.length ?? 0 } } : {}),
    ...(typeof raw?.status?.autoPromotionEnabled === 'boolean' ? { autoPromotion: raw.status.autoPromotionEnabled } : {}),
    ...(raw?.status?.lastHandledRefresh ? { lastHandledRefresh: raw.status.lastHandledRefresh } : {}),
  }
}

/** How a request reads: "from the warehouse", "verified in dev", "verified in dev and qa". */
export function describeSources(r: Pick<RequestedFreight, 'direct' | 'stages' | 'all'>): string {
  const parts: string[] = []
  if (r.direct) parts.push('straight from the warehouse')
  if (r.stages.length) parts.push(`verified in ${r.stages.join(r.all ? ' and ' : ' or ')}`)
  return parts.join(', or ') || 'no source configured'
}

/* ─────────── freight + verification history ─────────── */

export interface Verification {
  id?: string
  phase: string
  message?: string
  startTime?: string
  finishTime?: string
  actor?: string
  analysisRun?: { name: string; namespace: string }
}

export interface FreightHistoryEntry {
  /** What the stage held: one freight per origin warehouse. */
  items: Array<{ origin: string; freight: string }>
  verifications: Verification[]
}

const toVerification = (v: RawVerification, ns: string): Verification => ({
  ...(v.id ? { id: v.id } : {}),
  phase: v.phase ?? 'Unknown',
  ...(v.message ? { message: v.message } : {}),
  ...(v.startTime ? { startTime: v.startTime } : {}),
  ...(v.finishTime ? { finishTime: v.finishTime } : {}),
  ...(v.actor ? { actor: v.actor } : {}),
  ...(v.analysisRun?.name ? { analysisRun: { name: v.analysisRun.name, namespace: v.analysisRun.namespace ?? ns } } : {}),
})

/** Newest first, as Kargo keeps it. Entry 0 is what the stage holds now. */
export function freightHistory(raw: RawStageFull | undefined): FreightHistoryEntry[] {
  const ns = raw?.metadata.namespace ?? ''
  return (raw?.status?.freightHistory ?? []).map((h) => ({
    items: Object.entries(h.items ?? {})
      .filter(([, it]) => it?.name)
      .map(([key, it]) => ({ origin: it.origin?.name ?? (key.includes('/') ? key.slice(key.indexOf('/') + 1) : key), freight: it.name! }))
      .sort((a, b) => a.origin.localeCompare(b.origin)),
    verifications: (h.verificationHistory ?? []).map((v) => toVerification(v, ns)),
  }))
}

const VERIFICATION_RUNNING = new Set(['Pending', 'Running', ''])

/**
 * What can be asked of the current freight's latest verification. Kargo takes
 * the verification's own id as the annotation value, so without an id (or a
 * verification at all) neither is offered. A finished one can be re-run; one
 * in flight can be aborted.
 */
export function verificationActions(raw: RawStageFull | undefined): { reverify?: string; abort?: string } {
  const v = raw?.status?.freightHistory?.[0]?.verificationHistory?.[0]
  if (!v?.id) return {}
  return VERIFICATION_RUNNING.has(v.phase ?? '') ? { abort: v.id } : { reverify: v.id }
}

/* ─────────── the patches the actions send ─────────── */

/** `kargo.akuity.io/reverify: <verification id>` on the Stage — re-runs that verification for the current freight. */
export const reverifyPatch = (verificationId: string) => ({ metadata: { annotations: { 'kargo.akuity.io/reverify': verificationId } } })
/** `kargo.akuity.io/abort: <verification id>` on the Stage — aborts that in-progress verification. */
export const abortVerificationPatch = (verificationId: string) => ({ metadata: { annotations: { 'kargo.akuity.io/abort': verificationId } } })
/**
 * `kargo.akuity.io/abort: {"action":"terminate"}` on the Promotion — Kargo's
 * AbortPromotionRequest. The controller only acts on the `terminate` action.
 */
export const abortPromotionPatch = () => ({ metadata: { annotations: { 'kargo.akuity.io/abort': JSON.stringify({ action: 'terminate' }) } } })

/* ─────────── promotion steps ─────────── */

export type StepStatus = 'Succeeded' | 'Running' | 'Failed' | 'Errored' | 'Aborted' | 'Skipped' | 'Pending'

export interface PromotionStep extends StepSpec {
  status: StepStatus
  message?: string
  startedAt?: string
  finishedAt?: string
  /** Wall time of the step, when both ends are known. */
  ms?: number
  /** Consecutive failed attempts (a retried step). */
  errors: number
}

const STEP_STATUSES = new Set<string>(['Succeeded', 'Running', 'Failed', 'Errored', 'Aborted', 'Skipped'])
const TERMINAL_PROMOTION = new Set(['Succeeded', 'Failed', 'Errored', 'Aborted'])

/**
 * A promotion's steps with what happened to each. The steps come from the
 * spec; their outcome from `status.stepExecutionMetadata` (same order). A step
 * Kargo has not recorded yet is `Running` when it is the current one of a
 * running promotion, `Skipped` when the promotion already ended, else `Pending`.
 */
export function promotionSteps(raw: RawPromotionFull | undefined): PromotionStep[] {
  const specs = (raw?.spec?.steps ?? []).map(stepSpec)
  const meta = raw?.status?.stepExecutionMetadata ?? []
  const phase = raw?.status?.phase ?? ''
  const current = raw?.status?.currentStep ?? meta.length
  const n = Math.max(specs.length, meta.length)
  const out: PromotionStep[] = []
  for (let i = 0; i < n; i++) {
    const m = meta[i]
    const spec: StepSpec = specs[i] ?? { index: i, alias: m?.alias || `step-${i}`, uses: 'unknown', task: false, continueOnError: !!m?.continueOnError }
    let status: StepStatus
    if (m?.status && STEP_STATUSES.has(m.status)) status = m.status as StepStatus
    else if (TERMINAL_PROMOTION.has(phase)) status = 'Skipped'
    else if (phase === 'Running' && i === current) status = 'Running'
    else status = 'Pending'
    const start = m?.startedAt ? Date.parse(m.startedAt) : NaN
    const end = m?.finishedAt ? Date.parse(m.finishedAt) : NaN
    out.push({
      ...spec,
      alias: m?.alias || spec.alias,
      status,
      ...(m?.message ? { message: m.message } : {}),
      ...(m?.startedAt ? { startedAt: m.startedAt } : {}),
      ...(m?.finishedAt ? { finishedAt: m.finishedAt } : {}),
      ...(Number.isFinite(start) && Number.isFinite(end) && end >= start ? { ms: end - start } : {}),
      errors: m?.errorCount ?? 0,
    })
  }
  return out
}

export function stepProgress(steps: PromotionStep[]): { done: number; total: number; failed: number } {
  return {
    done: steps.filter((s) => s.status === 'Succeeded' || s.status === 'Skipped').length,
    total: steps.length,
    failed: steps.filter((s) => s.status === 'Failed' || s.status === 'Errored').length,
  }
}

/** `42s`, `3m 05s`, `1h 12m` — a duration a person can compare at a glance. */
export function formatDuration(ms: number | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  const h = Math.floor(m / 60)
  return `${h}h ${String(m % 60).padStart(2, '0')}m`
}

/** How long a promotion ran (or has been running, against `now`). */
export function promotionMs(p: Pick<kargo.Promotion, 'created' | 'finished'>, now: number): number | undefined {
  const start = Date.parse(p.created)
  if (!Number.isFinite(start)) return undefined
  const end = p.finished ? Date.parse(p.finished) : now
  return Number.isFinite(end) && end >= start ? end - start : undefined
}

/* ─────────── promote downstream ─────────── */

export interface DownstreamMove {
  stage: string
  freight: string
  /** The origin warehouse (= application) of that freight. */
  origin?: string
}

/**
 * What "promote downstream" would create: for every stage that draws freight
 * from `stage`, one promotion per freight `stage` holds that the downstream
 * stage requests (by origin) and does not hold already. A downstream stage
 * with a promotion running is left out — Kargo would only queue behind it.
 */
export function downstreamPlan(stage: kargo.Stage, stages: readonly kargo.Stage[]): DownstreamMove[] {
  const held: Array<{ origin?: string; freight: string }> = Object.keys(stage.freightByOrigin ?? {}).length
    ? Object.entries(stage.freightByOrigin!).map(([origin, freight]) => ({ origin, freight }))
    : stage.currentFreight ? [{ origin: stage.warehouse, freight: stage.currentFreight }] : []
  const out: DownstreamMove[] = []
  for (const d of stages) {
    if (d.name === stage.name || d.project !== stage.project || !(d.upstream ?? []).includes(stage.name) || d.currentPromotion) continue
    const wants = new Set([...(d.origins ?? []), ...(d.warehouse ? [d.warehouse] : [])])
    const has = new Set([...Object.values(d.freightByOrigin ?? {}), ...(d.currentFreight ? [d.currentFreight] : [])])
    for (const h of held) {
      if (wants.size && h.origin && !wants.has(h.origin)) continue
      if (has.has(h.freight)) continue
      out.push({ stage: d.name, freight: h.freight, ...(h.origin ? { origin: h.origin } : {}) })
    }
  }
  return out.sort((a, b) => a.stage.localeCompare(b.stage) || (a.origin ?? '').localeCompare(b.origin ?? ''))
}

/* ─────────── a freight's journey through the chain ─────────── */

export type JourneyState = 'live' | 'promoting' | 'verified' | 'approved' | 'failed' | 'not-yet'

export interface JourneyStop {
  stage: string
  state: JourneyState
  /** The latest promotion of this freight into the stage, if there was one. */
  promotion?: kargo.Promotion
}

/**
 * Where one freight stands in each stage, in the order given (pass stages in
 * chain order). `live` = the stage holds it now; `promoting` = a promotion of
 * it is in flight; `verified` / `approved` = it may move on from / into the
 * stage; `failed` = its last promotion there failed; otherwise `not-yet`.
 * Stages that never request this freight's warehouse are left out.
 */
export function freightJourney(freight: kargo.Freight, stages: readonly kargo.Stage[], promotions: readonly kargo.Promotion[]): JourneyStop[] {
  const out: JourneyStop[] = []
  for (const s of stages) {
    if (s.project !== freight.project) continue
    const wants = new Set([...(s.origins ?? []), ...(s.warehouse ? [s.warehouse] : [])])
    if (freight.warehouse && wants.size && !wants.has(freight.warehouse)) continue
    const promotion = promotions.find((p) => p.stage === s.name && p.freight === freight.id && p.project === freight.project)
    const holds = s.currentFreight === freight.id || Object.values(s.freightByOrigin ?? {}).includes(freight.id)
    let state: JourneyState = 'not-yet'
    if (promotion && (promotion.phase === 'Running' || promotion.phase === 'Pending')) state = 'promoting'
    else if (holds) state = 'live'
    else if ((freight.verifiedIn ?? []).includes(s.name)) state = 'verified'
    else if ((freight.approvedFor ?? []).includes(s.name)) state = 'approved'
    else if (promotion && (promotion.phase === 'Failed' || promotion.phase === 'Errored')) state = 'failed'
    out.push({ stage: s.name, state, ...(promotion ? { promotion } : {}) })
  }
  return out
}

/* ─────────── promotions table ─────────── */

export type PromotionPhaseFilter = 'all' | 'running' | 'failed' | 'succeeded'

export function filterPromotions(
  list: readonly kargo.Promotion[],
  f: { q?: string; stage?: string; phase?: PromotionPhaseFilter },
  freightLabel: (id: string) => string,
): kargo.Promotion[] {
  const terms = (f.q ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean)
  return list.filter((p) => {
    if (f.stage && f.stage !== 'all' && p.stage !== f.stage) return false
    if (f.phase === 'running' && !(p.phase === 'Running' || p.phase === 'Pending')) return false
    if (f.phase === 'failed' && !(p.phase === 'Failed' || p.phase === 'Errored' || p.phase === 'Aborted')) return false
    if (f.phase === 'succeeded' && p.phase !== 'Succeeded') return false
    if (!terms.length) return true
    const hay = [p.name, p.stage, p.freight, freightLabel(p.freight), p.actor ?? '', p.message ?? '', p.origin ?? '', p.commit ?? ''].join('\n').toLowerCase()
    return terms.every((t) => hay.includes(t))
  })
}

/** Who started a promotion, in words: Kargo's controller means auto-promotion. */
export function actorLabel(actor: string | undefined): string {
  if (!actor) return '—'
  if (/^(controller|kargo-controller|system:serviceaccount:[^:]+:kargo-controller)/i.test(actor)) return 'Auto-promotion'
  return actor.replace(/^(email|subject|oidc|admin):/i, '').replace(/^kubernetes:/i, '')
}

/* ─────────── events ─────────── */

export interface RawEvent {
  metadata?: { name?: string; uid?: string; annotations?: Record<string, string> }
  involvedObject?: { kind?: string; name?: string }
  type?: string
  reason?: string
  message?: string
  count?: number
  eventTime?: string | null
  lastTimestamp?: string | null
  firstTimestamp?: string | null
}

export interface KargoEvent {
  id: string
  warning: boolean
  reason: string
  message: string
  at?: string
  count: number
  object: string
  actor?: string
}

/**
 * The namespace's events that are about one stage: on the Stage itself, on a
 * Promotion into it, or stamped by Kargo with the stage's name. Newest first.
 */
export function stageEvents(events: readonly RawEvent[], stage: string, promotionNames: readonly string[]): KargoEvent[] {
  const promos = new Set(promotionNames)
  return events
    .filter((e) => {
      const kind = e.involvedObject?.kind
      const name = e.involvedObject?.name ?? ''
      if (e.metadata?.annotations?.['event.kargo.akuity.io/stage-name'] === stage) return true
      if (kind === 'Stage') return name === stage
      if (kind === 'Promotion') return promos.has(name)
      return false
    })
    .map((e, i) => {
      const at = e.lastTimestamp ?? e.eventTime ?? e.firstTimestamp ?? undefined
      const actor = e.metadata?.annotations?.['event.kargo.akuity.io/actor']
      return {
        id: e.metadata?.uid ?? e.metadata?.name ?? `e${i}`,
        warning: e.type === 'Warning',
        reason: e.reason ?? 'Event',
        message: e.message ?? '',
        ...(at ? { at } : {}),
        count: e.count ?? 1,
        object: `${e.involvedObject?.kind ?? ''} ${e.involvedObject?.name ?? ''}`.trim(),
        ...(actor ? { actor } : {}),
      }
    })
    .sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''))
}

/* ─────────── why the page has nothing to show ─────────── */

/** A list failure in words the empty state can act on. */
export function kargoErrorKind(e: unknown): 'not-installed' | 'forbidden' | 'error' {
  const status = (e as { status?: number } | null)?.status
  if (status === 404) return 'not-installed'
  if (status === 401 || status === 403) return 'forbidden'
  return 'error'
}

/* ─────────── pipeline canvas ─────────── */

/** A Go duration as Kargo writes it (`5m0s`, `1h0m0s`) without its zero parts: `5m`, `1h`, `1h 30m`. */
export function shortInterval(raw: string | undefined): string {
  const parts = [...(raw ?? '').matchAll(/(\d+(?:\.\d+)?)(h|ms|m|s)/g)].filter((m) => Number(m[1]) !== 0)
  return parts.length ? parts.map((m) => `${m[1]}${m[2]}`).join(' ') : (raw ?? '')
}

/** What a stage's latest verification says, in the words the pipeline shows. */
export function verificationWord(phase: string | undefined): { label: string; state: 'passed' | 'running' | 'failed' | 'unknown' } | undefined {
  switch (phase) {
    case undefined:
    case '':
      return undefined
    case 'Successful':
      return { label: 'Verified', state: 'passed' }
    case 'Running':
    case 'Pending':
      return { label: 'Verifying', state: 'running' }
    case 'Failed':
    case 'Error':
      return { label: 'Verification failed', state: 'failed' }
    case 'Aborted':
      return { label: 'Verification aborted', state: 'unknown' }
    default:
      return { label: `Verification ${phase.toLowerCase()}`, state: 'unknown' }
  }
}

/**
 * The node an arrow key moves to from `from` on the pipeline canvas: the
 * closest one lying in that direction, preferring the same row (for ← →) or
 * the same column (for ↑ ↓). Undefined at the edge of the graph.
 */
export function nearestNode(
  pos: ReadonlyMap<string, { x: number; y: number }>,
  from: string,
  key: string,
): string | undefined {
  const dir = ({ ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] } as Record<string, [number, number]>)[key]
  const a = pos.get(from)
  if (!dir || !a) return undefined
  let best: { id: string; score: number } | undefined
  for (const [id, b] of pos) {
    if (id === from) continue
    const along = (b.x - a.x) * dir[0] + (b.y - a.y) * dir[1]
    if (along <= 0) continue
    const across = Math.abs((b.x - a.x) * dir[1]) + Math.abs((b.y - a.y) * dir[0])
    // Mostly sideways is not "in that direction": ↑ from a lone node must not jump a column over.
    if (across > along) continue
    // Off-axis distance costs double, so a neighbour in line wins over a nearer diagonal one.
    const score = along + across * 2
    if (!best || score < best.score) best = { id, score }
  }
  return best?.id
}
