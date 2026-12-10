/**
 * The `GameDay` plan — `platform.adhar.io/v1alpha1 GameDay` (design 0026 §8.3).
 *
 * A plan is a namespaced XR in its project's namespace. Crossplane's
 * `gameday-argo` composition validates it (targets inside the project's
 * environments, the catalogue, the safety rails) and renders the
 * `WorkflowTemplate gameday-<plan>` that runs it; the console only writes the
 * XR, as the user, and reads `status.validation` back as the truth.
 *
 * Everything here is pure: the types, the client-side mirror of the
 * composition's rails (`validatePlan` — advisory, the composition decides),
 * the duration maths and the manifests the console applies.
 */

export const GAMEDAY_GVR = { group: 'platform.adhar.io', version: 'v1alpha1', resource: 'gamedays', namespaced: true } as const
export const GAMEDAY_API_VERSION = 'platform.adhar.io/v1alpha1'
export const GAMEDAY_KIND = 'GameDay'

/** Labels the composition stamps on what it renders, and the runs carry. */
export const LABEL_PLAN = 'adhar.io/gameday-plan'
export const LABEL_CHAOS_GAMEDAY = 'adhar.io/chaos-gameday'
export const ANNOTATION_ABORT_REASON = 'adhar.io/abort-reason'
export const ANNOTATION_PLAN_GENERATION = 'adhar.io/plan-generation'

export const GAMEDAY_TYPES = ['train-teams', 'tune-observability', 'validate-past-outage', 'exploratory'] as const
export type GameDayType = typeof GAMEDAY_TYPES[number]
export const TYPE_LABEL: Record<GameDayType, string> = {
  'train-teams': 'Train teams',
  'tune-observability': 'Tune observability',
  'validate-past-outage': 'Validate a past outage',
  exploratory: 'Exploratory',
}

export const ENVIRONMENTS = ['dev', 'test', 'prod'] as const
export type GameDayEnvironment = typeof ENVIRONMENTS[number]

export const ROLES = ['owner', 'coordinator', 'scribe', 'observer', 'responder', 'approver'] as const
export type ParticipantRole = typeof ROLES[number]

export const SLI_KINDS = ['http-availability', 'http-latency-p95', 'ready-replicas', 'promql'] as const
export type SliKind = typeof SLI_KINDS[number]

export const FAULT_MODES = ['one', 'percent', 'all'] as const
export type FaultMode = typeof FAULT_MODES[number]

export const ON_FAILURE = ['stop', 'ask', 'continue'] as const
export type OnHypothesisFailure = typeof ON_FAILURE[number]

export interface Participant {
  role: ParticipantRole
  user?: string
  group?: string
  /** false = a responder who is not told the plan (blind exercise). */
  briefed?: boolean
}

export interface Sli {
  name: string
  app?: string
  kind: SliKind
  query?: string
  /** `>= 99.5%`, `<= 300ms`, `>= 2` … */
  objective: string
}

export interface AbortCondition {
  sli?: string
  below?: number
  above?: number
  for?: string
  alerts?: { severity?: 'critical' | 'warning' }
  checkpointTimeout?: string
  errorBudgetConsumed?: string
  deploy?: boolean
}

export interface LoadSpec {
  app: string
  via?: 'gateway' | 'in-cluster'
  test?: string
  rate: string
  path?: string
}

export interface GameDayFault {
  scenario: string
  app: string
  /** A database-failover scenario's Database (CNPG cluster) in the environment. */
  database?: string
  /** A batch scenario's BatchJob (design 0025) whose run pods are targeted. */
  batchJob?: string
  mode?: FaultMode
  percent?: number
  duration?: string
  params?: Record<string, string>
  probe?: { path?: string; status?: number }
  expect?: { recoveryWithin?: string }
}

export interface AlertExpectation {
  name?: string
  within?: string
}

export interface GameDayStage {
  name: string
  checkpoint?: { question?: string; timeout?: string }
  onHypothesisFailure?: OnHypothesisFailure
  faults: GameDayFault[]
  expect?: { alerts?: AlertExpectation[] }
}

export interface GameDayParameters {
  displayName?: string
  type?: GameDayType
  objective: string
  environment: GameDayEnvironment
  mode?: 'attended' | 'unattended'
  dryRun?: boolean
  /** The recurring program this plan belongs to (G3): groups plans for coverage and the calendar. */
  program?: string
  /** The catalogue plan template this plan was created from (provenance). */
  fromTemplate?: string
  participants?: Participant[]
  comms?: { channels?: Array<'inapp' | 'email' | 'chat'>; announce?: string[]; silencePaging?: boolean }
  schedule?: { at?: string; window?: string; cron?: string[]; timezone?: string }
  steadyState?: { holdFor?: string; slis?: Sli[] }
  abortWhen?: AbortCondition[]
  load?: LoadSpec[]
  stages: GameDayStage[]
  recovery?: { between?: string; steadyStateFor?: string }
  runbooks?: string[]
  dashboards?: string[]
  actionItems?: { tracker?: 'gitea' | 'plane'; repo?: string }
}

export interface ValidationIssue {
  level: 'block' | 'confirm' | 'warn'
  message: string
  path?: string
}

export interface GameDayStatus {
  template?: string
  cronWorkflow?: string
  targets?: Array<Record<string, unknown>>
  validation?: ValidationIssue[]
  estimatedDuration?: string
  estimatedSeconds?: number
  namespace?: string
  tier?: string
  productionApproved?: { by?: string; at?: string; generation?: number }
  lastRun?: Record<string, unknown>
  ready?: boolean
  conditions?: Array<{ type?: string; status?: string; reason?: string; message?: string }>
}

export interface GameDayXR {
  apiVersion: string
  kind: string
  metadata: {
    name: string
    namespace?: string
    labels?: Record<string, string>
    annotations?: Record<string, string>
    generation?: number
    creationTimestamp?: string
    uid?: string
  }
  spec: { parameters: GameDayParameters; [k: string]: unknown }
  status?: GameDayStatus
}

/* ─────────────────────────── durations ─────────────────────────── */

const UNIT: Record<string, number> = { s: 1, m: 60, h: 3600 }
/** The XRD's duration patterns. */
export const DURATION_RE = /^([0-9]+[smh])+$/
export const FAULT_DURATION_RE = /^([0-9]+[sm])+$/
export const WINDOW_RE = /^[0-9]+[mh]$/
export const RATE_RE = /^[0-9]+\/s$/
export const OBJECTIVE_RE = /^(>=|<=|>|<)\s*[0-9.]+(ms|s|%)?$/
export const STAGE_NAME_RE = /^[a-z0-9-]{1,30}$/
export const SCENARIO_RE = /^[a-z0-9-]{1,63}$/
export const BUDGET_RE = /^[0-9.]+%$/
/** A Kubernetes object name (RFC 1123 subdomain label, as the XR's name). */
export const NAME_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/

/** Seconds in a `1h30m`-style duration, or undefined when it is not one. */
export function parseDuration(s: string | undefined): number | undefined {
  if (!s || !DURATION_RE.test(s)) return undefined
  let total = 0
  for (const m of s.matchAll(/([0-9]+)([smh])/g)) total += Number(m[1]) * UNIT[m[2]]
  return total
}

/** `1h 5m`, `90s` → `1m 30s`; for people, not for the XR. */
export function formatDuration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds)) return '—'
  const s = Math.max(0, Math.round(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  return [h ? `${h}h` : '', m ? `${m}m` : '', r || (!h && !m) ? `${r}s` : ''].filter(Boolean).join(' ')
}

/** Defaults the XRD applies when a field is absent (§8.3). */
export const DEFAULTS = {
  faultDuration: '60s',
  holdFor: '5m',
  between: '60s',
  steadyStateFor: '2m',
  checkpointTimeout: '15m',
  mode: 'one' as FaultMode,
  onHypothesisFailure: 'ask' as OnHypothesisFailure,
}

/** Faults are bounded at ten minutes by the composition. */
export const MAX_FAULT_SECONDS = 600

/**
 * The plan's expected wall-clock length, checkpoints excluded (a person decides
 * those): the steady-state hold, then per stage its longest fault (faults in a
 * stage run together) plus the recovery between stages and the steady state
 * that must hold again.
 */
export function estimateSeconds(p: Pick<GameDayParameters, 'stages' | 'steadyState' | 'recovery'>): number {
  const hold = parseDuration(p.steadyState?.holdFor ?? DEFAULTS.holdFor) ?? 0
  const between = parseDuration(p.recovery?.between ?? DEFAULTS.between) ?? 0
  const steady = parseDuration(p.recovery?.steadyStateFor ?? DEFAULTS.steadyStateFor) ?? 0
  let total = hold
  for (const stage of p.stages ?? []) {
    const longest = Math.max(0, ...(stage.faults ?? []).map((f) => parseDuration(f.duration ?? DEFAULTS.faultDuration) ?? 0))
    total += longest + steady + between
  }
  return total
}

/* ─────────────────────────── validation (client mirror) ─────────────────────────── */

export interface ValidationContext {
  /** Scenario ids in the catalogue; undefined = not known yet (no unknown-scenario check). */
  scenarios?: ReadonlySet<string>
  /** Applications in the project (labelled `adhar.io/application`); undefined = unknown. */
  apps?: ReadonlySet<string>
  /** Environments the project has. */
  environments?: ReadonlySet<string>
  allowProductionGameDays?: boolean
  maxRunMinutes?: number
  productionApproved?: boolean
}

const issue = (level: ValidationIssue['level'], message: string, path?: string): ValidationIssue => ({ level, message, ...(path ? { path } : {}) })

/**
 * The composition's rails, mirrored so the designer can say what is wrong
 * before the save. The composition stays the authority (`status.validation`
 * after save); a disagreement is a bug here, never a reason to bypass it.
 */
export function validatePlan(p: GameDayParameters, ctx: ValidationContext = {}): ValidationIssue[] {
  const out: ValidationIssue[] = []
  if (!p.objective?.trim()) out.push(issue('block', 'State the objective: what this game day is meant to learn.', 'objective'))
  else if (p.objective.length > 500) out.push(issue('block', 'The objective is longer than 500 characters.', 'objective'))
  if (p.displayName && p.displayName.length > 80) out.push(issue('block', 'The display name is longer than 80 characters.', 'displayName'))
  if (!ENVIRONMENTS.includes(p.environment)) out.push(issue('block', 'Choose the environment: dev, test or prod.', 'environment'))
  else if (ctx.environments && !ctx.environments.has(p.environment)) {
    out.push(issue('block', `The project has no ${p.environment} environment.`, 'environment'))
  }
  if (!p.stages?.length) out.push(issue('block', 'A plan needs at least one stage.', 'stages'))
  if ((p.stages?.length ?? 0) > 10) out.push(issue('block', 'A plan has at most 10 stages.', 'stages'))

  const seen = new Set<string>()
  ;(p.stages ?? []).forEach((stage, i) => {
    const at = `stages[${i}]`
    if (!STAGE_NAME_RE.test(stage.name ?? '')) out.push(issue('block', `Stage ${i + 1}: the name must be 1–30 lowercase letters, digits or dashes.`, `${at}.name`))
    else if (seen.has(stage.name)) out.push(issue('block', `Stage ${i + 1}: the name ${stage.name} is used twice.`, `${at}.name`))
    seen.add(stage.name)
    if (!stage.faults?.length) out.push(issue('block', `Stage ${stage.name || i + 1} has no fault.`, `${at}.faults`))
    if ((stage.faults?.length ?? 0) > 5) out.push(issue('block', `Stage ${stage.name || i + 1}: at most 5 faults run together.`, `${at}.faults`))
    if (stage.checkpoint?.timeout && !DURATION_RE.test(stage.checkpoint.timeout)) out.push(issue('block', `Stage ${stage.name}: the checkpoint timeout is not a duration.`, `${at}.checkpoint.timeout`))
    if (stage.checkpoint?.question && stage.checkpoint.question.length > 200) out.push(issue('block', `Stage ${stage.name}: the checkpoint question is longer than 200 characters.`, `${at}.checkpoint.question`))
    ;(stage.faults ?? []).forEach((f, j) => {
      const fat = `${at}.faults[${j}]`
      if (!SCENARIO_RE.test(f.scenario ?? '')) out.push(issue('block', `Stage ${stage.name}: fault ${j + 1} has no scenario.`, `${fat}.scenario`))
      else if (ctx.scenarios && !ctx.scenarios.has(f.scenario)) out.push(issue('block', `Stage ${stage.name}: ${f.scenario} is not in the game-day catalogue.`, `${fat}.scenario`))
      if (!f.app) out.push(issue('block', `Stage ${stage.name}: fault ${j + 1} names no application.`, `${fat}.app`))
      else if (ctx.apps && !ctx.apps.has(f.app)) out.push(issue('block', `Stage ${stage.name}: ${f.app} is not an application of this project.`, `${fat}.app`))
      if (f.mode === 'percent' && !(Number.isInteger(f.percent) && f.percent! >= 1 && f.percent! <= 100)) {
        out.push(issue('block', `Stage ${stage.name}: a percentage between 1 and 100 is needed.`, `${fat}.percent`))
      }
      if (f.duration !== undefined) {
        const secs = FAULT_DURATION_RE.test(f.duration) ? parseDuration(f.duration) : undefined
        if (secs === undefined) out.push(issue('block', `Stage ${stage.name}: ${f.duration} is not a fault duration (seconds or minutes).`, `${fat}.duration`))
        else if (secs > MAX_FAULT_SECONDS) out.push(issue('block', `Stage ${stage.name}: a fault runs at most 10 minutes.`, `${fat}.duration`))
      }
      if (f.mode === 'all') out.push(issue('confirm', `Stage ${stage.name}: ${f.scenario} hits every pod of ${f.app} — an outage by design.`, `${fat}.mode`))
    })
  })

  ;(p.steadyState?.slis ?? []).forEach((s, i) => {
    if (!OBJECTIVE_RE.test(s.objective ?? '')) out.push(issue('block', `SLI ${s.name || i + 1}: the objective must look like ">= 99.5%" or "<= 300ms".`, `steadyState.slis[${i}].objective`))
    if (s.kind === 'promql' && !s.query?.trim()) out.push(issue('block', `SLI ${s.name || i + 1}: a PromQL SLI needs its query.`, `steadyState.slis[${i}].query`))
  })
  const sliNames = new Set((p.steadyState?.slis ?? []).map((s) => s.name))
  ;(p.abortWhen ?? []).forEach((a, i) => {
    if (a.sli && !sliNames.has(a.sli)) out.push(issue('block', `Abort condition ${i + 1} names SLI ${a.sli}, which the steady state does not define.`, `abortWhen[${i}].sli`))
    if (a.for && !DURATION_RE.test(a.for)) out.push(issue('block', `Abort condition ${i + 1}: "for" is not a duration.`, `abortWhen[${i}].for`))
    if (a.errorBudgetConsumed && !BUDGET_RE.test(a.errorBudgetConsumed)) out.push(issue('block', `Abort condition ${i + 1}: the budget must be a percentage like 2%.`, `abortWhen[${i}].errorBudgetConsumed`))
  })
  ;(p.load ?? []).forEach((l, i) => {
    if (!RATE_RE.test(l.rate ?? '')) out.push(issue('block', `Load ${i + 1}: the rate must look like 50/s.`, `load[${i}].rate`))
  })
  if (!p.abortWhen?.length) out.push(issue('warn', 'No abort condition: only the probes, a person and the safety lever can stop this run early.', 'abortWhen'))
  if (!p.steadyState?.slis?.length) out.push(issue('warn', 'No steady-state SLI: preflight cannot prove the system was healthy before injection.', 'steadyState'))

  // Schedules: unattended runs are cron, and never in production.
  const cron = p.schedule?.cron ?? []
  if (cron.length && p.mode !== 'unattended') out.push(issue('block', 'A cron schedule is for unattended plans; attended plans take a single time.', 'schedule.cron'))
  if (cron.length > 4) out.push(issue('block', 'At most four cron schedules.', 'schedule.cron'))
  if (p.schedule?.window && !WINDOW_RE.test(p.schedule.window)) out.push(issue('block', 'The window must look like 2h or 90m.', 'schedule.window'))
  for (const a of p.comms?.announce ?? []) if (!WINDOW_RE.test(a)) out.push(issue('block', `Announce ${a} must look like 24h or 30m.`, 'comms.announce'))

  // Production (D-14).
  if (p.environment === 'prod') {
    if (!ctx.allowProductionGameDays) out.push(issue('block', 'Production game days are turned off on this platform (allowProductionGameDays).', 'environment'))
    if (p.mode === 'unattended') out.push(issue('block', 'A production game day must be attended.', 'mode'))
    if ((p.stages ?? []).some((s) => !s.checkpoint)) out.push(issue('block', 'A production game day needs a checkpoint before every stage.', 'stages'))
    if (!(p.abortWhen ?? []).some((a) => a.sli && a.below !== undefined)) out.push(issue('block', 'A production game day needs at least one SLI floor in its abort conditions.', 'abortWhen'))
    if (!ctx.productionApproved) out.push(issue('block', 'A production plan needs a platform approval before it can run.', 'environment'))
  }

  const est = estimateSeconds(p)
  if (ctx.maxRunMinutes && est > ctx.maxRunMinutes * 60) {
    out.push(issue('block', `The plan runs about ${formatDuration(est)}, longer than the platform's ${ctx.maxRunMinutes}-minute limit.`, 'stages'))
  }
  return out
}

export const blocks = (issues: readonly ValidationIssue[]) => issues.some((i) => i.level === 'block')

/* ─────────────────────────── manifests ─────────────────────────── */

/** Drop `undefined` (and empty objects) so the XR holds only what was said. */
export function prune<T>(v: T): T {
  if (Array.isArray(v)) return v.map(prune) as T
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (x === undefined) continue
      const p = prune(x)
      if (p && typeof p === 'object' && !Array.isArray(p) && Object.keys(p).length === 0) continue
      out[k] = p
    }
    return out as T
  }
  return v
}

/** The XR to apply (server-side apply, as the user). */
export function gameDayManifest(name: string, namespace: string, parameters: GameDayParameters, labels: Record<string, string> = {}): GameDayXR {
  return {
    apiVersion: GAMEDAY_API_VERSION,
    kind: GAMEDAY_KIND,
    metadata: { name, namespace, ...(Object.keys(labels).length ? { labels } : {}) },
    spec: { parameters: prune(parameters) },
  }
}

export interface QuickGameDay {
  name: string
  namespace: string
  environment: GameDayEnvironment
  app: string
  scenarios: string[]
  mode?: FaultMode
  percent?: number
  objective?: string
  duration?: string
  probePath?: string
  dryRun?: boolean
  owner?: string
}

/**
 * "Quick game day": a ONE-stage plan. Its faults run together (a stage is a
 * column; serial order is what stages are for), it is attended with no
 * checkpoint, and it carries the catalogue hypotheses as its objective when
 * the person gives none.
 */
export function quickPlan(q: QuickGameDay, hypotheses: Record<string, string> = {}): GameDayXR {
  const faults: GameDayFault[] = q.scenarios.slice(0, 5).map((scenario) => prune({
    scenario,
    app: q.app,
    ...(q.mode && q.mode !== 'one' ? { mode: q.mode } : {}),
    ...(q.mode === 'percent' ? { percent: q.percent } : {}),
    ...(q.duration ? { duration: q.duration } : {}),
    ...(q.probePath ? { probe: { path: q.probePath, status: 200 } } : {}),
  }))
  const objective = q.objective?.trim() ||
    q.scenarios.map((s) => hypotheses[s]).filter(Boolean).join(' ') ||
    `${q.app} keeps serving while ${q.scenarios.join(', ')} ${q.scenarios.length === 1 ? 'is' : 'are'} injected.`
  return gameDayManifest(q.name, q.namespace, {
    displayName: `Quick: ${q.app} — ${q.scenarios.join(' + ')}`.slice(0, 80),
    type: 'exploratory',
    objective: objective.slice(0, 500),
    environment: q.environment,
    mode: 'attended',
    ...(q.dryRun ? { dryRun: true } : {}),
    ...(q.owner ? { participants: [{ role: 'owner' as const, user: q.owner }] } : {}),
    stages: [{ name: 'quick', faults }],
  }, { 'adhar.io/gameday-kind': 'quick' })
}

/** A name for a new plan that does not collide with `taken`. */
export function uniqueName(base: string, taken: readonly string[]): string {
  const clean = base.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'gameday'
  if (!taken.includes(clean)) return clean
  for (let i = 2; i < 1000; i++) {
    const n = `${clean}-${i}`
    if (!taken.includes(n)) return n
  }
  return `${clean}-${Date.now().toString(36)}`
}

/** Status of a plan as the designer and the home page show it. */
export function planState(xr: GameDayXR): { ready: boolean; issues: ValidationIssue[]; blocked: boolean; template?: string; approved: boolean } {
  const issues = xr.status?.validation ?? []
  const synced = (xr.status?.conditions ?? []).find((c) => c.type === 'Ready')
  const ready = xr.status?.ready ?? synced?.status === 'True'
  return {
    ready: Boolean(ready && xr.status?.template),
    issues,
    blocked: blocks(issues),
    ...(xr.status?.template ? { template: xr.status.template } : {}),
    approved: approvalHolds(xr),
  }
}

/**
 * The plans a workflow's "Chaos experiment" step may run (the designer's
 * `gameday-picker`): ready — the composition rendered its template — and not
 * blocked by a validation issue, sorted by name. Anything else would be
 * refused by `run-gameday` at run time.
 */
export function pickablePlans(items: readonly GameDayXR[]): GameDayXR[] {
  return items.filter((xr) => {
    const st = planState(xr)
    return st.ready && !st.blocked
  }).sort((a, b) => a.metadata.name.localeCompare(b.metadata.name))
}

/** Where a plan opens in the console: the game-day designer drawer under Deliver → Chaos. */
export function planHref(namespace: string, name: string): string {
  return `/deliver?section=chaos&tab=gamedays&gdplan=${encodeURIComponent(`${namespace}/${name}`)}`
}

/**
 * A production approval holds for the plan generation it was given for: an
 * edit after approval (a new generation) needs a new approval. An approval
 * that names no generation (written before the field existed) still holds.
 */
export function approvalHolds(xr: Pick<GameDayXR, 'metadata' | 'status'>): boolean {
  const a = xr.status?.productionApproved
  if (!a?.at) return false
  return a.generation === undefined || xr.metadata.generation === undefined || a.generation === xr.metadata.generation
}

/** Who owns the plan: the participant listed as owner, else nobody named. */
export function ownerOf(p: GameDayParameters): string | undefined {
  const o = (p.participants ?? []).find((x) => x.role === 'owner')
  return o?.user ?? o?.group
}

/** May `who` (username/email and groups) act in `roles` on this plan? An unnamed role = anyone with the RBAC. */
export function holdsRole(p: GameDayParameters, roles: readonly ParticipantRole[], who: { username?: string; email?: string; groups?: readonly string[] }): boolean {
  const named = (p.participants ?? []).filter((x) => roles.includes(x.role))
  if (!named.length) return true
  const ids = [who.username, who.email].filter(Boolean).map((s) => s!.toLowerCase())
  const groups = new Set((who.groups ?? []).map((g) => g.replace(/^\//, '').toLowerCase()))
  return named.some((x) => (x.user && ids.includes(x.user.toLowerCase())) || (x.group && groups.has(x.group.replace(/^\//, '').toLowerCase())))
}
