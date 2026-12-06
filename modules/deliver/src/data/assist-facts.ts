import type { argocd, kargo } from '@adhar/api-clients'
import type { RevisionHistoryEntry, SyncOptions } from './argocd-api.ts'
import type { RolloutEnv } from './rollout-apps.ts'

/**
 * What Deliver's pages tell Adhar AI, and how they word the approval card for
 * what it asks to do (see `useAssistReadable` / `useAssistAction`).
 *
 * Pure so the risk and wording rules are tested; the pages pass in what they
 * already hold and reuse their own mutations for the work.
 */

export type Risk = 'read' | 'write' | 'destructive'

const clip = (s: string | undefined, n = 240) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s)
const short = (rev?: string) => (rev && /^[0-9a-f]{12,}$/i.test(rev) ? rev.slice(0, 8) : rev)

/* ─────────── Argo CD application ─────────── */

type AppLike = Pick<argocd.Application, 'metadata' | 'spec' | 'status'>

/** The application open in the drawer, as the agent should see it. */
export function argoAppFacts(a: AppLike, history?: readonly RevisionHistoryEntry[]) {
  const op = a.status.operationState
  return {
    application: a.metadata.name,
    argoNamespace: a.metadata.namespace || 'argocd',
    project: a.spec.project,
    sync: a.status.sync.status,
    health: a.status.health.status,
    healthMessage: clip(a.status.health.message),
    syncPolicy: a.spec.syncPolicy.automated
      ? `automated${a.spec.syncPolicy.automated.prune ? ' + prune' : ''}${a.spec.syncPolicy.automated.selfHeal ? ' + self-heal' : ''}`
      : 'manual',
    source: {
      repo: a.spec.source.repoURL,
      path: a.spec.source.path,
      targetRevision: a.spec.source.targetRevision ?? 'HEAD',
      resolved: a.status.sync.revision,
    },
    destination: { cluster: a.spec.destination.name || a.spec.destination.server, namespace: a.spec.destination.namespace },
    resources: a.status.resources,
    images: a.status.images.slice(0, 10),
    lastOperation: op
      ? { phase: op.phase, revision: short(op.revision), startedAt: op.startedAt, finishedAt: op.finishedAt, by: op.initiatedBy, message: clip(op.message) }
      : undefined,
    conditions: a.status.conditions.slice(0, 6).map((c) => ({ type: c.type, message: clip(c.message, 200) })),
    // Ids are what `rollback_argocd_app` takes.
    history: history?.slice(0, 8).map((h) => ({ id: h.id, revision: short(h.revision), deployedAt: h.deployedAt, current: h.current ?? false, message: clip(h.message, 80) })),
  }
}

/** Pruning deletes what is not in Git; force replaces objects. Neither matters in a dry run. */
export function argoSyncRisk(o: Partial<SyncOptions>): Risk {
  if (o.dryRun) return 'write'
  return o.prune || o.force ? 'destructive' : 'write'
}

export function argoSyncSummary(a: AppLike, o: Partial<SyncOptions>): string {
  const name = a.metadata.name
  const rev = a.spec.source.targetRevision || 'HEAD'
  const where = a.spec.destination.namespace ? ` into ${a.spec.destination.namespace}` : ''
  if (o.dryRun) return `Dry-run sync of ${name} against ${rev} — Argo CD reports what would change and applies nothing.`
  const parts = [`Sync ${name} to ${rev}${where}`]
  if (a.status.sync.status === 'Synced') parts.push('it is already in sync, so this re-applies the same manifests')
  if (o.prune) parts.push(`prune: deletes managed resources no longer in Git`)
  if (o.force) parts.push('force: deletes and re-creates resources that fail to apply')
  return `${parts.join(' — ')}.`
}

/**
 * A refresh only re-reads Git, so it is a read — unless the app auto-syncs,
 * where a refresh that finds a new commit deploys it.
 */
export function argoRefreshRisk(a: AppLike): Risk {
  return a.spec.syncPolicy.automated ? 'write' : 'read'
}

export function argoRefreshSummary(a: AppLike, hard: boolean): string {
  const what = hard ? 'Hard-refresh' : 'Refresh'
  const cache = hard ? ' and drop the cached manifests' : ''
  const auto = a.spec.syncPolicy.automated ? ' It auto-syncs, so a new commit found now is deployed right away.' : ''
  return `${what} ${a.metadata.name}: re-compare it with ${a.spec.source.targetRevision || 'HEAD'}${cache}.${auto}`
}

/* ─────────── Kargo ─────────── */

/**
 * Every freight a stage holds. A project's SHARED stage holds one per
 * application (keyed by origin warehouse); a per-app stage holds one.
 */
export function heldFreight(s: Pick<kargo.Stage, 'freightByOrigin' | 'currentFreight'>): string[] {
  if (s.freightByOrigin && Object.keys(s.freightByOrigin).length) return Object.values(s.freightByOrigin)
  return s.currentFreight ? [s.currentFreight] : []
}

export interface FreightChoice {
  freight: kargo.Freight
  /** Verified upstream or approved for this stage — what Kargo normally accepts. */
  eligible: boolean
}

/**
 * What the Promote dialog offers for a stage: freight from the warehouses the
 * stage requests that it does not already hold, eligible first. Kargo enforces
 * its own rules on the Promotion; this only orders the list.
 */
export function stageFreightChoices(stage: kargo.Stage, freight: readonly kargo.Freight[]): FreightChoice[] {
  const ups = stage.upstream ?? []
  const held = new Set(heldFreight(stage))
  const requested = (f: kargo.Freight) => !stage.origins?.length || !f.warehouse || stage.origins.includes(f.warehouse)
  const eligible = (f: kargo.Freight) => !ups.length || ups.some((u) => (f.verifiedIn ?? []).includes(u)) || (f.approvedFor ?? []).includes(stage.name)
  return freight
    .filter((f) => requested(f) && !held.has(f.id))
    .map((f) => ({ freight: f, eligible: eligible(f) }))
    .sort((a, b) => Number(b.eligible) - Number(a.eligible))
}

/**
 * The freight an agent named, by id, id prefix, alias, display name
 * (`checkout 33406bf`) or image tag. Ambiguous or unknown → undefined.
 */
export function resolveFreight<F extends Pick<kargo.Freight, 'id' | 'alias' | 'warehouse' | 'images'>>(
  list: readonly F[],
  ref: string | undefined,
  displayName: (f: F) => string,
): F | undefined {
  const r = (ref ?? '').trim().toLowerCase()
  if (!r) return undefined
  const exact = list.find((f) => f.id.toLowerCase() === r || (f.alias ?? '').toLowerCase() === r || displayName(f).toLowerCase() === r)
  if (exact) return exact
  const unique = (hits: F[]) => (hits.length === 1 ? hits[0] : undefined)
  if (r.length >= 6) {
    const byPrefix = unique(list.filter((f) => f.id.toLowerCase().startsWith(r)))
    if (byPrefix) return byPrefix
  }
  return unique(list.filter((f) => f.images.some((i) => i.tag.toLowerCase() === r || `${i.repoURL}:${i.tag}`.toLowerCase().endsWith(r))))
}

/** `prod`, `production`, `prd`, `live`, or `<app>-prod`. */
export function isProductionEnv(env: string | undefined): boolean {
  return /(^|[-_.])(prod|production|prd|live)$/i.test(env ?? '')
}

/** Promoting into production changes what customers run — the approval card says so in red. */
export function promoteRisk(env: string | undefined): Risk {
  return isProductionEnv(env) ? 'destructive' : 'write'
}

/** The stage open in the Kargo panel, with what the Promote dialog would offer. */
export function kargoStageFacts(
  s: kargo.Stage,
  choices: readonly FreightChoice[],
  freightList: readonly kargo.Freight[],
  displayName: (f: kargo.Freight) => string,
) {
  const name = (id?: string) => {
    if (!id) return undefined
    const f = freightList.find((x) => x.id === id)
    return f ? displayName(f) : id.slice(0, 12)
  }
  return {
    stage: s.name,
    kargoProject: s.project,
    health: s.health,
    phase: s.phase,
    upstream: s.upstream ?? [],
    holds: heldFreight(s).map((id) => ({ id, name: name(id) })),
    currentPromotion: s.currentPromotion,
    lastPromotion: s.lastPromotionPhase,
    verification: s.verification ? { phase: s.verification.phase, message: clip(s.verification.message) } : undefined,
    issues: s.issues,
    message: clip(s.message),
    // What `promote_kargo_stage` accepts (by id or name), eligible first.
    promotable: choices.slice(0, 12).map(({ freight: f, eligible }) => ({
      id: f.id,
      name: displayName(f),
      warehouse: f.warehouse,
      images: f.images.map((i) => `${i.repoURL}:${i.tag}`).slice(0, 3),
      verifiedIn: f.verifiedIn ?? [],
      eligible,
    })),
  }
}

/** The project environments matrix: per app, per environment, what runs and what can be done. */
export function projectMatrixFacts(
  m: kargo.ProjectMatrix,
  can: { promote(ns?: string): boolean; abort(ns?: string): boolean },
) {
  return {
    project: m.project,
    environments: m.envs.map((e) => ({ name: e.name, namespace: e.namespace, guardrails: e.guardrails })),
    kargoShape: m.shape,
    applications: m.rows.map((r) => ({
      app: r.app,
      differsIn: r.drifted,
      envs: r.cells.map((c) => ({
        env: c.env,
        version: c.version?.label,
        freight: c.version?.freight,
        health: c.health,
        sync: c.sync,
        argoApp: c.argoApp,
        promoting: c.stage?.promotion,
        lastPromotion: c.lastPromotion ? { phase: c.lastPromotion.phase, at: c.lastPromotion.at } : undefined,
        kargoStage: c.stage ? `${c.stage.stage.project}/${c.stage.stage.name}` : undefined,
        canPromote: Boolean(c.stage && !c.stage.promotion && !c.stage.busyWithOther && can.promote(c.stage.stage.project)),
        canAbort: Boolean(c.stage?.promotion && can.abort(c.stage.stage.project)),
        problem: c.authProblem,
      })),
    })),
  }
}

/** The cell an agent named — app and environment matched case-insensitively. */
export function findMatrixCell(m: kargo.ProjectMatrix, app: string | undefined, env: string | undefined): kargo.MatrixCell | undefined {
  const a = (app ?? '').trim().toLowerCase()
  const e = (env ?? '').trim().toLowerCase()
  return m.rows.find((r) => r.app.toLowerCase() === a)?.cells.find((c) => c.env.toLowerCase() === e)
}

/** "Promote checkout 33406bf into shop/prod (prod) — it runs checkout 1f0a2b3 now." */
export function promoteSummary(o: { what: string; stage: string; project?: string; env?: string; running?: string; shared?: boolean }): string {
  const into = `${o.project ? `${o.project}/` : ''}${o.stage}`
  const env = o.env && o.env !== o.stage ? ` (${o.env})` : ''
  const now = o.running ? ` — it runs ${o.running} now` : ''
  const shared = o.shared ? '; the stage is shared, only this application changes' : ''
  const prod = isProductionEnv(o.env ?? o.stage) ? ' This is production.' : ''
  return `Promote ${o.what} into ${into}${env}${now}${shared}.${prod}`
}

/* ─────────── Argo Rollouts ─────────── */

/** The rollout shown as "Current rollout" in the drawer, with the moves it allows right now. */
export function rolloutFacts(env: RolloutEnv) {
  const r = env.view
  return {
    app: env.argoApp,
    environment: env.env,
    rollout: `${env.namespace}/${env.name}`,
    strategy: r.strategy,
    phase: r.phase,
    aborted: r.aborted,
    version: env.tag,
    revision: env.revision,
    // Shown 1-based, as the step ladder shows it.
    step: r.totalSteps ? `${Math.min(r.currentStep + 1, r.totalSteps)}/${r.totalSteps}` : undefined,
    traffic: r.weights,
    replicas: r.replicas,
    pausedReason: r.pausedReason,
    message: clip(r.message),
    analysis: env.analysis.map((a) => ({ name: a.name, kind: a.kind, status: a.status, message: clip(a.message, 160) })),
    failingConditions: env.conditions.filter((c) => c.status !== 'True').map((c) => ({ type: c.type, reason: c.reason, message: clip(c.message, 160) })),
    allowed: { promote: r.canPromote, promoteFull: r.canPromoteFull, abort: r.canAbort, retry: r.canRetry },
  }
}

/** Promote one step is routine; promote FULL skips every remaining step and analysis. */
export function rolloutPromoteRisk(full: boolean | undefined): Risk {
  return full ? 'destructive' : 'write'
}

export function rolloutPromoteSummary(env: RolloutEnv, full: boolean | undefined): string {
  const r = env.view
  const what = env.tag ? ` ${env.tag}` : ' the new version'
  if (full) return `Promote ${env.namespace}/${env.name} fully: skip every remaining step and analysis in ${env.env} and send all traffic to${what} now.`
  if (r.strategy === 'blueGreen') return `Promote ${env.namespace}/${env.name}: switch ${env.env}'s live traffic to${what} (blue/green).`
  const next = r.totalSteps ? ` (step ${Math.min(r.currentStep + 2, r.totalSteps)} of ${r.totalSteps})` : ''
  return `Advance ${env.namespace}/${env.name} in ${env.env} to its next canary step${next}.`
}

/**
 * Let React commit a state change (a drawer opening) before an action
 * returns, so the drawer's own facts and actions are registered by the time
 * the assistant's next step reads them.
 */
export function afterRender(ms = 80): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
