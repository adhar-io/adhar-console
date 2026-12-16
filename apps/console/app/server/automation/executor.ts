import type { AccessCheck } from '@adhar/auth/server'
import type { K8sIdentity } from '../k8s/gateway.ts'
import type { NotificationDoc } from '../notify.ts'
import { abortChecks, broadcastCheck, describeCheck, promoteChecks, workflowChecks } from './authz.ts'
import { type ActionResult, type AutomationEvent, CAUSED_BY_ANNOTATION, type PlatformRule, renderTemplate, type RuleAction } from './model.ts'

/**
 * Carrying out a rule's actions for one event — or, for a dry run, saying
 * exactly what each would do and whether it would be allowed, WITHOUT doing it.
 *
 * Every action goes through the same three steps:
 *
 *   1. plan    resolve the target (the event's rollout, the stage's previous
 *              freight, …) — READS only, as the actor;
 *   2. ask     every authorization question the write needs, one
 *              SelfSubjectAccessReview each, AS THE ACTOR;
 *   3. act     the write, as the actor (impersonated for an unattended
 *              firing), unless this is a dry run.
 *
 * A dry run stops after step 2 and returns the request it would have sent. A
 * refused question stops that action and the rest still run; an action that
 * fails does not undo the ones before it.
 */

export interface Actor {
  identity: K8sIdentity
  /** `owner` — an unattended firing as the rule's owner; `caller` — someone pressed Run. */
  as: 'owner' | 'caller'
  /** Organisation slug the rule belongs to. */
  org: string
  /** The console tenant that holds the organisation's data. */
  tenant: string
}

export interface PlaneLike {
  createIssue(project: string, body: { name: string; description_html: string; priority: string }): Promise<{ id: string; sequence_id?: number }>
  issueUrl(project: string, id: string): string
}

export interface ExecDeps {
  /** The API server AS the actor. */
  k8s(actor: Actor, path: string, init?: { method?: string; body?: string; headers?: Record<string, string>; search?: string }): Promise<Response>
  /** One SelfSubjectAccessReview as the actor. */
  review(actor: Actor, check: AccessCheck): Promise<boolean>
  /** Plane in organisation `org`'s own workspace; null when Plane is not wired. */
  plane(org: string): PlaneLike | null
  /** Write into the tenant's Notification Center. */
  notify(tenant: string, doc: NotificationDoc): Promise<string | null>
  /** Keycloak user ids of a team's members; null when they cannot be read. */
  teamMembers(org: string, team: string): Promise<string[] | null>
}

type Rule = Pick<PlatformRule, 'name' | 'scope' | 'actions'> & { id: string }

interface Plan {
  summary: string
  checks: AccessCheck[]
  request?: ActionResult['request']
  perform(): Promise<{ detail?: string; ref?: ActionResult['ref'] }>
}
type Planned = Plan | { summary: string; refusal: string } | { summary: string; skip: string }

const ARGO_API = '/apis/argoproj.io/v1alpha1'
const KARGO_API = '/apis/kargo.akuity.io/v1alpha1'
const enc = encodeURIComponent
const MERGE = { 'content-type': 'application/merge-patch+json' }
const JSON_CT = { 'content-type': 'application/json' }

export async function executeRule(rule: Rule, ev: AutomationEvent, actor: Actor, deps: ExecDeps, opts: { dryRun: boolean }): Promise<ActionResult[]> {
  const out: ActionResult[] = []
  for (const [index, action] of rule.actions.entries()) {
    out.push(await runAction(index, action, rule, ev, actor, deps, opts.dryRun))
  }
  return out
}

async function runAction(
  index: number,
  action: RuleAction,
  rule: Rule,
  ev: AutomationEvent,
  actor: Actor,
  deps: ExecDeps,
  dryRun: boolean,
): Promise<ActionResult> {
  const base = { index, kind: action.kind }
  let plan: Planned
  try {
    plan = await planAction(action, rule, ev, actor, deps)
  } catch (e) {
    return { ...base, summary: summaryOf(action), status: 'failed', detail: `Could not resolve the target: ${message(e)}` }
  }
  if ('skip' in plan) return { ...base, summary: plan.summary, status: 'skipped', detail: plan.skip }
  if ('refusal' in plan) return { ...base, summary: plan.summary, status: dryRun ? 'would-refuse' : 'refused', detail: plan.refusal }

  const checks: Array<{ check: string; allowed: boolean }> = []
  for (const c of plan.checks) {
    let allowed: boolean
    try {
      allowed = await deps.review(actor, c)
    } catch (e) {
      return { ...base, summary: plan.summary, status: 'failed', checks, detail: `The access review could not be asked: ${message(e)}` }
    }
    checks.push({ check: describeCheck(c), allowed })
  }
  const denied = checks.filter((c) => !c.allowed)
  const who = actor.as === 'owner' ? `The rule's owner (${actor.identity.user.name})` : 'You'
  if (denied.length) {
    return {
      ...base,
      summary: plan.summary,
      status: dryRun ? 'would-refuse' : 'refused',
      checks,
      request: plan.request,
      detail: `${who} may not ${denied.map((d) => d.check).join('; ')}.`,
    }
  }
  if (dryRun) return { ...base, summary: plan.summary, status: 'would-run', checks, request: plan.request }
  try {
    const r = await plan.perform()
    return { ...base, summary: plan.summary, status: 'succeeded', checks, ...(r.detail ? { detail: r.detail } : {}), ...(r.ref ? { ref: r.ref } : {}) }
  } catch (e) {
    return { ...base, summary: plan.summary, status: 'failed', checks, detail: message(e) }
  }
}

export function summaryOf(a: RuleAction): string {
  switch (a.kind) {
    case 'start-workflow':
      return `Start ${a.clusterTemplate ? 'cluster template' : 'template'} ${a.template} in ${a.namespace}`
    case 'open-issue':
      return 'Open a Plane work item'
    case 'notify':
      return a.audience === 'owner' ? "Notify the rule's owner" : a.audience === 'team' ? 'Notify the team' : 'Notify the organisation'
    case 'rollback':
      return a.mode === 'abort-rollout'
        ? `Abort the rollout${a.target ? ` ${a.target}` : ''}`
        : `Re-promote the previous freight${a.target ? ` to ${a.target}` : ''}`
  }
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** The API server's reason for a refused call, shortened. */
async function apiError(res: Response, what: string): Promise<Error> {
  const body = await res.json().catch(() => null) as { message?: string } | null
  return new Error(`${what}: HTTP ${res.status}${body?.message ? ` — ${body.message.slice(0, 300)}` : ''}`)
}

function planAction(a: RuleAction, rule: Rule, ev: AutomationEvent, actor: Actor, deps: ExecDeps): Planned | Promise<Planned> {
  switch (a.kind) {
    case 'start-workflow':
      return planWorkflow(a, rule, ev, actor, deps)
    case 'open-issue':
      return planIssue(a, rule, ev, actor, deps)
    case 'notify':
      return planNotify(a, rule, ev, actor, deps)
    case 'rollback':
      return a.mode === 'abort-rollout' ? planAbort(a, rule, ev, actor, deps) : planRepromote(a, rule, ev, actor, deps)
  }
}

/* ─────────────────────────── start a workflow template ─────────────────────────── */

/**
 * The Workflow a rule submits: a reference to the template (never an inline
 * spec — the platform's Kyverno policy refuses those in workload namespaces),
 * the rendered parameters, the template label Argo's own UI groups by, and the
 * rule that started it. No service account is named: it runs as the
 * namespace's `adhar-workflow`, like any run started from the catalogue.
 */
export function workflowManifest(a: Extract<RuleAction, { kind: 'start-workflow' }>, ruleId: string, ev: AutomationEvent): Record<string, unknown> {
  const parameters = Object.entries(a.parameters ?? {}).map(([name, v]) => ({ name, value: renderTemplate(v, ev) }))
  return {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'Workflow',
    metadata: {
      generateName: `${a.template.slice(0, 50)}-`,
      namespace: a.namespace,
      labels: {
        [a.clusterTemplate ? 'workflows.argoproj.io/cluster-workflow-template' : 'workflows.argoproj.io/workflow-template']: a.template,
        'adhar.io/reason': 'automation',
      },
      annotations: { [CAUSED_BY_ANNOTATION]: ruleId },
    },
    spec: {
      workflowTemplateRef: { name: a.template, ...(a.clusterTemplate ? { clusterScope: true } : {}) },
      ...(parameters.length ? { arguments: { parameters } } : {}),
    },
  }
}

function planWorkflow(a: Extract<RuleAction, { kind: 'start-workflow' }>, rule: Rule, ev: AutomationEvent, actor: Actor, deps: ExecDeps): Plan {
  const body = workflowManifest(a, rule.id, ev)
  const path = `${ARGO_API}/namespaces/${enc(a.namespace)}/workflows`
  return {
    summary: summaryOf(a),
    checks: workflowChecks(a),
    request: { method: 'POST', path, body },
    async perform() {
      const res = await deps.k8s(actor, path, { method: 'POST', body: JSON.stringify(body), headers: JSON_CT })
      if (!res.ok) throw await apiError(res, 'Argo refused the run')
      const made = await res.json() as { metadata?: { name?: string } }
      const name = made.metadata?.name ?? '?'
      const q = new URLSearchParams({ section: 'workflow-runs', run: `${a.namespace}/${name}` })
      return { ref: { label: `${a.namespace}/${name}`, href: `/platform?${q}` } }
    },
  }
}

/* ─────────────────────────── open a Plane work item ─────────────────────────── */

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

export function issueBody(
  a: Extract<RuleAction, { kind: 'open-issue' }>,
  rule: Rule,
  ev: AutomationEvent,
): { name: string; description_html: string; priority: string } {
  const name = renderTemplate(a.title || '{{title}}', ev, 200) || ev.title.slice(0, 200)
  const rows: Array<[string, string | undefined]> = [
    ['Event', `${ev.type} · ${ev.outcome}`],
    ['Application', ev.application],
    ['Environment', ev.environment],
    ['Namespace', ev.namespace],
    ['Revision', ev.revision],
    ['When', ev.at],
  ]
  const html = [
    `<p>${esc(ev.description ?? ev.title)}</p>`,
    `<ul>${rows.filter(([, v]) => v).map(([k, v]) => `<li><strong>${esc(k)}:</strong> ${esc(v!)}</li>`).join('')}</ul>`,
    `<p>Opened by the automation rule “${esc(rule.name)}”.</p>`,
  ].join('')
  return { name, description_html: html, priority: a.priority ?? 'medium' }
}

function planIssue(a: Extract<RuleAction, { kind: 'open-issue' }>, rule: Rule, ev: AutomationEvent, actor: Actor, deps: ExecDeps): Planned {
  const summary = summaryOf(a)
  const plane = deps.plane(actor.org)
  if (!plane) return { summary, refusal: 'Plane is not connected to this console (no Plane URL or API key).' }
  const body = issueBody(a, rule, ev)
  return {
    summary: `${summary}: “${body.name}”`,
    checks: [],
    request: { method: 'POST', path: `plane:/workspaces/${actor.org}/projects/${a.project}/issues/`, body },
    async perform() {
      const issue = await plane.createIssue(a.project, body)
      return { ref: { label: issue.sequence_id ? `#${issue.sequence_id}` : 'work item', href: plane.issueUrl(a.project, issue.id) || undefined } }
    },
  }
}

/* ─────────────────────────── notify ─────────────────────────── */

const BAD = new Set(['failed', 'degraded', 'aborted', 'firing', 'dropped'])

export function notificationDoc(
  a: Extract<RuleAction, { kind: 'notify' }>,
  rule: Rule,
  ev: AutomationEvent,
  audience: string[] | undefined,
  at: string,
): NotificationDoc {
  const bad = BAD.has(ev.outcome)
  return {
    kind: bad ? (ev.outcome === 'failed' || ev.outcome === 'degraded' ? 'error' : 'warning') : 'success',
    source: 'system',
    title: renderTemplate(a.title || '{{title}}', ev, 200) || ev.title.slice(0, 200),
    description: `${ev.description ? `${ev.description.slice(0, 600)}\n` : ''}From the automation rule “${rule.name}”.`,
    ...(ev.href ? { href: ev.href } : {}),
    // One notification per (rule, event) however often it is asked for.
    key: `automation:${rule.id}:${ev.id}`.slice(0, 500),
    severity: a.severity ?? (bad ? 'high' : 'low'),
    actor: { id: 'automation', label: `Automation · ${rule.name}` },
    target: { type: 'automation-rule', id: rule.id, label: rule.name },
    ...(audience ? { audience } : {}),
    at,
  }
}

async function planNotify(a: Extract<RuleAction, { kind: 'notify' }>, rule: Rule, ev: AutomationEvent, actor: Actor, deps: ExecDeps): Promise<Planned> {
  const summary = summaryOf(a)
  let audience: string[] | undefined
  if (a.audience === 'owner') audience = [actor.identity.user.id]
  else if (a.audience === 'team') {
    if (rule.scope.kind !== 'team') return { summary, refusal: 'Only a team-scoped rule can notify its team.' }
    const members = await deps.teamMembers(actor.org, rule.scope.team)
    if (members === null) throw new Error(`the members of team "${rule.scope.team}" could not be read from Keycloak`)
    if (!members.length) return { summary, skip: `Team "${rule.scope.team}" has no members.` }
    audience = members
  }
  const doc = notificationDoc(a, rule, ev, audience, new Date().toISOString())
  return {
    summary: `${summary}: “${doc.title}”`,
    checks: a.audience === 'organisation' ? [broadcastCheck()] : [],
    request: {
      method: 'POST',
      path: 'notifications',
      body: { title: doc.title, audience: audience ? `${audience.length} people` : 'everyone in the organisation' },
    },
    async perform() {
      const id = await deps.notify(actor.tenant, doc)
      if (!id) throw new Error('the notification could not be written (no database?)')
      return { detail: audience ? `Sent to ${audience.length} ${audience.length === 1 ? 'person' : 'people'}.` : 'Sent to the organisation.' }
    },
  }
}

/* ─────────────────────────── roll back: abort the rollout ─────────────────────────── */

interface RolloutLike {
  metadata?: { name?: string; namespace?: string }
  status?: { abort?: boolean; currentPodHash?: string; stableRS?: string; phase?: string }
}

/** Which rollout an abort targets: the explicit one, the event's, or the one deploy's app runs as. */
async function rolloutTarget(
  a: Extract<RuleAction, { kind: 'rollback' }>,
  ev: AutomationEvent,
  actor: Actor,
  deps: ExecDeps,
): Promise<{ namespace: string; name: string } | string> {
  if (a.target) {
    const [namespace, name] = a.target.split('/')
    return { namespace, name }
  }
  if (ev.subject?.rollout) return ev.subject.rollout
  if (!ev.namespace || !ev.application) return 'The event names no rollout, and no application and namespace to find one by.'
  const res = await deps.k8s(actor, `${ARGO_API}/namespaces/${enc(ev.namespace)}/rollouts`, {
    search: `?${new URLSearchParams({ labelSelector: `adhar.io/application=${ev.application}`, limit: '5' })}`,
  })
  if (!res.ok) throw await apiError(res, `Listing rollouts in ${ev.namespace}`)
  const items = ((await res.json()) as { items?: RolloutLike[] }).items ?? []
  if (!items.length) return `${ev.application} has no Argo Rollout in ${ev.namespace} — it deploys as a plain Deployment, which has nothing to abort.`
  if (items.length > 1) return `${ev.application} has ${items.length} rollouts in ${ev.namespace}; name the one to abort as the target.`
  return { namespace: ev.namespace, name: items[0].metadata?.name ?? '' }
}

async function planAbort(a: Extract<RuleAction, { kind: 'rollback' }>, _rule: Rule, ev: AutomationEvent, actor: Actor, deps: ExecDeps): Promise<Planned> {
  const t = await rolloutTarget(a, ev, actor, deps)
  if (typeof t === 'string') return { summary: summaryOf(a), refusal: t }
  const summary = `Abort the rollout ${t.namespace}/${t.name}: traffic goes back to the stable version`
  const path = `${ARGO_API}/namespaces/${enc(t.namespace)}/rollouts/${enc(t.name)}`
  const res = await deps.k8s(actor, path)
  if (res.status === 404) return { summary, refusal: `The rollout ${t.namespace}/${t.name} does not exist.` }
  if (res.status === 403) return { summary, refusal: `The rule's identity may not read the rollout ${t.namespace}/${t.name}.` }
  if (!res.ok) throw await apiError(res, `Reading the rollout ${t.namespace}/${t.name}`)
  const r = await res.json() as RolloutLike
  if (r.status?.abort) return { summary, skip: 'The rollout is already aborted.' }
  if (r.status?.currentPodHash && r.status.currentPodHash === r.status.stableRS) {
    return { summary, skip: 'Nothing to abort: the stable revision is the one serving.' }
  }
  const body = { status: { abort: true } }
  return {
    summary,
    checks: abortChecks(t.namespace, t.name),
    request: { method: 'PATCH', path: `${path}/status`, body },
    async perform() {
      const p = await deps.k8s(actor, `${path}/status`, { method: 'PATCH', body: JSON.stringify(body), headers: MERGE })
      if (!p.ok) throw await apiError(p, 'The abort was refused')
      const q = new URLSearchParams({ section: 'rollouts', app: `${t.namespace}/${ev.application ?? t.name}` })
      return { ref: { label: `${t.namespace}/${t.name}`, href: `/deliver?${q}` } }
    },
  }
}

/* ─────────────────────────── roll back: re-promote the previous freight ─────────────────────────── */

interface FreightRef {
  name?: string
  origin?: { kind?: string; name?: string }
}
interface StageLike {
  status?: { freightHistory?: Array<{ id?: string; items?: Record<string, FreightRef> }> }
}

/**
 * The freight a stage held for `app` before the current one: the first entry
 * in its history (newest first) whose freight for that warehouse differs. A
 * project Stage is SHARED by every application (one item per warehouse), so
 * "the previous collection" would roll back whichever app promoted last — the
 * comparison is per warehouse. With no `app`, a single-warehouse stage's only
 * warehouse is meant.
 */
export function previousFreight(stage: StageLike, app: string | undefined): { warehouse: string; current: string; previous: string } | string {
  const history = stage.status?.freightHistory ?? []
  if (!history.length) return 'The stage has held no freight yet.'
  const head = history[0].items ?? {}
  const warehouses = Object.values(head).map((f) => f.origin?.name).filter((x): x is string => Boolean(x))
  const warehouse = app ?? (warehouses.length === 1 ? warehouses[0] : undefined)
  if (!warehouse) return 'The stage holds freight from several warehouses and the event names no application: name one.'
  const itemOf = (items?: Record<string, FreightRef>) => Object.values(items ?? {}).find((f) => f.origin?.name === warehouse)?.name
  const current = itemOf(head)
  if (!current) return `The stage holds no freight from the ${warehouse} warehouse.`
  for (const entry of history.slice(1)) {
    const prev = itemOf(entry.items)
    if (prev && prev !== current) return { warehouse, current, previous: prev }
  }
  return `The stage has held no earlier freight of ${warehouse} to go back to.`
}

async function planRepromote(a: Extract<RuleAction, { kind: 'rollback' }>, rule: Rule, ev: AutomationEvent, actor: Actor, deps: ExecDeps): Promise<Planned> {
  let project: string, stage: string
  if (a.target) [project, stage] = a.target.split('/')
  else if (ev.subject?.stage) ({ project, name: stage } = ev.subject.stage)
  else return { summary: summaryOf(a), refusal: 'The event names no Kargo stage; give the rollback a target.' }
  const res = await deps.k8s(actor, `${KARGO_API}/namespaces/${enc(project)}/stages/${enc(stage)}`)
  if (res.status === 404) return { summary: summaryOf(a), refusal: `The stage ${project}/${stage} does not exist.` }
  if (res.status === 403) return { summary: summaryOf(a), refusal: `The rule's identity may not read the stage ${project}/${stage}.` }
  if (!res.ok) throw await apiError(res, `Reading the stage ${project}/${stage}`)
  const prev = previousFreight(await res.json() as StageLike, ev.application)
  if (typeof prev === 'string') return { summary: summaryOf(a), refusal: prev }
  const summary = `Re-promote ${prev.warehouse}'s previous freight ${prev.previous.slice(0, 7)} to ${stage} (now ${prev.current.slice(0, 7)})`
  const body = {
    apiVersion: 'kargo.akuity.io/v1alpha1',
    kind: 'Promotion',
    metadata: { generateName: `${stage}-`, namespace: project, annotations: { [CAUSED_BY_ANNOTATION]: rule.id } },
    spec: { stage, freight: prev.previous },
  }
  const path = `${KARGO_API}/namespaces/${enc(project)}/promotions`
  return {
    summary,
    checks: promoteChecks(project, stage),
    request: { method: 'POST', path, body },
    async perform() {
      const p = await deps.k8s(actor, path, { method: 'POST', body: JSON.stringify(body), headers: JSON_CT })
      if (!p.ok) throw await apiError(p, 'Kargo refused the promotion')
      const made = await p.json() as { metadata?: { name?: string } }
      return { ref: { label: `${project}/${made.metadata?.name ?? stage}`, href: '/deliver?section=releases' } }
    },
  }
}
