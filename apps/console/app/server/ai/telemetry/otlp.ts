/**
 * A minimal OTLP/HTTP JSON span exporter.
 *
 * Hand-rolled rather than pulling in @opentelemetry/*: the console only ever
 * emits a handful of spans per AI run, the SDK would add a dependency tree to
 * a shared lockfile for that, and its global context/propagation machinery
 * buys nothing in a request handler that already knows every parent span.
 *
 * Wire format: https://opentelemetry.io/docs/specs/otlp/#json-protobuf-encoding
 * (trace/span ids are lower-case hex, int64 fields are decimal strings).
 *
 * Contract with the caller: `enqueue` never throws, never awaits and never
 * blocks. Spans are batched, posted in the background with a short timeout,
 * and dropped — counted, not retried — when the collector is slow or down. A
 * trace is a diagnostic aid; it must not be the reason a run is late.
 */

export type AttrValue = string | number | boolean | string[]
export type Attrs = Record<string, AttrValue | undefined>

/** OTLP SpanKind. */
export const SPAN_KIND_INTERNAL = 1
export const SPAN_KIND_CLIENT = 3
/** OTLP StatusCode. */
export const STATUS_UNSET = 0
export const STATUS_OK = 1
export const STATUS_ERROR = 2

export interface SpanEvent {
  name: string
  timeMs: number
  attributes?: Attrs
}

export interface SpanRecord {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  kind: number
  startMs: number
  endMs: number
  attributes: Attrs
  events?: SpanEvent[]
  status?: { code: number; message?: string }
}

export interface ExporterConfig {
  /** Full traces URL, e.g. https://langfuse.example/api/public/otel/v1/traces. */
  endpoint: string
  headers: Record<string, string>
  /** OTLP resource attributes (service.name, deployment.environment, …). */
  resource: Attrs
}

/* ───────────── encoding ───────────── */

interface OtlpAnyValue {
  stringValue?: string
  intValue?: string
  doubleValue?: number
  boolValue?: boolean
  arrayValue?: { values: OtlpAnyValue[] }
}

function anyValue(v: AttrValue): OtlpAnyValue {
  if (typeof v === 'string') return { stringValue: v }
  if (typeof v === 'boolean') return { boolValue: v }
  if (Array.isArray(v)) return { arrayValue: { values: v.map((s) => ({ stringValue: String(s) })) } }
  return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v }
}

export function encodeAttributes(attrs: Attrs | undefined): Array<{ key: string; value: OtlpAnyValue }> {
  const out: Array<{ key: string; value: OtlpAnyValue }> = []
  for (const [key, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || (typeof v === 'number' && !Number.isFinite(v))) continue
    out.push({ key, value: anyValue(v) })
  }
  return out
}

/**
 * Milliseconds (fractional, from performance.timeOrigin + now) → unix nanos as
 * a decimal string. Microsecond precision is all the clock offers; the string
 * concat avoids float rounding past 2^53 that `ms * 1e6` would hit.
 */
export function unixNanos(ms: number): string {
  return `${Math.round(ms * 1000)}000`
}

export function encodeSpans(spans: SpanRecord[], resource: Attrs, scope = { name: 'adhar-console.ai', version: '1' }) {
  return {
    resourceSpans: [
      {
        resource: { attributes: encodeAttributes(resource) },
        scopeSpans: [
          {
            scope,
            spans: spans.map((s) => ({
              traceId: s.traceId,
              spanId: s.spanId,
              ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
              name: s.name,
              kind: s.kind,
              startTimeUnixNano: unixNanos(s.startMs),
              endTimeUnixNano: unixNanos(Math.max(s.endMs, s.startMs)),
              attributes: encodeAttributes(s.attributes),
              events: (s.events ?? []).map((e) => ({
                name: e.name,
                timeUnixNano: unixNanos(e.timeMs),
                attributes: encodeAttributes(e.attributes),
              })),
              status: s.status ?? { code: STATUS_UNSET },
            })),
          },
        ],
      },
    ],
  }
}

/* ───────────── ids + clock ───────────── */

function hex(bytes: number): string {
  const a = new Uint8Array(bytes)
  crypto.getRandomValues(a)
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('')
}
export const newTraceId = (): string => hex(16)
export const newSpanId = (): string => hex(8)
export const nowMs = (): number => performance.timeOrigin + performance.now()

/* ───────────── exporter ───────────── */

/** Spans held while the collector is unreachable; beyond this new ones are dropped. */
export const MAX_QUEUE = 2048
/** Spans per POST. */
export const BATCH_SIZE = 128
/** How long spans wait to be batched with their siblings. */
const FLUSH_DELAY_MS = 1000
/** A collector that has not answered by now is treated as down for this batch. */
const POST_TIMEOUT_MS = 5000
/** Exporter failures are logged at most this often, so an outage is one line a minute, not one per run. */
const WARN_EVERY_MS = 60_000

type FetchFn = (input: string, init: RequestInit) => Promise<Response>

export class OtlpExporter {
  private queue: SpanRecord[] = []
  private timer: ReturnType<typeof setTimeout> | undefined
  private inflight: Promise<void> | null = null
  private lastWarn = 0
  dropped = 0
  exported = 0
  failed = 0

  constructor(
    private readonly cfg: ExporterConfig,
    private readonly fetchFn: FetchFn = (u, i) => fetch(u, i),
  ) {}

  /** Never throws, never blocks. */
  enqueue(span: SpanRecord): void {
    try {
      if (this.queue.length >= MAX_QUEUE) {
        this.dropped++
        this.warn(`queue full (${MAX_QUEUE}); dropping spans`)
        return
      }
      this.queue.push(span)
      if (this.queue.length >= BATCH_SIZE) this.kick(0)
      else this.kick(FLUSH_DELAY_MS)
    } catch {
      this.dropped++
    }
  }

  /** Drain everything queued now. Resolves when the posts settle; never rejects. */
  async flush(): Promise<void> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    while (this.queue.length || this.inflight) {
      if (this.inflight) {
        await this.inflight
        continue
      }
      this.inflight = this.post(this.queue.splice(0, BATCH_SIZE)).finally(() => (this.inflight = null))
    }
  }

  private kick(delay: number): void {
    if (this.timer !== undefined) {
      if (delay > 0) return
      clearTimeout(this.timer)
    }
    const timer = setTimeout(() => {
      this.timer = undefined
      void this.flush()
    }, delay)
    this.timer = timer
    // A pending flush must not keep a test or a shutting-down server alive.
    const D = (globalThis as { Deno?: { unrefTimer?(id: unknown): void } }).Deno
    try {
      D?.unrefTimer?.(timer)
    } catch { /* not Deno */ }
  }

  private async post(batch: SpanRecord[]): Promise<void> {
    if (!batch.length) return
    try {
      const res = await this.fetchFn(this.cfg.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...this.cfg.headers },
        body: JSON.stringify(encodeSpans(batch, this.cfg.resource)),
        signal: AbortSignal.timeout(POST_TIMEOUT_MS),
      })
      // Drain the body so the connection is reusable.
      const text = await res.text().catch(() => '')
      if (!res.ok) {
        this.failed += batch.length
        this.warn(`collector answered ${res.status}: ${text.slice(0, 200)}`)
        return
      }
      this.exported += batch.length
    } catch (e) {
      this.failed += batch.length
      this.warn(e instanceof Error ? e.message : String(e))
    }
  }

  private warn(msg: string): void {
    const now = Date.now()
    if (now - this.lastWarn < WARN_EVERY_MS) return
    this.lastWarn = now
    try {
      console.warn(`[ai-telemetry] export to ${new URL(this.cfg.endpoint).host} failed: ${msg}`)
    } catch { /* a logging failure must not reject the flush */ }
  }
}
