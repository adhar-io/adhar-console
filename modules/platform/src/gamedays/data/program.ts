/**
 * The game-day PROGRAM (design 0026 G3): the calendar, coverage per team and
 * its trend, the plan-template library, and the review of an AI-drafted plan.
 *
 * Pure: no React, no fetch. The views feed it plans, runs and the catalogue.
 */
import { tryParseYaml } from '@adhar/utils'
import { blackoutOverlapping, type Blackout, type CatalogueEntry, type ChaosSettings } from './catalogue.ts'
import {
  ENVIRONMENTS,
  estimateSeconds,
  GAMEDAY_API_VERSION,
  GAMEDAY_KIND,
  type GameDayEnvironment,
  type GameDayParameters,
  type GameDayStage,
  type GameDayXR,
  NAME_RE,
  prune,
  type ValidationContext,
  type ValidationIssue,
  validatePlan,
} from './plan.ts'
import type { RunModel } from './runs.ts'

/* ─────────────────────────── cron ─────────────────────────── */

const ALIASES: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
}
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

export interface CronSpec {
  minutes: Set<number>
  hours: Set<number>
  dom: Set<number>
  months: Set<number>
  dow: Set<number>
  /** Both day fields restricted: a day matches when EITHER does (standard cron). */
  domStar: boolean
  dowStar: boolean
}

function field(src: string, min: number, max: number, names?: string[]): Set<number> {
  const out = new Set<number>()
  const num = (t: string) => {
    const i = names ? names.indexOf(t.toLowerCase()) : -1
    const n = i >= 0 ? i + (min === 1 && names === MONTHS ? 1 : 0) : Number(t)
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${t} is outside ${min}-${max}`)
    return n
  }
  for (const part of src.split(',')) {
    const [range, stepSrc] = part.split('/')
    const step = stepSrc === undefined ? 1 : Number(stepSrc)
    if (!Number.isInteger(step) || step < 1) throw new Error(`bad step in ${part}`)
    let lo: number
    let hi: number
    if (range === '*' || range === '?') {
      lo = min
      hi = max
    } else if (range.includes('-')) {
      const [a, b] = range.split('-')
      lo = num(a)
      hi = num(b)
      if (hi < lo) throw new Error(`bad range ${range}`)
    } else {
      lo = num(range)
      hi = stepSrc === undefined ? lo : max
    }
    for (let v = lo; v <= hi; v += step) out.add(v)
  }
  return out
}

/** Parse a 5-field cron expression (or an @alias). Throws with a readable reason. */
export function parseCron(expr: string): CronSpec {
  const src = ALIASES[expr.trim().toLowerCase()] ?? expr.trim()
  const parts = src.split(/\s+/)
  if (parts.length !== 5) throw new Error('A schedule has five fields: minute hour day-of-month month day-of-week.')
  const dow = field(parts[4], 0, 7, DAYS)
  if (dow.has(7)) {
    dow.delete(7)
    dow.add(0)
  }
  return {
    minutes: field(parts[0], 0, 59),
    hours: field(parts[1], 0, 23),
    dom: field(parts[2], 1, 31),
    months: field(parts[3], 1, 12, MONTHS),
    dow,
    domStar: parts[2] === '*' || parts[2] === '?',
    dowStar: parts[4] === '*' || parts[4] === '?',
  }
}

export function cronError(expr: string): string | undefined {
  try {
    parseCron(expr)
    return undefined
  } catch (e) {
    return (e as Error).message
  }
}

const fmtCache = new Map<string, Intl.DateTimeFormat>()
function wallClock(ms: number, tz: string): { y: number; mo: number; d: number; h: number; mi: number } {
  let f = fmtCache.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
    fmtCache.set(tz, f)
  }
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]))
  return { y: Number(p.year), mo: Number(p.month), d: Number(p.day), h: Number(p.hour) % 24, mi: Number(p.minute) }
}

/** The UTC instant of a wall-clock time in `tz`, or undefined when that time does not exist (a DST gap). */
export function zonedInstant(y: number, mo: number, d: number, h: number, mi: number, tz: string): number | undefined {
  const want = Date.UTC(y, mo - 1, d, h, mi)
  let t = want
  for (let i = 0; i < 3; i++) {
    const w = wallClock(t, tz)
    const seen = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi)
    if (seen === want) return t
    t += want - seen
  }
  const w = wallClock(t, tz)
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi) === want ? t : undefined
}

export function validTimeZone(tz: string | undefined): string {
  if (!tz) return 'UTC'
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return tz
  } catch {
    return 'UTC'
  }
}

/**
 * The next `count` fire times of `expr` after `fromMs`, evaluated in `tz`,
 * looking at most `horizonDays` ahead. A wall time that a DST change skips
 * does not fire that day; one that repeats fires once (its first occurrence).
 */
export function nextCronRuns(expr: string, fromMs: number, count = 5, tz = 'UTC', horizonDays = 400): number[] {
  const spec = parseCron(expr)
  const zone = validTimeZone(tz)
  const out: number[] = []
  const start = wallClock(fromMs, zone)
  const hours = [...spec.hours].sort((a, b) => a - b)
  const minutes = [...spec.minutes].sort((a, b) => a - b)
  for (let day = 0; day <= horizonDays && out.length < count; day++) {
    const date = new Date(Date.UTC(start.y, start.mo - 1, start.d + day))
    const y = date.getUTCFullYear()
    const mo = date.getUTCMonth() + 1
    const d = date.getUTCDate()
    if (!spec.months.has(mo)) continue
    const domOk = spec.dom.has(d)
    const dowOk = spec.dow.has(date.getUTCDay())
    const dayOk = spec.domStar && spec.dowStar ? true : spec.domStar ? dowOk : spec.dowStar ? domOk : domOk || dowOk
    if (!dayOk) continue
    for (const h of hours) {
      for (const mi of minutes) {
        const t = zonedInstant(y, mo, d, h, mi, zone)
        if (t === undefined || t <= fromMs) continue
        if (out.length && t <= out[out.length - 1]) continue
        out.push(t)
        if (out.length >= count) return out
      }
    }
  }
  return out
}

/* ─────────────────────────── calendar ─────────────────────────── */

export interface CalendarEntry {
  namespace: string
  plan: string
  title: string
  environment?: GameDayEnvironment
  program?: string
  at: number
  end: number
  source: 'once' | 'cron'
  /** A blackout the run's window overlaps: the start would be refused. */
  blackout?: Blackout
}

/**
 * Every scheduled start of every plan inside [fromMs, toMs): `schedule.at`
 * and each `schedule.cron` in the plan's timezone. Entries carry the blackout
 * their window overlaps so the calendar can shade them.
 */
export function upcoming(plans: readonly GameDayXR[], settings: Pick<ChaosSettings, 'blackouts'>, fromMs: number, toMs: number, perCron = 50): CalendarEntry[] {
  const out: CalendarEntry[] = []
  for (const xr of plans) {
    const p = xr.spec?.parameters
    if (!p) continue
    const seconds = estimateSeconds(p)
    const base = {
      namespace: xr.metadata.namespace ?? '',
      plan: xr.metadata.name,
      title: p.displayName || xr.metadata.name,
      ...(p.environment ? { environment: p.environment } : {}),
      ...(p.program ? { program: p.program } : {}),
    }
    const push = (at: number, source: CalendarEntry['source']) => {
      if (at < fromMs || at >= toMs) return
      const end = at + seconds * 1000
      const b = blackoutOverlapping(settings, at, end)
      out.push({ ...base, at, end, source, ...(b ? { blackout: b } : {}) })
    }
    const at = p.schedule?.at ? Date.parse(p.schedule.at) : NaN
    if (Number.isFinite(at)) push(at, 'once')
    for (const c of p.schedule?.cron ?? []) {
      if (cronError(c)) continue
      const horizon = Math.max(1, Math.ceil((toMs - fromMs) / 86_400_000) + 1)
      for (const t of nextCronRuns(c, fromMs - 1, perCron, p.schedule?.timezone, horizon)) push(t, 'cron')
    }
  }
  return out.sort((a, b) => a.at - b.at || a.plan.localeCompare(b.plan))
}

/** Plans grouped by program (plans with none fall under ''), for the programs list. */
export function programs(plans: readonly GameDayXR[]): Array<{ program: string; plans: GameDayXR[] }> {
  const m = new Map<string, GameDayXR[]>()
  for (const xr of plans) {
    const k = xr.spec?.parameters?.program ?? ''
    m.set(k, [...(m.get(k) ?? []), xr])
  }
  return [...m.entries()].sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b))).map(([program, ps]) => ({ program, plans: ps }))
}

/* ─────────────────────────── coverage ─────────────────────────── */

export interface CoverageApp {
  name: string
  /** The project / application namespace the app's environments belong to. */
  namespace?: string
  team?: string
}

export interface TeamCoverage {
  team: string
  apps: number
  covered: number
  ratio: number
  uncovered: string[]
}

export const EVIDENCE_WINDOW_DAYS = 90

/** The apps a run exercised: every fault's `app` in its plan snapshot. */
export function appsOfRun(run: Pick<RunModel, 'snapshot'>): string[] {
  const s = new Set<string>()
  for (const st of run.snapshot?.stages ?? []) for (const f of st.faults ?? []) if (f.app) s.add(f.app)
  return [...s]
}

/** A run that counts as evidence: it PASSED, was not a rehearsal, and finished inside the window. */
function evidence(run: Pick<RunModel, 'phase' | 'dryRun' | 'finishedAt'>, fromMs: number, toMs: number): boolean {
  if (run.phase !== 'passed' || run.dryRun) return false
  const t = run.finishedAt ? Date.parse(run.finishedAt) : NaN
  return Number.isFinite(t) && t >= fromMs && t <= toMs
}

/**
 * Coverage = apps with a PASSED, non-rehearsal game day in the evidence
 * window / all apps — per team, and overall under team `''`. An app with no
 * team counts under "unassigned".
 */
export function coverage(apps: readonly CoverageApp[], runs: ReadonlyArray<Pick<RunModel, 'phase' | 'dryRun' | 'finishedAt' | 'snapshot'>>, nowMs: number, windowDays = EVIDENCE_WINDOW_DAYS): { overall: TeamCoverage; teams: TeamCoverage[] } {
  const from = nowMs - windowDays * 86_400_000
  const passed = new Set<string>()
  for (const r of runs) if (evidence(r, from, nowMs)) for (const a of appsOfRun(r)) passed.add(a)
  const byTeam = new Map<string, CoverageApp[]>()
  for (const a of apps) {
    const t = a.team || 'unassigned'
    byTeam.set(t, [...(byTeam.get(t) ?? []), a])
  }
  const row = (team: string, list: readonly CoverageApp[]): TeamCoverage => {
    const uncovered = list.filter((a) => !passed.has(a.name)).map((a) => a.name).sort()
    const covered = list.length - uncovered.length
    return { team, apps: list.length, covered, ratio: list.length ? covered / list.length : 0, uncovered }
  }
  return {
    overall: row('', apps),
    teams: [...byTeam.entries()].map(([t, l]) => row(t, l)).sort((a, b) => a.ratio - b.ratio || a.team.localeCompare(b.team)),
  }
}

export interface TrendPoint {
  /** The end of the week (ms). */
  at: number
  coverage: number
  runs: number
  passed: number
}

/** Weekly points over the last `weeks` weeks: coverage as of each week's end, and that week's runs. */
export function coverageTrend(apps: readonly CoverageApp[], runs: ReadonlyArray<Pick<RunModel, 'phase' | 'dryRun' | 'finishedAt' | 'snapshot'>>, nowMs: number, weeks = 12, windowDays = EVIDENCE_WINDOW_DAYS): TrendPoint[] {
  const out: TrendPoint[] = []
  const WEEK = 7 * 86_400_000
  for (let i = weeks - 1; i >= 0; i--) {
    const end = nowMs - i * WEEK
    const inWeek = runs.filter((r) => {
      const t = r.finishedAt ? Date.parse(r.finishedAt) : NaN
      return Number.isFinite(t) && t > end - WEEK && t <= end && !r.dryRun
    })
    out.push({
      at: end,
      coverage: coverage(apps, runs, end, windowDays).overall.ratio,
      runs: inWeek.length,
      passed: inWeek.filter((r) => r.phase === 'passed').length,
    })
  }
  return out
}

/* ─────────────────────────── templates ─────────────────────────── */

export interface TemplateContext {
  environment: GameDayEnvironment
  app: string
  owner?: string
  /** The Database (CNPG cluster) for the data-service template. */
  database?: string
  /** The BatchJob for the batch template. */
  batchJob?: string
  /** For "validate last incident": what happened, in a sentence. */
  incident?: string
}

export interface PlanTemplate {
  id: string
  title: string
  description: string
  /** Which inputs the template needs beyond app/environment. */
  needs: Array<'database' | 'batchJob' | 'incident'>
  /** The catalogue scenarios it uses; the template is unavailable when one is missing. */
  scenarios: (catalogue: readonly CatalogueEntry[]) => { ids: string[]; missing?: string }
  build: (ctx: TemplateContext, ids: string[]) => GameDayParameters
}

const has = (c: readonly CatalogueEntry[], id: string) => c.some((e) => e.id === id)
const pick = (c: readonly CatalogueEntry[], ids: string[], label: string) => {
  const missing = ids.filter((i) => !has(c, i))
  return missing.length ? { ids: [], missing: `${label} needs ${missing.join(', ')} in the scenario catalogue.` } : { ids }
}
/** The catalogue's database-failover scenario (a CNPG switchover), when it has one. */
export const databaseScenario = (c: readonly CatalogueEntry[]) => c.find((e) => e.family === 'database' || /cnpg|switchover|db-failover/.test(e.id))
/** The catalogue's batch scenario (design 0025), when it has one. */
export const batchScenario = (c: readonly CatalogueEntry[]) => c.find((e) => e.family === 'batch' || /^batch-/.test(e.id))

const owner = (ctx: TemplateContext) => (ctx.owner ? [{ role: 'owner' as const, user: ctx.owner }] : [])
const httpSlis = (app: string) => [
  { name: `${app}-availability`, app, kind: 'http-availability' as const, objective: '>= 99%' },
  { name: `${app}-latency`, app, kind: 'http-latency-p95' as const, objective: '<= 500ms' },
]
const floor = (app: string) => [{ sli: `${app}-availability`, below: 95, for: '1m' }]
const checkpointed = (stages: GameDayStage[]) => stages.map((s, i) => (i === 0 ? s : { ...s, checkpoint: { question: `Continue to "${s.name}"?`, timeout: '15m' } }))

export const PLAN_TEMPLATES: readonly PlanTemplate[] = [
  {
    id: 'pod-resilience-basics',
    title: 'Pod resilience basics',
    description: 'Lose one pod, kill a container, then lose most pods — with a checkpoint before each escalation.',
    needs: [],
    scenarios: (c) => pick(c, ['pod-delete-one', 'container-kill', 'pod-delete-majority'], 'Pod resilience basics'),
    build: (ctx) => ({
      type: 'exploratory',
      objective: `${ctx.app} keeps serving while its pods are lost and replaced.`,
      environment: ctx.environment,
      mode: 'attended',
      participants: owner(ctx),
      steadyState: { holdFor: '5m', slis: httpSlis(ctx.app) },
      abortWhen: floor(ctx.app),
      stages: checkpointed([
        { name: 'one-pod', faults: [{ scenario: 'pod-delete-one', app: ctx.app }] },
        { name: 'container', faults: [{ scenario: 'container-kill', app: ctx.app }] },
        { name: 'majority', faults: [{ scenario: 'pod-delete-majority', app: ctx.app, mode: 'percent', percent: 75 }] },
      ]),
    }),
  },
  {
    id: 'dependency-degradation',
    title: 'Dependency degradation',
    description: 'Slow, then lossy, then failing DNS for one app: does it degrade gracefully and does anyone get told?',
    needs: [],
    scenarios: (c) => pick(c, ['net-latency', 'net-loss', 'dns-error'], 'Dependency degradation'),
    build: (ctx) => ({
      type: 'tune-observability',
      objective: `${ctx.app} degrades gracefully when its dependencies slow down or vanish, and an alert fires.`,
      environment: ctx.environment,
      mode: 'attended',
      participants: owner(ctx),
      steadyState: { holdFor: '5m', slis: httpSlis(ctx.app) },
      abortWhen: floor(ctx.app),
      stages: checkpointed([
        { name: 'latency', faults: [{ scenario: 'net-latency', app: ctx.app }], expect: { alerts: [{ within: '5m' }] } },
        { name: 'loss', faults: [{ scenario: 'net-loss', app: ctx.app }] },
        { name: 'dns', faults: [{ scenario: 'dns-error', app: ctx.app }] },
      ]),
    }),
  },
  {
    id: 'validate-last-incident',
    title: 'Validate last incident',
    description: 'Re-create the failure of a past incident to prove the fix holds. Starts as a rehearsal.',
    needs: ['incident'],
    scenarios: (c) => pick(c, ['pod-delete-one'], 'Validate last incident'),
    build: (ctx) => ({
      type: 'validate-past-outage',
      objective: (ctx.incident ? `The fix for "${ctx.incident}" holds: ` : 'The fix for the last incident holds: ') + `${ctx.app} recovers without paging.`.slice(0, 400),
      environment: ctx.environment,
      mode: 'attended',
      dryRun: true,
      participants: owner(ctx),
      steadyState: { holdFor: '5m', slis: httpSlis(ctx.app) },
      abortWhen: floor(ctx.app),
      stages: [{ name: 'reproduce', faults: [{ scenario: 'pod-delete-one', app: ctx.app }] }],
    }),
  },
  {
    id: 'data-service-failover',
    title: 'Data service failover',
    description: 'Switch the app\'s Postgres primary over (CNPG) and check the app reconnects within its objective.',
    needs: ['database'],
    scenarios: (c) => {
      const s = databaseScenario(c)
      return s ? { ids: [s.id] } : { ids: [], missing: 'Data service failover needs a database-failover (CNPG switchover) scenario in the catalogue.' }
    },
    build: (ctx, ids) => ({
      type: 'exploratory',
      objective: `${ctx.app} survives a primary switchover of ${ctx.database ?? 'its database'}.`,
      environment: ctx.environment,
      mode: 'attended',
      participants: owner(ctx),
      steadyState: { holdFor: '5m', slis: httpSlis(ctx.app) },
      abortWhen: floor(ctx.app),
      stages: [{ name: 'switchover', faults: [{ scenario: ids[0], app: ctx.app, ...(ctx.database ? { database: ctx.database } : {}), expect: { recoveryWithin: '2m' } }] }],
    }),
  },
  {
    id: 'batch-restartability',
    title: 'Batch restartability',
    description: 'Kill a BatchJob run mid-flight and check it restarts from its last committed chunk (design 0025).',
    needs: ['batchJob'],
    scenarios: (c) => {
      const s = batchScenario(c)
      return s ? { ids: [s.id] } : { ids: [], missing: 'Batch restartability needs a batch scenario in the catalogue.' }
    },
    build: (ctx, ids) => ({
      type: 'exploratory',
      objective: `${ctx.batchJob ?? 'The batch job'} of ${ctx.app} restarts from its last committed chunk after its pod is lost.`,
      environment: ctx.environment,
      mode: 'attended',
      participants: owner(ctx),
      stages: [{ name: 'interrupt', faults: [{ scenario: ids[0], app: ctx.app, ...(ctx.batchJob ? { batchJob: ctx.batchJob } : {}) }] }],
    }),
  },
]

export interface TemplateAvailability {
  template: PlanTemplate
  available: boolean
  reason?: string
}

export function templatesFor(catalogue: readonly CatalogueEntry[]): TemplateAvailability[] {
  return PLAN_TEMPLATES.map((t) => {
    const s = t.scenarios(catalogue)
    return s.missing ? { template: t, available: false, reason: s.missing } : { template: t, available: true }
  })
}

/** A plan built from a template, carrying `fromTemplate` for provenance. Throws when the template is unavailable. */
export function planFromTemplate(id: string, ctx: TemplateContext, catalogue: readonly CatalogueEntry[]): GameDayParameters {
  const t = PLAN_TEMPLATES.find((x) => x.id === id)
  if (!t) throw new Error(`No template ${id}.`)
  const s = t.scenarios(catalogue)
  if (s.missing) throw new Error(s.missing)
  for (const n of t.needs) if (n !== 'incident' && !ctx[n]) throw new Error(`${t.title} needs a ${n === 'database' ? 'database' : 'batch job'}.`)
  return prune({ ...t.build(ctx, s.ids), fromTemplate: t.id })
}

/* ─────────────────────────── AI-drafted plans ─────────────────────────── */

export const ANNOTATION_DRAFTED_BY = 'adhar.io/drafted-by'
export const LABEL_DRAFT = 'adhar.io/gameday-draft'

const PARAM_KEYS = new Set<keyof GameDayParameters>([
  'displayName', 'type', 'objective', 'environment', 'mode', 'dryRun', 'program', 'fromTemplate', 'participants', 'comms', 'schedule',
  'steadyState', 'abortWhen', 'load', 'stages', 'recovery', 'runbooks', 'dashboards', 'actionItems',
])

export interface DraftReview {
  ok: boolean
  /** The plan as it would be saved: a DRAFT, never started by saving. */
  xr?: GameDayXR
  /** What the review changed, in sentences, so the reviewer sees every edit. */
  changes: string[]
  issues: ValidationIssue[]
  error?: string
}

function parseDraft(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const t = text.trim().replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/, '')
  if (t.startsWith('{')) {
    try {
      return { ok: true, value: JSON.parse(t) }
    } catch (e) {
      return { ok: false, error: `Not valid JSON: ${(e as Error).message}` }
    }
  }
  const y = tryParseYaml(t)
  return y.ok ? { ok: true, value: y.value } : { ok: false, error: y.error }
}

/**
 * Review a plan an assistant drafted (from an incident or a postmortem). The
 * draft is UNTRUSTED input. Whatever it says, the result:
 * - is attended (`mode: attended`) and has no `schedule` — nothing it sets
 *   can make it run on its own; a person saves it, reviews it and presses Run;
 * - is a GameDay in the chosen namespace with a valid name, its `status`
 *   dropped, its unknown parameters dropped;
 * - carries `adhar.io/drafted-by` so the plan list and the report say so;
 * - is validated exactly as the designer validates.
 */
export function reviewDraft(text: string, opts: { namespace: string; name?: string; draftedBy?: string; validation?: ValidationContext; taken?: readonly string[] }): DraftReview {
  const parsed = parseDraft(text)
  if (!parsed.ok) return { ok: false, changes: [], issues: [], error: parsed.error }
  const raw = parsed.value as Record<string, unknown> | null
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, changes: [], issues: [], error: 'The draft is not a GameDay or its parameters.' }
  const changes: string[] = []
  const isXr = raw.kind !== undefined || raw.spec !== undefined
  if (isXr && raw.kind !== GAMEDAY_KIND) return { ok: false, changes: [], issues: [], error: `The draft is a ${String(raw.kind)}, not a GameDay.` }
  const meta = (isXr ? raw.metadata : undefined) as Record<string, unknown> | undefined
  const params = (isXr ? (raw.spec as Record<string, unknown> | undefined)?.parameters : raw) as Record<string, unknown> | undefined
  if (!params || typeof params !== 'object' || Array.isArray(params)) return { ok: false, changes: [], issues: [], error: 'The draft has no spec.parameters.' }

  const p: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(params)) {
    if (PARAM_KEYS.has(k as keyof GameDayParameters)) p[k] = v
    else changes.push(`Dropped "${k}": not a GameDay parameter.`)
  }
  if (p.mode !== 'attended') {
    if (p.mode !== undefined) changes.push(`Mode set to attended (the draft said ${String(p.mode)}).`)
    p.mode = 'attended'
  }
  if (p.schedule !== undefined) {
    changes.push('Removed the schedule: a drafted plan is run by a person, not on a timer.')
    delete p.schedule
  }
  if (typeof p.environment === 'string' && !(ENVIRONMENTS as readonly string[]).includes(p.environment)) {
    changes.push(`Environment "${p.environment}" is not dev, test or prod; set to test.`)
    p.environment = 'test'
  }
  if (p.environment === undefined) {
    changes.push('No environment given; set to test.')
    p.environment = 'test'
  }
  if (!Array.isArray(p.stages)) p.stages = []

  const wanted = typeof opts.name === 'string' && opts.name ? opts.name : typeof meta?.name === 'string' ? meta.name : `drafted-${String(p.displayName ?? 'plan')}`
  let name = wanted.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'drafted-plan'
  if (opts.taken?.includes(name)) {
    let i = 2
    while (opts.taken.includes(`${name}-${i}`)) i++
    name = `${name}-${i}`
  }
  if (!NAME_RE.test(name)) name = 'drafted-plan'
  if (name !== wanted) changes.push(`Named "${name}".`)
  if (typeof meta?.namespace === 'string' && meta.namespace !== opts.namespace) changes.push(`Namespace set to ${opts.namespace} (the draft said ${meta.namespace}).`)
  if (isXr && (raw as { status?: unknown }).status !== undefined) changes.push('Dropped the draft\'s status.')

  const parameters = prune(p) as unknown as GameDayParameters
  const issues = validatePlan(parameters, opts.validation)
  const xr: GameDayXR = {
    apiVersion: GAMEDAY_API_VERSION,
    kind: GAMEDAY_KIND,
    metadata: {
      name,
      namespace: opts.namespace,
      labels: { [LABEL_DRAFT]: 'true' },
      annotations: { [ANNOTATION_DRAFTED_BY]: opts.draftedBy || 'adhar-ai' },
    },
    spec: { parameters },
  }
  return { ok: true, xr, changes, issues }
}

/** Has this plan been drafted by an assistant and not yet reviewed (saved without the draft label)? */
export const isDraft = (xr: Pick<GameDayXR, 'metadata'>) => xr.metadata.labels?.[LABEL_DRAFT] === 'true'
