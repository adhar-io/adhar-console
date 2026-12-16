import type { AccessCheck } from '@adhar/auth/server'
import type { K8sIdentity } from '../k8s/gateway.ts'
import { teamsOf } from '../tenancy/org-access.ts'
import { describeCheck, mayManage, mayView, saveChecks } from './authz.ts'
import { type AutomationStore, type IdentityDeps, resolveOwner, type StoredRule } from './engine.ts'
import { type Actor, type ExecDeps, executeRule } from './executor.ts'
import {
  type AutomationEvent,
  eventSummary,
  explainMismatch,
  OUTCOMES,
  parseEvent,
  parseRule,
  type PlatformRule,
  type RuleInput,
  type RuleScope,
  type RunRecord,
  runStatusOf,
  sampleEvent,
  TEMPLATE_VARS,
  TRIGGER_TYPES,
  type TriggerType,
} from './model.ts'

/**
 * `/api/automation/*` — platform automation rules, their run history, dry runs.
 *
 *   GET    /status                        what the engine can do here, and what the caller may manage
 *   GET    /rules                         the organisation's rules                     member
 *   POST   /rules                         create                                       manage scope + save checks
 *   GET    /rules/:id                                                                   member
 *   PUT    /rules/:id                     replace (the saver becomes the owner)         manage old AND new scope + save checks
 *   DELETE /rules/:id                                                                   manage
 *   POST   /rules/:id/enabled             {enabled}  (enabling re-binds the owner)      manage (+ save checks when enabling)
 *   POST   /rules/:id/dry-run             {eventId? | event? | sample?, as?}            manage
 *   POST   /dry-run                       {rule, eventId? | event? | sample?}           manage the draft's scope
 *   POST   /rules/:id/run                 {eventId}  acts NOW, as the caller            manage
 *   GET    /runs                          ?rule=&status=&limit=&offset=                member
 *   GET    /runs/:id                                                                    member
 *   GET    /events                        ?type=&limit=  recent real events            member
 *   GET    /samples                       a sample event of each type                   signed in
 *
 * Rules and runs are the organisation's: they live in the console's tenant
 * store as `console.automation-rule` / `console.automation-run` documents —
 * `console.*` kinds are refused by `/api/store`, so nothing but these routes
 * (and the engine) can write them, and a rule's bound owner cannot be forged.
 *
 * Membership decisions that WRITE use the caller's groups read live from
 * Keycloak (a token can be half an hour old); Keycloak being unreachable is a
 * 503, never a pass. Authorization questions about the cluster are asked as
 * the caller (`authorize`, the same SSAR and cache as the browser's <Can>).
 * A manual run acts as the CALLER; a dry run of a saved rule asks as its
 * OWNER (what an unattended firing would do) unless `as: "caller"`.
 */

export interface RequestCtx {
  user: { id: string; name: string; email?: string; username?: string; groups?: string[] }
  tenant: string
  /** The active organisation's slug; null for a personal tenant. */
  org: string | null
  refreshedCookie?: string
}

export interface HandlerDeps {
  context(req: Request): Promise<RequestCtx | null>
  identity(req: Request): Promise<K8sIdentity | null>
  /** The caller's groups from Keycloak now; throws when it cannot be asked. */
  liveGroups(userId: string, tokenGroups: string[]): Promise<string[]>
  /** One authorization question as the caller (the gateway's `authorize`). */
  authorize(req: Request, check: AccessCheck, id: K8sIdentity): Promise<boolean>
  store: AutomationStore
  exec: ExecDeps
  identityDeps: IdentityDeps
  audit(
    tenant: string,
    actor: { id: string; name: string },
    action: string,
    target: { type: string; id: string; label: string },
    req: Request,
    meta: Record<string, unknown>,
  ): Promise<void>
  status(): Record<string, unknown>
  now(): number
  newId(): string
}

const json = (body: unknown, status = 200, cookie?: string) => {
  const res = Response.json(body, { status })
  if (cookie) res.headers.append('set-cookie', cookie)
  return res
}
const err = (status: number, error: string, detail: string, cookie?: string) => json({ error, detail }, status, cookie)
const RULE_ID = /^rule-[A-Za-z0-9-]{1,80}$/
const RUN_ID = /^(run|manual)-[A-Za-z0-9-]{1,80}$/
const EVENT_ID = /^ev-[0-9a-f]{40}$/

async function body(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const b = await req.json()
    return b && typeof b === 'object' && !Array.isArray(b) ? b as Record<string, unknown> : null
  } catch {
    return null
  }
}

export async function handleAutomation(req: Request, subpath: string, deps: HandlerDeps): Promise<Response> {
  const method = req.method.toUpperCase()
  const parts = subpath.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean)
  const ctx = await deps.context(req)
  if (!ctx) return err(401, 'unauthenticated', 'Sign in first.')
  const c = ctx.refreshedCookie
  if (parts[0] === 'samples' && method === 'GET') {
    return json(
      { items: TRIGGER_TYPES.map((t) => sampleEvent(t, { organisation: ctx.org ?? undefined })), outcomes: OUTCOMES, variables: TEMPLATE_VARS },
      200,
      c,
    )
  }
  if (!ctx.org) return err(403, 'no_organisation', 'Automation rules belong to an organisation: switch to one first.', c)
  const org = ctx.org
  const tokenGroups = ctx.user.groups ?? []
  if (!mayView(tokenGroups, org)) return err(403, 'not_a_member', `You are not a member of "${org}".`, c)

  const live = async (): Promise<string[] | Response> => {
    try {
      return await deps.liveGroups(ctx.user.id, tokenGroups)
    } catch (e) {
      return err(503, 'directory_unavailable', `Keycloak could not be asked about your membership: ${e instanceof Error ? e.message : e}`, c)
    }
  }
  const manageOr403 = async (scope: RuleScope): Promise<string[] | Response> => {
    const groups = await live()
    if (groups instanceof Response) return groups
    const d = mayManage(groups, org, scope)
    return d.ok ? groups : err(403, 'not_allowed', d.detail, c)
  }
  const loadRule = async (id: string): Promise<StoredRule | Response> => {
    if (!RULE_ID.test(id)) return err(400, 'invalid_id', 'Not a rule id.', c)
    const r = await deps.store.getRule(ctx.tenant, id)
    return r ?? err(404, 'not_found', 'No such rule.', c)
  }

  /* ── status ── */
  if (parts[0] === 'status' && method === 'GET') {
    return json({ ...deps.status(), org, admin: mayManage(tokenGroups, org, { kind: 'organisation' }).ok, teams: teamsOf(tokenGroups, org) }, 200, c)
  }

  /* ── rules ── */
  if (parts[0] === 'rules') {
    if (parts.length === 1 && method === 'GET') {
      const items = (await deps.store.listRules(ctx.tenant)).filter((r) => r.data.organisation === org)
      return json({ items: items.map((r) => ({ id: r.id, rule: r.data, canManage: mayManage(tokenGroups, org, r.data.scope).ok })) }, 200, c)
    }
    if (parts.length === 1 && method === 'POST') return saveRule(req, ctx, deps, null)
    const id = parts[1] ?? ''
    if (parts.length === 2) {
      if (method === 'GET') {
        const r = await loadRule(id)
        if (r instanceof Response) return r
        return json({ id: r.id, rule: r.data, canManage: mayManage(tokenGroups, org, r.data.scope).ok }, 200, c)
      }
      if (method === 'PUT') {
        const r = await loadRule(id)
        if (r instanceof Response) return r
        return saveRule(req, ctx, deps, r)
      }
      if (method === 'DELETE') {
        const r = await loadRule(id)
        if (r instanceof Response) return r
        const g = await manageOr403(r.data.scope)
        if (g instanceof Response) return g
        await deps.store.deleteRule(ctx.tenant, r.id)
        await deps.audit(ctx.tenant, ctx.user, 'automation-rule.delete', { type: 'automation-rule', id: r.id, label: r.data.name }, req, {})
        return json({ ok: true }, 200, c)
      }
    }
    if (parts.length === 3 && method === 'POST') {
      const r = await loadRule(id)
      if (r instanceof Response) return r
      if (parts[2] === 'enabled') {
        const b = await body(req)
        if (!b || typeof b.enabled !== 'boolean') return err(400, 'invalid_body', 'Send {"enabled": true|false}.', c)
        if (b.enabled) return saveRule(req, ctx, deps, r, { ...r.data, enabled: true })
        const g = await manageOr403(r.data.scope)
        if (g instanceof Response) return g
        const next: PlatformRule = { ...r.data, enabled: false, version: r.data.version + 1, savedAt: new Date(deps.now()).toISOString() }
        await deps.store.putRule(ctx.tenant, r.id, next, ctx.user.id)
        await deps.audit(ctx.tenant, ctx.user, 'automation-rule.disable', { type: 'automation-rule', id: r.id, label: r.data.name }, req, {})
        return json({ id: r.id, rule: next, canManage: true }, 200, c)
      }
      if (parts[2] === 'dry-run') {
        const g = await manageOr403(r.data.scope)
        if (g instanceof Response) return g
        const b = (await body(req)) ?? {}
        const ev = await eventFor(b, ctx, deps, r.data.trigger.type)
        if (ev instanceof Response) return ev
        const asCaller = b.as === 'caller'
        return dryRun(req, ctx, deps, { id: r.id, ...r.data }, ev, asCaller ? 'caller' : 'owner')
      }
      if (parts[2] === 'run') {
        const g = await manageOr403(r.data.scope)
        if (g instanceof Response) return g
        const b = (await body(req)) ?? {}
        if (typeof b.eventId !== 'string' || !EVENT_ID.test(b.eventId)) {
          return err(400, 'invalid_body', 'Run a rule against a recorded event: send {"eventId"}.', c)
        }
        // Only an event the platform recorded — never one the client describes.
        const ev = await deps.store.getEvent(ctx.tenant, b.eventId)
        if (!ev) return err(404, 'not_found', 'No such recorded event.', c)
        // The actions are written for the rule's own trigger: an event it would
        // never select fills their templates with the wrong things.
        const mismatch = explainMismatch({ ...r.data, enabled: true }, ev)
        if (mismatch) return err(409, 'event_not_selected', `This rule would not fire on that event: ${mismatch}`, c)
        return runNow(req, ctx, deps, r, ev)
      }
    }
    return err(405, 'method_not_allowed', `${method} is not served here.`, c)
  }

  if (parts[0] === 'dry-run' && parts.length === 1 && method === 'POST') {
    const b = (await body(req)) ?? {}
    const p = parseRule(b.rule)
    if (!p.ok) return err(400, 'invalid_rule', p.detail, c)
    const g = await manageOr403(p.value.scope)
    if (g instanceof Response) return g
    const ev = await eventFor(b, ctx, deps, p.value.trigger.type)
    if (ev instanceof Response) return ev
    const draft = {
      id: typeof b.id === 'string' && RULE_ID.test(b.id) ? b.id : 'rule-draft',
      ...p.value,
      owner: { id: ctx.user.id, name: ctx.user.name },
      organisation: org,
      version: 0,
      savedAt: '',
    }
    return dryRun(req, ctx, deps, draft, ev, 'caller')
  }

  /* ── runs ── */
  if (parts[0] === 'runs' && method === 'GET') {
    if (parts.length === 1) {
      const q = new URL(req.url).searchParams
      const ruleId = q.get('rule') ?? undefined
      if (ruleId && !RULE_ID.test(ruleId)) return err(400, 'invalid_query', 'rule is not a rule id.', c)
      const status = q.get('status') ?? undefined
      if (status && !['running', 'succeeded', 'partial', 'failed', 'refused', 'skipped'].includes(status)) {
        return err(400, 'invalid_query', 'Unknown status.', c)
      }
      const limit = Math.min(200, Math.max(1, Number(q.get('limit') ?? 50) || 50))
      const offset = Math.max(0, Number(q.get('offset') ?? 0) || 0)
      const page = await deps.store.listRuns(ctx.tenant, { ruleId, status, limit, offset })
      return json({ items: page.items.map((r) => ({ id: r.id, ...r.data })), total: page.total }, 200, c)
    }
    if (parts.length === 2) {
      if (!RUN_ID.test(parts[1])) return err(400, 'invalid_id', 'Not a run id.', c)
      const hit = await deps.store.getRun(ctx.tenant, parts[1])
      return hit ? json({ id: parts[1], ...hit }, 200, c) : err(404, 'not_found', 'No such run.', c)
    }
  }

  /* ── recent events ── */
  if (parts[0] === 'events' && parts.length === 1 && method === 'GET') {
    const q = new URL(req.url).searchParams
    const type = q.get('type') ?? undefined
    if (type && !TRIGGER_TYPES.includes(type as TriggerType)) return err(400, 'invalid_query', 'Unknown event type.', c)
    const limit = Math.min(100, Math.max(1, Number(q.get('limit') ?? 30) || 30))
    const items = await deps.store.listEvents(ctx.tenant, { type, limit })
    return json({ items: items.map((e) => ({ docId: e.id, event: e.data })) }, 200, c)
  }

  return err(404, 'not_found', 'Unknown automation route.', c)
}

/**
 * The event a dry run is against: a recorded one (`eventId`), a sample of the
 * rule's trigger type (`type`, or nothing), or one the client describes
 * (`event`, re-validated field by field — a dry run does nothing, so a
 * described event can at most make the plan say something untrue about itself).
 */
async function eventFor(b: Record<string, unknown>, ctx: RequestCtx, deps: HandlerDeps, ruleType: TriggerType): Promise<AutomationEvent | Response> {
  if (typeof b.eventId === 'string') {
    if (!EVENT_ID.test(b.eventId)) return err(400, 'invalid_body', 'eventId is not a recorded event id.')
    const ev = await deps.store.getEvent(ctx.tenant, b.eventId)
    return ev ?? err(404, 'not_found', 'No such recorded event.')
  }
  if (b.event !== undefined) {
    const ev = parseEvent(b.event)
    return ev ?? err(400, 'invalid_event', 'The event is not a valid automation event.')
  }
  const type = (typeof b.type === 'string' ? b.type : ruleType) as TriggerType
  if (!TRIGGER_TYPES.includes(type)) return err(400, 'invalid_body', 'Say which event to dry-run against: eventId, event, or type for a sample.')
  return sampleEvent(type, { organisation: ctx.org ?? undefined })
}

async function saveRule(req: Request, ctx: RequestCtx, deps: HandlerDeps, existing: StoredRule | null, prepared?: PlatformRule): Promise<Response> {
  const c = ctx.refreshedCookie
  const org = ctx.org!
  let input: RuleInput
  if (prepared) input = prepared
  else {
    const p = parseRule(await body(req))
    if (!p.ok) return err(400, 'invalid_rule', p.detail, c)
    input = p.value
  }
  let groups: string[]
  try {
    groups = await deps.liveGroups(ctx.user.id, ctx.user.groups ?? [])
  } catch (e) {
    return err(503, 'directory_unavailable', `Keycloak could not be asked about your membership: ${e instanceof Error ? e.message : e}`, c)
  }
  // Moving a rule between scopes needs the right to manage BOTH.
  for (const scope of existing ? [existing.data.scope, input.scope] : [input.scope]) {
    const d = mayManage(groups, org, scope)
    if (!d.ok) return err(403, 'not_allowed', d.detail, c)
  }
  // The saver becomes the rule's identity: they must pass, as themselves,
  // every question the actions can be asked before an event exists.
  if (input.enabled) {
    const id = await deps.identity(req)
    if (!id) return err(401, 'unauthenticated', 'Sign in first.', c)
    const denied: string[] = []
    for (const a of input.actions) {
      for (const check of saveChecks(a)) {
        if (!(await deps.authorize(req, check, id))) denied.push(describeCheck(check))
      }
    }
    if (denied.length) {
      return err(
        403,
        'actions_not_allowed',
        `This rule acts as you when it fires, and you may not: ${[...new Set(denied)].join('; ')}. Change the action or save it paused.`,
        c,
      )
    }
  }
  const rule: PlatformRule = {
    name: input.name,
    ...(input.description ? { description: input.description } : {}),
    enabled: input.enabled,
    scope: input.scope,
    trigger: input.trigger,
    actions: input.actions,
    maxPerHour: input.maxPerHour,
    owner: {
      id: ctx.user.id,
      name: ctx.user.name,
      ...(ctx.user.username ? { username: ctx.user.username } : {}),
      ...(ctx.user.email ? { email: ctx.user.email } : {}),
    },
    organisation: org,
    version: (existing?.data.version ?? 0) + 1,
    savedAt: new Date(deps.now()).toISOString(),
  }
  const id = existing?.id ?? `rule-${deps.newId()}`
  await deps.store.putRule(ctx.tenant, id, rule, ctx.user.id)
  await deps.audit(
    ctx.tenant,
    ctx.user,
    existing ? 'automation-rule.update' : 'automation-rule.create',
    { type: 'automation-rule', id, label: rule.name },
    req,
    {
      trigger: rule.trigger.type,
      actions: rule.actions.map((a) => a.kind),
      scope: rule.scope.kind === 'team' ? `team:${rule.scope.team}` : 'organisation',
      enabled: rule.enabled,
    },
  )
  return json({ id, rule, canManage: true }, existing ? 200 : 201, c)
}

async function dryRun(
  req: Request,
  ctx: RequestCtx,
  deps: HandlerDeps,
  rule: PlatformRule & { id: string },
  ev: AutomationEvent,
  as: 'owner' | 'caller',
): Promise<Response> {
  const c = ctx.refreshedCookie
  const base = { event: ev, matches: explainMismatch({ ...rule, enabled: true }, ev) === null, mismatch: explainMismatch({ ...rule, enabled: true }, ev) }
  let actor: Actor
  if (as === 'owner') {
    const owner = await resolveOwner(rule, deps.identityDeps)
    if (!owner.ok) return json({ ...base, as, actor: rule.owner.name, refused: owner.reason, actions: [] }, 200, c)
    actor = { identity: owner.identity, as: 'owner', org: rule.organisation, tenant: ctx.tenant }
  } else {
    const id = await deps.identity(req)
    if (!id) return err(401, 'unauthenticated', 'Sign in first.', c)
    actor = { identity: id, as: 'caller', org: rule.organisation, tenant: ctx.tenant }
  }
  // dryRun: true — the executor plans and asks, and never acts.
  const actions = await executeRule(rule, ev, actor, deps.exec, { dryRun: true })
  return json({ ...base, as, actor: actor.identity.user.name, actions }, 200, c)
}

async function runNow(req: Request, ctx: RequestCtx, deps: HandlerDeps, r: StoredRule, ev: AutomationEvent): Promise<Response> {
  const c = ctx.refreshedCookie
  const id = await deps.identity(req)
  if (!id) return err(401, 'unauthenticated', 'Sign in first.', c)
  const actor: Actor = { identity: id, as: 'caller', org: r.data.organisation, tenant: ctx.tenant }
  const runId = `manual-${deps.newId()}`
  const startedAt = new Date(deps.now()).toISOString()
  const actions = await executeRule({ id: r.id, ...r.data }, ev, actor, deps.exec, { dryRun: false })
  const record: RunRecord = {
    ruleId: r.id,
    ruleName: r.data.name,
    ruleVersion: r.data.version,
    trigger: 'manual',
    event: eventSummary(ev),
    actor: { id: ctx.user.id, name: ctx.user.name, as: 'caller' },
    status: runStatusOf(actions),
    actions,
    startedAt,
    finishedAt: new Date(deps.now()).toISOString(),
  }
  await deps.store.putRun(ctx.tenant, runId, record)
  await deps.audit(ctx.tenant, ctx.user, 'automation-rule.run', { type: 'automation-rule', id: r.id, label: r.data.name }, req, {
    event: ev.id,
    status: record.status,
  })
  return json({ id: runId, ...record }, 200, c)
}
