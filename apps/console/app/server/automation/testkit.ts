/**
 * In-memory stand-ins for the automation engine's edges (store, directory,
 * API server, Plane, notifications). Test-only: nothing in the server imports
 * this file.
 */
import type { AccessCheck } from '@adhar/auth/server'
import type { NotificationDoc } from '../notify.ts'
import { describeCheck } from './authz.ts'
import type { AutomationStore, DirectoryUser, IdentityDeps, StoredRule } from './engine.ts'
import type { Actor, ExecDeps } from './executor.ts'
import type { AutomationEvent, PlatformRule, RunRecord } from './model.ts'

export class MemoryStore implements AutomationStore {
  rules = new Map<string, Map<string, PlatformRule>>()
  runs = new Map<string, Map<string, RunRecord>>()
  events = new Map<string, Map<string, AutomationEvent>>()
  claims = 0
  #of<T>(m: Map<string, Map<string, T>>, tenant: string): Map<string, T> {
    if (!m.has(tenant)) m.set(tenant, new Map())
    return m.get(tenant)!
  }
  listRules(tenant: string): Promise<StoredRule[]> {
    return Promise.resolve([...this.#of(this.rules, tenant)].map(([id, data]) => ({ id, data: structuredClone(data) })))
  }
  getRule(tenant: string, id: string): Promise<StoredRule | null> {
    const d = this.#of(this.rules, tenant).get(id)
    return Promise.resolve(d ? { id, data: structuredClone(d) } : null)
  }
  putRule(tenant: string, id: string, rule: PlatformRule): Promise<void> {
    this.#of(this.rules, tenant).set(id, structuredClone(rule))
    return Promise.resolve()
  }
  deleteRule(tenant: string, id: string): Promise<boolean> {
    return Promise.resolve(this.#of(this.rules, tenant).delete(id))
  }
  claimRun(tenant: string, id: string, run: RunRecord): Promise<boolean> {
    this.claims++
    const m = this.#of(this.runs, tenant)
    if (m.has(id)) return Promise.resolve(false)
    m.set(id, structuredClone(run))
    return Promise.resolve(true)
  }
  putRun(tenant: string, id: string, run: RunRecord): Promise<void> {
    this.#of(this.runs, tenant).set(id, structuredClone(run))
    return Promise.resolve()
  }
  getRun(tenant: string, id: string): Promise<RunRecord | null> {
    return Promise.resolve(this.#of(this.runs, tenant).get(id) ?? null)
  }
  countRuns(tenant: string, ruleId: string, since: string, except: string): Promise<number> {
    let n = 0
    for (const [id, r] of this.#of(this.runs, tenant)) {
      if (id !== except && r.ruleId === ruleId && r.startedAt >= since && r.status !== 'skipped') n++
    }
    return Promise.resolve(n)
  }
  listRuns(tenant: string, q: { ruleId?: string; status?: string; limit: number; offset: number }) {
    const all = [...this.#of(this.runs, tenant)]
      .filter(([, r]) => (!q.ruleId || r.ruleId === q.ruleId) && (!q.status || r.status === q.status))
      .sort((a, b) => b[1].startedAt.localeCompare(a[1].startedAt))
      .map(([id, data]) => ({ id, data }))
    return Promise.resolve({ items: all.slice(q.offset, q.offset + q.limit), total: all.length })
  }
  putEvent(tenant: string, id: string, ev: AutomationEvent): Promise<void> {
    this.#of(this.events, tenant).set(id, structuredClone(ev))
    return Promise.resolve()
  }
  getEvent(tenant: string, id: string): Promise<AutomationEvent | null> {
    return Promise.resolve(this.#of(this.events, tenant).get(id) ?? null)
  }
  listEvents(tenant: string, q: { type?: string; limit: number }) {
    return Promise.resolve(
      [...this.#of(this.events, tenant)].filter(([, e]) => !q.type || e.type === q.type).slice(0, q.limit).map(([id, data]) => ({ id, data })),
    )
  }
}

export interface Directory {
  users: Record<string, DirectoryUser>
  groups: Record<string, string[]>
  down?: boolean
  mode?: string
  impersonationDenied?: boolean
}

export function identityDeps(d: Directory): IdentityDeps {
  return {
    authState: () => ({ mode: d.mode ?? 'auto', serviceAccount: true, impersonationDenied: d.impersonationDenied ?? false }),
    getUser: (id) => (d.down ? Promise.reject(new Error('keycloak down')) : Promise.resolve(d.users[id] ?? null)),
    getUserGroups: (id) => (d.down ? Promise.reject(new Error('keycloak down')) : Promise.resolve(d.groups[id] ?? [])),
  }
}

export interface K8sCall {
  user: string
  as: Actor['as']
  method: string
  path: string
  search?: string
  body?: unknown
}

/**
 * A fake API server + reviewer. `routes` answers `METHOD path` (GETs by
 * default); `allowed(user, check)` answers each SelfSubjectAccessReview.
 * Every call — and every review — is recorded with WHO made it.
 */
export function fakeExec(o: {
  routes?: Record<string, unknown | ((body: unknown) => Response)>
  allowed?: (user: string, check: AccessCheck) => boolean
  plane?: boolean
  teams?: Record<string, string[] | null>
} = {}) {
  const calls: K8sCall[] = []
  const reviews: Array<{ user: string; check: string }> = []
  const issues: Array<{ project: string; body: unknown }> = []
  const notes: Array<{ tenant: string; doc: NotificationDoc }> = []
  let made = 0
  const deps: ExecDeps = {
    k8s(actor, path, init = {}) {
      const method = init.method ?? 'GET'
      const body = init.body ? JSON.parse(init.body) : undefined
      calls.push({ user: actor.identity.user.id, as: actor.as, method, path, ...(init.search ? { search: init.search } : {}), ...(body ? { body } : {}) })
      const r = o.routes?.[`${method} ${path}`]
      if (typeof r === 'function') return Promise.resolve((r as (b: unknown) => Response)(body))
      if (r !== undefined) return Promise.resolve(Response.json(r))
      if (method === 'POST') return Promise.resolve(Response.json({ metadata: { name: `made-${++made}` } }, { status: 201 }))
      if (method === 'PATCH') return Promise.resolve(Response.json({}))
      return Promise.resolve(Response.json({ message: 'not found' }, { status: 404 }))
    },
    review(actor, check) {
      reviews.push({ user: actor.identity.user.id, check: describeCheck(check) })
      return Promise.resolve(o.allowed ? o.allowed(actor.identity.user.id, check) : true)
    },
    plane: () =>
      o.plane === false ? null : {
        createIssue(project, body) {
          issues.push({ project, body })
          return Promise.resolve({ id: 'iss-1', sequence_id: 42 })
        },
        issueUrl: (project, id) => `https://plane.example/${project}/${id}`,
      },
    notify(tenant, doc) {
      notes.push({ tenant, doc })
      return Promise.resolve(`n-${notes.length}`)
    },
    teamMembers: (_org, team) => Promise.resolve(o.teams?.[team] === undefined ? ['u-team-1', 'u-team-2'] : o.teams[team]),
  }
  return { deps, calls, reviews, issues, notes, writes: () => calls.filter((c) => c.method !== 'GET') }
}

export const ADMIN_GROUPS = ['org-acme', 'org-acme-admin']
export const user = (id: string, o: Partial<DirectoryUser> = {}): DirectoryUser => ({ id, username: id, firstName: id.toUpperCase(), enabled: true, ...o })

export function rule(o: Partial<PlatformRule> = {}): PlatformRule {
  return {
    name: 'On failed deploy',
    enabled: true,
    scope: { kind: 'organisation' },
    trigger: { type: 'deploy', outcomes: ['failed'] },
    actions: [{ kind: 'notify', audience: 'owner' }],
    maxPerHour: 12,
    owner: { id: 'alice', name: 'Alice' },
    organisation: 'acme',
    version: 1,
    savedAt: '2026-12-16T00:00:00.000Z',
    ...o,
  }
}
