/**
 * Platform automation rules — the pure half.
 *
 * "When <a platform event> happens, do <actions>": a deploy (an Argo CD sync of
 * a workload application), a Kargo promotion, a failed build (a Tekton
 * PipelineRun), a scorecard grade drop, an Alertmanager alert or an Argo
 * Rollout degrading; then start an Argo Workflows template, open a Plane work
 * item, notify, or roll back (abort the rollout, or re-promote the stage's
 * previous freight).
 *
 * Everything here is data and decisions: the event shape every source is
 * normalised into, rule validation, matching, parameter templating, and the
 * mappers that turn a platform-event signal / an alert / a scorecard history
 * into an event. No I/O — `engine.ts` runs rules, `executor.ts` acts.
 *
 * IDENTITY OF AN OCCURRENCE. Every event carries the id its source already
 * uses to de-duplicate (`argocd-sync:<ns>/<app>:<startedAt>:<state>`, a
 * Promotion's name + phase, an alert's fingerprint + start, a scorecard run's
 * timestamp). A rule fires at most once per (rule, event id): the run record's
 * document id is derived from that pair and is claimed with an
 * insert-if-absent, so a console restart that re-sees an event, a relist, or a
 * second replica never fires a rule twice for one occurrence (`engine.ts`).
 */

export const RULE_KIND = 'console.automation-rule'
export const RUN_KIND = 'console.automation-run'
export const EVENT_KIND = 'console.automation-event'

/** Annotation stamped on what an action creates, so its own echo never re-fires the rule. */
export const CAUSED_BY_ANNOTATION = 'adhar.io/automation-rule'

export type TriggerType = 'deploy' | 'promotion' | 'build-failed' | 'scorecard-drop' | 'alert' | 'rollout'
export const TRIGGER_TYPES: readonly TriggerType[] = ['deploy', 'promotion', 'build-failed', 'scorecard-drop', 'alert', 'rollout']

/** The outcomes each trigger can report; a rule may narrow to some of them. */
export const OUTCOMES: Readonly<Record<TriggerType, readonly string[]>> = {
  deploy: ['succeeded', 'failed'],
  promotion: ['succeeded', 'failed', 'aborted'],
  'build-failed': ['failed'],
  'scorecard-drop': ['dropped'],
  alert: ['firing'],
  rollout: ['degraded', 'aborted', 'paused'],
}

export type Grade = 'A' | 'B' | 'C' | 'D' | 'F'
export const GRADES: readonly Grade[] = ['A', 'B', 'C', 'D', 'F']
const gradeRank = (g: Grade) => GRADES.indexOf(g)
export const isGrade = (v: unknown): v is Grade => typeof v === 'string' && (GRADES as readonly string[]).includes(v)

/** One occurrence on the platform, whatever its source. */
export interface AutomationEvent {
  /** The source's own occurrence id — the idempotency key. */
  id: string
  type: TriggerType
  outcome: string
  at: string
  title: string
  description?: string
  /** Console deep link to the thing that happened. */
  href?: string
  /** The namespace it is about (an Argo CD app's DESTINATION, a Promotion's project). */
  namespace?: string
  /** Organisation slug — from the namespace's labels, never a tenant's own object. */
  organisation?: string
  team?: string
  application?: string
  environment?: string
  revision?: string
  /** The rule whose action caused this, when the object says so (loop guard). */
  causedByRule?: string
  subject?: {
    argoApp?: string
    rollout?: { namespace: string; name: string }
    stage?: { project: string; name: string }
    promotion?: { project: string; name: string }
    pipelineRun?: { namespace: string; name: string; pipeline?: string }
    alert?: { name: string; severity?: string; fingerprint?: string }
    scorecard?: { from: Grade; to: Grade; score?: number }
  }
}

/* ─────────────────────────── rules ─────────────────────────── */

export type RuleScope = { kind: 'organisation' } | { kind: 'team'; team: string }

export interface RuleTrigger {
  type: TriggerType
  /** Empty = every outcome of the type. */
  outcomes?: string[]
  /** Exact names or `*` globs; empty = any. */
  applications?: string[]
  environments?: string[]
  /** Alerts only. */
  alertNames?: string[]
  severities?: string[]
  /** Scorecard drops only: fire only when the new grade is worse than this one. */
  belowGrade?: Grade
}

export type IssuePriority = 'urgent' | 'high' | 'medium' | 'low' | 'none'
export type NotifyAudience = 'owner' | 'team' | 'organisation'
export type RollbackMode = 'abort-rollout' | 'repromote-previous'

export type RuleAction =
  | { kind: 'start-workflow'; namespace: string; template: string; clusterTemplate?: boolean; parameters?: Record<string, string> }
  | { kind: 'open-issue'; project: string; title?: string; priority?: IssuePriority }
  | { kind: 'notify'; audience: NotifyAudience; title?: string; severity?: 'low' | 'medium' | 'high' | 'critical' }
  /** `target`: `<namespace>/<rollout>` or `<project>/<stage>`; empty = the event's own. */
  | { kind: 'rollback'; mode: RollbackMode; target?: string }

export type ActionKind = RuleAction['kind']

/** Who a rule acts as when it fires with nobody present: the person who last saved it. */
export interface RuleOwner {
  id: string
  name: string
  username?: string
  email?: string
}

export interface PlatformRule {
  name: string
  description?: string
  enabled: boolean
  scope: RuleScope
  trigger: RuleTrigger
  actions: RuleAction[]
  /** Firings allowed per rolling hour; the rest are recorded as throttled. */
  maxPerHour: number
  owner: RuleOwner
  /** Organisation slug the rule belongs to (the tenant's). */
  organisation: string
  version: number
  savedAt: string
  [k: string]: unknown
}

/** What a client may send: everything the server does not decide itself. */
export type RuleInput = Pick<PlatformRule, 'name' | 'description' | 'enabled' | 'scope' | 'trigger' | 'actions' | 'maxPerHour'>

export const MAX_ACTIONS = 10
export const DEFAULT_MAX_PER_HOUR = 12
export const MAX_PER_HOUR_CEILING = 120

/* ─────────────────────────── runs ─────────────────────────── */

export type RunStatus = 'running' | 'succeeded' | 'partial' | 'failed' | 'refused' | 'skipped'
export type ActionStatus = 'succeeded' | 'failed' | 'refused' | 'skipped' | 'would-run' | 'would-refuse'

export interface ActionResult {
  index: number
  kind: ActionKind
  /** What it did (or would do), in words. */
  summary: string
  status: ActionStatus
  /** Why it failed / was refused, or what it produced. */
  detail?: string
  /** The thing it made or touched. */
  ref?: { label: string; href?: string }
  /** The request it sends (dry runs show it; never contains a credential). */
  request?: { method: string; path: string; body?: unknown }
  /** Each authorization question asked, and the answer. */
  checks?: Array<{ check: string; allowed: boolean }>
}

export interface RunRecord {
  ruleId: string
  ruleName: string
  ruleVersion: number
  trigger: 'event' | 'manual'
  event: Pick<AutomationEvent, 'id' | 'type' | 'outcome' | 'at' | 'title' | 'href' | 'application' | 'environment' | 'namespace'>
  actor: { id: string; name: string; as: 'owner' | 'caller' }
  status: RunStatus
  reason?: string
  actions: ActionResult[]
  startedAt: string
  finishedAt?: string
  [k: string]: unknown
}

/** The run's overall status from its actions. */
export function runStatusOf(results: ActionResult[]): RunStatus {
  if (!results.length) return 'skipped'
  const ok = results.filter((r) => r.status === 'succeeded').length
  const bad = results.filter((r) => r.status === 'failed' || r.status === 'refused').length
  if (bad === 0) return 'succeeded'
  if (ok > 0) return 'partial'
  return results.every((r) => r.status === 'refused') ? 'refused' : 'failed'
}

/** `sha256(rule:event)` truncated — the run's document id, and so the idempotency claim. */
export async function runIdOf(ruleId: string, eventId: string): Promise<string> {
  return `run-${await sha(`${ruleId}\u0000${eventId}`)}`
}

export async function eventDocIdOf(eventId: string): Promise<string> {
  return `ev-${await sha(eventId)}`
}

async function sha(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 40)
}

/* ─────────────────────────── validation ─────────────────────────── */

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
const DNS_SUBDOMAIN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/
const PARAM_NAME = /^[A-Za-z0-9_][-A-Za-z0-9_.]*$/
const PLANE_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/
const SLUG = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
const MATCH_VALUE = /^[A-Za-z0-9*][-A-Za-z0-9_.*:/]{0,126}$/
const PRIORITIES: readonly IssuePriority[] = ['urgent', 'high', 'medium', 'low', 'none']
const AUDIENCES: readonly NotifyAudience[] = ['owner', 'team', 'organisation']
const SEVERITIES = ['low', 'medium', 'high', 'critical'] as const
const MODES: readonly RollbackMode[] = ['abort-rollout', 'repromote-previous']

/** The placeholders `{{…}}` a template may use. */
export const TEMPLATE_VARS = [
  'type',
  'outcome',
  'title',
  'description',
  'application',
  'environment',
  'namespace',
  'organisation',
  'team',
  'revision',
  'href',
  'stage',
  'alert',
  'severity',
  'grade',
  'previousGrade',
  'score',
] as const
export type TemplateVar = (typeof TEMPLATE_VARS)[number]
const PLACEHOLDER = /\{\{\s*([A-Za-z]+)\s*\}\}/g

/** Placeholders a template names that do not exist. */
export function unknownPlaceholders(template: string): string[] {
  const out: string[] = []
  for (const m of template.matchAll(PLACEHOLDER)) if (!(TEMPLATE_VARS as readonly string[]).includes(m[1])) out.push(m[1])
  return out
}

export function templateValues(ev: AutomationEvent): Record<TemplateVar, string> {
  const sc = ev.subject?.scorecard
  return {
    type: ev.type,
    outcome: ev.outcome,
    title: ev.title,
    description: ev.description ?? '',
    application: ev.application ?? '',
    environment: ev.environment ?? '',
    namespace: ev.namespace ?? '',
    organisation: ev.organisation ?? '',
    team: ev.team ?? '',
    revision: ev.revision ?? '',
    href: ev.href ?? '',
    stage: ev.subject?.stage?.name ?? '',
    alert: ev.subject?.alert?.name ?? '',
    severity: ev.subject?.alert?.severity ?? '',
    grade: sc?.to ?? '',
    previousGrade: sc?.from ?? '',
    score: sc?.score !== undefined ? String(sc.score) : '',
  }
}

/** Fill `{{var}}` from the event. Plain substitution — nothing is evaluated. */
export function renderTemplate(template: string, ev: AutomationEvent, max = 1024): string {
  const v = templateValues(ev)
  return template.replace(PLACEHOLDER, (_m, k: string) => (Object.hasOwn(v, k) ? v[k as TemplateVar] : '')).slice(0, max)
}

type Obj = Record<string, unknown>
const obj = (b: unknown): Obj | null => (b && typeof b === 'object' && !Array.isArray(b) ? b as Obj : null)
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : undefined)

function stringList(v: unknown, field: string, max = 20): { ok: true; value?: string[] } | { ok: false; detail: string } {
  if (v === undefined || v === null) return { ok: true }
  if (!Array.isArray(v)) return { ok: false, detail: `${field} must be a list.` }
  const items = v.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean)
  if (items.length !== v.length) return { ok: false, detail: `${field} must be a list of names.` }
  if (items.length > max) return { ok: false, detail: `${field}: at most ${max}.` }
  for (const x of items) if (!MATCH_VALUE.test(x)) return { ok: false, detail: `${field}: ${JSON.stringify(x)} is not a name or a * pattern.` }
  return { ok: true, value: items.length ? [...new Set(items)] : undefined }
}

function parseTrigger(v: unknown): { ok: true; value: RuleTrigger } | { ok: false; detail: string } {
  const t = obj(v)
  if (!t) return { ok: false, detail: 'trigger must be an object.' }
  const type = t.type as TriggerType
  if (!TRIGGER_TYPES.includes(type)) return { ok: false, detail: `trigger.type must be one of ${TRIGGER_TYPES.join(', ')}.` }
  const out: RuleTrigger = { type }
  const outcomes = stringList(t.outcomes, 'trigger.outcomes', 10)
  if (!outcomes.ok) return outcomes
  if (outcomes.value) {
    const bad = outcomes.value.find((o) => !OUTCOMES[type].includes(o))
    if (bad) return { ok: false, detail: `A ${type} trigger reports ${OUTCOMES[type].join(', ')} — not ${JSON.stringify(bad)}.` }
    out.outcomes = outcomes.value
  }
  for (const k of ['applications', 'environments'] as const) {
    const l = stringList(t[k], `trigger.${k}`)
    if (!l.ok) return l
    if (l.value) out[k] = l.value
  }
  if (type === 'alert') {
    for (const k of ['alertNames', 'severities'] as const) {
      const l = stringList(t[k], `trigger.${k}`)
      if (!l.ok) return l
      if (l.value) out[k] = l.value
    }
  } else if (t.alertNames !== undefined || t.severities !== undefined) {
    return { ok: false, detail: 'alertNames and severities select alerts; this is not an alert trigger.' }
  }
  if (t.belowGrade !== undefined && t.belowGrade !== null && t.belowGrade !== '') {
    if (type !== 'scorecard-drop') return { ok: false, detail: 'belowGrade applies to scorecard drops only.' }
    if (!isGrade(t.belowGrade) || t.belowGrade === 'F') return { ok: false, detail: 'belowGrade must be A, B, C or D.' }
    out.belowGrade = t.belowGrade
  }
  return { ok: true, value: out }
}

function templateField(v: unknown, field: string, max: number): { ok: true; value?: string } | { ok: false; detail: string } {
  if (v === undefined || v === null || v === '') return { ok: true }
  if (typeof v !== 'string') return { ok: false, detail: `${field} must be a string.` }
  if (v.length > max) return { ok: false, detail: `${field} is over ${max} characters.` }
  const bad = unknownPlaceholders(v)
  if (bad.length) return { ok: false, detail: `${field}: {{${bad[0]}}} is not a known value (use ${TEMPLATE_VARS.map((x) => `{{${x}}}`).join(', ')}).` }
  return { ok: true, value: v }
}

function parseAction(v: unknown, i: number, scope: RuleScope): { ok: true; value: RuleAction } | { ok: false; detail: string } {
  const a = obj(v)
  const at = `actions[${i}]`
  if (!a) return { ok: false, detail: `${at} must be an object.` }
  switch (a.kind) {
    case 'start-workflow': {
      const namespace = str(a.namespace) ?? ''
      const template = str(a.template) ?? ''
      if (!DNS_LABEL.test(namespace)) return { ok: false, detail: `${at}: the namespace to run in is required (a DNS label).` }
      if (!template || template.length > 253 || !DNS_SUBDOMAIN.test(template)) return { ok: false, detail: `${at}: a template name is required.` }
      if (a.clusterTemplate !== undefined && typeof a.clusterTemplate !== 'boolean') {
        return { ok: false, detail: `${at}: clusterTemplate must be true or false.` }
      }
      const params: Record<string, string> = {}
      const p = a.parameters === undefined ? {} : obj(a.parameters)
      if (!p) return { ok: false, detail: `${at}: parameters must be an object of name → value.` }
      const entries = Object.entries(p)
      if (entries.length > 50) return { ok: false, detail: `${at}: at most 50 parameters.` }
      for (const [k, raw] of entries) {
        if (!PARAM_NAME.test(k)) return { ok: false, detail: `${at}: ${JSON.stringify(k)} is not a parameter name.` }
        const t = templateField(raw, `${at}.parameters.${k}`, 1024)
        if (!t.ok) return t
        params[k] = t.value ?? ''
      }
      return {
        ok: true,
        value: {
          kind: 'start-workflow',
          namespace,
          template,
          ...(a.clusterTemplate === true ? { clusterTemplate: true } : {}),
          ...(entries.length ? { parameters: params } : {}),
        },
      }
    }
    case 'open-issue': {
      const project = str(a.project) ?? ''
      if (!PLANE_ID.test(project)) return { ok: false, detail: `${at}: choose the Plane project to open the work item in.` }
      const title = templateField(a.title, `${at}.title`, 200)
      if (!title.ok) return title
      if (a.priority !== undefined && !PRIORITIES.includes(a.priority as IssuePriority)) {
        return { ok: false, detail: `${at}: priority must be one of ${PRIORITIES.join(', ')}.` }
      }
      return {
        ok: true,
        value: {
          kind: 'open-issue',
          project,
          ...(title.value ? { title: title.value } : {}),
          ...(a.priority ? { priority: a.priority as IssuePriority } : {}),
        },
      }
    }
    case 'notify': {
      const audience = (a.audience ?? 'owner') as NotifyAudience
      if (!AUDIENCES.includes(audience)) return { ok: false, detail: `${at}: audience must be one of ${AUDIENCES.join(', ')}.` }
      if (audience === 'team' && scope.kind !== 'team') return { ok: false, detail: `${at}: only a team-scoped rule can notify its team.` }
      const title = templateField(a.title, `${at}.title`, 200)
      if (!title.ok) return title
      if (a.severity !== undefined && !(SEVERITIES as readonly unknown[]).includes(a.severity)) {
        return { ok: false, detail: `${at}: severity must be one of ${SEVERITIES.join(', ')}.` }
      }
      return {
        ok: true,
        value: {
          kind: 'notify',
          audience,
          ...(title.value ? { title: title.value } : {}),
          ...(a.severity ? { severity: a.severity as (typeof SEVERITIES)[number] } : {}),
        },
      }
    }
    case 'rollback': {
      const mode = a.mode as RollbackMode
      if (!MODES.includes(mode)) return { ok: false, detail: `${at}: mode must be abort-rollout or repromote-previous.` }
      const target = str(a.target)
      if (target) {
        const [ns, name, ...rest] = target.split('/')
        if (rest.length || !DNS_LABEL.test(ns ?? '') || !DNS_SUBDOMAIN.test(name ?? '')) {
          return { ok: false, detail: `${at}: target must be ${mode === 'abort-rollout' ? '<namespace>/<rollout>' : '<project>/<stage>'}.` }
        }
      }
      return { ok: true, value: { kind: 'rollback', mode, ...(target ? { target } : {}) } }
    }
  }
  return { ok: false, detail: `${at}: kind must be start-workflow, open-issue, notify or rollback.` }
}

/** A client's rule body → what may be saved. Every field is rebuilt; nothing is forwarded. */
export function parseRule(body: unknown): { ok: true; value: RuleInput } | { ok: false; detail: string } {
  const b = obj(body)
  if (!b) return { ok: false, detail: 'Expected a JSON object.' }
  const name = str(b.name) ?? ''
  if (!name || name.length > 120) return { ok: false, detail: 'A rule needs a name (at most 120 characters).' }
  const description = str(b.description)
  if (description && description.length > 500) return { ok: false, detail: 'The description is over 500 characters.' }
  if (b.enabled !== undefined && typeof b.enabled !== 'boolean') return { ok: false, detail: 'enabled must be true or false.' }
  const s = obj(b.scope) ?? { kind: 'organisation' }
  let scope: RuleScope
  if (s.kind === 'organisation') scope = { kind: 'organisation' }
  else if (s.kind === 'team') {
    const team = str(s.team) ?? ''
    if (!SLUG.test(team)) return { ok: false, detail: 'A team-scoped rule names its team.' }
    scope = { kind: 'team', team }
  } else return { ok: false, detail: 'scope.kind must be organisation or team.' }
  const trigger = parseTrigger(b.trigger)
  if (!trigger.ok) return trigger
  if (!Array.isArray(b.actions) || !b.actions.length) return { ok: false, detail: 'A rule needs at least one action.' }
  if (b.actions.length > MAX_ACTIONS) return { ok: false, detail: `At most ${MAX_ACTIONS} actions.` }
  const actions: RuleAction[] = []
  for (const [i, a] of b.actions.entries()) {
    const p = parseAction(a, i, scope)
    if (!p.ok) return p
    actions.push(p.value)
  }
  for (const a of actions) {
    if (a.kind === 'rollback' && !a.target && !rollbackTargetFromEvent(trigger.value.type, a.mode)) {
      return { ok: false, detail: `A ${trigger.value.type} event names no ${a.mode === 'abort-rollout' ? 'rollout' : 'stage'}: give the rollback a target.` }
    }
  }
  let maxPerHour = DEFAULT_MAX_PER_HOUR
  if (b.maxPerHour !== undefined) {
    if (typeof b.maxPerHour !== 'number' || !Number.isInteger(b.maxPerHour) || b.maxPerHour < 1 || b.maxPerHour > MAX_PER_HOUR_CEILING) {
      return { ok: false, detail: `maxPerHour must be a whole number from 1 to ${MAX_PER_HOUR_CEILING}.` }
    }
    maxPerHour = b.maxPerHour
  }
  return {
    ok: true,
    value: { name, ...(description ? { description } : {}), enabled: b.enabled !== false, scope, trigger: trigger.value, actions, maxPerHour },
  }
}

/**
 * Whether an event of this type names a rollback target by itself: rollouts
 * and deploys name a rollout (a deploy's is looked up by application in its
 * namespace), promotions name their stage. Everything else needs an explicit
 * target.
 */
export function rollbackTargetFromEvent(type: TriggerType, mode: RollbackMode): boolean {
  if (mode === 'abort-rollout') return type === 'rollout' || type === 'deploy'
  return type === 'promotion'
}

/* ─────────────────────────── matching ─────────────────────────── */

/** `*` matches any run of characters; everything else is literal. */
export function globMatch(pattern: string, value: string): boolean {
  const re = new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\/]/g, '\\$&')).join('.*')}$`)
  return re.test(value)
}

const anyOf = (patterns: string[] | undefined, value: string | undefined) =>
  !patterns?.length || (value !== undefined && patterns.some((p) => globMatch(p, value)))

/** Does `trigger` select `ev`? Scope is decided separately (`scopeSelects`). */
export function triggerMatches(t: RuleTrigger, ev: AutomationEvent): boolean {
  if (t.type !== ev.type) return false
  if (!OUTCOMES[t.type].includes(ev.outcome)) return false
  if (t.outcomes?.length && !t.outcomes.includes(ev.outcome)) return false
  if (!anyOf(t.applications, ev.application)) return false
  if (!anyOf(t.environments, ev.environment)) return false
  if (t.type === 'alert') {
    if (!anyOf(t.alertNames, ev.subject?.alert?.name)) return false
    if (!anyOf(t.severities, ev.subject?.alert?.severity)) return false
  }
  if (t.type === 'scorecard-drop' && t.belowGrade) {
    const to = ev.subject?.scorecard?.to
    if (!to || gradeRank(to) <= gradeRank(t.belowGrade)) return false
  }
  return true
}

/**
 * Does a rule's scope cover the event? The engine only offers a tenant's
 * events to that tenant's rules, so the organisation is already decided; a
 * team rule further needs the event to be about that team.
 */
export function scopeSelects(scope: RuleScope, ev: AutomationEvent): boolean {
  return scope.kind === 'organisation' || ev.team === scope.team
}

export function ruleSelects(rule: Pick<PlatformRule, 'enabled' | 'scope' | 'trigger'>, ev: AutomationEvent): boolean {
  return rule.enabled && scopeSelects(rule.scope, ev) && triggerMatches(rule.trigger, ev)
}

/** Why a rule would NOT fire for an event, in words; null when it would. For dry runs. */
export function explainMismatch(rule: Pick<PlatformRule, 'enabled' | 'scope' | 'trigger'>, ev: AutomationEvent): string | null {
  const t = rule.trigger
  if (t.type !== ev.type) return `The rule triggers on ${t.type} events; this is a ${ev.type} event.`
  if (!scopeSelects(rule.scope, ev)) {
    return `The rule is scoped to team "${(rule.scope as { team: string }).team}"; this event is ${ev.team ? `team "${ev.team}"'s` : 'not about any team'}.`
  }
  if (t.outcomes?.length && !t.outcomes.includes(ev.outcome)) return `The rule fires on ${t.outcomes.join(' / ')}; this event is ${ev.outcome}.`
  if (!anyOf(t.applications, ev.application)) {
    return `The rule is limited to ${t.applications!.join(', ')}; this event is about ${ev.application ?? 'no application'}.`
  }
  if (!anyOf(t.environments, ev.environment)) {
    return `The rule is limited to ${t.environments!.join(', ')}; this event is in ${ev.environment ?? 'no environment'}.`
  }
  if (!triggerMatches(t, ev)) return 'The event does not pass the rule’s alert or grade filter.'
  if (!rule.enabled) return 'The rule matches, but it is paused.'
  return null
}

/* ─────────────────────────── event mappers ─────────────────────────── */

export interface KubeLike {
  metadata?: {
    name?: string
    namespace?: string
    uid?: string
    labels?: Record<string, string>
    annotations?: Record<string, string>
    creationTimestamp?: string
  }
  spec?: unknown
  status?: unknown
}

export interface SignalLike {
  signature: string
  doc: { title: string; description?: string; href?: string; key?: string }
}

function get<T>(o: unknown, path: string): T | undefined {
  let cur: unknown = o
  for (const p of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = (cur as Obj)[p]
  }
  return cur as T | undefined
}

/**
 * Organisation and team of an event, from its NAMESPACE's labels. An object's
 * own labels count only in a namespace that belongs to no organisation — the
 * platform's own (adhar-system), where tenants cannot write. A label a tenant
 * put on its own Rollout must never route an event into another
 * organisation's rules.
 */
export function hierarchyOf(
  objectLabels: Record<string, string> | undefined,
  namespaceLabels: Record<string, string> | undefined,
): { organisation?: string; team?: string } {
  const ns = namespaceLabels ?? {}
  const src = ns['adhar.io/organisation'] ? ns : (objectLabels ?? {})
  return {
    ...(src['adhar.io/organisation'] ? { organisation: src['adhar.io/organisation'] } : {}),
    ...(src['adhar.io/team'] ? { team: src['adhar.io/team'] } : {}),
  }
}

const short = (s?: string) => (s ? s.slice(0, 7) : undefined)

/**
 * A platform-event signal (`events/platform-events.ts` and its sources) → an
 * automation event, or null when it is not one a rule can trigger on. Keyed on
 * the signal's own deterministic key.
 */
export function eventFromSignal(
  sourceId: string,
  o: KubeLike,
  signal: SignalLike,
  namespaceLabels: (ns: string) => Record<string, string> | undefined,
): AutomationEvent | null {
  const md = o.metadata ?? {}
  const labels = md.labels ?? {}
  const key = signal.doc.key
  if (!key) return null
  const at = new Date().toISOString()
  const base = {
    id: key,
    at,
    title: signal.doc.title,
    ...(signal.doc.description ? { description: signal.doc.description } : {}),
    ...(signal.doc.href ? { href: signal.doc.href } : {}),
  }
  const causedBy = md.annotations?.[CAUSED_BY_ANNOTATION]
  switch (sourceId) {
    case 'argocd-sync': {
      const state = signal.signature.split('/').pop()
      if (state !== 'succeeded' && state !== 'failed') return null
      const app = labels['adhar.io/application']
      if (!app) return null // platform packages: not a deploy of anyone's application
      const namespace = get<string>(o, 'spec.destination.namespace') ?? ''
      const rev = short(get<string>(o, 'status.operationState.syncResult.revision') ?? get<string>(o, 'status.sync.revision'))
      return {
        ...base,
        type: 'deploy',
        outcome: state,
        ...(namespace ? { namespace } : {}),
        ...hierarchyOf(labels, namespace ? namespaceLabels(namespace) : undefined),
        application: app,
        ...(labels['adhar.io/environment'] ? { environment: labels['adhar.io/environment'] } : {}),
        ...(rev ? { revision: rev } : {}),
        subject: { argoApp: md.name ?? '' },
      }
    }
    case 'kargo-promotion': {
      const outcome = signal.signature
      if (outcome !== 'succeeded' && outcome !== 'failed' && outcome !== 'aborted') return null
      const project = md.namespace ?? ''
      const stage = get<string>(o, 'spec.stage') ?? labels['kargo.akuity.io/stage'] ?? ''
      const app = get<string>(o, 'status.freight.origin.name')
      return {
        ...base,
        type: 'promotion',
        outcome,
        namespace: project,
        ...hierarchyOf(labels, namespaceLabels(project)),
        ...(app ? { application: app } : {}),
        ...(stage ? { environment: stage } : {}),
        ...(causedBy ? { causedByRule: causedBy } : {}),
        subject: { ...(stage ? { stage: { project, name: stage } } : {}), promotion: { project, name: md.name ?? '' } },
      }
    }
    case 'tekton': {
      if (!signal.signature.startsWith('False/')) return null
      const ns = md.namespace ?? ''
      const app = labels['adhar.io/app'] ?? labels['adhar.io/application'] ?? labels['adhar.io/library']
      return {
        ...base,
        type: 'build-failed',
        outcome: 'failed',
        namespace: ns,
        ...hierarchyOf(labels, namespaceLabels(ns)),
        ...(app ? { application: app } : {}),
        ...(causedBy ? { causedByRule: causedBy } : {}),
        subject: { pipelineRun: { namespace: ns, name: md.name ?? '', ...(labels['tekton.dev/pipeline'] ? { pipeline: labels['tekton.dev/pipeline'] } : {}) } },
      }
    }
    case 'argo-rollouts': {
      const state = signal.signature.split('/').pop()
      if (state !== 'degraded' && state !== 'aborted' && state !== 'paused') return null
      const ns = md.namespace ?? ''
      const nsl = namespaceLabels(ns) ?? {}
      const app = labels['adhar.io/application'] ?? labels['app'] ?? labels['app.kubernetes.io/name'] ?? md.name
      const env = labels['adhar.io/environment'] ?? nsl['adhar.io/environment']
      return {
        ...base,
        type: 'rollout',
        outcome: state,
        namespace: ns,
        ...hierarchyOf(labels, nsl),
        ...(app ? { application: app } : {}),
        ...(env ? { environment: env } : {}),
        ...(md.annotations?.['rollout.argoproj.io/revision'] ? { revision: md.annotations['rollout.argoproj.io/revision'] } : {}),
        subject: { rollout: { namespace: ns, name: md.name ?? '' } },
      }
    }
  }
  return null
}

/** One Alertmanager alert (webhook v4) that is FIRING → an event. Resolutions trigger nothing. */
export function eventFromAlert(
  a: { status?: string; labels?: Record<string, string>; annotations?: Record<string, string>; startsAt?: string; fingerprint?: string; generatorURL?: string },
  organisation: string | null,
  namespaceLabels: (ns: string) => Record<string, string> | undefined,
): AutomationEvent | null {
  if (a.status !== 'firing') return null
  const l = a.labels ?? {}
  const name = l.alertname ?? 'Alert'
  if (name === 'Watchdog') return null
  const fp = a.fingerprint ?? ''
  if (!fp) return null
  const ns = l.namespace
  const nsl = ns ? namespaceLabels(ns) : undefined
  const team = nsl?.['adhar.io/organisation'] && nsl['adhar.io/team'] ? nsl['adhar.io/team'] : undefined
  const app = l['adhar_io_application'] ?? l.label_adhar_io_application ?? l.application ?? l.app
  const env = nsl?.['adhar.io/environment'] ?? l.environment
  return {
    id: `alert:${fp}:${a.startsAt ?? ''}`,
    type: 'alert',
    outcome: 'firing',
    at: a.startsAt || new Date().toISOString(),
    title: (a.annotations?.summary ?? a.annotations?.description ?? name).slice(0, 200),
    ...(a.annotations?.description ? { description: a.annotations.description.slice(0, 1000) } : {}),
    href: '/discover?section=alerts',
    ...(ns ? { namespace: ns } : {}),
    ...(organisation ? { organisation } : {}),
    ...(team ? { team } : {}),
    ...(app ? { application: app } : {}),
    ...(env ? { environment: env } : {}),
    subject: { alert: { name, ...(l.severity ? { severity: l.severity } : {}), fingerprint: fp } },
  }
}

/* ─────────────────────────── scorecards ─────────────────────────── */

export interface ScoreHistoryEntry {
  at: string
  services: Record<string, { score: number; grade: Grade }>
}

/** `adhar-scorecards-history` `history.json` → entries, oldest first; malformed rows dropped. */
export function parseScoreHistory(raw: string | undefined): ScoreHistoryEntry[] {
  if (!raw) return []
  let v: unknown
  try {
    v = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(v)) return []
  const out: ScoreHistoryEntry[] = []
  for (const e of v) {
    const o = obj(e)
    if (!o || typeof o.at !== 'string' || Number.isNaN(Date.parse(o.at))) continue
    const services: ScoreHistoryEntry['services'] = {}
    for (const [k, s] of Object.entries(obj(o.services) ?? {})) {
      const so = obj(s)
      if (so && isGrade(so.grade)) services[k] = { score: typeof so.score === 'number' ? so.score : 0, grade: so.grade }
    }
    out.push({ at: o.at, services })
  }
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
}

/**
 * Grade drops between consecutive scorer runs, for runs newer than `after`
 * (epoch ms). A service the previous run did not grade has nothing to drop
 * from; a service that recovered is not a drop. The event id is the run's
 * timestamp + the service, so the same drop seen again is the same event.
 */
export function scorecardDrops(
  history: ScoreHistoryEntry[],
  after: number,
  where: (service: string) => { namespace?: string; environment?: string } | undefined,
): Array<{ service: string; from: Grade; to: Grade; score: number; at: string; namespace?: string; environment?: string }> {
  const out: Array<{ service: string; from: Grade; to: Grade; score: number; at: string; namespace?: string; environment?: string }> = []
  for (let i = 1; i < history.length; i++) {
    const cur = history[i]
    if (Date.parse(cur.at) <= after) continue
    const prev = history[i - 1]
    for (const [service, s] of Object.entries(cur.services)) {
      const before = prev.services[service]
      if (!before || gradeRank(s.grade) <= gradeRank(before.grade)) continue
      out.push({ service, from: before.grade, to: s.grade, score: s.score, at: cur.at, ...where(service) })
    }
  }
  return out
}

export function eventFromScorecardDrop(
  d: { service: string; from: Grade; to: Grade; score: number; at: string; namespace?: string; environment?: string },
  namespaceLabels: (ns: string) => Record<string, string> | undefined,
): AutomationEvent {
  return {
    id: `scorecard:${d.service}:${d.at}`,
    type: 'scorecard-drop',
    outcome: 'dropped',
    at: d.at,
    title: `${d.service} dropped from ${d.from} to ${d.to}`,
    description: `The production-readiness scorecard graded ${d.service} ${d.to} (score ${Math.round(d.score)}), down from ${d.from}.`,
    href: `/catalog?entity=${encodeURIComponent(`component:${d.service}`)}&tab=scorecard`,
    ...(d.namespace ? { namespace: d.namespace } : {}),
    ...hierarchyOf(undefined, d.namespace ? namespaceLabels(d.namespace) : undefined),
    application: d.service,
    ...(d.environment ? { environment: d.environment } : {}),
    subject: { scorecard: { from: d.from, to: d.to, score: d.score } },
  }
}

/* ─────────────────────────── samples (dry runs) ─────────────────────────── */

/** A plausible event of each type, for "what would this rule do?" with nothing real at hand. */
export function sampleEvent(type: TriggerType, o: { organisation?: string; team?: string; namespace?: string } = {}): AutomationEvent {
  const at = new Date().toISOString()
  const ns = o.namespace ?? 'dev'
  const h = { ...(o.organisation ? { organisation: o.organisation } : {}), ...(o.team ? { team: o.team } : {}) }
  switch (type) {
    case 'deploy':
      return {
        id: 'sample:deploy',
        type,
        outcome: 'failed',
        at,
        title: 'Sync of checkout (dev) failed',
        description: 'one or more objects failed to apply',
        namespace: ns,
        ...h,
        application: 'checkout',
        environment: 'dev',
        revision: 'a1b2c3d',
        subject: { argoApp: 'adhar-checkout-dev' },
      }
    case 'promotion':
      return {
        id: 'sample:promotion',
        type,
        outcome: 'failed',
        at,
        title: 'Promotion of checkout to test failed',
        namespace: 'adhar',
        ...h,
        application: 'checkout',
        environment: 'test',
        subject: { stage: { project: 'adhar', name: 'test' }, promotion: { project: 'adhar', name: 'test.sample' } },
      }
    case 'build-failed':
      return {
        id: 'sample:build',
        type,
        outcome: 'failed',
        at,
        title: 'Build of checkout failed',
        description: 'Task build-image failed',
        namespace: ns,
        ...h,
        application: 'checkout',
        subject: { pipelineRun: { namespace: ns, name: 'app-ci-checkout-x7k2p', pipeline: 'app-ci' } },
      }
    case 'scorecard-drop':
      return {
        id: 'sample:scorecard',
        type,
        outcome: 'dropped',
        at,
        title: 'checkout dropped from B to D',
        namespace: ns,
        ...h,
        application: 'checkout',
        environment: 'prod',
        subject: { scorecard: { from: 'B', to: 'D', score: 61 } },
      }
    case 'alert':
      return {
        id: 'sample:alert',
        type,
        outcome: 'firing',
        at,
        title: 'High error rate on checkout',
        namespace: ns,
        ...h,
        application: 'checkout',
        environment: 'prod',
        subject: { alert: { name: 'HighErrorRate', severity: 'critical', fingerprint: 'sample' } },
      }
    case 'rollout':
      return {
        id: 'sample:rollout',
        type,
        outcome: 'degraded',
        at,
        title: 'checkout rollout degraded in prod',
        namespace: 'prod',
        ...h,
        application: 'checkout',
        environment: 'prod',
        revision: '7',
        subject: { rollout: { namespace: 'prod', name: 'checkout' } },
      }
  }
}

/** The fields of an event worth keeping on a run record (and nothing larger). */
export function eventSummary(ev: AutomationEvent): RunRecord['event'] {
  return {
    id: ev.id,
    type: ev.type,
    outcome: ev.outcome,
    at: ev.at,
    title: ev.title.slice(0, 200),
    ...(ev.href ? { href: ev.href } : {}),
    ...(ev.application ? { application: ev.application } : {}),
    ...(ev.environment ? { environment: ev.environment } : {}),
    ...(ev.namespace ? { namespace: ev.namespace } : {}),
  }
}

/** A stored event as a client sends one back for a dry run: re-validated field by field. */
export function parseEvent(v: unknown): AutomationEvent | null {
  const e = obj(v)
  if (!e) return null
  const type = e.type as TriggerType
  if (!TRIGGER_TYPES.includes(type) || typeof e.outcome !== 'string' || !OUTCOMES[type].includes(e.outcome)) return null
  const s = (k: string, max = 200) => (typeof e[k] === 'string' && e[k] ? (e[k] as string).slice(0, max) : undefined)
  const sub = obj(e.subject) ?? {}
  const pair = (x: unknown, a: string, b: string) => {
    const p = obj(x)
    return p && typeof p[a] === 'string' && typeof p[b] === 'string' ? { [a]: p[a] as string, [b]: p[b] as string } : undefined
  }
  const subject: NonNullable<AutomationEvent['subject']> = {}
  const rollout = pair(sub.rollout, 'namespace', 'name')
  if (rollout) subject.rollout = rollout as { namespace: string; name: string }
  const stage = pair(sub.stage, 'project', 'name')
  if (stage) subject.stage = stage as { project: string; name: string }
  const promotion = pair(sub.promotion, 'project', 'name')
  if (promotion) subject.promotion = promotion as { project: string; name: string }
  const pr = pair(sub.pipelineRun, 'namespace', 'name')
  if (pr) subject.pipelineRun = pr as { namespace: string; name: string }
  const alert = obj(sub.alert)
  if (alert && typeof alert.name === 'string') {
    subject.alert = { name: alert.name.slice(0, 200), ...(typeof alert.severity === 'string' ? { severity: alert.severity } : {}) }
  }
  const sc = obj(sub.scorecard)
  if (sc && isGrade(sc.from) && isGrade(sc.to)) subject.scorecard = { from: sc.from, to: sc.to, ...(typeof sc.score === 'number' ? { score: sc.score } : {}) }
  if (typeof sub.argoApp === 'string') subject.argoApp = sub.argoApp
  return {
    id: s('id', 300) ?? 'manual',
    type,
    outcome: e.outcome,
    at: s('at') ?? new Date().toISOString(),
    title: s('title') ?? type,
    ...(s('description', 1000) ? { description: s('description', 1000) } : {}),
    ...(s('href') ? { href: s('href') } : {}),
    ...(s('namespace', 63) ? { namespace: s('namespace', 63) } : {}),
    ...(s('organisation', 63) ? { organisation: s('organisation', 63) } : {}),
    ...(s('team', 63) ? { team: s('team', 63) } : {}),
    ...(s('application', 128) ? { application: s('application', 128) } : {}),
    ...(s('environment', 63) ? { environment: s('environment', 63) } : {}),
    ...(s('revision', 64) ? { revision: s('revision', 64) } : {}),
    subject,
  }
}
