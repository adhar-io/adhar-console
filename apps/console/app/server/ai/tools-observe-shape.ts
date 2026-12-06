/**
 * Pure shaping helpers for the observability tools (tools-observe.ts): time
 * parsing, series summaries, log line compaction, trace span trees, and the
 * size guard that keeps every result inside the model's context.
 *
 * No I/O here — everything is unit-testable without a backend.
 */

/* ───────────────────────── time ───────────────────────── */

const UNIT_MS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }

/** `90s`, `5m`, `1h`, `2d`, `1w` → milliseconds; null when not a duration. */
export function durationMs(v: unknown): number | null {
  if (typeof v !== 'string') return null
  const m = /^\s*(\d+(?:\.\d+)?)\s*(s|m|h|d|w)\s*$/.exec(v)
  if (!m) return null
  const ms = Number(m[1]) * UNIT_MS[m[2]]
  return Number.isFinite(ms) && ms > 0 ? ms : null
}

/**
 * A point in time from a tool argument: `now`, a relative duration meaning
 * "that long ago" (`1h`, `now-1h`), an RFC 3339 timestamp, or a unix time in
 * seconds or milliseconds. Null when unreadable.
 */
export function parseTime(v: unknown, now: number): number | null {
  if (v === undefined || v === null || v === '') return null
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v
  if (typeof v !== 'string') return null
  const s = v.trim()
  if (s === 'now') return now
  const rel = /^now\s*-\s*(.+)$/.exec(s)
  const ago = durationMs(rel ? rel[1] : s)
  if (ago !== null) return now - ago
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s)
    return n < 1e12 ? n * 1000 : n
  }
  const t = Date.parse(s)
  return Number.isFinite(t) ? t : null
}

export interface TimeRange {
  start: number
  end: number
  /** Set when the requested range was cut to `maxMs`. */
  clamped?: string
}

/** Resolve since/until into a bounded [start, end] in ms; an error string when unreadable. */
export function resolveRange(
  since: unknown,
  until: unknown,
  now: number,
  defaultMs: number,
  maxMs: number,
): TimeRange | string {
  const end = until === undefined || until === null || until === '' ? now : parseTime(until, now)
  if (end === null) return `could not read "until" (${String(until)}); use e.g. "now", "30m" or an RFC 3339 time`
  const start = since === undefined || since === null || since === '' ? end - defaultMs : parseTime(since, now)
  if (start === null) return `could not read "since" (${String(since)}); use e.g. "1h", "now-6h" or an RFC 3339 time`
  if (start >= end) return '"since" must be before "until"'
  if (end - start > maxMs) {
    return { start: end - maxMs, end, clamped: `range cut to the last ${humanMs(maxMs)} before "until"` }
  }
  return { start, end }
}

export function humanMs(ms: number): string {
  if (ms % UNIT_MS.d === 0) return `${ms / UNIT_MS.d}d`
  if (ms % UNIT_MS.h === 0) return `${ms / UNIT_MS.h}h`
  if (ms % UNIT_MS.m === 0) return `${ms / UNIT_MS.m}m`
  return `${Math.round(ms / 1000)}s`
}

/** A step (seconds) so a range has at most `maxPoints` points, never below `requested`. */
export function autoStep(rangeMs: number, maxPoints: number, requestedSec?: number): number {
  const floor = Math.ceil(rangeMs / 1000 / maxPoints)
  const want = requestedSec && requestedSec > 0 ? requestedSec : floor
  return Math.max(want, floor, 1)
}

/* ───────────────────────── numbers & labels ───────────────────────── */

/** Four significant digits, as a number; null for NaN/±Inf. */
export function num(v: unknown): number | null {
  const n = typeof v === 'number' ? v : Number(v)
  if (!Number.isFinite(n)) return null
  if (n === 0) return 0
  return Number(n.toPrecision(4))
}

const MAX_LABELS = 12
const MAX_LABEL_VALUE = 120

/** A label set made safe to hand the model: bounded in count and length. */
export function compactLabels(labels: Record<string, string> | undefined, drop: readonly string[] = []): Record<string, string> {
  const out: Record<string, string> = {}
  let n = 0
  for (const [k, v] of Object.entries(labels ?? {})) {
    if (drop.includes(k)) continue
    if (n++ >= MAX_LABELS) {
      out['…'] = `${Object.keys(labels ?? {}).length - MAX_LABELS} more labels`
      break
    }
    const s = String(v)
    out[k] = s.length > MAX_LABEL_VALUE ? `${s.slice(0, MAX_LABEL_VALUE)}…` : s
  }
  return out
}

/* ───────────────────────── Prometheus results ───────────────────────── */

export interface PromVectorSample {
  metric?: Record<string, string>
  value?: [number, string]
}
export interface PromMatrixSeries {
  metric?: Record<string, string>
  values?: Array<[number, string]>
}

/** Instant vector → the top `limit` samples by value. */
export function summariseVector(result: PromVectorSample[], limit: number) {
  const rows = result.map((s) => ({ labels: compactLabels(s.metric), value: num(s.value?.[1]), at: s.value?.[0] }))
  rows.sort((a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity))
  return {
    seriesTotal: rows.length,
    ...(rows.length > limit ? { truncated: true, note: `showing the ${limit} highest of ${rows.length} series` } : {}),
    series: rows.slice(0, limit).map(({ labels, value }) => ({ labels, value })),
  }
}

/** One series → min/max/avg/first/last and a handful of evenly spaced points. */
export function summariseSeries(s: PromMatrixSeries, samplePoints = 12) {
  const pts = (s.values ?? [])
    .map(([t, v]) => [t, Number(v)] as [number, number])
    .filter(([, v]) => Number.isFinite(v))
  if (!pts.length) return { labels: compactLabels(s.metric), points: 0 }
  let min = Infinity
  let max = -Infinity
  let sum = 0
  for (const [, v] of pts) {
    if (v < min) min = v
    if (v > max) max = v
    sum += v
  }
  const pick: Array<[string, number | null]> = []
  const n = Math.min(samplePoints, pts.length)
  for (let i = 0; i < n; i++) {
    // Evenly spaced, always ending on the last point.
    const idx = n === 1 ? pts.length - 1 : Math.round((i * (pts.length - 1)) / (n - 1))
    pick.push([new Date(pts[idx][0] * 1000).toISOString(), num(pts[idx][1])])
  }
  return {
    labels: compactLabels(s.metric),
    points: pts.length,
    min: num(min),
    max: num(max),
    avg: num(sum / pts.length),
    first: num(pts[0][1]),
    last: num(pts[pts.length - 1][1]),
    sample: pick,
  }
}

/** A matrix → the `limit` series with the highest peak, each summarised. */
export function summariseMatrix(result: PromMatrixSeries[], limit: number) {
  const all = result.map((s) => summariseSeries(s))
  const peakOf = (x: { max?: number | null }) => (typeof x.max === 'number' ? x.max : -Infinity)
  all.sort((a, b) => peakOf(b) - peakOf(a))
  return {
    seriesTotal: all.length,
    ...(all.length > limit ? { truncated: true, note: `showing the ${limit} series with the highest peak of ${all.length}` } : {}),
    series: all.slice(0, limit),
  }
}

/* ───────────────────────── Loki streams ───────────────────────── */

export interface LokiStream {
  stream?: Record<string, string>
  values?: Array<[string, string]>
}

const MAX_LINE = 400

/** Streams → one time-ordered list of lines, labels common to all streams pulled out once. */
export function flattenStreams(streams: LokiStream[], direction: 'backward' | 'forward', limit: number) {
  const labelSets = streams.map((s) => s.stream ?? {})
  const common: Record<string, string> = {}
  if (labelSets.length) {
    for (const [k, v] of Object.entries(labelSets[0])) {
      if (labelSets.every((l) => l[k] === v)) common[k] = v
    }
  }
  const lines: Array<{ ns: bigint; ts: string; labels?: string; line: string }> = []
  for (const s of streams) {
    const own = Object.entries(s.stream ?? {})
      .filter(([k]) => !(k in common))
      .map(([k, v]) => `${k}=${v}`)
      .join(',')
    for (const [ts, line] of s.values ?? []) {
      let ns: bigint
      try {
        ns = BigInt(ts)
      } catch {
        continue
      }
      lines.push({
        ns,
        ts: new Date(Number(ns / 1_000_000n)).toISOString(),
        ...(own ? { labels: own.length > 160 ? `${own.slice(0, 160)}…` : own } : {}),
        line: line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}… [${line.length - MAX_LINE} more chars]` : line,
      })
    }
  }
  lines.sort((a, b) => (direction === 'forward' ? (a.ns < b.ns ? -1 : a.ns > b.ns ? 1 : 0) : a.ns > b.ns ? -1 : a.ns < b.ns ? 1 : 0))
  return {
    commonLabels: compactLabels(common),
    streams: streams.length,
    lineTotal: lines.length,
    ...(lines.length > limit ? { truncated: true } : {}),
    lines: lines.slice(0, limit).map(({ ns: _ns, ...rest }) => rest),
  }
}

/* ───────────────────────── traces ───────────────────────── */

interface OtlpAttr {
  key?: string
  value?: { stringValue?: string; intValue?: string | number; boolValue?: boolean; doubleValue?: number }
}
interface OtlpSpan {
  traceId?: string
  spanId?: string
  parentSpanId?: string
  name?: string
  kind?: string | number
  startTimeUnixNano?: string | number
  endTimeUnixNano?: string | number
  status?: { code?: string | number; message?: string }
  attributes?: OtlpAttr[]
}
interface OtlpScope {
  spans?: OtlpSpan[]
}
interface OtlpResourceSpans {
  resource?: { attributes?: OtlpAttr[] }
  scopeSpans?: OtlpScope[]
  instrumentationLibrarySpans?: OtlpScope[]
}

function attrValue(a: OtlpAttr | undefined): string | undefined {
  const v = a?.value
  if (!v) return undefined
  if (v.stringValue !== undefined) return v.stringValue
  if (v.intValue !== undefined) return String(v.intValue)
  if (v.doubleValue !== undefined) return String(v.doubleValue)
  if (v.boolValue !== undefined) return String(v.boolValue)
  return undefined
}

function nanos(v: string | number | undefined): bigint | null {
  if (v === undefined) return null
  try {
    return BigInt(typeof v === 'number' ? Math.trunc(v) : v)
  } catch {
    return null
  }
}

const isError = (s: OtlpSpan) => s.status?.code === 2 || s.status?.code === 'STATUS_CODE_ERROR'

/** Attributes worth showing on a span (the rest are noise for a diagnosis). */
const SPAN_ATTRS = [
  'http.method',
  'http.request.method',
  'http.route',
  'http.target',
  'url.path',
  'http.status_code',
  'http.response.status_code',
  'db.system',
  'db.operation',
  'rpc.method',
  'messaging.destination.name',
  'exception.type',
  'exception.message',
  'error.type',
]

/**
 * A Tempo trace (OTLP JSON — v1 `batches` or v2 `trace.resourceSpans`) → a
 * bounded span tree: depth-first with depth, duration and error flags, plus
 * the error spans and the slowest spans called out.
 */
export function summariseTrace(body: unknown, maxSpans = 60) {
  const b = body as { batches?: OtlpResourceSpans[]; resourceSpans?: OtlpResourceSpans[]; trace?: { resourceSpans?: OtlpResourceSpans[] } }
  const groups = b?.batches ?? b?.resourceSpans ?? b?.trace?.resourceSpans ?? []
  interface Node {
    id: string
    parent?: string
    service: string
    name: string
    startNs: bigint
    durationMs: number
    error: boolean
    statusMessage?: string
    attrs: Record<string, string>
    children: Node[]
  }
  const nodes = new Map<string, Node>()
  for (const g of groups) {
    const service = attrValue(g.resource?.attributes?.find((a) => a.key === 'service.name')) ?? 'unknown'
    for (const scope of [...(g.scopeSpans ?? []), ...(g.instrumentationLibrarySpans ?? [])]) {
      for (const s of scope.spans ?? []) {
        const start = nanos(s.startTimeUnixNano)
        const end = nanos(s.endTimeUnixNano)
        if (!s.spanId || start === null || end === null) continue
        const attrs: Record<string, string> = {}
        for (const a of s.attributes ?? []) {
          if (a.key && SPAN_ATTRS.includes(a.key)) {
            const v = attrValue(a)
            if (v !== undefined) attrs[a.key] = v.length > 200 ? `${v.slice(0, 200)}…` : v
          }
        }
        nodes.set(s.spanId, {
          id: s.spanId,
          parent: s.parentSpanId || undefined,
          service,
          name: s.name ?? '',
          startNs: start,
          durationMs: Number(end - start) / 1e6,
          error: isError(s),
          ...(s.status?.message ? { statusMessage: s.status.message.slice(0, 300) } : {}),
          attrs,
          children: [],
        })
      }
    }
  }
  if (!nodes.size) return null
  const roots: Node[] = []
  for (const n of nodes.values()) {
    const p = n.parent ? nodes.get(n.parent) : undefined
    if (p) p.children.push(n)
    else roots.push(n)
  }
  const byStart = (a: Node, c: Node) => (a.startNs < c.startNs ? -1 : a.startNs > c.startNs ? 1 : 0)
  roots.sort(byStart)
  const traceStart = roots.reduce((m, r) => (r.startNs < m ? r.startNs : m), roots[0].startNs)
  const ordered: Array<{ node: Node; depth: number }> = []
  const walk = (n: Node, depth: number) => {
    ordered.push({ node: n, depth })
    n.children.sort(byStart).forEach((c) => walk(c, depth + 1))
  }
  roots.forEach((r) => walk(r, 0))
  const all = [...nodes.values()]
  const traceEnd = all.reduce((m, n) => {
    const e = n.startNs + BigInt(Math.round(n.durationMs * 1e6))
    return e > m ? e : m
  }, traceStart)
  const render = (n: Node, depth?: number) => ({
    ...(depth !== undefined ? { depth } : {}),
    service: n.service,
    name: n.name,
    offsetMs: num(Number(n.startNs - traceStart) / 1e6),
    durationMs: num(n.durationMs),
    ...(n.error ? { error: true } : {}),
    ...(n.statusMessage ? { statusMessage: n.statusMessage } : {}),
    ...(Object.keys(n.attrs).length ? { attrs: n.attrs } : {}),
  })
  const errors = all.filter((n) => n.error)
  return {
    spanCount: all.length,
    durationMs: num(Number(traceEnd - traceStart) / 1e6),
    services: [...new Set(all.map((n) => n.service))].slice(0, 30),
    rootSpans: roots.length,
    errorCount: errors.length,
    errors: errors.slice(0, 10).map((n) => render(n)),
    slowest: [...all].sort((a, c) => c.durationMs - a.durationMs).slice(0, 5).map((n) => render(n)),
    ...(ordered.length > maxSpans
      ? { truncated: true, note: `span tree shows the first ${maxSpans} of ${ordered.length} spans (depth-first); errors and slowest above are over all spans` }
      : {}),
    tree: ordered.slice(0, maxSpans).map(({ node, depth }) => render(node, depth)),
  }
}

/* ───────────────────────── size guard ───────────────────────── */

export const MAX_RESULT_BYTES = 16_000

/**
 * Serialise `payload`, halving its `listKey` array until the JSON fits
 * `maxBytes`. Truncation is ANNOUNCED so the model never reports a fragment as
 * the whole answer.
 */
export function fit(payload: Record<string, unknown>, listKey: string, maxBytes = MAX_RESULT_BYTES): string {
  let out = JSON.stringify(payload)
  if (out.length <= maxBytes) return out
  const list = payload[listKey]
  if (!Array.isArray(list)) return out.slice(0, maxBytes)
  let keep = list.length
  while (keep > 1 && out.length > maxBytes) {
    keep = Math.floor(keep / 2)
    out = JSON.stringify({
      ...payload,
      [listKey]: list.slice(0, keep),
      truncated: true,
      sizeNote: `result too large: kept ${keep} of ${list.length} ${listKey}. Narrow the query (fewer series, shorter range, a tighter selector) to see more.`,
    })
  }
  return out.length <= maxBytes ? out : JSON.stringify({ error: 'result too large to return', hint: 'Narrow the query.' })
}

/* ───────────────────────── query text ───────────────────────── */

/** Escape a value for a PromQL / LogQL / TraceQL double-quoted string. */
export function esc(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/** Escape a literal for a PromQL regex matcher (RE2). */
export function escRe(v: string): string {
  return esc(v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
}

/**
 * Anchored pod regex for a workload: Deployment pods (`name-<rs>-<pod>`),
 * DaemonSet pods (`name-<hash>`), StatefulSet pods (`name-0`). Same rule as the
 * Discover module's golden signals (a bare `name.*` would match `name-worker`).
 */
export function podRegex(workload: string): string {
  const n = escRe(workload)
  return `${n}(-[a-z0-9]{5,10}){1,2}|${n}-[0-9]+`
}

/** A Kubernetes DNS-1123 name (namespace, workload). */
export const DNS_NAME = /^[a-z0-9]([a-z0-9-]{0,251}[a-z0-9])?$/
