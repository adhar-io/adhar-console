/**
 * Platform automation rules — the browser's half, pure.
 *
 * The server (`apps/console/app/server/automation/`) owns the truth: it
 * validates every rule again, decides who may save it, and fires it. This
 * module is what the editor and the history need to read and write those
 * rules: the shapes, the words for triggers / actions / statuses, the form ↔
 * request mapping, and the checks that catch a mistake before the round trip.
 */

export type TriggerType = 'deploy' | 'promotion' | 'build-failed' | 'scorecard-drop' | 'alert' | 'rollout'
export type Grade = 'A' | 'B' | 'C' | 'D' | 'F'
export type RuleScope = { kind: 'organisation' } | { kind: 'team'; team: string }

export interface RuleTrigger {
  type: TriggerType
  outcomes?: string[]
  applications?: string[]
  environments?: string[]
  alertNames?: string[]
  severities?: string[]
  belowGrade?: Grade
}

export type IssuePriority = 'urgent' | 'high' | 'medium' | 'low' | 'none'
export type NotifyAudience = 'owner' | 'team' | 'organisation'
export type RollbackMode = 'abort-rollout' | 'repromote-previous'
export type NotifySeverity = 'low' | 'medium' | 'high' | 'critical'

export type RuleAction =
  | { kind: 'start-workflow'; namespace: string; template: string; clusterTemplate?: boolean; parameters?: Record<string, string> }
  | { kind: 'open-issue'; project: string; title?: string; priority?: IssuePriority }
  | { kind: 'notify'; audience: NotifyAudience; title?: string; severity?: NotifySeverity }
  | { kind: 'rollback'; mode: RollbackMode; target?: string }
export type ActionKind = RuleAction['kind']

export interface PlatformRule {
  name: string
  description?: string
  enabled: boolean
  scope: RuleScope
  trigger: RuleTrigger
  actions: RuleAction[]
  maxPerHour: number
  owner: { id: string; name: string; username?: string; email?: string }
  organisation: string
  version: number
  savedAt: string
}

export interface RuleRow {
  id: string
  rule: PlatformRule
  canManage: boolean
}

export interface AutomationEvent {
  id: string
  type: TriggerType
  outcome: string
  at: string
  title: string
  description?: string
  href?: string
  namespace?: string
  organisation?: string
  team?: string
  application?: string
  environment?: string
  revision?: string
  subject?: Record<string, unknown>
}

export type RunStatus = 'running' | 'succeeded' | 'partial' | 'failed' | 'refused' | 'skipped'
export type ActionStatus = 'succeeded' | 'failed' | 'refused' | 'skipped' | 'would-run' | 'would-refuse'

export interface ActionResult {
  index: number
  kind: ActionKind
  summary: string
  status: ActionStatus
  detail?: string
  ref?: { label: string; href?: string }
  request?: { method: string; path: string; body?: unknown }
  checks?: Array<{ check: string; allowed: boolean }>
}

export interface RunRecord {
  id: string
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
}

export interface DryRunResult {
  event: AutomationEvent
  matches: boolean
  mismatch: string | null
  as: 'owner' | 'caller'
  actor: string
  refused?: string
  actions: ActionResult[]
}

export interface AutomationStatus {
  running: boolean
  sources: string[]
  unattended: boolean
  unattendedDetail?: string
  plane: boolean
  org: string
  admin: boolean
  teams: string[]
}

/* ─────────────────────────── words ─────────────────────────── */

export const TRIGGERS: ReadonlyArray<{ type: TriggerType; label: string; description: string; outcomes: readonly string[] }> = [
  { type: 'deploy', label: 'A deploy', description: 'Argo CD finished syncing an application into an environment.', outcomes: ['succeeded', 'failed'] },
  { type: 'promotion', label: 'A Kargo promotion', description: 'Kargo finished promoting freight to a stage.', outcomes: ['succeeded', 'failed', 'aborted'] },
  { type: 'build-failed', label: 'A failed build', description: 'A Tekton pipeline run (app-ci and the like) failed.', outcomes: ['failed'] },
  {
    type: 'scorecard-drop',
    label: 'A scorecard grade drop',
    description: 'The production-readiness scorer graded a service lower than its previous run.',
    outcomes: ['dropped'],
  },
  { type: 'alert', label: 'An alert firing', description: 'Alertmanager started firing an alert.', outcomes: ['firing'] },
  {
    type: 'rollout',
    label: 'A progressive rollout going wrong',
    description: 'An Argo Rollout degraded, was aborted, or paused.',
    outcomes: ['degraded', 'aborted', 'paused'],
  },
]
export const triggerInfo = (t: TriggerType) => TRIGGERS.find((x) => x.type === t)!

export const ACTIONS: ReadonlyArray<{ kind: ActionKind; label: string; description: string }> = [
  {
    kind: 'start-workflow',
    label: 'Start a workflow template',
    description: 'Submit a run of an Argo Workflows template, with parameters filled from the event.',
  },
  { kind: 'open-issue', label: 'Open a Plane work item', description: 'Open a work item in one of the organisation’s Plane projects.' },
  { kind: 'notify', label: 'Notify', description: 'A Notification Center entry for the rule’s owner, its team, or the organisation.' },
  { kind: 'rollback', label: 'Roll back', description: 'Abort the Argo Rollout (traffic back to stable), or re-promote the stage’s previous freight.' },
]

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

const list = (xs?: string[]) => (xs?.length ? xs.join(', ') : '')

export function describeScope(s: RuleScope): string {
  return s.kind === 'team' ? `Team ${s.team}` : 'Whole organisation'
}

/** "A deploy (failed) of checkout* in prod" */
export function describeTrigger(t: RuleTrigger): string {
  const info = triggerInfo(t.type)
  const parts = [info.label]
  if (t.outcomes?.length && t.outcomes.length < info.outcomes.length) parts.push(`(${t.outcomes.join(' / ')})`)
  if (t.alertNames?.length) parts.push(`named ${list(t.alertNames)}`)
  if (t.severities?.length) parts.push(`at ${list(t.severities)}`)
  if (t.belowGrade) parts.push(`below ${t.belowGrade}`)
  if (t.applications?.length) parts.push(`of ${list(t.applications)}`)
  if (t.environments?.length) parts.push(`in ${list(t.environments)}`)
  return parts.join(' ')
}

export function describeAction(a: RuleAction): string {
  switch (a.kind) {
    case 'start-workflow':
      return `Start ${a.template} in ${a.namespace}`
    case 'open-issue':
      return `Open a work item${a.priority ? ` (${a.priority})` : ''}`
    case 'notify':
      return a.audience === 'owner' ? 'Notify the owner' : a.audience === 'team' ? 'Notify the team' : 'Notify the organisation'
    case 'rollback':
      return a.mode === 'abort-rollout'
        ? `Abort the rollout${a.target ? ` ${a.target}` : ''}`
        : `Re-promote previous freight${a.target ? ` to ${a.target}` : ''}`
  }
}

export type Tone = 'healthy' | 'degraded' | 'progressing' | 'paused' | 'failed' | 'unknown' | 'info'

export function runStatusTone(s: RunStatus): Tone {
  switch (s) {
    case 'succeeded':
      return 'healthy'
    case 'partial':
      return 'degraded'
    case 'failed':
    case 'refused':
      return 'failed'
    case 'running':
      return 'progressing'
    case 'skipped':
      return 'paused'
  }
}

export function actionStatusTone(s: ActionStatus): Tone {
  switch (s) {
    case 'succeeded':
    case 'would-run':
      return 'healthy'
    case 'failed':
    case 'refused':
    case 'would-refuse':
      return 'failed'
    case 'skipped':
      return 'paused'
  }
}

export const RUN_STATUS_LABEL: Record<RunStatus, string> = {
  running: 'Running',
  succeeded: 'Succeeded',
  partial: 'Partly failed',
  failed: 'Failed',
  refused: 'Refused',
  skipped: 'Skipped',
}

export const ACTION_STATUS_LABEL: Record<ActionStatus, string> = {
  succeeded: 'Done',
  failed: 'Failed',
  refused: 'Refused',
  skipped: 'Skipped',
  'would-run': 'Would run',
  'would-refuse': 'Would be refused',
}

/* ─────────────────────────── the editor form ─────────────────────────── */

/** One action as the editor holds it: every field a string, so inputs stay controlled. */
export interface ActionForm {
  kind: ActionKind
  namespace: string
  template: string
  clusterTemplate: boolean
  /** `name=value`, one per line. */
  parameters: string
  project: string
  title: string
  priority: IssuePriority | ''
  audience: NotifyAudience
  severity: NotifySeverity | ''
  mode: RollbackMode
  target: string
}

export interface RuleForm {
  name: string
  description: string
  enabled: boolean
  scope: 'organisation' | 'team'
  team: string
  trigger: TriggerType
  outcomes: string[]
  /** Comma-separated names or `*` patterns. */
  applications: string
  environments: string
  alertNames: string
  severities: string
  belowGrade: Grade | ''
  maxPerHour: string
  actions: ActionForm[]
}

export function emptyAction(kind: ActionKind = 'notify'): ActionForm {
  return {
    kind,
    namespace: '',
    template: '',
    clusterTemplate: false,
    parameters: '',
    project: '',
    title: '',
    priority: '',
    audience: 'owner',
    severity: '',
    mode: 'abort-rollout',
    target: '',
  }
}

export function emptyForm(teams: readonly string[] = [], admin = true): RuleForm {
  const team = !admin && teams.length ? teams[0] : ''
  return {
    name: '',
    description: '',
    enabled: true,
    scope: team ? 'team' : 'organisation',
    team,
    trigger: 'deploy',
    outcomes: ['failed'],
    applications: '',
    environments: '',
    alertNames: '',
    severities: '',
    belowGrade: '',
    maxPerHour: '12',
    actions: [emptyAction('notify')],
  }
}

const join = (xs?: string[]) => (xs ?? []).join(', ')
const split = (s: string) => s.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean)

export function formFromRule(r: PlatformRule): RuleForm {
  return {
    name: r.name,
    description: r.description ?? '',
    enabled: r.enabled,
    scope: r.scope.kind,
    team: r.scope.kind === 'team' ? r.scope.team : '',
    trigger: r.trigger.type,
    outcomes: r.trigger.outcomes ?? [],
    applications: join(r.trigger.applications),
    environments: join(r.trigger.environments),
    alertNames: join(r.trigger.alertNames),
    severities: join(r.trigger.severities),
    belowGrade: r.trigger.belowGrade ?? '',
    maxPerHour: String(r.maxPerHour),
    actions: r.actions.map((a) => {
      const f = emptyAction(a.kind)
      switch (a.kind) {
        case 'start-workflow':
          return {
            ...f,
            namespace: a.namespace,
            template: a.template,
            clusterTemplate: Boolean(a.clusterTemplate),
            parameters: Object.entries(a.parameters ?? {}).map(([k, v]) => `${k}=${v}`).join('\n'),
          }
        case 'open-issue':
          return { ...f, project: a.project, title: a.title ?? '', priority: a.priority ?? '' }
        case 'notify':
          return { ...f, audience: a.audience, title: a.title ?? '', severity: a.severity ?? '' }
        case 'rollback':
          return { ...f, mode: a.mode, target: a.target ?? '' }
      }
    }),
  }
}

/** `name=value` lines → parameters; a line without `=` is an error the form reports. */
export function parseParameters(text: string): { ok: true; value: Record<string, string> } | { ok: false; line: string } {
  const out: Record<string, string> = {}
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const at = line.indexOf('=')
    if (at <= 0) return { ok: false, line }
    out[line.slice(0, at).trim()] = line.slice(at + 1).trim()
  }
  return { ok: true, value: out }
}

function actionBody(a: ActionForm): RuleAction {
  switch (a.kind) {
    case 'start-workflow': {
      const p = parseParameters(a.parameters)
      const params = p.ok ? p.value : {}
      return {
        kind: 'start-workflow',
        namespace: a.namespace.trim(),
        template: a.template.trim(),
        ...(a.clusterTemplate ? { clusterTemplate: true } : {}),
        ...(Object.keys(params).length ? { parameters: params } : {}),
      }
    }
    case 'open-issue':
      return {
        kind: 'open-issue',
        project: a.project.trim(),
        ...(a.title.trim() ? { title: a.title.trim() } : {}),
        ...(a.priority ? { priority: a.priority } : {}),
      }
    case 'notify':
      return { kind: 'notify', audience: a.audience, ...(a.title.trim() ? { title: a.title.trim() } : {}), ...(a.severity ? { severity: a.severity } : {}) }
    case 'rollback':
      return { kind: 'rollback', mode: a.mode, ...(a.target.trim() ? { target: a.target.trim() } : {}) }
  }
}

/** The request body for POST/PUT /api/automation/rules. Only the fields a rule input has; the server sets the rest. */
export function bodyFromForm(f: RuleForm): Record<string, unknown> {
  const all = triggerInfo(f.trigger).outcomes
  const outcomes = f.outcomes.filter((o) => all.includes(o))
  const trigger: RuleTrigger = {
    type: f.trigger,
    ...(outcomes.length && outcomes.length < all.length ? { outcomes } : {}),
    ...(split(f.applications).length ? { applications: split(f.applications) } : {}),
    ...(split(f.environments).length ? { environments: split(f.environments) } : {}),
    ...(f.trigger === 'alert' && split(f.alertNames).length ? { alertNames: split(f.alertNames) } : {}),
    ...(f.trigger === 'alert' && split(f.severities).length ? { severities: split(f.severities) } : {}),
    ...(f.trigger === 'scorecard-drop' && f.belowGrade ? { belowGrade: f.belowGrade } : {}),
  }
  return {
    name: f.name.trim(),
    ...(f.description.trim() ? { description: f.description.trim() } : {}),
    enabled: f.enabled,
    scope: f.scope === 'team' ? { kind: 'team', team: f.team.trim() } : { kind: 'organisation' },
    trigger,
    actions: f.actions.map(actionBody),
    maxPerHour: Number(f.maxPerHour),
  }
}

/** Whether an event of this type carries the rollback's target by itself (mirrors the server). */
export function rollbackTargetFromEvent(type: TriggerType, mode: RollbackMode): boolean {
  return mode === 'abort-rollout' ? type === 'rollout' || type === 'deploy' : type === 'promotion'
}

const PLACEHOLDER = /\{\{\s*([A-Za-z]+)\s*\}\}/g
export function unknownPlaceholders(s: string): string[] {
  return [...s.matchAll(PLACEHOLDER)].map((m) => m[1]).filter((v) => !(TEMPLATE_VARS as readonly string[]).includes(v))
}

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
const DNS_SUBDOMAIN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/

/**
 * What is wrong with the form, keyed by field (`name`, `team`, `actions.0.template`,
 * …). Empty when it can be sent. The server checks all of it again.
 */
export function formErrors(f: RuleForm): Record<string, string> {
  const e: Record<string, string> = {}
  if (!f.name.trim()) e.name = 'Give the rule a name.'
  else if (f.name.trim().length > 120) e.name = 'At most 120 characters.'
  if (f.description.length > 500) e.description = 'At most 500 characters.'
  if (f.scope === 'team' && !f.team.trim()) e.team = 'Choose the team.'
  const n = Number(f.maxPerHour)
  if (!Number.isInteger(n) || n < 1 || n > 120) e.maxPerHour = 'A whole number from 1 to 120.'
  if (!f.actions.length) e.actions = 'Add at least one action.'
  if (f.actions.length > 10) e.actions = 'At most 10 actions.'
  f.actions.forEach((a, i) => {
    const at = `actions.${i}`
    for (const [k, v] of [['title', a.title], ['parameters', a.parameters]] as const) {
      const bad = unknownPlaceholders(v)
      if (bad.length && (k === 'title' ? a.kind === 'open-issue' || a.kind === 'notify' : a.kind === 'start-workflow')) {
        e[`${at}.${k}`] = `{{${bad[0]}}} is not a value the event has.`
      }
    }
    switch (a.kind) {
      case 'start-workflow': {
        if (!DNS_LABEL.test(a.namespace.trim())) e[`${at}.namespace`] = 'The namespace the run starts in.'
        if (!DNS_SUBDOMAIN.test(a.template.trim())) e[`${at}.template`] = 'The template to start.'
        const p = parseParameters(a.parameters)
        if (!p.ok) e[`${at}.parameters`] = `"${p.line}" is not name=value.`
        break
      }
      case 'open-issue':
        if (!a.project.trim()) e[`${at}.project`] = 'Choose the Plane project.'
        break
      case 'notify':
        if (a.audience === 'team' && f.scope !== 'team') e[`${at}.audience`] = 'Only a team rule can notify its team.'
        break
      case 'rollback': {
        const t = a.target.trim()
        if (t && !/^[a-z0-9-]+\/[a-z0-9.-]+$/.test(t)) e[`${at}.target`] = a.mode === 'abort-rollout' ? 'namespace/rollout' : 'project/stage'
        if (!t && !rollbackTargetFromEvent(f.trigger, a.mode)) {
          e[`${at}.target`] = `A ${triggerInfo(f.trigger).label.toLowerCase()} names no ${a.mode === 'abort-rollout' ? 'rollout' : 'stage'}: give a target.`
        }
        break
      }
    }
  })
  return e
}

/* ─────────────────────────── history links ─────────────────────────── */

/** `?rule=&run=&status=` of the Run history page. */
export function readHistorySearch(search: string): { rule?: string; run?: string; status?: RunStatus } {
  const q = new URLSearchParams(search)
  const rule = q.get('rule') ?? undefined
  const run = q.get('run') ?? undefined
  const status = q.get('status') as RunStatus | null
  return {
    ...(rule && /^rule-[A-Za-z0-9-]{1,80}$/.test(rule) ? { rule } : {}),
    ...(run && /^(run|manual)-[A-Za-z0-9-]{1,80}$/.test(run) ? { run } : {}),
    ...(status && status in RUN_STATUS_LABEL ? { status } : {}),
  }
}

export function historyHref(o: { rule?: string; run?: string }): string {
  const q = new URLSearchParams({ section: 'automation-runs' })
  if (o.rule) q.set('rule', o.rule)
  if (o.run) q.set('run', o.run)
  return `/platform?${q}`
}

/** How long a run took, in words. */
export function durationOf(r: Pick<RunRecord, 'startedAt' | 'finishedAt'>): string {
  if (!r.finishedAt) return '—'
  const ms = Date.parse(r.finishedAt) - Date.parse(r.startedAt)
  if (!Number.isFinite(ms) || ms < 0) return '—'
  return ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`
}
