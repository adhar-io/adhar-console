import { env } from '@adhar/utils'
import { type CloudEvent, ENV_BRIDGE_URL, hierarchyOfNamespace } from './bus.ts'
import type { NotificationDoc } from './notify.ts'

/**
 * Durable-workflow approvals → the Notification Center (design 0029 §11.6,
 * T5-C2). The per-namespace interpreter publishes
 * `io.adhar.workflow.approval.requested` (`engine: temporal`) onto
 * `adhar.workflow`; this reads it back through the SAME Strimzi bridge, with
 * its consumer API, and notifies the approvers. Argo approvals are not read
 * here: the console's own recorder sees those on the API server and notifies
 * them itself (`workflows/recorder.ts`), so an `engine: argo` (or absent)
 * event is skipped.
 *
 * Who hears it, decided server-side from the event's NAMESPACE, never from
 * anything the event claims about its audience:
 *   - the notification lands in the namespace's organisation (tenant), so
 *     nobody outside it can see it at all;
 *   - named approvers (groups, `user:`/`group:` prefixed or bare) are resolved
 *     to Keycloak users; when none resolve, nothing is sent (never widened);
 *   - no approvers named: the namespace's TEAM group (`ws-team-<org>.<team>`),
 *     because teams are the isolation unit and a run name is theirs; a
 *     namespace with no team label falls back to the organisation.
 *
 * Delivery is at least once (offsets are committed after a batch is handled)
 * and the notification key is the event id, so a re-read batch is
 * de-duplicated by `emitNotification`. Opt-in exactly like the publisher:
 * nothing runs without `ADHAR_EVENTS_BRIDGE_URL`.
 */

export const CONSUMER_GROUP = 'adhar-console-approvals'
export const WORKFLOW_TOPIC = 'adhar.workflow'
const V2 = 'application/vnd.kafka.v2+json'
const JSON_V2 = 'application/vnd.kafka.json.v2+json'

/** A record as the bridge returns it in the json embedded format. */
export interface BridgeRecord {
  topic?: string
  key?: unknown
  value?: unknown
  partition?: number
  offset?: number
}

export interface ApprovalAsk {
  namespace: string
  workflowId: string
  runId: string
  node: string
  approvers: string[]
  forbidSelfApproval: boolean
  definition?: string
  submitter?: string
  timeout?: string
  id: string
}

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
const str = (v: unknown) => (typeof v === 'string' ? v : undefined)

/** A Temporal approval.requested event, or null for anything else (Argo's, malformed, another type). */
export function durableApprovalOf(value: unknown): ApprovalAsk | null {
  if (!value || typeof value !== 'object') return null
  const e = value as CloudEvent
  if (e.type !== 'io.adhar.workflow.approval.requested' || e.engine !== 'temporal' || !e.id) return null
  const d = (e.data && typeof e.data === 'object' ? e.data : {}) as Record<string, unknown>
  // The namespace comes from the subject the interpreter writes
  // (`<ns>/<wid>/<rid>/<node>`) and must agree with `data.namespace`: an
  // event naming one namespace in each is not routed anywhere.
  const ns = (e.subject ?? '').split('/')[0]
  if (!DNS_LABEL.test(ns) || (d.namespace !== undefined && d.namespace !== ns)) return null
  const workflowId = str(d.workflowId)
  const runId = str(d.runId)
  const node = str(d.node)
  if (!workflowId || !runId || !node) return null
  const approvers = Array.isArray(d.approvers) ? d.approvers.filter((a): a is string => typeof a === 'string' && a.trim() !== '').map((a) => a.trim()) : []
  return {
    namespace: ns,
    workflowId,
    runId,
    node,
    approvers,
    forbidSelfApproval: d.forbidSelfApproval === true,
    ...(str(d.definition) ? { definition: str(d.definition) } : {}),
    ...(str(d.submitter) ? { submitter: str(d.submitter) } : {}),
    ...(str(d.timeout) ? { timeout: str(d.timeout) } : {}),
    id: e.id,
  }
}

/** The run page, at the waiting node (the UI's `temporal:<ns>/canvas/<wid>/<rid>` reference). */
export function durableRunHref(a: Pick<ApprovalAsk, 'namespace' | 'workflowId' | 'runId' | 'node'>): string {
  const q = new URLSearchParams({ section: 'workflow-runs', run: `temporal:${a.namespace}/canvas/${encodeURIComponent(a.workflowId)}/${a.runId}`, node: a.node })
  return `/platform?${q}`
}

export function durableApprovalNotification(a: ApprovalAsk, at: string): NotificationDoc {
  const what = a.definition ? `${a.definition} (${a.workflowId})` : a.workflowId
  return {
    kind: 'warning',
    source: 'platform',
    severity: 'medium',
    title: `Approval requested: ${what}`,
    description: `${a.namespace} · step ${a.node}${a.approvers.length ? ` · approvers: ${a.approvers.join(', ')}` : ''}${a.forbidSelfApproval ? ' · the submitter may not approve' : ''}${a.timeout ? ` · times out after ${a.timeout}` : ''}`,
    href: durableRunHref(a),
    key: `durable-approval:${a.id}`,
    target: { type: 'durable-run', id: `${a.namespace}/${a.workflowId}/${a.runId}`, label: `${a.namespace}/${a.workflowId}` },
    at,
  }
}

export interface ConsumerDeps {
  emit(tenant: string, doc: NotificationDoc): Promise<void>
  tenantOf(namespace: string): string
  /** `ws-team-<org>.<team>` from the namespace's `adhar.io/organisation` + `adhar.io/team` labels; undefined = no team. */
  teamGroupOf(namespace: string): string | undefined
  usersByName(names: string[]): Promise<string[]>
  groupMembers(groups: string[]): Promise<string[]>
  now(): number
  log(msg: string): void
}

/** Who should hear an approval (see the module comment). `null` = nobody resolves: do not send. `[]` = the whole tenant. */
export async function audienceOf(a: ApprovalAsk, deps: Pick<ConsumerDeps, 'teamGroupOf' | 'usersByName' | 'groupMembers'>): Promise<string[] | null> {
  if (a.approvers.length) {
    const strip = (s: string) => s.replace(/^(group|user):/i, '').replace(/^oidc:/i, '').replace(/^\//, '')
    const groups = a.approvers.filter((x) => !/^user:/i.test(x)).map(strip)
    const users = a.approvers.filter((x) => !/^group:/i.test(x)).map(strip)
    const [g, u] = await Promise.all([deps.groupMembers(groups).catch(() => []), deps.usersByName(users).catch(() => [])])
    const ids = [...new Set([...g, ...u])]
    return ids.length ? ids : null
  }
  const group = deps.teamGroupOf(a.namespace)
  if (!group) return []
  const ids = await deps.groupMembers([group]).catch(() => [])
  return ids.length ? [...new Set(ids)] : null
}

/** Handle one batch of records; resolves when every notification was attempted. */
export async function handleRecords(records: BridgeRecord[], deps: ConsumerDeps): Promise<{ notified: number; skipped: number }> {
  let notified = 0
  let skipped = 0
  for (const rec of records) {
    const a = durableApprovalOf(rec.value)
    if (!a) {
      skipped++
      continue
    }
    const audience = await audienceOf(a, deps)
    if (audience === null) {
      deps.log(`[bus-consumer] approval ${a.namespace}/${a.workflowId} step ${a.node}: nobody resolved (${a.approvers.join(', ') || 'team'}) — not announced`)
      skipped++
      continue
    }
    const doc = durableApprovalNotification(a, new Date(deps.now()).toISOString())
    await deps.emit(deps.tenantOf(a.namespace), { ...doc, ...(audience.length ? { audience } : {}) }).catch((e) => deps.log(`[bus-consumer] notify: ${e}`))
    notified++
  }
  return { notified, skipped }
}

/* ─────────────────────────── the bridge's consumer API ─────────────────────────── */

export interface BridgeConsumerOptions {
  bridgeUrl: string
  fetch?: typeof fetch
  group?: string
  instance?: string
  timeoutMs?: number
}

/**
 * One consumer instance on the Strimzi bridge (HTTP bridge v2 API):
 * create → subscribe → poll records → commit → delete. The instance URL is
 * built from the configured bridge address, not the `base_uri` the bridge
 * advertises (that names a pod host the console may not resolve).
 */
export class BridgeConsumer {
  readonly #url: string
  readonly #fetch: typeof fetch
  readonly #group: string
  readonly #instance: string
  readonly #timeoutMs: number
  #ready = false

  constructor(o: BridgeConsumerOptions) {
    this.#url = o.bridgeUrl.trim().replace(/\/+$/, '')
    this.#fetch = o.fetch ?? fetch
    this.#group = o.group ?? CONSUMER_GROUP
    this.#instance = o.instance ?? `console-${crypto.randomUUID().slice(0, 8)}`
    this.#timeoutMs = o.timeoutMs ?? 15_000
  }

  get base(): string {
    return `${this.#url}/consumers/${this.#group}/instances/${this.#instance}`
  }

  async #call(method: string, url: string, body?: unknown, accept = V2): Promise<Response> {
    return await this.#fetch(url, {
      method,
      headers: { accept, ...(body !== undefined ? { 'content-type': V2 } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(this.#timeoutMs),
    })
  }

  /** Create the instance and subscribe it. Starts at the LATEST offset: an approval announced before the console existed was the poll's to show. */
  async open(): Promise<void> {
    const created = await this.#call('POST', `${this.#url}/consumers/${this.#group}`, { name: this.#instance, format: 'json', 'auto.offset.reset': 'latest', 'enable.auto.commit': false })
    await created.body?.cancel()
    // 409: an instance of this name survives from before a restart; reuse it.
    if (!created.ok && created.status !== 409) throw new Error(`creating the bridge consumer: HTTP ${created.status}`)
    const sub = await this.#call('POST', `${this.base}/subscription`, { topics: [WORKFLOW_TOPIC] })
    await sub.body?.cancel()
    if (!sub.ok) throw new Error(`subscribing to ${WORKFLOW_TOPIC}: HTTP ${sub.status}`)
    this.#ready = true
  }

  /** One poll. A 404 means the bridge expired the instance: `open` again. */
  async poll(): Promise<BridgeRecord[]> {
    if (!this.#ready) await this.open()
    const res = await this.#call('GET', `${this.base}/records?timeout=5000&max_bytes=1048576`, undefined, JSON_V2)
    if (res.status === 404) {
      await res.body?.cancel()
      this.#ready = false
      return []
    }
    if (!res.ok) {
      await res.body?.cancel()
      throw new Error(`polling ${WORKFLOW_TOPIC}: HTTP ${res.status}`)
    }
    const body = await res.json().catch(() => [])
    return Array.isArray(body) ? body as BridgeRecord[] : []
  }

  /** Commit what was handled: the next offset of the last record per partition. */
  async commit(records: BridgeRecord[]): Promise<void> {
    const last = new Map<string, { topic: string; partition: number; offset: number }>()
    for (const r of records) {
      if (typeof r.partition !== 'number' || typeof r.offset !== 'number') continue
      const topic = r.topic ?? WORKFLOW_TOPIC
      const k = `${topic}:${r.partition}`
      const prev = last.get(k)
      if (!prev || r.offset >= prev.offset) last.set(k, { topic, partition: r.partition, offset: r.offset })
    }
    if (!last.size) return
    const res = await this.#call('POST', `${this.base}/offsets`, { offsets: [...last.values()].map((o) => ({ ...o, offset: o.offset + 1 })) })
    await res.body?.cancel()
    if (!res.ok) throw new Error(`committing offsets: HTTP ${res.status}`)
  }

  async close(): Promise<void> {
    if (!this.#ready) return
    this.#ready = false
    const res = await this.#call('DELETE', this.base).catch(() => null)
    await res?.body?.cancel()
  }
}

/**
 * Run the consumer until `stopped()`. Errors back off (5 s doubling to 5 min)
 * and never end the loop; the bus is advisory and the approvals page still
 * polls (§8.8).
 */
export async function runApprovalConsumer(consumer: Pick<BridgeConsumer, 'poll' | 'commit' | 'close'>, deps: ConsumerDeps, stopped: () => boolean, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<void> {
  let backoff = 5_000
  while (!stopped()) {
    try {
      const records = await consumer.poll()
      if (records.length) {
        await handleRecords(records, deps)
        await consumer.commit(records)
      }
      backoff = 5_000
    } catch (e) {
      deps.log(`[bus-consumer] ${e instanceof Error ? e.message : String(e)}; retrying in ${Math.round(backoff / 1000)} s`)
      await sleep(backoff)
      backoff = Math.min(backoff * 2, 5 * 60_000)
    }
  }
  await consumer.close()
}

/** The bridge address, or null when the bus is off (opt-in). */
export function consumerBridgeUrl(): string | null {
  if (env('ADHAR_DURABLE_APPROVAL_CONSUMER_DISABLED') === 'true') return null
  const u = (env(ENV_BRIDGE_URL) ?? '').trim()
  return u || null
}

/** The namespace's team group, from the hierarchy the recorder keeps (Keycloak's `ws-team-<org>.<team>`). */
export function teamGroupOfNamespace(namespace: string): string | undefined {
  const h = hierarchyOfNamespace(namespace)
  return h.organisation && h.team ? `ws-team-${h.organisation}.${h.team}` : undefined
}
