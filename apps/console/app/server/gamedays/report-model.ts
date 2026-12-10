/**
 * The game-day REPORT (design 0026 §8.7) — pure, so it is unit-tested and the
 * console view can import its types.
 *
 * Lifecycle:
 *   1. the recorder freezes a DRAFT from the finished run (its `collect`
 *      output, checkpoint decisions, the guard's abort reason, the scribe's
 *      notes and the ALERTS timeline) into `resilience.gameday-report`;
 *   2. the Owner edits the executive summary and the retrospective;
 *   3. FINALIZE makes it immutable: the content is hashed (SHA-256 over the
 *      canonical JSON of everything but the live parts), every later edit is
 *      refused, and only addenda and action-item links may still be added.
 *
 * This file must not import anything: the console image ships `apps/console`
 * and `packages` only, and the module view imports these types.
 */

export const REPORT_KIND = 'resilience.gameday-report'
export const NOTES_KIND = 'resilience.gameday-notes'
/** The platform's shared space, as the resilience reports (`resilience-reports-model.ts`). */
export const REPORTS_TENANT = 'default'
export const RECORDER_USER = 'system:gameday-recorder'
export const LABEL_PLAN = 'adhar.io/gameday-plan'
export const LABEL_CHAOS_GAMEDAY = 'adhar.io/chaos-gameday'
export const ANNOTATION_ABORT_REASON = 'adhar.io/abort-reason'
const MAX_RAW_BYTES = 64 * 1024

export type ReportVerdict = 'passed' | 'failed' | 'aborted' | 'error'
export type Blast = 'low' | 'medium' | 'high'
export const BLAST_WEIGHT: Record<Blast, number> = { low: 1, medium: 2, high: 3 }

export interface HypothesisResult {
  stage: string
  stageIndex: number
  scenario: string
  app: string
  hypothesis?: string
  blast?: Blast
  verdict: 'Pass' | 'Fail' | 'Error' | 'NotRun'
  probeSuccess?: number
  recoverySeconds?: number
  recoveryObjectiveSeconds?: number
  startedAt?: string
  endedAt?: string
}

export interface DetectionResult {
  alert: string
  expectedWithinSeconds?: number
  expected: boolean
  firedAfterSeconds?: number
  severity?: string
  met?: boolean
}

export interface CheckpointRecord {
  stage: number
  question?: string
  decision?: 'proceed' | 'abort'
  approver?: string
  note?: string
  at?: string
  /** Decided after the guard's timeout (or never). */
  late?: boolean
}

export type TimelineKind = 'run' | 'stage' | 'fault' | 'checkpoint' | 'abort' | 'alert' | 'note' | 'deploy'
export interface TimelineEntry {
  at: string
  kind: TimelineKind
  text: string
  by?: string
  tags?: string[]
  id?: string
}

export interface ScribeNote {
  id: string
  at: string
  by: string
  text: string
  tags?: Array<'surprise' | 'runbook-gap' | 'action'>
  /** A pasted screenshot as a data: URL (bounded by the handler). */
  image?: string
}

export interface ActionItem {
  id: string
  title: string
  tracker: 'gitea' | 'plane'
  url: string
  /** `owner/repo#12` or a Plane work-item id. */
  ref: string
  state?: 'open' | 'closed'
  owner?: string
  due?: string
  source?: { kind: 'note' | 'hypothesis' | 'retro'; ref: string }
  createdBy: string
  createdAt: string
  syncedAt?: string
}

export interface Retro {
  wentWell?: string
  wentPoorly?: string
  surprises?: string
  runbookEffectiveness?: string
  learnings?: string
}

export interface ScoreParts {
  hypotheses?: number
  detection?: number
  recovery?: number
  slo?: number
  process?: number
}

export const SCORE_WEIGHTS: Required<ScoreParts> = { hypotheses: 40, detection: 20, recovery: 20, slo: 10, process: 10 }

export interface GameDayReport {
  id: string
  version: 1
  plan: string
  planGeneration?: string
  displayName?: string
  type?: string
  objective?: string
  run: string
  namespace: string
  uid?: string
  environment?: string
  project?: string
  targets: string[]
  window: { start?: string; end?: string }
  participants: Array<{ role: string; user?: string; group?: string; briefed?: boolean }>
  platform?: Record<string, string>
  dryRun?: boolean
  verdict: ReportVerdict
  abortReason?: string
  score: { total?: number; parts: ScoreParts }
  summary: string
  hypotheses: HypothesisResult[]
  detection: DetectionResult[]
  checkpoints: CheckpointRecord[]
  timeline: TimelineEntry[]
  preflight?: { passed: boolean; message?: string }
  retro: Retro
  actionItems: ActionItem[]
  snapshot?: Record<string, unknown>
  raw?: unknown
  status: 'draft' | 'final'
  recordedAt: string
  updatedAt?: string
  updatedBy?: string
  finalizedAt?: string
  finalizedBy?: string
  sha256?: string
  addenda: Array<{ at: string; by: string; text: string }>
}

/* ─────────────────────────── the run, read minimally ─────────────────────────── */

export interface WfParam {
  name: string
  value?: string
  default?: string
}
export interface WfNodeLike {
  id: string
  displayName?: string
  name?: string
  type?: string
  phase?: string
  message?: string
  startedAt?: string
  finishedAt?: string
  inputs?: { parameters?: WfParam[] }
  outputs?: { parameters?: WfParam[] }
}
export interface WfLike {
  metadata: { name: string; namespace?: string; uid?: string; labels?: Record<string, string>; annotations?: Record<string, string>; creationTimestamp?: string }
  spec?: { arguments?: { parameters?: WfParam[] }; shutdown?: string; workflowTemplateRef?: { name?: string } }
  status?: { phase?: string; startedAt?: string; finishedAt?: string; message?: string; nodes?: Record<string, WfNodeLike> }
}

interface PlanStage {
  name: string
  checkpoint?: { question?: string; timeout?: string }
  faults: Array<{ scenario: string; app: string; expect?: { recoveryWithin?: string } }>
  expect?: { alerts?: Array<{ name?: string; within?: string }> }
}
interface PlanLike {
  displayName?: string
  type?: string
  objective?: string
  environment?: string
  dryRun?: boolean
  participants?: GameDayReport['participants']
  stages?: PlanStage[]
}

const out = (n: WfNodeLike | undefined, name: string) => n?.outputs?.parameters?.find((p) => p.name === name)?.value
const inp = (n: WfNodeLike | undefined, name: string) => {
  const p = n?.inputs?.parameters?.find((x) => x.name === name)
  return p?.value ?? p?.default
}
const num = (s: string | undefined) => (s === undefined || s === '' || !Number.isFinite(Number(s)) ? undefined : Number(s))

export function durationSeconds(s: string | undefined): number | undefined {
  if (!s || !/^([0-9]+[smh])+$/.test(s)) return undefined
  let t = 0
  for (const m of s.matchAll(/([0-9]+)([smh])/g)) t += Number(m[1]) * ({ s: 1, m: 60, h: 3600 } as Record<string, number>)[m[2]]
  return t
}

export function planOf(wf: WfLike): PlanLike | undefined {
  const raw = wf.spec?.arguments?.parameters?.find((p) => p.name === 'plan')?.value
  if (!raw) return undefined
  try {
    const v = JSON.parse(raw) as PlanLike & { parameters?: PlanLike }
    if (Array.isArray(v?.stages)) return v
    return Array.isArray(v?.parameters?.stages) ? v.parameters : undefined
  } catch {
    return undefined
  }
}

function tasks(wf: WfLike): Map<string, WfNodeLike> {
  const m = new Map<string, WfNodeLike>()
  for (const n of Object.values(wf.status?.nodes ?? {})) {
    const t = n.displayName ?? n.name?.split('.').pop()
    if (!t) continue
    const prev = m.get(t)
    if (!prev || (n.startedAt ?? '') >= (prev.startedAt ?? '')) m.set(t, n)
  }
  return m
}

export const isFinished = (wf: WfLike) => Boolean(wf.status?.finishedAt) || ['Succeeded', 'Failed', 'Error'].includes(wf.status?.phase ?? '')

export function runVerdict(wf: WfLike): ReportVerdict {
  const t = tasks(wf)
  const collected = out(t.get('collect'), 'verdict')?.toLowerCase()
  if (collected === 'passed' || collected === 'failed' || collected === 'aborted' || collected === 'error') return collected
  if (wf.metadata.annotations?.[ANNOTATION_ABORT_REASON] || wf.spec?.shutdown) return 'aborted'
  if ([...t.entries()].some(([k, n]) => /^cp[0-9]+$/.test(k) && out(n, 'decision') === 'abort')) return 'aborted'
  if (wf.status?.phase === 'Error') return 'error'
  if ([...t.entries()].some(([k, n]) => /^s[0-9]+-f[0-9]+$/.test(k) && out(n, 'verdict') === 'Fail')) return 'failed'
  return wf.status?.phase === 'Succeeded' ? 'passed' : 'error'
}

/* ─────────────────────────── building the draft ─────────────────────────── */

export interface AlertSample {
  alertname: string
  severity?: string
  /** First time it was seen firing in the window. */
  firedAt: string
}

export interface BuildInput {
  wf: WfLike
  notes?: ScribeNote[]
  /** Firing alerts in the target namespaces over the run window (ALERTS). */
  alerts?: AlertSample[]
  /** Blast per scenario id, from the catalogue. */
  blast?: Record<string, Blast>
  hypotheses?: Record<string, string>
  platform?: Record<string, string>
  now: string
}

export function reportId(namespace: string, run: string): string {
  return `${namespace}.${run}`
}

export function buildReport(i: BuildInput): GameDayReport {
  const { wf } = i
  const t = tasks(wf)
  const plan = planOf(wf) ?? {}
  const ns = wf.metadata.namespace ?? ''
  const stages = plan.stages ?? []
  const start = wf.status?.startedAt
  const end = wf.status?.finishedAt

  const hypotheses: HypothesisResult[] = []
  stages.forEach((s, si) => {
    const rec = t.get(`s${si + 1}-recover`)
    s.faults.forEach((f, fi) => {
      const n = t.get(`s${si + 1}-f${fi}`)
      const v = out(n, 'verdict')
      hypotheses.push({
        stage: s.name,
        stageIndex: si + 1,
        scenario: f.scenario,
        app: f.app,
        ...(i.hypotheses?.[f.scenario] ? { hypothesis: i.hypotheses[f.scenario] } : {}),
        ...(i.blast?.[f.scenario] ? { blast: i.blast[f.scenario] } : {}),
        verdict: v === 'Pass' || v === 'Fail' || v === 'Error' ? v : 'NotRun',
        ...(num(out(n, 'probeSuccess')) !== undefined ? { probeSuccess: num(out(n, 'probeSuccess')) } : {}),
        ...(num(out(rec, 'recoverySeconds')) !== undefined ? { recoverySeconds: num(out(rec, 'recoverySeconds')) } : {}),
        ...(durationSeconds(f.expect?.recoveryWithin) !== undefined ? { recoveryObjectiveSeconds: durationSeconds(f.expect?.recoveryWithin) } : {}),
        ...(out(n, 'startedAt') ?? n?.startedAt ? { startedAt: out(n, 'startedAt') ?? n?.startedAt } : {}),
        ...(out(n, 'endedAt') ?? n?.finishedAt ? { endedAt: out(n, 'endedAt') ?? n?.finishedAt } : {}),
      })
    })
  })

  const checkpoints: CheckpointRecord[] = []
  stages.forEach((s, si) => {
    const n = t.get(`cp${si + 1}`)
    if (!n && !s.checkpoint) return
    const d = out(n, 'decision')
    const timeout = durationSeconds(s.checkpoint?.timeout ?? '15m') ?? 900
    const late = n?.startedAt ? (!n.finishedAt || Date.parse(n.finishedAt) - Date.parse(n.startedAt) > timeout * 1000) : undefined
    checkpoints.push({
      stage: si + 1,
      ...(inp(n, 'question') ?? s.checkpoint?.question ? { question: inp(n, 'question') ?? s.checkpoint?.question } : {}),
      ...(d === 'proceed' || d === 'abort' ? { decision: d } : {}),
      ...(out(n, 'approver') ? { approver: out(n, 'approver') } : {}),
      ...(out(n, 'note') ? { note: out(n, 'note') } : {}),
      ...(n?.finishedAt ? { at: n.finishedAt } : {}),
      ...(late !== undefined && n ? { late } : {}),
    })
  })

  // Detection: expected alerts against what fired, measured from each stage's first injection.
  const detection: DetectionResult[] = []
  const fired = [...(i.alerts ?? [])].sort((a, b) => a.firedAt.localeCompare(b.firedAt))
  stages.forEach((s, si) => {
    const injected = hypotheses.filter((h) => h.stageIndex === si + 1).map((h) => h.startedAt).filter(Boolean).sort()[0]
    for (const e of s.expect?.alerts ?? []) {
      if (!e.name) continue
      const within = durationSeconds(e.within)
      const hit = injected ? fired.find((a) => a.alertname === e.name && a.firedAt >= injected) : undefined
      const after = hit && injected ? Math.round((Date.parse(hit.firedAt) - Date.parse(injected)) / 1000) : undefined
      detection.push({
        alert: e.name,
        expected: true,
        ...(within !== undefined ? { expectedWithinSeconds: within } : {}),
        ...(after !== undefined ? { firedAfterSeconds: after } : {}),
        ...(hit?.severity ? { severity: hit.severity } : {}),
        met: after !== undefined && (within === undefined || after <= within),
      })
    }
  })
  const expectedNames = new Set(detection.map((d) => d.alert))
  const unexpected = new Map<string, AlertSample>()
  for (const a of fired) if (!expectedNames.has(a.alertname) && !unexpected.has(a.alertname)) unexpected.set(a.alertname, a)
  for (const a of unexpected.values()) {
    detection.push({ alert: a.alertname, expected: false, ...(a.severity ? { severity: a.severity } : {}), ...(start ? { firedAfterSeconds: Math.round((Date.parse(a.firedAt) - Date.parse(start)) / 1000) } : {}) })
  }

  const abortReason = wf.metadata.annotations?.[ANNOTATION_ABORT_REASON] || undefined
  const preflight = t.get('preflight')
  const timeline: TimelineEntry[] = []
  if (start) timeline.push({ at: start, kind: 'run', text: `Run ${wf.metadata.name} started` })
  if (preflight?.finishedAt) timeline.push({ at: preflight.finishedAt, kind: 'stage', text: preflight.phase === 'Succeeded' ? 'Preflight passed' : `Preflight refused${preflight.message ? `: ${preflight.message}` : ''}` })
  for (const h of hypotheses) {
    if (h.startedAt) timeline.push({ at: h.startedAt, kind: 'fault', text: `Injected ${h.scenario} into ${h.app} (stage ${h.stage})` })
    if (h.endedAt && h.verdict !== 'NotRun') timeline.push({ at: h.endedAt, kind: 'fault', text: `${h.scenario} on ${h.app}: hypothesis ${h.verdict === 'Pass' ? 'held' : h.verdict === 'Fail' ? 'broke' : 'could not be judged'}${h.probeSuccess !== undefined ? ` (probe ${h.probeSuccess}%)` : ''}` })
  }
  for (const c of checkpoints) if (c.at && c.decision) timeline.push({ at: c.at, kind: 'checkpoint', text: `Checkpoint before stage ${c.stage}: ${c.decision}${c.approver ? ` by ${c.approver}` : ''}${c.note ? ` — ${c.note}` : ''}`, ...(c.approver ? { by: c.approver } : {}) })
  for (const d of detection) if (d.firedAfterSeconds !== undefined) {
    const a = fired.find((x) => x.alertname === d.alert)
    if (a) timeline.push({ at: a.firedAt, kind: 'alert', text: `${d.alert} fired${d.expected ? (d.met ? ' (expected ✓)' : ' (expected, late)') : ' (unexpected)'}` })
  }
  if (abortReason) timeline.push({ at: end ?? i.now, kind: 'abort', text: `Aborted: ${abortReason}` })
  for (const n of i.notes ?? []) timeline.push({ at: n.at, kind: 'note', text: n.text, by: n.by, id: n.id, ...(n.tags?.length ? { tags: n.tags } : {}) })
  if (end) timeline.push({ at: end, kind: 'run', text: `Run finished` })
  timeline.sort((a, b) => a.at.localeCompare(b.at))

  let raw: unknown
  const rawText = out(t.get('collect'), 'report')
  if (rawText && rawText.length <= MAX_RAW_BYTES) {
    try {
      raw = JSON.parse(rawText)
    } catch { /* kept out */ }
  }

  const verdict = runVerdict(wf)
  const report: GameDayReport = {
    id: reportId(ns, wf.metadata.name),
    version: 1,
    plan: wf.metadata.labels?.[LABEL_PLAN] ?? wf.metadata.labels?.[LABEL_CHAOS_GAMEDAY] ?? wf.metadata.name,
    ...(wf.metadata.annotations?.['adhar.io/plan-generation'] ? { planGeneration: wf.metadata.annotations['adhar.io/plan-generation'] } : {}),
    ...(plan.displayName ? { displayName: plan.displayName } : {}),
    ...(plan.type ? { type: plan.type } : {}),
    ...(plan.objective ? { objective: plan.objective } : {}),
    run: wf.metadata.name,
    namespace: ns,
    ...(wf.metadata.uid ? { uid: wf.metadata.uid } : {}),
    ...(plan.environment ? { environment: plan.environment } : wf.metadata.labels?.['adhar.io/environment'] ? { environment: wf.metadata.labels['adhar.io/environment'] } : {}),
    ...(wf.metadata.labels?.['adhar.io/project'] ? { project: wf.metadata.labels['adhar.io/project'] } : {}),
    targets: [...new Set(stages.flatMap((s) => s.faults.map((f) => f.app)))],
    window: { ...(start ? { start } : {}), ...(end ? { end } : {}) },
    participants: plan.participants ?? [],
    ...(i.platform ? { platform: i.platform } : {}),
    ...(plan.dryRun ? { dryRun: true } : {}),
    verdict,
    ...(abortReason ? { abortReason } : {}),
    score: { parts: {} },
    summary: '',
    hypotheses,
    detection,
    checkpoints,
    timeline,
    ...(preflight ? { preflight: { passed: preflight.phase === 'Succeeded', ...(preflight.message ? { message: preflight.message } : {}) } } : {}),
    retro: {},
    actionItems: [],
    ...(plan.stages ? { snapshot: plan as Record<string, unknown> } : {}),
    ...(raw !== undefined ? { raw } : {}),
    status: 'draft',
    recordedAt: i.now,
    addenda: [],
  }
  const collectScore = num(out(t.get('collect'), 'score'))
  report.score = scoreOf(report, raw, collectScore)
  report.summary = draftSummary(report)
  return report
}

/* ─────────────────────────── scoring (§8.7) ─────────────────────────── */

/** SLO impact from the collect report, when it measured one: consumed vs allowance. */
function sloPart(raw: unknown): number | undefined {
  const slo = (raw as { slo?: { consumed?: number; allowance?: number } } | undefined)?.slo
  if (!slo || typeof slo.consumed !== 'number' || typeof slo.allowance !== 'number' || slo.allowance <= 0) return undefined
  const r = slo.consumed / slo.allowance
  return r <= 1 ? 1 : r >= 2 ? 0 : 2 - r
}

/** The automatic parts; `process` is added at finalize. Weights re-normalise over the parts that apply. */
export function scoreOf(r: Pick<GameDayReport, 'hypotheses' | 'detection'> & { score?: GameDayReport['score'] }, raw?: unknown, collected?: number): GameDayReport['score'] {
  const parts: ScoreParts = {}
  const judged = r.hypotheses.filter((h) => h.verdict === 'Pass' || h.verdict === 'Fail')
  if (judged.length) {
    const w = (h: HypothesisResult) => BLAST_WEIGHT[h.blast ?? 'low']
    parts.hypotheses = judged.filter((h) => h.verdict === 'Pass').reduce((a, h) => a + w(h), 0) / judged.reduce((a, h) => a + w(h), 0)
  }
  const expected = r.detection.filter((d) => d.expected)
  if (expected.length) {
    const unexpectedCritical = r.detection.filter((d) => !d.expected && d.severity === 'critical').length
    parts.detection = Math.max(0, expected.filter((d) => d.met).length / expected.length - 0.1 * unexpectedCritical)
  }
  const withObjective = r.hypotheses.filter((h) => h.recoveryObjectiveSeconds !== undefined && h.verdict !== 'NotRun')
  if (withObjective.length) {
    parts.recovery = withObjective.filter((h) => h.recoverySeconds !== undefined && h.recoverySeconds <= h.recoveryObjectiveSeconds!).length / withObjective.length
  }
  const slo = sloPart(raw)
  if (slo !== undefined) parts.slo = slo
  if (r.score?.parts.process !== undefined) parts.process = r.score.parts.process
  return { ...totalOf(parts), ...(collected !== undefined && totalOf(parts).total === undefined ? { total: collected } : {}) }
}

export function totalOf(parts: ScoreParts): GameDayReport['score'] {
  let w = 0
  let s = 0
  for (const [k, v] of Object.entries(parts) as Array<[keyof ScoreParts, number | undefined]>) {
    if (v === undefined) continue
    w += SCORE_WEIGHTS[k]
    s += SCORE_WEIGHTS[k] * v
  }
  return { parts, ...(w ? { total: Math.round((100 * s) / w) } : {}) }
}

/** Working days between two instants (Mon–Fri), for the "finalized within 5 working days" check. */
export function workingDaysBetween(a: string, b: string): number {
  let d = new Date(a)
  const e = new Date(b)
  let n = 0
  while (d < e) {
    d = new Date(d.getTime() + 86400_000)
    if (d > e) break
    const day = d.getUTCDay()
    if (day !== 0 && day !== 6) n++
  }
  return n
}

/** The process part, computed by the console at finalize. */
export function processScore(r: GameDayReport, finalizedAt: string): { score: number; checks: Array<{ label: string; ok: boolean }> } {
  const failed = r.hypotheses.filter((h) => h.verdict === 'Fail')
  const checks = [
    { label: 'Preflight passed', ok: r.preflight?.passed ?? false },
    { label: 'Checkpoints decided before their timeout', ok: r.checkpoints.every((c) => c.decision !== undefined && !c.late) },
    { label: 'Scribe notes recorded', ok: r.timeline.some((t) => t.kind === 'note') },
    { label: 'Each failed hypothesis has an action item', ok: failed.every((h) => r.actionItems.some((a) => a.source?.kind === 'hypothesis' && a.source.ref === hypothesisRef(h))) },
    { label: 'Finalized within 5 working days', ok: !r.window.end || workingDaysBetween(r.window.end, finalizedAt) <= 5 },
  ]
  return { score: checks.filter((c) => c.ok).length / checks.length, checks }
}

export const hypothesisRef = (h: Pick<HypothesisResult, 'stageIndex' | 'scenario' | 'app'>) => `s${h.stageIndex}:${h.scenario}:${h.app}`

/** The auto-drafted executive summary; the Owner edits it before finalizing. Blameless by construction. */
export function draftSummary(r: GameDayReport): string {
  const judged = r.hypotheses.filter((h) => h.verdict === 'Pass' || h.verdict === 'Fail')
  const held = judged.filter((h) => h.verdict === 'Pass').length
  const broke = judged.filter((h) => h.verdict === 'Fail')
  const head = `${r.displayName ?? r.plan} ran ${r.dryRun ? 'as a rehearsal (no injection) ' : ''}against ${r.targets.join(', ') || 'its targets'} in ${r.environment ?? r.namespace}.`
  const body = r.verdict === 'passed'
    ? `Every hypothesis held (${held}/${judged.length}).`
    : r.verdict === 'failed'
    ? `${broke.length} of ${judged.length} hypotheses broke — ${broke.map((h) => `${h.scenario} on ${h.app}`).join(', ')}. That is the most valuable outcome a game day has: a weakness found in a rehearsal, not an outage.`
    : r.verdict === 'aborted'
    ? `The run was aborted${r.abortReason ? ` (${r.abortReason})` : ''}; ${held}/${judged.length} hypotheses held in the stages that completed.`
    : 'The run ended on an infrastructure error, so it has no verdict.'
  const det = r.detection.filter((d) => d.expected)
  const detText = det.length ? ` ${det.filter((d) => d.met).length} of ${det.length} expected alerts fired in time.` : ''
  return `${head} ${body}${detText}`
}

/* ─────────────────────────── edits, finalize, immutability ─────────────────────────── */

export type EditResult = { ok: true; report: GameDayReport } | { ok: false; status: number; error: string; detail: string }
const frozen = (): EditResult => ({ ok: false, status: 409, error: 'finalized', detail: 'This report is finalized and immutable. Add an addendum instead.' })

const MAX_TEXT = 8000
const clip = (s: unknown) => (typeof s === 'string' ? s.slice(0, MAX_TEXT) : undefined)

/** Summary and retrospective edits — only while the report is a draft. */
export function editDraft(r: GameDayReport, patch: { summary?: unknown; retro?: unknown }, by: string, at: string): EditResult {
  if (r.status === 'final') return frozen()
  const next: GameDayReport = structuredClone(r)
  if (patch.summary !== undefined) {
    if (typeof patch.summary !== 'string') return { ok: false, status: 400, error: 'invalid', detail: 'summary must be a string.' }
    next.summary = clip(patch.summary)!
  }
  if (patch.retro !== undefined) {
    if (!patch.retro || typeof patch.retro !== 'object' || Array.isArray(patch.retro)) return { ok: false, status: 400, error: 'invalid', detail: 'retro must be an object.' }
    const p = patch.retro as Record<string, unknown>
    for (const k of ['wentWell', 'wentPoorly', 'surprises', 'runbookEffectiveness', 'learnings'] as const) {
      if (p[k] !== undefined) {
        if (typeof p[k] !== 'string') return { ok: false, status: 400, error: 'invalid', detail: `retro.${k} must be a string.` }
        next.retro[k] = clip(p[k])
      }
    }
  }
  next.updatedAt = at
  next.updatedBy = by
  return { ok: true, report: next }
}

/** Canonical JSON: keys sorted at every level, so the hash does not depend on key order. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as Record<string, unknown>).filter((k) => (v as Record<string, unknown>)[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(',')}}`
  }
  return JSON.stringify(v)
}

/** What the hash covers: everything but the parts that stay live after finalize. */
export function hashedContent(r: GameDayReport): unknown {
  const { sha256: _s, addenda: _a, actionItems: _i, ...rest } = r
  return rest
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Finalize: the process score, the total, then the hash. Only the Owner (checked by the handler). */
export async function finalizeReport(r: GameDayReport, by: string, at: string): Promise<EditResult> {
  if (r.status === 'final') return frozen()
  const next: GameDayReport = structuredClone(r)
  const proc = processScore(next, at)
  next.score = totalOf({ ...next.score.parts, process: proc.score })
  next.status = 'final'
  next.finalizedAt = at
  next.finalizedBy = by
  next.sha256 = await sha256Hex(canonicalJson(hashedContent(next)))
  return { ok: true, report: next }
}

/** True when a finalized report still matches its hash. */
export async function verifyReport(r: GameDayReport): Promise<boolean> {
  if (r.status !== 'final' || !r.sha256) return false
  return (await sha256Hex(canonicalJson(hashedContent(r)))) === r.sha256
}

export function addAddendum(r: GameDayReport, text: unknown, by: string, at: string): EditResult {
  if (r.status !== 'final') return { ok: false, status: 409, error: 'not_final', detail: 'A draft is edited directly; addenda are for finalized reports.' }
  if (typeof text !== 'string' || !text.trim()) return { ok: false, status: 400, error: 'invalid', detail: 'An addendum needs text.' }
  const next = structuredClone(r)
  next.addenda.push({ at, by, text: clip(text.trim())! })
  return { ok: true, report: next }
}

/** Link an action item (created by the user in Gitea or Plane). Allowed before and after finalize. */
export function linkActionItem(r: GameDayReport, body: unknown, by: string, at: string, id: string): EditResult {
  const b = body as Partial<ActionItem> | null
  if (!b || typeof b !== 'object') return { ok: false, status: 400, error: 'invalid', detail: 'Expected {title, tracker, url, ref}.' }
  if (b.tracker !== 'gitea' && b.tracker !== 'plane') return { ok: false, status: 400, error: 'invalid', detail: 'tracker must be gitea or plane.' }
  if (typeof b.title !== 'string' || !b.title.trim() || b.title.length > 255) return { ok: false, status: 400, error: 'invalid', detail: 'title is required (≤ 255 characters).' }
  if (typeof b.url !== 'string' || !/^https?:\/\//.test(b.url)) return { ok: false, status: 400, error: 'invalid', detail: 'url must be an http(s) link to the issue.' }
  if (typeof b.ref !== 'string' || !b.ref.trim() || b.ref.length > 200) return { ok: false, status: 400, error: 'invalid', detail: 'ref is required.' }
  if (r.actionItems.some((a) => a.url === b.url)) return { ok: false, status: 409, error: 'duplicate', detail: 'That issue is already linked.' }
  const src = b.source
  const source = src && (src.kind === 'note' || src.kind === 'hypothesis' || src.kind === 'retro') && typeof src.ref === 'string' ? { kind: src.kind, ref: src.ref.slice(0, 200) } : undefined
  const next = structuredClone(r)
  next.actionItems.push({
    id,
    title: b.title.trim(),
    tracker: b.tracker,
    url: b.url,
    ref: b.ref.trim(),
    state: 'open',
    ...(typeof b.owner === 'string' && b.owner ? { owner: b.owner.slice(0, 120) } : {}),
    ...(typeof b.due === 'string' && !Number.isNaN(Date.parse(b.due)) ? { due: b.due } : {}),
    ...(source ? { source } : {}),
    createdBy: by,
    createdAt: at,
  })
  return { ok: true, report: next }
}

/** A synced action-item state (the 10-minute timer). Never touches the hashed content. */
export function syncActionItem(r: GameDayReport, id: string, state: 'open' | 'closed', at: string): GameDayReport {
  const next = structuredClone(r)
  const a = next.actionItems.find((x) => x.id === id)
  if (a) {
    a.state = state
    a.syncedAt = at
  }
  return next
}

/** Overdue open action items (for the owner's notification). */
export function overdueItems(r: GameDayReport, now: string): ActionItem[] {
  return r.actionItems.filter((a) => a.state !== 'closed' && a.due && a.due < now)
}

/* ─────────────────────────── compare ─────────────────────────── */

export interface Comparison {
  a: string
  b: string
  scoreDelta?: number
  verdicts: [ReportVerdict, ReportVerdict]
  hypotheses: Array<{ key: string; a?: HypothesisResult['verdict']; b?: HypothesisResult['verdict']; changed: boolean }>
  recovery: Array<{ key: string; a?: number; b?: number }>
}

export function compareReports(a: GameDayReport, b: GameDayReport): Comparison {
  const key = (h: HypothesisResult) => `${h.stage}/${h.scenario}/${h.app}`
  const keys = [...new Set([...a.hypotheses.map(key), ...b.hypotheses.map(key)])]
  const find = (r: GameDayReport, k: string) => r.hypotheses.find((h) => key(h) === k)
  return {
    a: a.id,
    b: b.id,
    ...(a.score.total !== undefined && b.score.total !== undefined ? { scoreDelta: b.score.total - a.score.total } : {}),
    verdicts: [a.verdict, b.verdict],
    hypotheses: keys.map((k) => ({ key: k, a: find(a, k)?.verdict, b: find(b, k)?.verdict, changed: find(a, k)?.verdict !== find(b, k)?.verdict })),
    recovery: keys.map((k) => ({ key: k, a: find(a, k)?.recoverySeconds, b: find(b, k)?.recoverySeconds })).filter((x) => x.a !== undefined || x.b !== undefined),
  }
}

/* ─────────────────────────── transitions → notifications ─────────────────────────── */

export type RunEvent =
  | { type: 'started'; key: string }
  | { type: 'checkpoint'; key: string; nodeId: string; stage: number; question?: string }
  | { type: 'aborted'; key: string; reason?: string }
  | { type: 'completed'; key: string; verdict: ReportVerdict }

/**
 * What changed in a run, with a deterministic key per transition (uid + what),
 * so a recorder restart that sees the same transition again de-duplicates.
 */
export function runEvents(wf: WfLike): RunEvent[] {
  const uid = wf.metadata.uid ?? `${wf.metadata.namespace}/${wf.metadata.name}`
  const ev: RunEvent[] = []
  if (wf.status?.startedAt) ev.push({ type: 'started', key: `${uid}:started` })
  for (const [task, n] of tasks(wf)) {
    const m = /^cp([0-9]+)$/.exec(task)
    if (m && n.phase === 'Running') ev.push({ type: 'checkpoint', key: `${uid}:cp:${n.id}`, nodeId: n.id, stage: Number(m[1]), ...(inp(n, 'question') ? { question: inp(n, 'question') } : {}) })
  }
  const reason = wf.metadata.annotations?.[ANNOTATION_ABORT_REASON]
  if (reason || wf.spec?.shutdown) ev.push({ type: 'aborted', key: `${uid}:aborted`, ...(reason ? { reason } : {}) })
  if (isFinished(wf)) ev.push({ type: 'completed', key: `${uid}:completed`, verdict: runVerdict(wf) })
  return ev
}
