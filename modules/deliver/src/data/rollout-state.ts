import type { argoRollouts } from '@adhar/api-clients'

/**
 * Reading an Argo Rollout into what the page needs to show and offer.
 *
 * The card showed a step ladder and three buttons and ignored most of what a
 * Rollout reports: how many replicas are actually updated and ready, how much
 * traffic the canary is taking, whether the rollout was aborted — and offered
 * no retry at all, though the client has always had one.
 *
 * Which actions are available is the part most worth pinning down. The old
 * rule for Abort was `phase === 'Healthy' && cur >= steps.length`, a double
 * negative that left Abort enabled on a finished healthy rollout with nothing
 * to abort.
 *
 * JSX-free so it can be unit-tested — the Deno test runner has no React.
 */

export type RolloutPhase = 'Healthy' | 'Progressing' | 'Degraded' | 'Paused' | 'Unknown'
export type Strategy = 'canary' | 'blueGreen' | 'none'

export interface RolloutStep {
  label: string
  /** Cleared, running now, or still ahead. */
  state: 'done' | 'current' | 'pending'
}

export interface RolloutReplicas {
  desired: number
  current: number
  updated: number
  ready: number
  available: number
}

/**
 * Blue/green: which ReplicaSet each Service selects. The controller points
 * the preview Service at the new ReplicaSet first and the active Service at
 * it only on promotion, so "awaiting promotion" is exactly "the two differ".
 */
export interface BlueGreenView {
  activeService?: string
  previewService?: string
  /** pod-template-hash the active (live) Service selects. */
  activeHash?: string
  /** pod-template-hash the preview Service selects. */
  previewHash?: string
  /** A new version is up behind the preview Service and not yet live. */
  awaitingPromotion: boolean
  autoPromotion: { enabled: boolean; seconds?: number }
  scaleDownDelaySeconds?: number
}

export interface RolloutView {
  key: string
  name: string
  namespace: string
  strategy: Strategy
  phase: RolloutPhase
  steps: RolloutStep[]
  currentStep: number
  totalSteps: number
  replicas: RolloutReplicas
  /** Canary traffic split, when the rollout reports one. */
  weights?: { canary: number; stable: number }
  blueGreen?: BlueGreenView
  /** When the last restart was asked for and when it was carried out. */
  restart?: { requestedAt?: string; restartedAt?: string }
  aborted: boolean
  pausedReason?: string
  message?: string
  createdAt?: string
  /** Every replica updated, ready and available — the rollout has landed. */
  fullyRolledOut: boolean
  canPromote: boolean
  canPromoteFull: boolean
  canAbort: boolean
  canRetry: boolean
  /** Restart the current version's pods (no new release). */
  canRestart: boolean
}

/**
 * Blue/green's progress, as the same three-state ladder a canary's steps use:
 * the preview ReplicaSet comes up, it is promoted (the active Service
 * switches), and the previous version is scaled down after the delay.
 */
export function blueGreenSteps(bg: BlueGreenView, previewReady: boolean, landed: boolean): RolloutStep[] {
  const promote = bg.autoPromotion.enabled
    ? `switch live traffic${bg.autoPromotion.seconds ? ` after ${bg.autoPromotion.seconds}s` : ''}`
    : 'switch live traffic when promoted'
  if (!bg.awaitingPromotion) {
    return [
      { label: 'preview ready', state: 'done' },
      { label: promote, state: 'done' },
      { label: 'scale down previous', state: landed ? 'done' : 'current' },
    ]
  }
  return [
    { label: 'preview ready', state: previewReady ? 'done' : 'current' },
    { label: promote, state: previewReady ? 'current' : 'pending' },
    { label: 'scale down previous', state: 'pending' },
  ]
}

/** What an abort does, in this strategy's terms. */
export function abortEffect(strategy: Strategy): string {
  return strategy === 'blueGreen'
    ? 'the active service keeps the current version and the preview ReplicaSet is scaled down'
    : 'traffic goes back to the stable version and the canary is scaled down'
}

/** One canary step, in the words the spec used. */
export function describeStep(s: Record<string, unknown>): string {
  if ('setWeight' in s) return `setWeight ${s.setWeight}%`
  if ('pause' in s) {
    const p = s.pause as { duration?: string | number } | null
    // A pause with no duration waits for a human; that is not "pause 0".
    return p?.duration !== undefined && p?.duration !== null ? `pause ${p.duration}` : 'pause until promoted'
  }
  if ('analysis' in s) return 'analysis'
  if ('experiment' in s) return 'experiment'
  if ('setCanaryScale' in s) return 'scale canary'
  if ('setHeaderRoute' in s) return 'header route'
  if ('setMirrorRoute' in s) return 'mirror route'
  if ('plugin' in s) return 'plugin'
  return Object.keys(s)[0] ?? 'step'
}

/** Why a rollout is paused, when Argo says. */
export function pauseReason(conditions: Array<Record<string, unknown>> | undefined): string | undefined {
  const first = (conditions ?? [])[0]
  if (!first) return undefined
  const reason = first.reason
  return typeof reason === 'string' && reason ? reason : undefined
}

export function readRollout(r: argoRollouts.Rollout): RolloutView {
  const strategy: Strategy = r.spec.strategy?.canary
    ? 'canary'
    : r.spec.strategy?.blueGreen
    ? 'blueGreen'
    : 'none'

  const specSteps = (r.spec.strategy?.canary?.steps ?? []) as Array<Record<string, unknown>>
  const canaryStep = r.status.currentStepIndex ?? 0
  let steps: RolloutStep[] = specSteps.map((s, i) => ({
    label: describeStep(s),
    state: i < canaryStep ? 'done' : i === canaryStep ? 'current' : 'pending',
  }))

  const desired = r.spec.replicas ?? r.status.replicas ?? 0
  const replicas: RolloutReplicas = {
    desired,
    current: r.status.replicas ?? 0,
    updated: r.status.updatedReplicas ?? 0,
    ready: r.status.readyReplicas ?? 0,
    available: r.status.availableReplicas ?? 0,
  }

  const w = r.status.canary?.weights
  const canaryWeight = w?.canary?.weight
  const weights = canaryWeight === undefined ? undefined : {
    canary: canaryWeight,
    // Argo only always reports the canary side; the stable side is the rest.
    stable: w?.stable?.weight ?? Math.max(0, 100 - canaryWeight),
  }

  const phase = (r.status.phase ?? 'Unknown') as RolloutPhase
  const aborted = Boolean(r.status.abort)
  let fullyRolledOut = desired > 0 &&
    replicas.updated >= desired &&
    replicas.available >= desired

  let blueGreen: BlueGreenView | undefined
  let currentStep = canaryStep
  if (strategy === 'blueGreen') {
    const spec = r.spec.strategy?.blueGreen ?? {}
    const st = r.status.blueGreen ?? {}
    const newHash = r.status.currentPodHash ?? st.previewSelector
    blueGreen = {
      ...(spec.activeService ? { activeService: spec.activeService } : {}),
      ...(spec.previewService ? { previewService: spec.previewService } : {}),
      ...(st.activeSelector ? { activeHash: st.activeSelector } : {}),
      ...(st.previewSelector ? { previewHash: st.previewSelector } : {}),
      // Before the first promotion there is no active selector at all: the
      // very first version goes live without waiting, so that is not pending.
      awaitingPromotion: Boolean(newHash && st.activeSelector && newHash !== st.activeSelector) ||
        pauseReason(r.status.pauseConditions) === 'BlueGreenPause',
      // Argo's default is ON: only an explicit false makes it wait for a human.
      autoPromotion: {
        enabled: spec.autoPromotionEnabled !== false,
        // The delay means nothing once a person has to promote.
        ...(spec.autoPromotionEnabled !== false && spec.autoPromotionSeconds !== undefined ? { seconds: spec.autoPromotionSeconds } : {}),
      },
      ...(spec.scaleDownDelaySeconds !== undefined ? { scaleDownDelaySeconds: spec.scaleDownDelaySeconds } : {}),
    }
    // The preview is fully updated and ready long before it is live.
    const landed = fullyRolledOut && replicas.current <= desired
    if (blueGreen.awaitingPromotion) fullyRolledOut = false
    const previewReady = replicas.updated >= desired && replicas.ready >= desired
    steps = blueGreenSteps(blueGreen, previewReady, landed)
    currentStep = Math.max(0, steps.findIndex((s) => s.state === 'current'))
    if (steps.every((s) => s.state === 'done')) currentStep = steps.length
  }
  const stepsRemaining = steps.length > 0 && currentStep < steps.length

  return {
    key: `${r.metadata.namespace}/${r.metadata.name}`,
    name: r.metadata.name,
    namespace: r.metadata.namespace,
    strategy,
    phase,
    steps,
    currentStep,
    totalSteps: steps.length,
    replicas,
    weights,
    ...(blueGreen ? { blueGreen } : {}),
    ...(r.spec.restartAt || r.status.restartedAt
      ? { restart: { ...(r.spec.restartAt ? { requestedAt: r.spec.restartAt } : {}), ...(r.status.restartedAt ? { restartedAt: r.status.restartedAt } : {}) } }
      : {}),
    aborted,
    pausedReason: pauseReason(r.status.pauseConditions),
    message: r.status.message,
    createdAt: r.metadata.creationTimestamp,
    fullyRolledOut,

    // Advance one step: there has to be a step to advance to, and the rollout
    // has to be mid-flight rather than finished or aborted.
    // Blue/green has one thing to promote: a preview that is not live yet.
    canPromote: strategy !== 'none' && !aborted &&
      (phase === 'Paused' || phase === 'Progressing') &&
      (strategy === 'blueGreen' ? phase === 'Paused' || Boolean(blueGreen?.awaitingPromotion) : stepsRemaining),
    // Skip the remaining steps. Pointless once there are none left.
    canPromoteFull: strategy !== 'none' && !aborted && !fullyRolledOut &&
      (phase === 'Paused' || phase === 'Progressing' || phase === 'Degraded'),
    // Only something in flight can be aborted. A healthy finished rollout has
    // nothing to abort, and an already-aborted one cannot be aborted again.
    canAbort: !aborted && (phase === 'Progressing' || phase === 'Paused'),
    // Retry is what undoes an abort, and what re-runs a rollout that failed.
    canRetry: aborted || phase === 'Degraded',
    // A restart replaces pods of the version that is LIVE; mid-rollout it
    // would restart two versions at once, and an aborted one has no settled
    // version to restart. A restart already asked for and not yet carried
    // out is not asked for twice.
    canRestart: strategy !== 'none' && !aborted && phase === 'Healthy' && fullyRolledOut &&
      !(r.spec.restartAt && (!r.status.restartedAt || r.status.restartedAt < r.spec.restartAt)),
  }
}

export interface RolloutSummary {
  total: number
  healthy: number
  progressing: number
  paused: number
  degraded: number
  aborted: number
}

export function summariseRollouts(list: RolloutView[]): RolloutSummary {
  return {
    total: list.length,
    healthy: list.filter((r) => r.phase === 'Healthy').length,
    progressing: list.filter((r) => r.phase === 'Progressing').length,
    paused: list.filter((r) => r.phase === 'Paused').length,
    degraded: list.filter((r) => r.phase === 'Degraded').length,
    aborted: list.filter((r) => r.aborted).length,
  }
}

/** Needs-a-human first, then by name, so the list does not shuffle. */
const PHASE_ORDER: Record<RolloutPhase, number> = {
  Degraded: 0,
  Paused: 1,
  Progressing: 2,
  Unknown: 3,
  Healthy: 4,
}

export function byAttention(a: RolloutView, b: RolloutView): number {
  // An aborted rollout is waiting on someone whatever its phase says.
  const rank = (r: RolloutView) => (r.aborted ? -1 : PHASE_ORDER[r.phase] ?? 5)
  return rank(a) - rank(b) || a.key.localeCompare(b.key)
}
