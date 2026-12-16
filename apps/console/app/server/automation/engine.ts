import type { K8sIdentity } from '../k8s/gateway.ts'
import type { NotificationDoc } from '../notify.ts'
import { mayManage } from './authz.ts'
import { type Actor, type ExecDeps, executeRule } from './executor.ts'
import {
  type ActionResult,
  type AutomationEvent,
  eventDocIdOf,
  eventSummary,
  type PlatformRule,
  ruleSelects,
  runIdOf,
  type RunRecord,
  runStatusOf,
} from './model.ts'

/**
 * The automation engine: platform events in, rule firings out, every firing
 * recorded.
 *
 * WHERE IT RUNS. In the console server, fed by the watchers the server already
 * runs with no request in flight (`events/platform-events.ts` — Argo CD,
 * Kargo, Tekton, Argo Rollouts — the Alertmanager receiver, and a scorecard
 * history poll; see `runtime.ts`). So a rule fires whether or not anyone has
 * the console open, and it sees exactly the transitions the Notification
 * Center does.
 *
 * ONCE PER OCCURRENCE. A run's document id is `sha(rule id, event id)` and it
 * is written with an insert-if-absent BEFORE anything acts. The first writer
 * wins and acts; any other — the same event re-seen after a watch relist or a
 * restart, or a second console replica watching the same cluster — finds the
 * id taken and does nothing. The console runs one replica today
 * (`install.yaml`), and the claim keeps that safe if it ever runs more. A
 * firing interrupted mid-way (the pod killed between claim and finish) stays
 * `running` in the history and is NOT retried: acting twice is worse than
 * acting once and saying so.
 *
 * AS WHOM. The rule's owner — rebuilt from Keycloak at the moment it fires
 * (the account must exist and be enabled; the groups are the CURRENT ones),
 * re-authorized for the rule's scope from those groups, then impersonated for
 * every review and write (`authz.ts` has the model).
 *
 * GUARDS. A rule never fires on an event its own action caused (the
 * `adhar.io/automation-rule` annotation the executor stamps), and at most
 * `maxPerHour` times in any rolling hour; both are recorded as skipped runs,
 * so a quiet rule is explainable.
 */

export interface StoredRule {
  id: string
  data: PlatformRule
}

export interface AutomationStore {
  listRules(tenant: string): Promise<StoredRule[]>
  getRule(tenant: string, id: string): Promise<StoredRule | null>
  putRule(tenant: string, id: string, rule: PlatformRule, userId: string): Promise<void>
  deleteRule(tenant: string, id: string): Promise<boolean>
  /** Insert only if no run has this id; false when one already does. */
  claimRun(tenant: string, id: string, run: RunRecord): Promise<boolean>
  putRun(tenant: string, id: string, run: RunRecord): Promise<void>
  getRun(tenant: string, id: string): Promise<RunRecord | null>
  /** Runs of a rule started at or after `since` that were not skipped, excluding `except`. */
  countRuns(tenant: string, ruleId: string, since: string, except: string): Promise<number>
  listRuns(
    tenant: string,
    q: { ruleId?: string; status?: string; limit: number; offset: number },
  ): Promise<{ items: Array<{ id: string; data: RunRecord }>; total: number }>
  putEvent(tenant: string, id: string, ev: AutomationEvent): Promise<void>
  getEvent(tenant: string, id: string): Promise<AutomationEvent | null>
  listEvents(tenant: string, q: { type?: string; limit: number }): Promise<Array<{ id: string; data: AutomationEvent }>>
}

export interface DirectoryUser {
  id: string
  username: string
  email?: string
  firstName?: string
  lastName?: string
  enabled?: boolean
}

export interface IdentityDeps {
  /** The gateway's auth state (`k8sAuthState`). */
  authState(): { mode: string; serviceAccount: boolean; impersonationDenied: boolean }
  /** Keycloak; throws when it cannot be asked (never a pass). */
  getUser(id: string): Promise<DirectoryUser | null>
  getUserGroups(id: string): Promise<string[]>
}

export type OwnerResult = { ok: true; identity: K8sIdentity; groups: string[] } | { ok: false; reason: string }

/**
 * The rule's owner as of NOW, or why the rule cannot act as them. Every
 * refusal is a sentence the run history shows.
 */
export async function resolveOwner(rule: Pick<PlatformRule, 'owner' | 'organisation' | 'scope'>, deps: IdentityDeps): Promise<OwnerResult> {
  const s = deps.authState()
  if (s.mode === 'service') {
    return {
      ok: false,
      reason:
        'The console reaches the cluster as its own service account (K8S_AUTH_MODE=service), so it cannot act as the rule’s owner. Unattended rules are off.',
    }
  }
  if (!s.serviceAccount) return { ok: false, reason: 'The console has no service account token to impersonate the rule’s owner with.' }
  if (s.impersonationDenied) return { ok: false, reason: 'The console service account may not impersonate users (the console-impersonator RBAC is missing).' }
  let user: DirectoryUser | null
  let groups: string[]
  try {
    user = await deps.getUser(rule.owner.id)
    if (!user) {
      return {
        ok: false,
        reason: `The rule’s owner (${rule.owner.name}) no longer has an account. Someone who manages the rule must save it again to take it over.`,
      }
    }
    if (user.enabled === false) {
      return {
        ok: false,
        reason: `The rule’s owner (${rule.owner.name}) has a disabled account. Someone who manages the rule must save it again to take it over.`,
      }
    }
    groups = await deps.getUserGroups(user.id)
  } catch (e) {
    return { ok: false, reason: `Keycloak could not be asked who the rule’s owner is now: ${e instanceof Error ? e.message : e}` }
  }
  const scope = mayManage(groups, rule.organisation, rule.scope)
  if (!scope.ok) return { ok: false, reason: `The rule’s owner (${rule.owner.name}) can no longer manage rules in this scope: ${scope.detail}` }
  const name = [user.firstName, user.lastName].filter(Boolean).join(' ') || user.username
  return {
    ok: true,
    groups,
    // No token: an unattended identity is only ever impersonated.
    identity: { token: '', user: { id: user.id, name, email: user.email ?? '', username: user.username, groups } },
  }
}

export interface EngineDeps {
  store: AutomationStore
  identity: IdentityDeps
  exec: ExecDeps
  /** The console tenant of an organisation; null when the directory does not know it. */
  tenantOfOrg(slug: string): Promise<string | null>
  /** Organisation of events in namespaces that belong to none (the platform's own). */
  platformOrg: string
  now(): number
  log(msg: string): void
}

const MAX_QUEUE = 1000
const HOUR_MS = 60 * 60_000

export class AutomationEngine {
  #chain: Promise<void> = Promise.resolve()
  #queued = 0
  #dropped = 0
  constructor(readonly deps: EngineDeps) {}

  get stats(): { queued: number; dropped: number } {
    return { queued: this.#queued, dropped: this.#dropped }
  }

  /** Hand an event to the engine. Never blocks and never throws: watchers call this inline. */
  submit(ev: AutomationEvent): void {
    if (this.#queued >= MAX_QUEUE) {
      this.#dropped++
      if (this.#dropped === 1 || this.#dropped % 100 === 0) this.deps.log(`[automation] queue full: dropped ${this.#dropped} event(s)`)
      return
    }
    this.#queued++
    this.#chain = this.#chain.then(() => this.process(ev)).catch((e) =>
      this.deps.log(`[automation] event ${ev.id} failed: ${e instanceof Error ? e.message : e}`)
    ).finally(() => {
      this.#queued--
    })
  }

  /** Wait for everything submitted so far (tests, shutdown). */
  idle(): Promise<void> {
    return this.#chain
  }

  /** One event: remember it, then fire every enabled rule of its organisation that selects it. */
  async process(raw: AutomationEvent): Promise<void> {
    const org = raw.organisation ?? this.deps.platformOrg
    const tenant = await this.deps.tenantOfOrg(org).catch(() => null)
    // An organisation the directory does not know has no rules here; never
    // route its events to anyone else's.
    if (!tenant) return
    const ev: AutomationEvent = { ...raw, organisation: org }
    await this.deps.store.putEvent(tenant, await eventDocIdOf(ev.id), ev).catch((e) => this.deps.log(`[automation] could not record event ${ev.id}: ${e}`))
    const rules = await this.deps.store.listRules(tenant)
    for (const r of rules) {
      if (r.data.organisation !== org || !ruleSelects(r.data, ev)) continue
      await this.fire(tenant, r, ev).catch((e) => this.deps.log(`[automation] rule ${r.id} on ${ev.id}: ${e instanceof Error ? e.message : e}`))
    }
  }

  /** Fire one rule for one event, exactly once. Returns the run id, or null when another firing already claimed it. */
  async fire(tenant: string, r: StoredRule, ev: AutomationEvent): Promise<string | null> {
    const rule = r.data
    const { store } = this.deps
    const runId = await runIdOf(r.id, ev.id)
    const record: RunRecord = {
      ruleId: r.id,
      ruleName: rule.name,
      ruleVersion: rule.version,
      trigger: 'event',
      event: eventSummary(ev),
      actor: { id: rule.owner.id, name: rule.owner.name, as: 'owner' },
      status: 'running',
      actions: [],
      startedAt: new Date(this.deps.now()).toISOString(),
    }
    if (!(await store.claimRun(tenant, runId, record))) return null
    const finish = (patch: Partial<RunRecord>) => store.putRun(tenant, runId, { ...record, ...patch, finishedAt: new Date(this.deps.now()).toISOString() })

    if (ev.causedByRule === r.id) {
      await finish({ status: 'skipped', reason: 'This event was caused by this rule’s own action, so it does not trigger the rule again.' })
      return runId
    }
    const since = new Date(this.deps.now() - HOUR_MS).toISOString()
    const recent = await store.countRuns(tenant, r.id, since, runId)
    if (recent >= rule.maxPerHour) {
      await finish({
        status: 'skipped',
        reason: `Throttled: the rule already fired ${recent} time${recent === 1 ? '' : 's'} in the last hour (limit ${rule.maxPerHour}).`,
      })
      return runId
    }
    const owner = await resolveOwner(rule, this.deps.identity)
    if (!owner.ok) {
      await finish({ status: 'refused', reason: owner.reason })
      await this.#tellOwner(tenant, r, ev, runId, 'refused', owner.reason)
      return runId
    }
    const actor: Actor = { identity: owner.identity, as: 'owner', org: rule.organisation, tenant }
    let actions: ActionResult[]
    try {
      actions = await executeRule({ id: r.id, ...rule }, ev, actor, this.deps.exec, { dryRun: false })
    } catch (e) {
      await finish({ status: 'failed', reason: e instanceof Error ? e.message : String(e) })
      return runId
    }
    const status = runStatusOf(actions)
    await finish({ status, actions })
    if (status === 'failed' || status === 'partial' || status === 'refused') {
      const why = actions.filter((a) => a.status === 'failed' || a.status === 'refused').map((a) => `${a.summary}: ${a.detail ?? a.status}`).join(' · ')
      await this.#tellOwner(tenant, r, ev, runId, status, why)
    }
    return runId
  }

  /** A firing that did not do what it was for is the owner's to hear about. */
  async #tellOwner(tenant: string, r: StoredRule, ev: AutomationEvent, runId: string, status: string, why: string): Promise<void> {
    const doc: NotificationDoc = {
      kind: 'warning',
      source: 'system',
      title: `Automation rule “${r.data.name}” ${status === 'partial' ? 'partly failed' : status}`,
      description: `On: ${ev.title}\n${why}`.slice(0, 1500),
      href: `/platform?${new URLSearchParams({ section: 'automation-runs', rule: r.id, run: runId })}`,
      key: `automation-failure:${runId}`,
      severity: 'medium',
      actor: { id: 'automation', label: 'Automation' },
      target: { type: 'automation-rule', id: r.id, label: r.data.name },
      audience: [r.data.owner.id],
      at: new Date(this.deps.now()).toISOString(),
    }
    await this.deps.exec.notify(tenant, doc).catch(() => null)
  }
}
