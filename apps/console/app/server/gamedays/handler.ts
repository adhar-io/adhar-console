import type { AccessCheck, ConsolePermission } from '@adhar/auth/server'
import { authorize, permissionDenied, requirePermission } from '../k8s/access.ts'
import { apiServerFetch, audit, type K8sIdentity, resolveIdentity } from '../k8s/gateway.ts'
import { getRequestUser } from '../request-user.ts'
import { getK8sServiceToken } from '../tool-registry.ts'
import { openStore, writeAudit } from '../workspace/store.ts'
import { argoClient, argoErrorText, argoPath, type ArgoMode } from '../workflows/argo-server.ts'
import { nodesOf, type WfObject } from '../workflows/model.ts'
import {
  addAddendum,
  editDraft,
  finalizeReport,
  type GameDayReport,
  LABEL_CHAOS_GAMEDAY,
  LABEL_PLAN,
  linkActionItem,
  NOTES_KIND,
  planOf,
  REPORT_KIND,
  REPORTS_TENANT,
  type ScribeNote,
  verifyReport,
  type WfLike,
  type WfNodeLike,
} from './report-model.ts'
import {
  GAMEDAYS_APPROVE_PLAN,
  GAMEDAYS_RUN_PRODUCTION,
  parseSafety,
  permissionFor,
  readSettings,
  SETTINGS_CONFIGMAP,
  SETTINGS_NAMESPACE,
  settingsPatch,
  startRefusal,
} from './safety.ts'

/**
 * `/api/gamedays/*` — the console's BFF for game days (design 0026 §8.5, §8.8).
 *
 *   GET  /capabilities                               signed in
 *   GET  /safety                                     signed in (the lever banner is for everyone)
 *   PUT  /safety              {safetyLever, reason…} chaosSafetyLever / chaos settings permission
 *   POST /plans/:ns/:name/start        {dryRun?}     create workflows in :ns + Owner/Coordinator
 *   POST /plans/:ns/:name/approve-production         gameday-plans approve (D-14)
 *   GET  /runs/:ns/:name/notes                       get workflows
 *   POST /runs/:ns/:name/notes  {text, tags?, image?} get workflows (any participant may scribe)
 *   POST /runs/:ns/:name/abort  {reason}             patch workflows (any participant)
 *   POST /runs/:ns/:name/checkpoint {nodeId, decision, note?}  update workflows + approver policy
 *   GET  /reports?namespace=                         list workflows in namespace
 *   GET  /reports/:id                                get workflows in the report's namespace
 *   PUT  /reports/:id   {summary?, retro?}           get workflows + Owner/Coordinator/Scribe; drafts only
 *   POST /reports/:id/finalize                       patch workflows + Owner
 *   POST /reports/:id/addenda   {text}               get workflows + a participant role; finalized only
 *   POST /reports/:id/action-items {title, tracker, url, ref, source?}   get workflows
 *
 * Order in every route: path validated → signed in → ONE SSAR as the user →
 * upstream. Runs are started, stopped and decided AS THE USER (the gateway;
 * argo-server for the checkpoint `set`), so the console adds no privilege.
 * Abort is always `spec.shutdown: Stop` — never Terminate, which skips the
 * revert exit handler and can strand a fault. The one write as the console's
 * ServiceAccount is the settings ConfigMap (and a production approval on the
 * XR's status subresource), each behind a console permission.
 */

/* ─────────────────────────── routes ─────────────────────────── */

const DNS = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
const NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/
const REPORT_ID = /^([a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?)\.([a-z0-9][-a-z0-9.]{0,251})$/

export type Route =
  | { op: 'capabilities' }
  | { op: 'safety.get' }
  | { op: 'safety.put' }
  | { op: 'plan.start'; namespace: string; name: string }
  | { op: 'plan.approve'; namespace: string; name: string }
  | { op: 'notes.list' | 'notes.add' | 'run.abort' | 'run.checkpoint'; namespace: string; name: string }
  | { op: 'reports.list' }
  | { op: 'report.get' | 'report.edit' | 'report.finalize' | 'report.addendum' | 'report.action'; id: string; namespace: string }

export function matchRoute(method: string, subpath: string): { route: Route } | { status: number; error: string; detail: string } {
  const m = method.toUpperCase()
  const parts = subpath.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean).map(decodeURIComponent)
  const nf = { status: 404, error: 'not_found', detail: 'Unknown game-day endpoint.' }
  const mna = { status: 405, error: 'method_not_allowed', detail: `${m} is not allowed here.` }
  const one = (want: string, route: Route) => (m === want ? { route } : mna)
  const [a, b, c, d] = parts
  if (a === 'capabilities' && parts.length === 1) return one('GET', { op: 'capabilities' })
  if (a === 'safety' && parts.length === 1) return m === 'GET' ? { route: { op: 'safety.get' } } : m === 'PUT' ? { route: { op: 'safety.put' } } : mna
  if ((a === 'plans' || a === 'runs') && parts.length === 4) {
    if (!DNS.test(b) || !NAME.test(c)) return { status: 400, error: 'invalid', detail: 'Namespace or name is not valid.' }
    if (a === 'plans' && d === 'start') return one('POST', { op: 'plan.start', namespace: b, name: c })
    if (a === 'plans' && d === 'approve-production') return one('POST', { op: 'plan.approve', namespace: b, name: c })
    if (a === 'runs' && d === 'notes') return m === 'GET' ? { route: { op: 'notes.list', namespace: b, name: c } } : m === 'POST' ? { route: { op: 'notes.add', namespace: b, name: c } } : mna
    if (a === 'runs' && d === 'abort') return one('POST', { op: 'run.abort', namespace: b, name: c })
    if (a === 'runs' && d === 'checkpoint') return one('POST', { op: 'run.checkpoint', namespace: b, name: c })
    return nf
  }
  if (a === 'reports') {
    if (parts.length === 1) return one('GET', { op: 'reports.list' })
    const id = REPORT_ID.exec(b ?? '')
    if (!id) return { status: 400, error: 'invalid', detail: 'Report id is not valid.' }
    const ns = id[1]
    if (parts.length === 2) return m === 'GET' ? { route: { op: 'report.get', id: b, namespace: ns } } : m === 'PUT' ? { route: { op: 'report.edit', id: b, namespace: ns } } : mna
    if (parts.length === 3 && c === 'finalize') return one('POST', { op: 'report.finalize', id: b, namespace: ns })
    if (parts.length === 3 && c === 'addenda') return one('POST', { op: 'report.addendum', id: b, namespace: ns })
    if (parts.length === 3 && c === 'action-items') return one('POST', { op: 'report.action', id: b, namespace: ns })
  }
  return nf
}

const wf = (verb: string, namespace: string): AccessCheck => ({ group: 'argoproj.io', resource: 'workflows', verb, namespace })

/** Route → the ONE SSAR asked as the user; null = signed in is enough (or a console permission decides). */
export function checkFor(route: Route, namespaceParam?: string): AccessCheck | null {
  switch (route.op) {
    case 'capabilities':
    case 'safety.get':
    case 'safety.put':
    case 'plan.approve':
      return null
    case 'plan.start':
      return wf('create', route.namespace)
    case 'notes.list':
    case 'notes.add':
    case 'report.get':
    case 'report.edit':
    case 'report.addendum':
    case 'report.action':
      return wf('get', route.namespace)
    case 'run.abort':
    case 'report.finalize':
      return wf('patch', route.namespace)
    case 'run.checkpoint':
      return wf('update', route.namespace)
    case 'reports.list':
      return namespaceParam ? wf('list', namespaceParam) : null
  }
}

/* ─────────────────────────── dependencies ─────────────────────────── */

export interface StoreLike {
  get<T>(kind: string, id: string): Promise<{ data: T } | null>
  put<T extends Record<string, unknown>>(kind: string, id: string, data: T, userId: string): Promise<unknown>
  query<T>(kind: string, q: { equals?: Array<{ path: string; value: string }>; sort?: { path: string; direction: 'asc' | 'desc' }; limit: number; offset: number }): Promise<{ items: Array<{ data: T }>; total: number }>
}

export interface GameDaysDeps {
  identity(req: Request): Promise<K8sIdentity | null>
  authorize(req: Request, check: AccessCheck, id: K8sIdentity): Promise<{ allowed: boolean; degraded: boolean }>
  permission(req: Request, perm: ConsolePermission): Promise<Response | null>
  /** The API server as the user. */
  k8s(id: K8sIdentity, path: string, init?: { method?: string; body?: string; headers?: Record<string, string>; search?: string }): Promise<Response>
  /** The API server as the console's ServiceAccount; null when it has no token. */
  service(path: string, init?: { method?: string; body?: string; headers?: Record<string, string>; search?: string }): Promise<Response | null>
  argo(id: K8sIdentity, path: string, init: { method: string; body: unknown }): Promise<{ res: Response; mode: ArgoMode }>
  store(): Promise<StoreLike | null>
  record(req: Request, actor: { id: string; name: string }, action: string, target: { type: string; id: string; label: string }, meta: Record<string, unknown>, outcome: 'success' | 'failure'): Promise<void>
  log(entry: Record<string, unknown>): void
  now(): number
  newId(): string
}

const realDeps: GameDaysDeps = {
  identity: resolveIdentity,
  authorize: async (req, check, id) => {
    const d = await authorize(req, check, { id })
    return { allowed: d.allowed, degraded: d.allowed ? false : d.degraded }
  },
  permission: (req, perm) => requirePermission(req, perm),
  k8s: (id, path, init) => apiServerFetch(id, path, init),
  service: async (path, init) => {
    const tok = getK8sServiceToken()
    return tok ? await apiServerFetch(tok, path, init) : null
  },
  argo: (id, path, init) => argoClient().fetch(id, path, init),
  store: () => openStore(REPORTS_TENANT),
  record: async (req, actor, action, target, meta, outcome) => {
    const tenant = (await getRequestUser(req).catch(() => null))?.activeTenant
    if (!tenant) return
    const store = await openStore(tenant).catch(() => null)
    if (store) await writeAudit(store, actor, action, target, req, meta, outcome).catch(() => {})
  },
  log: audit,
  now: Date.now,
  newId: () => crypto.randomUUID(),
}

/* ─────────────────────────── helpers ─────────────────────────── */

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
const fail = (status: number, error: string, detail: string) => json({ error, detail }, status)

async function readJson(req: Request): Promise<unknown> {
  const t = await req.text()
  return t.trim() ? JSON.parse(t) : {}
}

interface Who {
  id: string
  username?: string
  email?: string
  groups?: string[]
  label: string
}

const OIDC = /^oidc:/i

/**
 * May `who` act in one of `roles` per the plan's participants? A role nobody
 * is named for is open to anyone the RBAC already admits (the SSAR ran first).
 */
export function holdsRole(participants: ReadonlyArray<{ role: string; user?: string; group?: string }> | undefined, roles: readonly string[], who: Pick<Who, 'username' | 'email' | 'groups'>): boolean {
  const named = (participants ?? []).filter((p) => roles.includes(p.role))
  if (!named.length) return true
  const ids = [who.username, who.email].filter(Boolean).map((s) => s!.replace(OIDC, '').toLowerCase())
  const groups = new Set((who.groups ?? []).map((g) => g.replace(OIDC, '').replace(/^\//, '').toLowerCase()))
  return named.some((p) => (p.user && ids.includes(p.user.replace(OIDC, '').toLowerCase())) || (p.group && groups.has(p.group.replace(/^\//, '').toLowerCase())))
}

const wfPath = (ns: string, name: string) => `/apis/argoproj.io/v1alpha1/namespaces/${ns}/workflows/${encodeURIComponent(name)}`
const gdPath = (ns: string, name: string) => `/apis/platform.adhar.io/v1alpha1/namespaces/${ns}/gamedays/${encodeURIComponent(name)}`
const settingsPath = `/api/v1/namespaces/${SETTINGS_NAMESPACE}/configmaps/${SETTINGS_CONFIGMAP}`

async function asUser<T>(ctx: Ctx, path: string, what: string): Promise<T | Response> {
  const res = await ctx.deps.k8s(ctx.id, path)
  if (res.ok) return (await res.json()) as T
  await res.body?.cancel()
  if (res.status === 404) return fail(404, 'not_found', `${what}: not found.`)
  if (res.status === 401 || res.status === 403) return fail(403, 'forbidden', `Reading ${what} is not permitted.`)
  return fail(502, 'upstream_error', `The API server answered HTTP ${res.status} for ${what}.`)
}

/** A run that is a game day (by label) — anything else is not this API's to touch. */
async function loadRun(ctx: Ctx, ns: string, name: string): Promise<WfLike | Response> {
  const run = await asUser<WfLike>(ctx, wfPath(ns, name), `run ${ns}/${name}`)
  if (run instanceof Response) return run
  if (!run.metadata.labels?.[LABEL_PLAN] && !run.metadata.labels?.[LABEL_CHAOS_GAMEDAY]) return fail(404, 'not_found', `${ns}/${name} is not a game-day run.`)
  return run
}

async function settings(ctx: Ctx) {
  const res = await ctx.deps.service(settingsPath).catch(() => null)
  if (!res) return readSettings(undefined)
  if (!res.ok) {
    await res.body?.cancel()
    return readSettings(undefined)
  }
  return readSettings(((await res.json()) as { data?: Record<string, string> }).data ?? {})
}

interface Ctx {
  req: Request
  url: URL
  id: K8sIdentity
  who: Who
  deps: GameDaysDeps
}

async function record(ctx: Ctx, action: string, target: string, meta: Record<string, unknown>, outcome: 'success' | 'failure') {
  ctx.deps.log({ user: ctx.who.label, action, target, outcome, ...meta })
  await ctx.deps.record(ctx.req, { id: ctx.who.id, name: ctx.who.label }, action, { type: 'gameday', id: target, label: target }, meta, outcome).catch(() => {})
}

/* ─────────────────────────── the handler ─────────────────────────── */

export function handleGameDays(req: Request, subpath: string, deps: GameDaysDeps = realDeps): Promise<Response> {
  return handle(req, subpath, deps).catch((e) => {
    if (e instanceof SyntaxError) return fail(400, 'invalid_json', 'The request body is not valid JSON.')
    throw e
  })
}

async function handle(req: Request, subpath: string, deps: GameDaysDeps): Promise<Response> {
  const url = new URL(req.url)
  const m = matchRoute(req.method, subpath)
  if (!('route' in m)) return fail(m.status, m.error, m.detail)
  const route = m.route
  const id = await deps.identity(req)
  if (!id) return fail(401, 'unauthenticated', 'Sign in to continue.')
  const who: Who = { id: id.user.id, username: id.user.username, email: id.user.email, groups: id.user.groups, label: id.user.username || id.user.email || id.user.id }
  const ctx: Ctx = { req, url, id, who, deps }

  const nsParam = url.searchParams.get('namespace') ?? undefined
  if (route.op === 'reports.list' && (!nsParam || !DNS.test(nsParam))) return fail(400, 'invalid', 'namespace is required.')
  const check = checkFor(route, nsParam)
  if (check) {
    const d = await deps.authorize(req, check, id)
    if (!d.allowed) {
      deps.log({ user: who.label, op: route.op, outcome: 'denied' })
      return permissionDenied(check, d.degraded)
    }
  }

  switch (route.op) {
    case 'capabilities':
      return await capabilities(ctx)
    case 'safety.get':
      return json(await settings(ctx))
    case 'safety.put':
      return await safetyPut(ctx)
    case 'plan.start':
      return await planStart(ctx, route.namespace, route.name)
    case 'plan.approve':
      return await planApprove(ctx, route.namespace, route.name)
    case 'notes.list':
    case 'notes.add':
      return await notes(ctx, route.op, route.namespace, route.name)
    case 'run.abort':
      return await runAbort(ctx, route.namespace, route.name)
    case 'run.checkpoint':
      return await runCheckpoint(ctx, route.namespace, route.name)
    case 'reports.list':
      return await reportsList(ctx, nsParam!)
    default:
      return await reportRoute(ctx, route)
  }
}

/* ─────────────────────────── capabilities & safety ─────────────────────────── */

async function capabilities(ctx: Ctx): Promise<Response> {
  const has = async (gv: string, res: string) => {
    const r = await ctx.deps.k8s(ctx.id, `/apis/${gv}`).catch(() => null)
    if (!r?.ok) {
      await r?.body?.cancel()
      return false
    }
    const body = (await r.json().catch(() => ({}))) as { resources?: Array<{ name?: string }> }
    return (body.resources ?? []).some((x) => x.name === res)
  }
  const [gamedays, workflows, engines] = await Promise.all([has('platform.adhar.io/v1alpha1', 'gamedays'), has('argoproj.io/v1alpha1', 'workflows'), has('litmuschaos.io/v1alpha1', 'chaosengines')])
  const s = await settings(ctx)
  return json({ gamedays: gamedays && workflows && engines, plans: gamedays, workflows, litmus: engines, settings: s.present, reports: Boolean(await ctx.deps.store().catch(() => null)) })
}

async function safetyPut(ctx: Ctx): Promise<Response> {
  const p = parseSafety(await readJson(ctx.req))
  if (!p.ok) return fail(400, 'invalid', p.detail)
  for (const perm of permissionFor(p.value)) {
    const denied = await ctx.deps.permission(ctx.req, perm)
    if (denied) {
      await record(ctx, 'gameday.safety', SETTINGS_CONFIGMAP, { refused: perm.resource }, 'failure')
      return denied
    }
  }
  const at = new Date(ctx.deps.now()).toISOString()
  const res = await ctx.deps.service(settingsPath, {
    method: 'PATCH',
    headers: { 'content-type': 'application/merge-patch+json' },
    body: JSON.stringify(settingsPatch(p.value, ctx.who.label, at)),
  })
  if (!res) return fail(503, 'no_service_account', 'The console has no ServiceAccount token, so it cannot change the chaos settings.')
  if (!res.ok) {
    const status = res.status
    await res.body?.cancel()
    await record(ctx, 'gameday.safety', SETTINGS_CONFIGMAP, { status }, 'failure')
    if (status === 404) return fail(404, 'not_installed', `ConfigMap ${SETTINGS_NAMESPACE}/${SETTINGS_CONFIGMAP} does not exist: this platform predates game-day safety settings.`)
    if (status === 403) return fail(502, 'service_forbidden', `The console's ServiceAccount may not update ${SETTINGS_NAMESPACE}/${SETTINGS_CONFIGMAP} (the platform grants it by resourceNames).`)
    return fail(502, 'upstream_error', `The API server answered HTTP ${status}.`)
  }
  const cm = (await res.json().catch(() => ({}))) as { data?: Record<string, string> }
  await record(ctx, p.value.safetyLever === 'engaged' ? 'gameday.lever.engage' : p.value.safetyLever === 'released' ? 'gameday.lever.release' : 'gameday.settings', SETTINGS_CONFIGMAP, { ...p.value }, 'success')
  return json({ ok: true, settings: readSettings(cm.data ?? {}) })
}

/* ─────────────────────────── plans ─────────────────────────── */

interface PlanXR {
  metadata: { name: string; namespace?: string; generation?: number }
  spec?: { parameters?: { environment?: string; participants?: Array<{ role: string; user?: string; group?: string }>; dryRun?: boolean } }
  status?: { template?: string; ready?: boolean; validation?: Array<{ level?: string; message?: string }>; productionApproved?: { at?: string; generation?: number } }
}

async function planStart(ctx: Ctx, ns: string, name: string): Promise<Response> {
  const body = (await readJson(ctx.req)) as { dryRun?: unknown }
  if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') return fail(400, 'invalid', 'dryRun must be true or false.')
  const plan = await asUser<PlanXR>(ctx, gdPath(ns, name), `game day ${ns}/${name}`)
  if (plan instanceof Response) return plan
  if (!holdsRole(plan.spec?.parameters?.participants, ['owner', 'coordinator'], ctx.who)) {
    return fail(403, 'not_owner_or_coordinator', 'Only the plan\'s Owner or Coordinator starts a game day.')
  }
  const blocking = (plan.status?.validation ?? []).filter((v) => v.level === 'block')
  if (blocking.length) return fail(409, 'plan_blocked', `The plan does not validate: ${blocking.map((b) => b.message).join(' ')}`)
  if (!plan.status?.template) return fail(409, 'not_rendered', 'The plan has no rendered WorkflowTemplate yet; wait for the control plane to reconcile it.')
  const current = await settings(ctx)
  if (plan.spec?.parameters?.environment === 'prod') {
    // D-14: production is off unless the platform opted in, needs a holder of
    // gamedaysRunProduction, and an approval for THIS generation of the plan.
    if (!current.allowProductionGameDays) return fail(409, 'production_disabled', 'Production game days are off on this platform (adhar-chaos-settings allowProductionGameDays).')
    const denied = await ctx.deps.permission(ctx.req, GAMEDAYS_RUN_PRODUCTION)
    if (denied) return denied
    const a = plan.status?.productionApproved
    if (!a?.at) return fail(409, 'not_approved', 'A production plan needs a platform approver\'s approval before it starts.')
    if (a.generation !== undefined && plan.metadata.generation !== undefined && a.generation !== plan.metadata.generation) {
      return fail(409, 'approval_stale', 'The plan changed after it was approved; it needs a new approval.')
    }
  }
  const refusal = startRefusal(current, ctx.deps.now())
  if (refusal) {
    await record(ctx, 'gameday.start', `${ns}/${name}`, { refused: refusal }, 'failure')
    return fail(409, 'safety_refused', refusal)
  }
  const dryRun = body.dryRun === true || plan.spec?.parameters?.dryRun === true
  const manifest = {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'Workflow',
    metadata: { generateName: `${plan.status.template}-`.slice(0, 58), namespace: ns, labels: { [LABEL_PLAN]: name, [LABEL_CHAOS_GAMEDAY]: name } },
    spec: { workflowTemplateRef: { name: plan.status.template }, arguments: { parameters: [{ name: 'dry-run', value: String(dryRun) }] } },
  }
  const res = await ctx.deps.k8s(ctx.id, `/apis/argoproj.io/v1alpha1/namespaces/${ns}/workflows`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(manifest) })
  if (!res.ok) {
    const text = (await res.text().catch(() => '')).slice(0, 400)
    await record(ctx, 'gameday.start', `${ns}/${name}`, { status: res.status }, 'failure')
    return fail(res.status === 403 ? 403 : res.status === 409 || res.status === 422 ? 409 : 502, 'start_failed', text || `The API server answered HTTP ${res.status}.`)
  }
  const created = (await res.json()) as WfLike
  await record(ctx, 'gameday.start', `${ns}/${created.metadata.name}`, { plan: name, dryRun, generation: plan.metadata.generation }, 'success')
  return json({ ok: true, run: { namespace: ns, name: created.metadata.name } }, 201)
}

/** Production plan approval (D-14): written on the XR's status subresource as the console, never by the user. */
async function planApprove(ctx: Ctx, ns: string, name: string): Promise<Response> {
  const denied = await ctx.deps.permission(ctx.req, GAMEDAYS_APPROVE_PLAN)
  if (denied) return denied
  const plan = await asUser<PlanXR>(ctx, gdPath(ns, name), `game day ${ns}/${name}`)
  if (plan instanceof Response) return plan
  if (plan.spec?.parameters?.environment !== 'prod') return fail(409, 'not_production', 'Only production plans need an approval.')
  if (holdsRole(plan.spec.parameters.participants, ['owner'], ctx.who) && (plan.spec.parameters.participants ?? []).some((p) => p.role === 'owner')) {
    return fail(403, 'self_approval_forbidden', 'The plan\'s Owner cannot approve it; ask another platform approver.')
  }
  const at = new Date(ctx.deps.now()).toISOString()
  const res = await ctx.deps.service(`${gdPath(ns, name)}/status`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/merge-patch+json' },
    body: JSON.stringify({ status: { productionApproved: { by: ctx.who.label, at, generation: plan.metadata.generation } } }),
  })
  if (!res?.ok) {
    await res?.body?.cancel()
    await record(ctx, 'gameday.approve', `${ns}/${name}`, { status: res?.status }, 'failure')
    return fail(502, 'approve_failed', res ? `The API server answered HTTP ${res.status} (the console needs patch on gamedays/status).` : 'The console has no ServiceAccount token.')
  }
  await res.body?.cancel()
  await record(ctx, 'gameday.approve', `${ns}/${name}`, { generation: plan.metadata.generation }, 'success')
  return json({ ok: true, approved: { by: ctx.who.label, at } })
}

/* ─────────────────────────── runs ─────────────────────────── */

const MAX_REASON = 300

async function runAbort(ctx: Ctx, ns: string, name: string): Promise<Response> {
  const body = (await readJson(ctx.req)) as { reason?: unknown }
  const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
  if (!reason) return fail(400, 'invalid', 'Aborting a game day needs a reason; it goes into the report.')
  if (reason.length > MAX_REASON) return fail(400, 'invalid', `reason is longer than ${MAX_REASON} characters.`)
  const run = await loadRun(ctx, ns, name)
  if (run instanceof Response) return run
  if (run.status?.finishedAt) return fail(409, 'finished', 'This run has already finished.')
  // Stop, never Terminate: Stop runs the exit handler (revert → collect).
  const res = await ctx.deps.k8s(ctx.id, wfPath(ns, name), {
    method: 'PATCH',
    headers: { 'content-type': 'application/merge-patch+json' },
    body: JSON.stringify({ metadata: { annotations: { 'adhar.io/abort-reason': `${reason} — by ${ctx.who.label}` } }, spec: { shutdown: 'Stop' } }),
  })
  if (!res.ok) {
    await res.body?.cancel()
    await record(ctx, 'gameday.abort', `${ns}/${name}`, { status: res.status }, 'failure')
    return fail(res.status === 403 ? 403 : 502, 'abort_failed', `The API server answered HTTP ${res.status}.`)
  }
  await res.body?.cancel()
  await record(ctx, 'gameday.abort', `${ns}/${name}`, { reason }, 'success')
  return json({ ok: true, stopping: true })
}

async function runCheckpoint(ctx: Ctx, ns: string, name: string): Promise<Response> {
  const body = (await readJson(ctx.req)) as { nodeId?: unknown; decision?: unknown; note?: unknown }
  if (typeof body.nodeId !== 'string' || !/^[A-Za-z0-9._-]{1,253}$/.test(body.nodeId)) return fail(400, 'invalid', 'nodeId is missing or not valid.')
  if (body.decision !== 'proceed' && body.decision !== 'abort') return fail(400, 'invalid', 'decision must be "proceed" or "abort".')
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 500) : ''
  if (body.decision === 'abort' && !note) return fail(400, 'invalid', 'Aborting at a checkpoint needs a note saying why.')
  const run = await loadRun(ctx, ns, name)
  if (run instanceof Response) return run
  // Argo may compress the nodes (or offload them, in which case argo-server holds them).
  let nodes = (await nodesOf(run as unknown as WfObject).catch(() => null)) as Record<string, WfNodeLike> | null
  if (nodes === null) {
    const { res } = await ctx.deps.argo(ctx.id, argoPath.workflow(ns, name), { method: 'GET', body: undefined })
    nodes = res.ok ? (((await res.json()) as WfLike).status?.nodes ?? {}) : {}
    if (!res.ok) await res.body?.cancel()
  }
  const node = nodes[body.nodeId]
  const task = node?.displayName ?? node?.name?.split('.').pop() ?? ''
  if (!node || !/^cp[0-9]+$/.test(task) || node.phase !== 'Running') return fail(409, 'not_waiting', `Node ${body.nodeId} is not a checkpoint waiting for a decision.`)
  // The run's own snapshot names its approvers: a plan edited mid-run cannot change who decides.
  const participants = planOf(run)?.participants
  if (!holdsRole(participants, ['approver', 'owner'], ctx.who)) return fail(403, 'not_an_approver', 'Only this game day\'s approvers or owner decide its checkpoints.')
  const approver = ctx.who.label
  const message = `${body.decision === 'proceed' ? 'Proceed' : 'Abort'} — ${approver} via Adhar console${note ? `: ${note}` : ''}`
  const nodeFieldSelector = `id=${body.nodeId}`
  const set = await ctx.deps.argo(ctx.id, argoPath.workflowAction(ns, name, 'set'), {
    method: 'PUT',
    body: { name, namespace: ns, nodeFieldSelector, message, outputParameters: JSON.stringify({ decision: body.decision, note, approver }) },
  })
  if (!set.res.ok) {
    const text = await argoErrorText(set.res)
    await record(ctx, 'gameday.checkpoint', `${ns}/${name}`, { node: body.nodeId, step: 'set', status: set.res.status }, 'failure')
    return fail(set.res.status === 403 && set.mode === 'user' ? 403 : 502, 'checkpoint_failed', text || `argo-server answered HTTP ${set.res.status}.`)
  }
  await set.res.body?.cancel()
  const resume = await ctx.deps.argo(ctx.id, argoPath.workflowAction(ns, name, 'resume'), { method: 'PUT', body: { name, namespace: ns, nodeFieldSelector } })
  if (!resume.res.ok) {
    const text = await argoErrorText(resume.res)
    await record(ctx, 'gameday.checkpoint', `${ns}/${name}`, { node: body.nodeId, step: 'resume', status: resume.res.status }, 'failure')
    return fail(502, 'checkpoint_failed', text || `argo-server answered HTTP ${resume.res.status}.`)
  }
  await resume.res.body?.cancel()
  if (body.decision === 'abort') {
    // The DAG skips the remaining stages on its own; the reason goes on the run for the report.
    const r = await ctx.deps.k8s(ctx.id, wfPath(ns, name), {
      method: 'PATCH',
      headers: { 'content-type': 'application/merge-patch+json' },
      body: JSON.stringify({ metadata: { annotations: { 'adhar.io/abort-reason': `Checkpoint ${task}: aborted by ${approver} — ${note}` } } }),
    }).catch(() => null)
    await r?.body?.cancel()
  }
  await record(ctx, 'gameday.checkpoint', `${ns}/${name}`, { node: body.nodeId, decision: body.decision, note: note || undefined, identity: set.mode }, 'success')
  return json({ ok: true, decision: body.decision, approver })
}

/* ─────────────────────────── scribe notes ─────────────────────────── */

const MAX_NOTES = 500
const MAX_NOTE = 4000
const MAX_IMAGE = 400_000
const IMAGE_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/
const TAGS = new Set(['surprise', 'runbook-gap', 'action'])

async function notes(ctx: Ctx, op: 'notes.list' | 'notes.add', ns: string, name: string): Promise<Response> {
  const store = await ctx.deps.store()
  if (!store) return fail(503, 'store_unavailable', 'The console database is not configured, so notes cannot be kept.')
  const docId = `${ns}.${name}`
  const doc = await store.get<{ notes: ScribeNote[] }>(NOTES_KIND, docId)
  const list = doc?.data.notes ?? []
  if (op === 'notes.list') return json({ items: list })
  const run = await loadRun(ctx, ns, name)
  if (run instanceof Response) return run
  const b = (await readJson(ctx.req)) as { text?: unknown; tags?: unknown; image?: unknown }
  const text = typeof b.text === 'string' ? b.text.trim() : ''
  if (!text) return fail(400, 'invalid', 'A note needs text.')
  if (text.length > MAX_NOTE) return fail(400, 'invalid', `A note is at most ${MAX_NOTE} characters.`)
  const tags = (Array.isArray(b.tags) ? [...new Set(b.tags.filter((t) => typeof t === 'string' && TAGS.has(t)))] : []) as NonNullable<ScribeNote['tags']>
  if (b.image !== undefined && (typeof b.image !== 'string' || b.image.length > MAX_IMAGE || !IMAGE_RE.test(b.image))) return fail(400, 'invalid', 'image must be a PNG, JPEG or WebP data URL under 400 KB.')
  if (list.length >= MAX_NOTES) return fail(409, 'too_many_notes', `A run keeps at most ${MAX_NOTES} notes.`)
  const note: ScribeNote = { id: ctx.deps.newId(), at: new Date(ctx.deps.now()).toISOString(), by: ctx.who.label, text, ...(tags.length ? { tags } : {}), ...(typeof b.image === 'string' ? { image: b.image } : {}) }
  await store.put(NOTES_KIND, docId, { notes: [...list, note], namespace: ns, run: name }, ctx.who.id)
  return json({ ok: true, note }, 201)
}

/* ─────────────────────────── reports ─────────────────────────── */

async function reportsList(ctx: Ctx, ns: string): Promise<Response> {
  const store = await ctx.deps.store()
  if (!store) return json({ configured: false, items: [] })
  const limit = Math.min(200, Math.max(1, Number(ctx.url.searchParams.get('limit')) || 100))
  const plan = ctx.url.searchParams.get('plan')
  const equals = [{ path: 'namespace', value: ns }, ...(plan && NAME.test(plan) ? [{ path: 'plan', value: plan }] : [])]
  const page = await store.query<GameDayReport>(REPORT_KIND, { equals, sort: { path: 'recordedAt', direction: 'desc' }, limit, offset: 0 })
  // A list carries what a list needs; the timeline, raw report and snapshot are read one at a time.
  const items = page.items.map(({ data: r }) => ({
    id: r.id, plan: r.plan, displayName: r.displayName, run: r.run, namespace: r.namespace, environment: r.environment, targets: r.targets,
    window: r.window, verdict: r.verdict, score: r.score, status: r.status, recordedAt: r.recordedAt, finalizedAt: r.finalizedAt,
    actionItems: { open: r.actionItems.filter((a) => a.state !== 'closed').length, total: r.actionItems.length },
    hypotheses: r.hypotheses.map((h) => ({ scenario: h.scenario, app: h.app, verdict: h.verdict })),
  }))
  return json({ configured: true, total: page.total, items })
}

async function reportRoute(ctx: Ctx, route: Extract<Route, { id: string }>): Promise<Response> {
  const store = await ctx.deps.store()
  if (!store) return fail(503, 'store_unavailable', 'The console database is not configured, so reports are not kept.')
  const doc = await store.get<GameDayReport>(REPORT_KIND, route.id)
  if (!doc || doc.data.namespace !== route.namespace) return fail(404, 'not_found', `No report ${route.id}.`)
  const r = doc.data
  if (route.op === 'report.get') return json({ report: r, verified: r.status === 'final' ? await verifyReport(r) : undefined })
  const at = new Date(ctx.deps.now()).toISOString()
  const by = ctx.who.label
  const body = await readJson(ctx.req) as Record<string, unknown>
  let result
  let action: string
  switch (route.op) {
    case 'report.edit':
      if (!holdsRole(r.participants, ['owner', 'coordinator', 'scribe'], ctx.who)) return fail(403, 'not_a_participant', 'Only the Owner, Coordinator or Scribe edit the report.')
      result = editDraft(r, body, by, at)
      action = 'gameday.report.edit'
      break
    case 'report.finalize':
      if (!holdsRole(r.participants, ['owner'], ctx.who)) return fail(403, 'not_owner', 'Only the game day\'s Owner finalizes the report.')
      result = await finalizeReport(r, by, at)
      action = 'gameday.report.finalize'
      break
    case 'report.addendum':
      if (!holdsRole(r.participants, ['owner', 'coordinator', 'scribe', 'approver'], ctx.who)) return fail(403, 'not_a_participant', 'Only the game day\'s participants add addenda.')
      result = addAddendum(r, body.text, by, at)
      action = 'gameday.report.addendum'
      break
    default:
      result = linkActionItem(r, body, by, at, ctx.deps.newId())
      action = 'gameday.report.action-item'
  }
  if (!result.ok) {
    await record(ctx, action, route.id, { refused: result.error }, 'failure')
    return fail(result.status, result.error, result.detail)
  }
  await store.put(REPORT_KIND, route.id, result.report as unknown as Record<string, unknown>, ctx.who.id)
  await record(ctx, action, route.id, route.op === 'report.finalize' ? { sha256: result.report.sha256, score: result.report.score.total } : {}, 'success')
  return json({ ok: true, report: result.report })
}
