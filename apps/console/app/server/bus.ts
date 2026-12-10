import { env } from '@adhar/utils'

/**
 * The console on the platform event bus (adhar platform/events/CONTRACT.md;
 * design 0026 §7.5, W4-C3): CloudEvents 1.0 in STRUCTURED mode as the record
 * value, the `subject` as the record key, POSTed to the Strimzi KafkaBridge
 * `adhar-events` — the same wire the Go publisher (platform/events/
 * publisher.go) uses, so a consumer cannot tell the two apart.
 *
 * Four rules, all the Go publisher's:
 *   - **Opt-in.** Nothing is sent unless `ADHAR_EVENTS_BRIDGE_URL` is set; a
 *     platform with no bus is silent about not having one.
 *   - **Advisory.** `publish` returns nothing and never throws. A hung bridge,
 *     a full queue or no bus costs a counter, never a request or a watch.
 *   - **Bounded, newest wins.** The queue drops its OLDEST event when full:
 *     newer events describe the current state.
 *   - **One worker.** Events are delivered in the order they were handed
 *     over, one POST at a time, each bounded by a timeout.
 *
 * Only the topics the taxonomy declares (`Topics` in taxonomy.go) are ever
 * posted to: the shared cluster auto-creates topics, so a typo in a type would
 * otherwise SUCCEED into a one-partition topic nobody reads.
 */

export const SPEC_VERSION = '1.0'
export const ENV_BRIDGE_URL = 'ADHAR_EVENTS_BRIDGE_URL'
export const ENV_SOURCE = 'ADHAR_EVENTS_SOURCE'
export const COMPONENT = 'adhar-console'

/**
 * A deterministic event id: `sha256(parts.join(":"))`, first 32 hex
 * characters (taxonomy.go: `sha256(uid:phase)[0:32]` for Argo), so a restart
 * that re-sees a transition re-sends the SAME id and consumers de-duplicate.
 */
export async function deterministicId(...parts: string[]): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join(':')))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32)
}

/** taxonomy.go `Topics`, in its order. */
export const EVENT_TOPICS = ['adhar.platform', 'adhar.cluster', 'adhar.tenancy', 'adhar.delivery', 'adhar.ai', 'adhar.batch', 'adhar.workflow', 'adhar.resilience'] as const

const TYPE_RE = /^io\.adhar\.([a-z]+)\.[a-z]+\.[a-z]+$/

/** taxonomy.go `TopicFor`: `io.adhar.<domain>.…` → `adhar.<domain>`, only when declared. */
export function topicFor(type: string): string | null {
  const m = TYPE_RE.exec(type)
  if (!m) return null
  const topic = `adhar.${m[1]}`
  return (EVENT_TOPICS as readonly string[]).includes(topic) ? topic : null
}

/** The hierarchy extensions (ADR-0026), from a NAMESPACE's labels — never from the object. */
export interface Hierarchy {
  organisation?: string
  team?: string
  project?: string
  environment?: string
  plane?: string
}

export function hierarchyOfLabels(labels: Record<string, string> | undefined): Hierarchy {
  const l = labels ?? {}
  const out: Hierarchy = {}
  for (const k of ['organisation', 'team', 'project', 'environment', 'plane'] as const) {
    const v = l[`adhar.io/${k}`]
    if (v) out[k] = v
  }
  return out
}

export interface CloudEvent {
  specversion: '1.0'
  id: string
  source: string
  type: string
  subject?: string
  time: string
  datacontenttype?: 'application/json'
  data?: unknown
  adharorganisation?: string
  adharteam?: string
  adharproject?: string
  adharenvironment?: string
  adharplane?: string
  adharcorrelationid?: string
  /** `argo` | `temporal`, on `adhar.workflow` events only. */
  engine?: 'argo' | 'temporal'
}

/** `/adhar/<cluster>/<component>` (config.go SourceFor), or `ADHAR_EVENTS_SOURCE`. */
export function eventSource(cluster = env('ADHAR_CLUSTER_NAME') ?? '', override = env(ENV_SOURCE) ?? ''): string {
  if (override.trim()) return override.trim()
  return `/adhar/${cluster.trim() || 'unknown'}/${COMPONENT}`
}

export function newEvent(o: {
  id: string
  type: string
  subject?: string
  data?: unknown
  time: string
  source: string
  hierarchy?: Hierarchy
  correlation?: string
  engine?: 'argo' | 'temporal'
}): CloudEvent {
  const h = o.hierarchy ?? {}
  return {
    specversion: SPEC_VERSION,
    id: o.id,
    source: o.source,
    type: o.type,
    ...(o.subject ? { subject: o.subject } : {}),
    time: o.time,
    ...(o.data !== undefined ? { datacontenttype: 'application/json' as const, data: o.data } : {}),
    ...(h.organisation ? { adharorganisation: h.organisation } : {}),
    ...(h.team ? { adharteam: h.team } : {}),
    ...(h.project ? { adharproject: h.project } : {}),
    ...(h.environment ? { adharenvironment: h.environment } : {}),
    ...(h.plane ? { adharplane: h.plane } : {}),
    ...(o.correlation ? { adharcorrelationid: o.correlation } : {}),
    ...(o.engine ? { engine: o.engine } : {}),
  }
}

/** event.go `Validate`: what a strict consumer would drop the event for. */
export function eventError(e: CloudEvent): string | null {
  const missing = (['specversion', 'id', 'source', 'type', 'time'] as const).filter((k) => !e[k])
  if (missing.length) return `cloudevent is missing required attribute(s): ${missing.join(', ')}`
  if (e.specversion !== SPEC_VERSION) return `unsupported cloudevents specversion ${JSON.stringify(e.specversion)}`
  if (!TYPE_RE.test(e.type)) return `type ${JSON.stringify(e.type)} is not io.adhar.<domain>.<object>.<verb>`
  if (Number.isNaN(Date.parse(e.time))) return `time ${JSON.stringify(e.time)} is not RFC 3339`
  return null
}

export interface BusStats {
  sent: number
  failed: number
  dropped: number
  queued: number
}

export interface BusOptions {
  /** The bridge base URL; empty = disabled. */
  bridgeUrl: string
  fetch?: typeof fetch
  capacity?: number
  timeoutMs?: number
  log?(msg: string): void
}

export class EventBus {
  readonly #url: string
  readonly #fetch: typeof fetch
  readonly #capacity: number
  readonly #timeoutMs: number
  readonly #log: (msg: string) => void
  readonly #queue: CloudEvent[] = []
  #running: Promise<void> | null = null
  #sent = 0
  #failed = 0
  #dropped = 0
  #lastLogged = 0

  constructor(o: BusOptions) {
    this.#url = o.bridgeUrl.trim().replace(/\/+$/, '')
    this.#fetch = o.fetch ?? fetch
    this.#capacity = Math.max(1, o.capacity ?? 1000)
    this.#timeoutMs = o.timeoutMs ?? 5_000
    this.#log = o.log ?? ((m) => console.warn(m))
  }

  get enabled(): boolean {
    return this.#url !== ''
  }

  stats(): BusStats {
    return { sent: this.#sent, failed: this.#failed, dropped: this.#dropped, queued: this.#queue.length }
  }

  /** Hand an event over. Never throws, never waits. */
  publish(e: CloudEvent): void {
    if (!this.enabled) {
      this.#dropped++
      return
    }
    // A malformed event is a bug in the caller: counted, never sent, because a
    // strict consumer would drop it (or the whole batch) on the other side.
    const bad = eventError(e)
    if (bad) {
      this.#failed++
      this.#warn(`[bus] not publishing ${e.type}: ${bad}`)
      return
    }
    if (this.#queue.length >= this.#capacity) {
      this.#queue.shift()
      this.#dropped++
    }
    this.#queue.push(e)
    this.#running ??= this.#drain()
  }

  /** Resolves when everything handed over so far has been attempted (tests, shutdown). */
  async flush(): Promise<void> {
    while (this.#running) await this.#running
  }

  async #drain(): Promise<void> {
    // Yield first so a burst of publishes lands in the queue (and the
    // drop-oldest rule applies to it) before the first POST.
    await Promise.resolve()
    for (let e = this.#queue.shift(); e; e = this.#queue.shift()) await this.#deliver(e)
    // Cleared in the same turn as the empty check: a publish cannot slip in
    // between and find a worker that is about to stop.
    this.#running = null
  }

  async #deliver(e: CloudEvent): Promise<void> {
    const topic = topicFor(e.type)
    if (!topic) {
      this.#failed++
      this.#warn(`[bus] no declared topic for ${e.type}`)
      return
    }
    try {
      const res = await this.#fetch(`${this.#url}/topics/${topic}`, {
        method: 'POST',
        headers: { 'content-type': 'application/vnd.kafka.json.v2+json', accept: 'application/vnd.kafka.v2+json' },
        body: JSON.stringify({ records: [{ key: e.subject ?? '', value: e }] }),
        signal: AbortSignal.timeout(this.#timeoutMs),
      })
      await res.body?.cancel()
      if (res.status >= 300) {
        this.#failed++
        this.#warn(`[bus] the bridge answered ${res.status} for ${e.type}`)
        return
      }
      this.#sent++
    } catch (err) {
      this.#failed++
      this.#warn(`[bus] could not reach the bridge for ${e.type}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** At most one warning a minute: a bridge that is down would otherwise log once per event. */
  #warn(msg: string): void {
    const now = Date.now()
    if (now - this.#lastLogged < 60_000) return
    this.#lastLogged = now
    this.#log(`${msg} (sent ${this.#sent}, failed ${this.#failed}, dropped ${this.#dropped})`)
  }
}

/**
 * Namespace → hierarchy, kept by whoever already lists namespaces (the
 * workflow recorder, every five minutes) so a request handler can stamp the
 * extensions without a lookup of its own. Unknown namespace = no extensions.
 */
let namespaceHierarchy = new Map<string, Hierarchy>()

export function rememberNamespaceHierarchy(m: Map<string, Hierarchy>): void {
  namespaceHierarchy = m
}

export function hierarchyOfNamespace(namespace: string): Hierarchy {
  return namespaceHierarchy.get(namespace) ?? {}
}

let shared: EventBus | null = null

/** The process's bus, from the environment. Disabled (every publish a counted drop) without `ADHAR_EVENTS_BRIDGE_URL`. */
export function eventBus(): EventBus {
  shared ??= new EventBus({ bridgeUrl: env(ENV_BRIDGE_URL) ?? '' })
  return shared
}

/** Test seam. */
export function setEventBus(b: EventBus | null): void {
  shared = b
}
