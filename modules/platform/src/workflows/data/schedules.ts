import { kube } from '@adhar/api-clients/k8s'
import { stringify } from 'yaml'
import { argoCronError, describeArgoCron, describeScheduleDecl, knownTimeZone, nextDeclFires, nextFires, onceCron, type ScheduleDecl } from './cron.ts'
import { homeOf, type Home, type TemplateObject } from './catalog.ts'
import { CRON_WORKFLOWS, LABEL } from './gvr.ts'
import type { Workflow } from './nodes.ts'
import type { ScopeNamespace } from './scope.ts'
import type { DurableCatalogEntry } from './temporal-catalog.ts'
import { definitionOfSchedule, listTemporalSchedules, scheduleSpecHash, type TemporalSchedule } from './temporal.ts'

/**
 * Schedules (design 0026 §6.9 "Schedules", §7.1; 0029 §8.8): one table of
 * Argo CronWorkflows and the schedules DurableWorkflows declare.
 *
 * - A CronWorkflow row reads its `schedules` in words, the next fire times in
 *   ITS `timezone`, the concurrency policy, the last run and 14 days of
 *   outcomes, and whether it is suspended. Suspend/resume patches the live
 *   object in a dev namespace; in test and prod (GitOps-managed: a patch
 *   would drift and be reverted at the next sync) the toggle publishes the
 *   change through Git instead — the row says which (`suspendMode`).
 * - A Temporal row is READ-ONLY (0029 §8.8): it comes from the definition,
 *   and only the interpreter writes `<ns>.adhar`. "Trigger now" starts a
 *   `DurableRun` of the definition with the schedule's parameters.
 * - New and edited schedules are a CronWorkflow wrapping a
 *   `workflowTemplateRef` (`cronWorkflowManifest`), published like a
 *   template.
 */

export const ONCE_STOP_STRATEGY = 'cronworkflow.succeeded >= 1 || cronworkflow.failed >= 1'
export const OUTCOME_WINDOW_MS = 14 * 86_400_000
export const CONCURRENCY = ['Forbid', 'Allow', 'Replace'] as const
export type Concurrency = typeof CONCURRENCY[number]

/* ─────────────────────────── the form (the designer's schedule tab) ─────────────────────────── */

export interface ScheduleForm {
  name: string
  namespace: string
  template: string
  /** A ClusterWorkflowTemplate. */
  clusterScope?: boolean
  mode: 'repeat' | 'once'
  schedules: string[]
  /** `once`: the instant, ms. */
  onceAt?: number
  timezone: string
  concurrencyPolicy: Concurrency
  startingDeadlineSeconds: number
  successfulJobsHistoryLimit: number
  failedJobsHistoryLimit: number
  /** Stop the schedule after this many failures (stopStrategy); 0: never. */
  stopAfterFailures: number
  parameters: Record<string, string>
  suspend?: boolean
}

const DNS1123 = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/

export function defaultScheduleForm(template: string, namespace: string, clusterScope = false): ScheduleForm {
  return {
    name: `${template}-schedule`.slice(0, 52).replace(/-+$/, ''),
    namespace,
    template,
    ...(clusterScope ? { clusterScope: true } : {}),
    mode: 'repeat',
    schedules: ['0 2 * * *'],
    timezone: 'UTC',
    // Design 0026 §7.1: Forbid by default; no storm of missed runs after downtime.
    concurrencyPolicy: 'Forbid',
    startingDeadlineSeconds: 300,
    successfulJobsHistoryLimit: 3,
    failedJobsHistoryLimit: 3,
    stopAfterFailures: 0,
    parameters: {},
  }
}

/** Field → problem; empty when the form makes a CronWorkflow Argo v4 accepts. */
export function scheduleFormErrors(f: ScheduleForm): Record<string, string> {
  const e: Record<string, string> = {}
  // 52: Argo appends `-<10 digits>` to a cron's run names, inside 63.
  if (!DNS1123.test(f.name) || f.name.length > 52) e.name = 'A lowercase DNS name of at most 52 characters.'
  if (!DNS1123.test(f.namespace)) e.namespace = 'Choose a namespace.'
  if (!f.template) e.template = 'A schedule runs a saved template.'
  if (f.mode === 'repeat') {
    if (!f.schedules.length) e.schedules = 'Add at least one cron expression.'
    const bad = f.schedules.map((s) => argoCronError(s)).find(Boolean)
    if (bad) e.schedules = bad
  } else if (f.onceAt === undefined || !Number.isFinite(f.onceAt)) e.onceAt = 'Choose when it runs.'
  if (!knownTimeZone(f.timezone)) e.timezone = `“${f.timezone}” is not an IANA time zone.`
  if (!(CONCURRENCY as readonly string[]).includes(f.concurrencyPolicy)) e.concurrencyPolicy = 'Forbid, Allow or Replace.'
  for (const k of ['startingDeadlineSeconds', 'successfulJobsHistoryLimit', 'failedJobsHistoryLimit', 'stopAfterFailures'] as const) {
    if (!Number.isInteger(f[k]) || f[k] < 0) e[k] = 'A whole number, zero or more.'
  }
  return e
}

/** The CronWorkflow the form describes (design 0026 §7.1): v4 `schedules`, never `schedule`; a template reference, never an inline spec. */
export function cronWorkflowManifest(f: ScheduleForm): Record<string, unknown> {
  const params = Object.entries(f.parameters).filter(([, v]) => v !== '').map(([name, value]) => ({ name, value }))
  const once = f.mode === 'once' && f.onceAt !== undefined
  const stop = once ? ONCE_STOP_STRATEGY : f.stopAfterFailures > 0 ? `cronworkflow.failed >= ${f.stopAfterFailures}` : undefined
  return {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'CronWorkflow',
    metadata: { name: f.name, namespace: f.namespace },
    spec: {
      schedules: once ? [onceCron(f.onceAt!, f.timezone)] : [...f.schedules],
      ...(f.timezone && f.timezone !== 'UTC' ? { timezone: f.timezone } : {}),
      concurrencyPolicy: f.concurrencyPolicy,
      startingDeadlineSeconds: f.startingDeadlineSeconds,
      successfulJobsHistoryLimit: f.successfulJobsHistoryLimit,
      failedJobsHistoryLimit: f.failedJobsHistoryLimit,
      ...(stop ? { stopStrategy: { expression: stop } } : {}),
      ...(f.suspend ? { suspend: true } : {}),
      workflowSpec: {
        workflowTemplateRef: { name: f.template, ...(f.clusterScope ? { clusterScope: true } : {}) },
        ...(params.length ? { arguments: { parameters: params } } : {}),
      },
    },
  }
}

export const cronWorkflowYaml = (f: ScheduleForm) => stringify(cronWorkflowManifest(f), { lineWidth: 0 })

export type CronObj = TemplateObject & {
  spec?: NonNullable<TemplateObject['spec']> & {
    startingDeadlineSeconds?: number
    successfulJobsHistoryLimit?: number
    failedJobsHistoryLimit?: number
    stopStrategy?: { expression?: string }
  }
}

/** An existing CronWorkflow back into the form, or why it cannot be edited there (an inline spec, say). */
export function formFromCronWorkflow(o: CronObj): { ok: true; form: ScheduleForm } | { ok: false; detail: string } {
  const s = o.spec ?? {}
  const ref = s.workflowSpec?.workflowTemplateRef
  if (!ref?.name) return { ok: false, detail: `${o.metadata.name} does not run a saved template (spec.workflowSpec.workflowTemplateRef); edit it in the YAML.` }
  const stop = s.stopStrategy?.expression ?? ''
  const failures = /^cronworkflow\.failed >= (\d+)$/.exec(stop.trim())
  if (stop && !failures) return { ok: false, detail: `${o.metadata.name} has a stop strategy the form does not express (${stop}); edit it in the YAML.` }
  const base = defaultScheduleForm(ref.name, o.metadata.namespace ?? '', ref.clusterScope === true)
  return {
    ok: true,
    form: {
      ...base,
      name: o.metadata.name,
      schedules: s.schedules?.length ? [...s.schedules] : s.schedule ? [s.schedule] : [],
      timezone: s.timezone || 'UTC',
      concurrencyPolicy: (CONCURRENCY as readonly string[]).includes(s.concurrencyPolicy ?? '') ? s.concurrencyPolicy as Concurrency : 'Allow',
      startingDeadlineSeconds: s.startingDeadlineSeconds ?? 0,
      successfulJobsHistoryLimit: s.successfulJobsHistoryLimit ?? 3,
      failedJobsHistoryLimit: s.failedJobsHistoryLimit ?? 1,
      stopAfterFailures: failures ? Number(failures[1]) : 0,
      parameters: Object.fromEntries((s.workflowSpec?.arguments?.parameters ?? []).flatMap((p) => (p.name ? [[p.name, p.value ?? '']] : []))),
      ...(s.suspend ? { suspend: true } : {}),
    },
  }
}

/* ─────────────────────────── the table ─────────────────────────── */

export type Outcome = 'ok' | 'fail'

export interface ScheduleRow {
  key: string
  engine: 'argo' | 'temporal'
  namespace: string
  name: string
  /** Each schedule in words. */
  words: string[]
  timezone: string
  /** The next three fire times (ms); empty for `@every` or when suspended. */
  next: number[]
  concurrency?: string
  suspended: boolean
  /** The schedule stopped itself (stopStrategy met), or the controller refuses it. */
  problem?: string
  lastRun?: { name?: string; phase?: string; at?: string }
  /** Finished runs of the last 14 days, oldest first. */
  outcomes: Outcome[]
  owner?: string
  home: Home | 'Definition'
  template?: string
  stopStrategy?: string
  /** How a suspend/resume lands: a patch (dev), or a commit through Git (test/prod). Temporal rows: never. */
  suspendMode: 'patch' | 'commit' | 'none'
  /** Argo: the object (Run now, YAML, edit). */
  object?: CronObj
  /** Temporal: the declaration and the definition it belongs to (Trigger now). */
  decl?: ScheduleDecl
  definition?: DurableCatalogEntry
  /** Temporal: what the SERVER holds for this id, when its namespace's schedules could be read. */
  server?: ServerScheduleState
  /** Temporal: declaration and server disagree (only judged where the server's list was read). */
  drift?: ScheduleDrift
}

/** The Temporal server's own view of one schedule (ListSchedules, as the user). */
export interface ServerScheduleState {
  paused: boolean
  /** Temporal's next action time (ms). */
  next?: number
  /** The most recent action: when it fired and the run it started. */
  last?: { at?: string; workflowId?: string; runId?: string }
  /** The definition's spec hash the interpreter rendered it from (the schedule's note). */
  specHash?: string
}

/**
 * - `missing`: declared, but the server has no such schedule — the interpreter
 *   has not created it (not running, or it refused the declaration), so it
 *   does not fire;
 * - `undeclared`: on the server, but no definition declares it — the
 *   interpreter deletes it on its next pass; until then it still fires;
 * - `stale`: on the server, rendered from an older spec hash than the
 *   definition's — it fires with the old timing until the interpreter updates it.
 */
export type ScheduleDrift = 'missing' | 'undeclared' | 'stale'

export const DRIFT_TEXT: Record<ScheduleDrift, { badge: string; detail: string }> = {
  missing: { badge: 'not on the server', detail: 'Declared, but Temporal has no such schedule, so it does not fire. The namespace’s interpreter creates it; check that the interpreter is running and that it accepted the definition.' },
  undeclared: { badge: 'not declared', detail: 'Temporal holds this schedule but no definition declares it. It still fires until the namespace’s interpreter deletes it on its next pass.' },
  stale: { badge: 'older version', detail: 'Temporal holds this schedule as rendered from an older version of the definition (a different spec hash); it fires with the old settings until the interpreter updates it.' },
}

const msOf = (s?: string) => (s ? Date.parse(s) : NaN)

/** How a suspend toggle lands in a namespace: a patch in dev, a Git commit where Argo CD owns the object. */
export function suspendMode(ns: ScopeNamespace | undefined, home: Home): 'patch' | 'commit' {
  const tier = ns?.tier ?? ns?.environment
  if (tier === 'test' || tier === 'prod') return 'commit'
  // An object Git owns anywhere reverts on the next sync, whatever the tier.
  if (home === 'App' || home === 'Project' || home === 'Platform') return tier === 'dev' ? 'patch' : 'commit'
  return 'patch'
}

/** The 14 days of outcomes and the last run of one cron, from runs labelled with it. */
export function cronHistory(namespace: string, name: string, runs: readonly Workflow[], now: number): { outcomes: Outcome[]; lastRun?: { name: string; phase?: string; at?: string } } {
  const mine = runs
    .filter((w) => w.metadata.namespace === namespace && w.metadata.labels?.[LABEL.cron] === name)
    .map((w) => ({ w, at: msOf(w.status?.finishedAt) || msOf(w.status?.startedAt) || msOf(w.metadata.creationTimestamp) || 0 }))
    .sort((a, b) => a.at - b.at)
  const last = mine.at(-1)
  const outcomes = mine
    .filter(({ w, at }) => now - at <= OUTCOME_WINDOW_MS && w.metadata.labels?.[LABEL.completed] === 'true')
    .map(({ w }): Outcome => (w.metadata.labels?.[LABEL.phase] ?? w.status?.phase) === 'Succeeded' ? 'ok' : 'fail')
  return { outcomes, ...(last ? { lastRun: { name: last.w.metadata.name, phase: last.w.metadata.labels?.[LABEL.phase] ?? last.w.status?.phase, ...(last.w.metadata.creationTimestamp ? { at: last.w.metadata.creationTimestamp } : {}) } } : {}) }
}

export function cronRow(o: CronObj, runs: readonly Workflow[], namespaces: readonly ScopeNamespace[], now: number): ScheduleRow {
  const s = o.spec ?? {}
  const ns = o.metadata.namespace ?? ''
  const exprs = s.schedules?.length ? s.schedules : s.schedule ? [s.schedule] : []
  const tz = s.timezone || 'UTC'
  const home = homeOf(o, 'CronWorkflow')
  const h = cronHistory(ns, o.metadata.name, runs, now)
  const failing = (o.status?.conditions ?? []).find((c) => (c.type === 'SpecError' || c.type === 'SubmissionError') && c.status === 'True')
  const stopped = o.status?.phase === 'Stopped'
  const labels = o.metadata.labels ?? {}
  const project = namespaces.find((n) => n.namespace === ns)?.project
  return {
    key: `argo/${ns}/${o.metadata.name}`,
    engine: 'argo',
    namespace: ns,
    name: o.metadata.name,
    words: exprs.map(describeArgoCron),
    timezone: tz,
    next: s.suspend || stopped ? [] : nextFires(exprs, now, 3, tz),
    concurrency: s.concurrencyPolicy || 'Allow',
    suspended: s.suspend === true,
    ...(stopped ? { problem: `Stopped by its stop strategy (${s.stopStrategy?.expression ?? 'stopStrategy'})` } : failing ? { problem: failing.message || failing.type } : {}),
    ...(h.lastRun ? { lastRun: h.lastRun } : o.status?.lastScheduledTime ? { lastRun: { at: o.status.lastScheduledTime } } : {}),
    outcomes: h.outcomes,
    ...(labels['adhar.io/team'] || labels['adhar.io/project'] || project ? { owner: labels['adhar.io/team'] ?? labels['adhar.io/project'] ?? project } : {}),
    home,
    ...(s.workflowSpec?.workflowTemplateRef?.name ? { template: s.workflowSpec.workflowTemplateRef.name } : {}),
    ...(s.stopStrategy?.expression ? { stopStrategy: s.stopStrategy.expression } : {}),
    suspendMode: suspendMode(namespaces.find((n) => n.namespace === ns), home),
    object: o,
  }
}

/** The read-only rows a DurableWorkflow's declared schedules make (0029 §8.8). */
export function temporalRows(entries: readonly DurableCatalogEntry[], now: number): ScheduleRow[] {
  return entries.flatMap((e) =>
    e.kind !== 'canvas' ? [] : (e.scheduleDecls ?? []).map((d): ScheduleRow => ({
      key: `temporal/${e.namespace}/${e.name}/${d.name}`,
      engine: 'temporal',
      namespace: e.namespace,
      // The interpreter keeps it as adhar-<definition>-<schedule> (platform/workflows/durable/schedules.go ScheduleID).
      name: `adhar-${e.name}-${d.name}`,
      words: describeScheduleDecl(d),
      timezone: d.timezone || 'UTC',
      next: d.paused ? [] : nextDeclFires(d, now, 3),
      concurrency: d.overlap || 'Skip',
      suspended: d.paused === true,
      outcomes: [],
      home: 'Definition',
      template: e.name,
      suspendMode: 'none',
      decl: d,
      definition: e,
    }))
  )
}

/** One namespace's schedules as the server answered for it. Namespaces that could not be read are left out: nothing is judged there. */
export interface ServerSchedules {
  namespace: string
  schedules: readonly TemporalSchedule[]
  /** Not every page was read: an absent id proves nothing there. */
  truncated?: boolean
}

const ms = (s?: string) => {
  const n = s ? Date.parse(s) : NaN
  return Number.isFinite(n) ? n : undefined
}

export function serverStateOf(s: TemporalSchedule): ServerScheduleState {
  const last = s.recentActions.at(-1)
  const next = s.futureActionTimes.map(ms).find((n) => n !== undefined)
  const hash = scheduleSpecHash(s)
  return {
    paused: s.paused,
    ...(next !== undefined ? { next } : {}),
    ...(last ? { last: { ...(last.actualTime ?? last.scheduleTime ? { at: last.actualTime ?? last.scheduleTime } : {}), ...(last.workflowId ? { workflowId: last.workflowId } : {}), ...(last.runId ? { runId: last.runId } : {}) } } : {}),
    ...(hash ? { specHash: hash } : {}),
  }
}

/**
 * The declared Temporal rows beside what the server holds (0029 §8.8, T5-C1):
 * a declared row gains the server's last and next action (its "Last run" is
 * the server's most recent action); a row whose namespace was read but whose
 * id the server lacks is `missing`; a server schedule nothing declares
 * becomes a row of its own, `undeclared`. Argo rows pass through.
 */
export function withServerSchedules(rows: readonly ScheduleRow[], server: readonly ServerSchedules[]): ScheduleRow[] {
  const read = new Map(server.map((s) => [s.namespace, new Map(s.schedules.map((x) => [x.scheduleId, x]))]))
  const partial = new Set(server.filter((s) => s.truncated).map((s) => s.namespace))
  const seen = new Set<string>()
  const out = rows.map((r): ScheduleRow => {
    const ns = r.engine === 'temporal' && !r.server ? read.get(r.namespace) : undefined
    if (!ns) return r
    const hit = ns.get(r.name)
    if (!hit) return partial.has(r.namespace) ? r : { ...r, drift: 'missing' }
    seen.add(`${r.namespace}/${r.name}`)
    const state = serverStateOf(hit)
    const declared = r.definition?.specHash
    return {
      ...r,
      server: state,
      ...(state.last ? { lastRun: { ...(state.last.workflowId ? { name: state.last.workflowId } : {}), ...(state.last.at ? { at: state.last.at } : {}) } } : {}),
      ...(declared && state.specHash && declared !== state.specHash ? { drift: 'stale' as const } : {}),
    }
  })
  for (const { namespace, schedules } of server) {
    for (const s of schedules) {
      if (seen.has(`${namespace}/${s.scheduleId}`)) continue
      const state = serverStateOf(s)
      const def = definitionOfSchedule(s.scheduleId)
      out.push({
        key: `temporal-server/${namespace}/${s.scheduleId}`,
        engine: 'temporal',
        namespace,
        name: s.scheduleId,
        words: [],
        timezone: 'UTC',
        next: state.next !== undefined && !state.paused ? [state.next] : [],
        suspended: state.paused,
        ...(state.last ? { lastRun: { ...(state.last.workflowId ? { name: state.last.workflowId } : {}), ...(state.last.at ? { at: state.last.at } : {}) } } : {}),
        outcomes: [],
        home: 'Definition',
        ...(def ? { template: def } : {}),
        suspendMode: 'none',
        server: state,
        drift: 'undeclared',
      })
    }
  }
  return out.sort((a, b) => a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name))
}

/**
 * Every namespace's server-side schedules, each read as the user; a namespace
 * that fails (forbidden, Temporal unreachable) is reported, not judged.
 */
export async function loadServerSchedules(namespaces: readonly string[]): Promise<{ read: ServerSchedules[]; failed: string[]; truncated: string[] }> {
  const got = await Promise.allSettled(namespaces.map((namespace) => listTemporalSchedules(namespace)))
  const read: ServerSchedules[] = []
  const failed: string[] = []
  const truncated: string[] = []
  got.forEach((g, i) => {
    if (g.status === 'rejected') return void failed.push(namespaces[i])
    read.push({ namespace: namespaces[i], schedules: g.value, ...(g.value.truncated ? { truncated: true } : {}) })
    if (g.value.truncated) truncated.push(namespaces[i])
  })
  return { read, failed, truncated }
}

export function scheduleRows(crons: readonly CronObj[], runs: readonly Workflow[], durable: readonly DurableCatalogEntry[], namespaces: readonly ScopeNamespace[], now: number): ScheduleRow[] {
  return [...crons.map((c) => cronRow(c, runs, namespaces, now)), ...temporalRows(durable, now)]
    .sort((a, b) => a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name))
}

/* ─────────────────────────── actions ─────────────────────────── */

/** Suspend or resume a dev schedule: a merge patch of `spec.suspend`, through the gateway, as the user. */
export function setCronSuspended(namespace: string, name: string, suspend: boolean, cluster?: string): Promise<unknown> {
  return kube.patch(CRON_WORKFLOWS, namespace, name, { spec: { suspend: suspend ? true : null } }, 'merge', { cluster })
}

/** The CronWorkflow as it goes to Git with `spec.suspend` changed (the publish BFF strips cluster metadata). */
export function suspendedYaml(o: CronObj, suspend: boolean): string {
  const copy = structuredClone(o) as CronObj & { status?: unknown }
  delete copy.status
  copy.spec = { ...(copy.spec ?? {}) }
  if (suspend) copy.spec.suspend = true
  else delete copy.spec.suspend
  return stringify(copy, { lineWidth: 0 })
}

/** "Trigger now" for a Temporal row: the definition, pinned to its spec hash, with the schedule's parameters. */
export function triggerNowStart(row: ScheduleRow): { kind: 'canvas'; definition: string; specHash: string; parameters?: Record<string, string> } | undefined {
  const e = row.definition
  if (row.engine !== 'temporal' || !e?.specHash) return undefined
  return { kind: 'canvas', definition: e.name, specHash: e.specHash, ...(row.decl?.parameters ? { parameters: { ...row.decl.parameters } } : {}) }
}
