import { env } from '@adhar/utils'
import { onAlert } from '../alertmanager.ts'
import { toolPublicUrl } from '../domain.ts'
import { namespaceLabelsOf, onPlatformSignal } from '../events/platform-events.ts'
import { authorize } from '../k8s/access.ts'
import { apiServerFetch, apiServerFetchImpersonating, k8sAuthState, resolveIdentity } from '../k8s/gateway.ts'
import { emitNotificationResult } from '../notify.ts'
import { installBackendIds } from '../public-config.ts'
import { getRequestContext } from '../request-user.ts'
import { planeApiForWorkspace } from '../support/plane.ts'
import { tenantIdOfOrg } from '../tenancy/org-tenant.ts'
import { PLATFORM_ORG_SLUG, teamGroup } from '../tenancy/org-access.ts'
import { getK8sServiceToken } from '../tool-registry.ts'
import { getKeycloakAdmin } from '../workspace/keycloak-admin.ts'
import { openStore, type Store, writeAudit } from '../workspace/store.ts'
import { AutomationEngine, type AutomationStore, type IdentityDeps } from './engine.ts'
import type { Actor, ExecDeps } from './executor.ts'
import { handleAutomation, type HandlerDeps } from './handler.ts'
import {
  type AutomationEvent,
  EVENT_KIND,
  eventFromAlert,
  eventFromScorecardDrop,
  eventFromSignal,
  parseScoreHistory,
  type PlatformRule,
  RULE_KIND,
  RUN_KIND,
  type RunRecord,
  scorecardDrops,
} from './model.ts'

/**
 * The automation engine wired to the real console: Postgres for rules, runs
 * and recent events; the platform-event watcher, the Alertmanager receiver and
 * a scorecard-history poll as event sources; Keycloak for owners; the
 * Kubernetes API by impersonation; Plane with the console's key in the
 * organisation's own workspace; the Notification Center.
 *
 * STORAGE — why the console's tenant store and not a ConfigMap or a CRD:
 * rules and their history are the console's own data about an organisation
 * (like notifications, support incidents and scan waivers, which already live
 * there), the store is tenant-scoped and Postgres-backed, and a run history
 * grows by the event — a ConfigMap would hit its 1 MiB ceiling and turn every
 * firing into a read-modify-write race, and a CRD would need a platform
 * release and RBAC for the console to write it. The kinds are `console.*`,
 * which `/api/store` refuses, so only these routes and the engine write them.
 * Runs are kept to the newest RUNS_KEPT per organisation, recent events to the
 * newest EVENTS_KEPT.
 */

const RUNS_KEPT = 5000
const EVENTS_KEPT = 300
const SCORECARD_POLL_MS = Number(env('ADHAR_AUTOMATION_SCORECARD_POLL_MS') ?? 120_000)
/** On boot, scorecard runs this recent are looked at again (their firings de-duplicate). */
const SCORECARD_LOOKBACK_MS = 2 * 60 * 60_000

/* ─────────────────────────── store ─────────────────────────── */

const stores = new Map<string, Store>()
async function storeOf(tenant: string): Promise<Store> {
  const hit = stores.get(tenant)
  if (hit) return hit
  const s = await openStore(tenant)
  if (!s) throw new Error('the console has no database configured: automation rules cannot be stored')
  if (stores.size > 500) stores.clear()
  stores.set(tenant, s)
  return s
}

let writes = 0
async function prune(s: Store, kind: string, keep: number, path: string): Promise<void> {
  try {
    const page = await s.query(kind, { limit: 1, offset: 0 })
    if (page.total <= keep) return
    const oldest = await s.query(kind, { sort: { path, direction: 'asc' }, limit: Math.min(500, page.total - keep), offset: 0 })
    for (const d of oldest.items) await s.remove(kind, d.id)
  } catch {
    // best effort
  }
}

export const dbAutomationStore: AutomationStore = {
  async listRules(tenant) {
    return (await (await storeOf(tenant)).list<PlatformRule>(RULE_KIND)).map((d) => ({ id: d.id, data: d.data }))
  },
  async getRule(tenant, id) {
    const d = await (await storeOf(tenant)).get<PlatformRule>(RULE_KIND, id)
    return d ? { id: d.id, data: d.data } : null
  },
  async putRule(tenant, id, rule, userId) {
    await (await storeOf(tenant)).put(RULE_KIND, id, rule, userId)
  },
  async deleteRule(tenant, id) {
    return await (await storeOf(tenant)).remove(RULE_KIND, id)
  },
  async claimRun(tenant, id, run) {
    const s = await storeOf(tenant)
    return await s.mod.insertDocumentIfAbsent(s.conn, tenant, RUN_KIND, id, run, 'automation')
  },
  async putRun(tenant, id, run) {
    const s = await storeOf(tenant)
    await s.put(RUN_KIND, id, run, 'automation')
    if (++writes % 50 === 0) void prune(s, RUN_KIND, RUNS_KEPT, 'startedAt')
  },
  async getRun(tenant, id) {
    return (await (await storeOf(tenant)).get<RunRecord>(RUN_KIND, id))?.data ?? null
  },
  async countRuns(tenant, ruleId, since, except) {
    const page = await (await storeOf(tenant)).query<RunRecord>(RUN_KIND, {
      equals: [{ path: 'ruleId', value: ruleId }],
      range: { path: 'startedAt', from: since },
      limit: 500,
      offset: 0,
    })
    return page.items.filter((d) => d.id !== except && d.data.status !== 'skipped').length
  },
  async listRuns(tenant, q) {
    const page = await (await storeOf(tenant)).query<RunRecord>(RUN_KIND, {
      equals: [...(q.ruleId ? [{ path: 'ruleId', value: q.ruleId }] : []), ...(q.status ? [{ path: 'status', value: q.status }] : [])],
      sort: { path: 'startedAt', direction: 'desc' },
      limit: q.limit,
      offset: q.offset,
    })
    return { items: page.items.map((d) => ({ id: d.id, data: d.data })), total: page.total }
  },
  async putEvent(tenant, id, ev) {
    const s = await storeOf(tenant)
    await s.put(EVENT_KIND, id, ev as unknown as Record<string, unknown>, 'automation')
    if (++writes % 25 === 0) void prune(s, EVENT_KIND, EVENTS_KEPT, 'at')
  },
  async getEvent(tenant, id) {
    return (await (await storeOf(tenant)).get<AutomationEvent>(EVENT_KIND, id))?.data ?? null
  },
  async listEvents(tenant, q) {
    const page = await (await storeOf(tenant)).query<AutomationEvent>(EVENT_KIND, {
      ...(q.type ? { equals: [{ path: 'type', value: q.type }] } : {}),
      sort: { path: 'at', direction: 'desc' },
      limit: q.limit,
      offset: 0,
    })
    return page.items.map((d) => ({ id: d.id, data: d.data }))
  },
}

/* ─────────────────────────── identity + actions ─────────────────────────── */

const identityDeps: IdentityDeps = {
  authState: () => k8sAuthState(),
  async getUser(id) {
    const kc = getKeycloakAdmin()
    if (!kc) throw new Error('the console has no Keycloak admin access configured')
    return await kc.getUser(id)
  },
  async getUserGroups(id) {
    const kc = getKeycloakAdmin()
    if (!kc) throw new Error('the console has no Keycloak admin access configured')
    return await kc.getUserGroups(id, { timeoutMs: 5_000 })
  },
}

/**
 * As the actor: a person pressing Run goes through the gateway exactly as
 * every other console request of theirs does; an unattended owner is
 * impersonated (they have no token).
 */
function k8sAs(
  actor: Actor,
  path: string,
  init: { method?: string; body?: string; headers?: Record<string, string>; search?: string } = {},
): Promise<Response> {
  if (actor.as === 'caller' && actor.identity.token) return apiServerFetch(actor.identity, path, init)
  return apiServerFetchImpersonating(actor.identity, path, init)
}

function planePublicUrl(): string {
  try {
    return toolPublicUrl('plane', 'PLANE_URL')
  } catch {
    return ''
  }
}

export const execDeps: ExecDeps = {
  k8s: k8sAs,
  async review(actor, c) {
    const res = await k8sAs(actor, '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        apiVersion: 'authorization.k8s.io/v1',
        kind: 'SelfSubjectAccessReview',
        spec: {
          resourceAttributes: { verb: c.verb, group: c.group ?? '', resource: c.resource, subresource: c.subresource, namespace: c.namespace, name: c.name },
        },
      }),
    })
    if (!res.ok) {
      await res.body?.cancel()
      throw new Error(`HTTP ${res.status}`)
    }
    return ((await res.json()) as { status?: { allowed?: boolean } }).status?.allowed === true
  },
  plane(org) {
    // The organisation's own workspace — the one tool-scope.ts admits its members to.
    const workspace = org === PLATFORM_ORG_SLUG ? installBackendIds().planeWorkspace : org
    return planeApiForWorkspace(workspace, planePublicUrl(), env)
  },
  async notify(tenant, doc) {
    const s = await storeOf(tenant)
    return (await emitNotificationResult(s, doc, 'automation')).id
  },
  async teamMembers(org, team) {
    const kc = getKeycloakAdmin()
    if (!kc) return null
    try {
      return (await kc.listGroupMembers(teamGroup(org, team), { brief: true })).members.map((m) => m.id)
    } catch {
      return null
    }
  },
}

/* ─────────────────────────── engine ─────────────────────────── */

let engine: AutomationEngine | null = null
let sources: string[] = []

export function automationEngine(): AutomationEngine {
  engine ??= new AutomationEngine({
    store: dbAutomationStore,
    identity: identityDeps,
    exec: execDeps,
    tenantOfOrg: (slug) => tenantIdOfOrg(slug),
    platformOrg: PLATFORM_ORG_SLUG,
    now: () => Date.now(),
    log: (m) => console.warn(m),
  })
  return engine
}

/**
 * The scorecard sources: the scorer's history (`<configmap>-history`) for the
 * grades, its summary for where each service runs. Read as the console's own
 * ServiceAccount, which already reads ConfigMaps in adhar-system.
 */
async function pollScorecards(token: string, after: number, submit: (ev: AutomationEvent) => void): Promise<number> {
  const ns = env('ADHAR_SCORECARDS_NAMESPACE') || 'adhar-system'
  const cm = env('ADHAR_SCORECARDS_CONFIGMAP') || 'adhar-scorecards'
  const read = async (name: string) => {
    const res = await apiServerFetch(token, `/api/v1/namespaces/${encodeURIComponent(ns)}/configmaps/${encodeURIComponent(name)}`)
    if (!res.ok) {
      await res.body?.cancel()
      return null
    }
    return (await res.json()) as { data?: Record<string, string> }
  }
  const history = parseScoreHistory((await read(`${cm}-history`))?.data?.['history.json'])
  if (!history.length) return after
  const where = new Map<string, { namespace?: string; environment?: string }>()
  try {
    const summary = JSON.parse((await read(cm))?.data?.['summary.json'] ?? '{}') as {
      services?: Array<{ name?: string; namespace?: string; environment?: string }>
    }
    for (const s of summary.services ?? []) if (s.name) where.set(s.name, { namespace: s.namespace, environment: s.environment })
  } catch {
    // no summary: drops still fire, without a namespace (so for the platform organisation only)
  }
  for (const d of scorecardDrops(history, after, (svc) => where.get(svc))) submit(eventFromScorecardDrop(d, namespaceLabelsOf))
  return Math.max(after, Date.parse(history[history.length - 1].at))
}

/**
 * Subscribe the engine to every source. Safe to call once at boot; returns
 * the stop function. Off with `ADHAR_AUTOMATION_DISABLED=true`, or when the
 * console has no database (rules could not be read, runs not recorded).
 */
export function startAutomation(): () => void {
  if (env('ADHAR_AUTOMATION_DISABLED') === 'true') {
    console.log('[automation] disabled by ADHAR_AUTOMATION_DISABLED')
    return () => {}
  }
  const unsub: Array<() => void> = []
  let timer: ReturnType<typeof setInterval> | undefined
  void (async () => {
    const { isDbConfigured } = await import('@adhar/db')
    if (!isDbConfigured()) {
      console.log('[automation] no database configured — platform automation rules are off')
      return
    }
    const e = automationEngine()
    unsub.push(onPlatformSignal((obj, signal, sourceId) => {
      const ev = eventFromSignal(sourceId, obj, signal, namespaceLabelsOf)
      if (ev) e.submit(ev)
    }))
    unsub.push(onAlert((a, org) => {
      const ev = eventFromAlert(a, org, namespaceLabelsOf)
      if (ev) e.submit(ev)
    }))
    sources = ['argocd-sync', 'kargo-promotion', 'tekton', 'argo-rollouts', 'alertmanager']
    const token = getK8sServiceToken()
    if (token) {
      let after = Date.now() - SCORECARD_LOOKBACK_MS
      const tick = async () => {
        try {
          after = await pollScorecards(token, after, (ev) => e.submit(ev))
        } catch (err) {
          console.warn('[automation] scorecard poll failed:', err instanceof Error ? err.message : err)
        }
      }
      void tick()
      timer = setInterval(() => void tick(), SCORECARD_POLL_MS)
      sources.push('scorecards')
    }
    console.log(`[automation] platform automation started (sources: ${sources.join(', ')})`)
  })()
  return () => {
    for (const u of unsub) u()
    if (timer !== undefined) clearInterval(timer)
    sources = []
  }
}

/* ─────────────────────────── HTTP ─────────────────────────── */

function runtimeStatus(): Record<string, unknown> {
  const auth = k8sAuthState()
  const unattended = auth.mode === 'service'
    ? 'The console reaches the cluster as its own service account (K8S_AUTH_MODE=service), so rules cannot act as their owners: unattended firings are refused.'
    : !auth.serviceAccount
    ? 'The console has no service account token to impersonate rule owners with: unattended firings are refused.'
    : auth.impersonationDenied
    ? 'The console service account may not impersonate users (console-impersonator RBAC): unattended firings are refused.'
    : null
  return {
    running: sources.length > 0,
    sources,
    unattended: unattended === null,
    ...(unattended ? { unattendedDetail: unattended } : {}),
    plane: Boolean(execDeps.plane(PLATFORM_ORG_SLUG)),
    ...(engine ? { queue: engine.stats } : {}),
  }
}

export const handlerDeps: HandlerDeps = {
  async context(req) {
    const ctx = await getRequestContext(req)
    if (!ctx) return null
    return {
      user: { id: ctx.user.id, name: ctx.user.name, email: ctx.user.email, username: ctx.user.username, groups: ctx.user.groups },
      tenant: ctx.activeTenant,
      org: ctx.personal ? null : ctx.org?.slug ?? null,
      refreshedCookie: ctx.refreshedCookie,
    }
  },
  identity: (req) => resolveIdentity(req),
  async liveGroups(userId, tokenGroups) {
    const kc = getKeycloakAdmin()
    // No Keycloak at all is a laptop (dev stub); a real install always has one.
    if (!kc) return tokenGroups
    return await kc.getUserGroups(userId, { timeoutMs: 3_000 })
  },
  async authorize(req, check, id) {
    return (await authorize(req, check, { id })).allowed
  },
  store: dbAutomationStore,
  exec: execDeps,
  identityDeps,
  async audit(tenant, actor, action, target, req, meta) {
    const s = await openStore(tenant)
    if (s) await writeAudit(s, actor, action, target, req, meta)
  },
  status: runtimeStatus,
  now: () => Date.now(),
  newId: () => crypto.randomUUID(),
}

export function handleAutomationApi(req: Request, subpath: string): Promise<Response> {
  return handleAutomation(req, subpath, handlerDeps)
}
