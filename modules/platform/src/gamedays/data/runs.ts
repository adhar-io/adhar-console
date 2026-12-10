import { ANNOTATION_ABORT_REASON, type GameDayParameters, LABEL_CHAOS_GAMEDAY, LABEL_PLAN, parseDuration, DEFAULTS } from './plan.ts'

/**
 * A game-day RUN: an Argo `Workflow` started from `WorkflowTemplate
 * gameday-<plan>` in the project namespace (design 0026 §8.4). The run carries
 * its own immutable plan snapshot (argument `plan`), so the run room reads the
 * plan from the run, never from the — possibly since edited — XR.
 *
 * Task names are the composition's contract and live here only:
 *   guard · preflight · s<N>-load · s<N>-f<i> · s<N>-recover · cp<N> (before stage N)
 *   exit handler: revert · collect
 * Fault steps exit 0 on a broken hypothesis and report it as `verdict`.
 */

export const WORKFLOWS_GVR = { group: 'argoproj.io', version: 'v1alpha1', resource: 'workflows', namespaced: true } as const

export interface RunParam {
  name: string
  value?: string
  default?: string
}

export interface RunNode {
  id: string
  name?: string
  displayName?: string
  type?: string
  templateName?: string
  templateRef?: { name?: string; template?: string }
  phase?: string
  message?: string
  startedAt?: string
  finishedAt?: string
  children?: string[]
  inputs?: { parameters?: RunParam[] }
  outputs?: { parameters?: RunParam[] }
}

export interface RunWorkflow {
  metadata: {
    name: string
    namespace?: string
    uid?: string
    creationTimestamp?: string
    labels?: Record<string, string>
    annotations?: Record<string, string>
  }
  spec?: { arguments?: { parameters?: RunParam[] }; shutdown?: string; workflowTemplateRef?: { name?: string }; [k: string]: unknown }
  status?: {
    phase?: string
    message?: string
    startedAt?: string
    finishedAt?: string
    nodes?: Record<string, RunNode>
  }
}

export type Verdict = 'Pass' | 'Fail' | 'Error'
export type StepPhase = 'waiting' | 'running' | 'done' | 'failed' | 'skipped'

export interface FaultRun {
  task: string
  index: number
  scenario?: string
  app?: string
  phase: StepPhase
  verdict?: Verdict
  probeSuccess?: number
  engine?: string
  startedAt?: string
  endedAt?: string
  nodeId?: string
}

export interface CheckpointRun {
  task: string
  nodeId?: string
  question?: string
  phase: StepPhase
  decision?: 'proceed' | 'abort'
  note?: string
  approver?: string
  startedAt?: string
  finishedAt?: string
  /** Seconds the guard waits before treating silence as abort. */
  timeoutSeconds: number
}

export interface StageRun {
  index: number
  name: string
  faults: FaultRun[]
  load?: { phase: StepPhase; summary?: string }
  recover?: { phase: StepPhase; seconds?: number; restored?: boolean }
  checkpoint?: CheckpointRun
  /** Pass when every fault held, Fail when one broke, undefined while unknown. */
  verdict?: Verdict
}

export type RunPhase = 'pending' | 'preflight' | 'running' | 'checkpoint' | 'stopping' | 'passed' | 'failed' | 'aborted' | 'error'

export interface RunModel {
  name: string
  namespace: string
  plan: string
  phase: RunPhase
  live: boolean
  snapshot?: GameDayParameters
  dryRun: boolean
  stages: StageRun[]
  guard: StepPhase
  preflight: { phase: StepPhase; message?: string; result?: unknown }
  revert: StepPhase
  collect: { phase: StepPhase; report?: unknown; verdict?: string; score?: number }
  waiting?: CheckpointRun & { stage: number }
  abortReason?: string
  startedAt?: string
  finishedAt?: string
  message?: string
}

const TASK = {
  fault: /^s([0-9]+)-f([0-9]+)$/,
  load: /^s([0-9]+)-load$/,
  recover: /^s([0-9]+)-recover$/,
  checkpoint: /^cp([0-9]+)$/,
}

const outParam = (n: RunNode | undefined, name: string) => n?.outputs?.parameters?.find((p) => p.name === name)?.value
const inParam = (n: RunNode | undefined, name: string) => {
  const p = n?.inputs?.parameters?.find((x) => x.name === name)
  return p?.value ?? p?.default
}

/** Argo node phase → step phase. A skipped `when` reads as skipped, not done. */
export function stepPhase(n: RunNode | undefined): StepPhase {
  switch (n?.phase) {
    case undefined:
    case 'Pending':
      return n ? (n.type === 'Suspend' ? 'running' : 'waiting') : 'waiting'
    case 'Running':
      return 'running'
    case 'Succeeded':
      return 'done'
    case 'Skipped':
    case 'Omitted':
      return 'skipped'
    default:
      return 'failed'
  }
}

/** The node a DAG task became: displayName is the task name. Retries collapse to the newest. */
function taskNodes(wf: RunWorkflow): Map<string, RunNode> {
  const out = new Map<string, RunNode>()
  for (const n of Object.values(wf.status?.nodes ?? {})) {
    const task = n.displayName ?? n.name?.split('.').pop()
    if (!task || n.type === 'Retry' && out.has(task)) continue
    const prev = out.get(task)
    if (!prev || (n.startedAt ?? '') >= (prev.startedAt ?? '')) out.set(task, n)
  }
  return out
}

/** The plan snapshot the run carries (argument `plan`). */
export function snapshotOf(wf: RunWorkflow): GameDayParameters | undefined {
  const raw = wf.spec?.arguments?.parameters?.find((p) => p.name === 'plan')?.value
  if (!raw) return undefined
  try {
    const v = JSON.parse(raw) as unknown
    if (v && typeof v === 'object' && Array.isArray((v as GameDayParameters).stages)) return v as GameDayParameters
    // The snapshot may be the whole XR spec.
    const p = (v as { parameters?: GameDayParameters })?.parameters
    return p && Array.isArray(p.stages) ? p : undefined
  } catch {
    return undefined
  }
}

const verdictOf = (s: string | undefined): Verdict | undefined => (s === 'Pass' || s === 'Fail' || s === 'Error' ? s : undefined)
const num = (s: string | undefined) => {
  if (s === undefined || s === '') return undefined
  const n = Number(s)
  return Number.isFinite(n) ? n : undefined
}

export function runModel(wf: RunWorkflow): RunModel {
  const nodes = taskNodes(wf)
  const snapshot = snapshotOf(wf)
  const stageCount = Math.max(
    snapshot?.stages.length ?? 0,
    ...[...nodes.keys()].map((t) => Number((TASK.fault.exec(t) ?? TASK.checkpoint.exec(t) ?? TASK.recover.exec(t) ?? [])[1] ?? 0)),
  )
  const stages: StageRun[] = []
  for (let i = 1; i <= stageCount; i++) {
    const planStage = snapshot?.stages[i - 1]
    const faults: FaultRun[] = []
    const planned = planStage?.faults.length ?? 0
    const seenIdx = [...nodes.keys()].map((t) => TASK.fault.exec(t)).filter((m): m is RegExpExecArray => !!m && Number(m[1]) === i).map((m) => Number(m[2]))
    const count = Math.max(planned, ...seenIdx.map((x) => x + 1), 0)
    for (let j = 0; j < count; j++) {
      const task = `s${i}-f${j}`
      const n = nodes.get(task)
      const pf = planStage?.faults[j]
      faults.push({
        task,
        index: j,
        ...(pf?.scenario ? { scenario: pf.scenario } : {}),
        ...(pf?.app ? { app: pf.app } : {}),
        phase: stepPhase(n),
        ...(verdictOf(outParam(n, 'verdict')) ? { verdict: verdictOf(outParam(n, 'verdict')) } : {}),
        ...(num(outParam(n, 'probeSuccess')) !== undefined ? { probeSuccess: num(outParam(n, 'probeSuccess')) } : {}),
        ...(outParam(n, 'engine') ? { engine: outParam(n, 'engine') } : {}),
        ...(outParam(n, 'startedAt') ?? n?.startedAt ? { startedAt: outParam(n, 'startedAt') ?? n?.startedAt } : {}),
        ...(outParam(n, 'endedAt') ?? n?.finishedAt ? { endedAt: outParam(n, 'endedAt') ?? n?.finishedAt } : {}),
        ...(n?.id ? { nodeId: n.id } : {}),
      })
    }
    const load = nodes.get(`s${i}-load`)
    const rec = nodes.get(`s${i}-recover`)
    const cpTask = `cp${i}`
    const cp = nodes.get(cpTask)
    const checkpoint: CheckpointRun | undefined = cp || planStage?.checkpoint
      ? {
        task: cpTask,
        ...(cp?.id ? { nodeId: cp.id } : {}),
        ...(inParam(cp, 'question') ?? planStage?.checkpoint?.question ? { question: inParam(cp, 'question') ?? planStage?.checkpoint?.question } : {}),
        phase: stepPhase(cp),
        ...((outParam(cp, 'decision') === 'proceed' || outParam(cp, 'decision') === 'abort') ? { decision: outParam(cp, 'decision') as 'proceed' | 'abort' } : {}),
        ...(outParam(cp, 'note') ? { note: outParam(cp, 'note') } : {}),
        ...(outParam(cp, 'approver') ? { approver: outParam(cp, 'approver') } : {}),
        ...(cp?.startedAt ? { startedAt: cp.startedAt } : {}),
        ...(cp?.finishedAt ? { finishedAt: cp.finishedAt } : {}),
        timeoutSeconds: parseDuration(planStage?.checkpoint?.timeout ?? DEFAULTS.checkpointTimeout) ?? 900,
      }
      : undefined
    const verdicts = faults.map((f) => f.verdict)
    stages.push({
      index: i,
      name: planStage?.name ?? `stage-${i}`,
      faults,
      ...(load ? { load: { phase: stepPhase(load), ...(outParam(load, 'summary') ? { summary: outParam(load, 'summary') } : {}) } } : {}),
      ...(rec ? { recover: { phase: stepPhase(rec), ...(num(outParam(rec, 'recoverySeconds')) !== undefined ? { seconds: num(outParam(rec, 'recoverySeconds')) } : {}), ...(outParam(rec, 'restored') ? { restored: outParam(rec, 'restored') === 'true' } : {}) } } : {}),
      ...(checkpoint ? { checkpoint } : {}),
      ...(verdicts.includes('Fail') ? { verdict: 'Fail' as const } : verdicts.includes('Error') ? { verdict: 'Error' as const } : verdicts.length && verdicts.every((v) => v === 'Pass') ? { verdict: 'Pass' as const } : {}),
    })
  }

  const collect = nodes.get('collect')
  let report: unknown
  try {
    const raw = outParam(collect, 'report')
    report = raw ? JSON.parse(raw) : undefined
  } catch { /* an unreadable report is reported as missing */ }
  let preflightResult: unknown
  const preflight = nodes.get('preflight')
  try {
    const raw = outParam(preflight, 'preflight')
    preflightResult = raw ? JSON.parse(raw) : undefined
  } catch { /* idem */ }

  const waitingStage = stages.find((s) => s.checkpoint?.phase === 'running')
  const abortReason = wf.metadata.annotations?.[ANNOTATION_ABORT_REASON] || undefined
  const wfPhase = wf.status?.phase
  const finished = !!wf.status?.finishedAt || wfPhase === 'Succeeded' || wfPhase === 'Failed' || wfPhase === 'Error'
  const anyFail = stages.some((s) => s.verdict === 'Fail')
  const collectVerdict = outParam(collect, 'verdict')
  const abortedByDecision = stages.some((s) => s.checkpoint?.decision === 'abort')

  let phase: RunPhase
  if (!finished) {
    if (wf.spec?.shutdown) phase = 'stopping'
    else if (!wfPhase || wfPhase === 'Pending') phase = 'pending'
    else if (waitingStage) phase = 'checkpoint'
    else if (stages.some((s) => s.faults.some((f) => f.phase !== 'waiting'))) phase = 'running'
    else phase = 'preflight'
  } else if (collectVerdict) {
    const v = collectVerdict.toLowerCase()
    phase = v === 'passed' ? 'passed' : v === 'failed' ? 'failed' : v === 'aborted' ? 'aborted' : 'error'
  } else if (abortReason || wf.spec?.shutdown || abortedByDecision) phase = 'aborted'
  else if (wfPhase === 'Error') phase = 'error'
  else if (anyFail) phase = 'failed'
  else if (wfPhase === 'Succeeded') phase = 'passed'
  else phase = stepPhase(preflight) === 'failed' ? 'aborted' : 'error'

  const plan = wf.metadata.labels?.[LABEL_PLAN] ?? wf.metadata.labels?.[LABEL_CHAOS_GAMEDAY] ?? wf.spec?.workflowTemplateRef?.name?.replace(/^gameday-/, '') ?? wf.metadata.name
  const dryArg = wf.spec?.arguments?.parameters?.find((p) => p.name === 'dry-run')?.value
  return {
    name: wf.metadata.name,
    namespace: wf.metadata.namespace ?? '',
    plan,
    phase,
    live: !finished,
    ...(snapshot ? { snapshot } : {}),
    dryRun: dryArg === 'true' || snapshot?.dryRun === true,
    stages,
    guard: stepPhase(nodes.get('guard')),
    preflight: { phase: stepPhase(preflight), ...(preflight?.message ? { message: preflight.message } : {}), ...(preflightResult !== undefined ? { result: preflightResult } : {}) },
    revert: stepPhase(nodes.get('revert')),
    collect: {
      phase: stepPhase(collect),
      ...(report !== undefined ? { report } : {}),
      ...(collectVerdict ? { verdict: collectVerdict } : {}),
      ...(num(outParam(collect, 'score')) !== undefined ? { score: num(outParam(collect, 'score')) } : {}),
    },
    ...(waitingStage?.checkpoint ? { waiting: { ...waitingStage.checkpoint, stage: waitingStage.index } } : {}),
    ...(abortReason ? { abortReason } : {}),
    ...(wf.status?.startedAt ? { startedAt: wf.status.startedAt } : {}),
    ...(wf.status?.finishedAt ? { finishedAt: wf.status.finishedAt } : {}),
    ...(wf.status?.message ? { message: wf.status.message } : {}),
  }
}

export const PHASE_LABEL: Record<RunPhase, string> = {
  pending: 'pending',
  preflight: 'preflight',
  running: 'running',
  checkpoint: 'waiting for a checkpoint',
  stopping: 'stopping — reverting',
  passed: 'passed',
  failed: 'a hypothesis failed',
  aborted: 'aborted',
  error: 'error',
}

/** Seconds left before a waiting checkpoint auto-aborts. */
export function checkpointRemaining(cp: Pick<CheckpointRun, 'startedAt' | 'timeoutSeconds'>, nowMs: number): number | undefined {
  if (!cp.startedAt) return undefined
  return Math.max(0, Math.round((Date.parse(cp.startedAt) + cp.timeoutSeconds * 1000 - nowMs) / 1000))
}

/** The verdicts of a plan's last runs, newest first (for the sparkline). */
export function lastVerdicts(runs: readonly RunModel[], plan: string, n = 5): RunPhase[] {
  return runs.filter((r) => r.plan === plan && !r.live)
    .sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''))
    .slice(0, n)
    .map((r) => r.phase)
}
