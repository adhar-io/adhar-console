import { EMPTY_FORM, normDuration, percentile, selfTimes, type TagOp, type TraceHit, type TraceSearchForm, type TraceSpan } from './traceql.ts'

/**
 * Pure helpers behind the Traces workbench that are not TraceQL building or
 * Tempo parsing: query validation and history, reading a builder query back
 * into the form (so a shared `?q=` reopens in the builder), result filtering,
 * the duration distribution, per-service and per-operation summaries, span
 * search and exports. Unit tested in `trace-tools_test.ts`.
 */

/* ─────────── trace ids ─────────── */

/** A trace id as Tempo accepts it: 16 or 32 hex digits (dashes and spaces tolerated). */
export function cleanTraceId(raw: string): string | null {
  const s = raw.trim().toLowerCase().replace(/^0x/, '').replace(/[\s-]/g, '')
  return /^[0-9a-f]{16}$|^[0-9a-f]{32}$/.test(s) ? s : null
}

/* ─────────── TraceQL: validate, parse back, history ─────────── */

/**
 * Cheap structural check before a query is sent: balanced braces, brackets and
 * quotes, and a span-set to start from. Tempo stays the authority on the
 * grammar — this only catches what is certainly wrong. `null` = looks fine.
 */
export function validateTraceQL(query: string): string | null {
  const s = query.trim()
  if (!s) return null
  const stack: string[] = []
  const pairs: Record<string, string> = { '}': '{', ')': '(', ']': '[' }
  let quote: string | null = null
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quote) {
      if (c === '\\') i++
      else if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === '`') quote = c
    else if (c === '{' || c === '(' || c === '[') stack.push(c)
    else if (c in pairs) {
      if (stack.pop() !== pairs[c]) return `Unexpected “${c}” at position ${i + 1}`
    }
  }
  if (quote) return 'A quoted string is not closed'
  if (stack.length) return `Missing closing “${stack[stack.length - 1] === '{' ? '}' : stack[stack.length - 1] === '(' ? ')' : ']'}”`
  if (!/^[{(]/.test(s)) return 'A TraceQL query starts with a span set, e.g. { status = error }'
  return null
}

const TAG_OPS: TagOp[] = ['>=', '<=', '!=', '=~', '!~', '=', '>', '<']

function unquote(v: string): string | null {
  const s = v.trim()
  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) return null
    return s.slice(1, -1).replace(/\\(["\\])/g, '$1')
  }
  return /^[^\s"{}()|&]+$/.test(s) ? s : null
}

/** Split on top-level `&&`, leaving quoted strings alone. */
function splitAnd(body: string): string[] | null {
  const out: string[] = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (quoted) {
      cur += c
      if (c === '\\' && i + 1 < body.length) cur += body[++i]
      else if (c === '"') quoted = false
      continue
    }
    if (c === '"') {
      quoted = true
      cur += c
    } else if (c === '&' && body[i + 1] === '&') {
      out.push(cur)
      cur = ''
      i++
    } else if (c === '|' || c === '{' || c === '}' || c === '(' || c === ')') return null
    else cur += c
  }
  if (quoted) return null
  out.push(cur)
  return out.map((x) => x.trim())
}

/**
 * Read a query back into the builder form. Only the shape the builder writes
 * is understood — one span set of `&&`-joined comparisons; anything richer
 * (pipelines, `||`, structural operators) returns `null` and stays in code mode.
 */
export function parseTraceQL(query: string): TraceSearchForm | null {
  const s = query.trim()
  if (!s.startsWith('{') || !s.endsWith('}')) return null
  const body = s.slice(1, -1).trim()
  const form: TraceSearchForm = { ...EMPTY_FORM, tags: [] }
  if (!body) return form
  const parts = splitAnd(body)
  if (!parts) return null
  for (const part of parts) {
    const m = /^([A-Za-z_.:][\w.:/-]*)\s*(>=|<=|!=|=~|!~|=|>|<)\s*(.+)$/.exec(part)
    if (!m) return null
    const [, lhs, op, rhsRaw] = m
    const rhs = unquote(rhsRaw)
    if (rhs === null || !TAG_OPS.includes(op as TagOp)) return null
    if (lhs === 'resource.service.name' && op === '=' && !form.service) form.service = rhs
    else if (lhs === 'name' && op === '=' && !form.operation) form.operation = rhs
    else if (lhs === 'status' && op === '=' && (rhs === 'error' || rhs === 'ok' || rhs === 'unset')) form.status = rhs
    else if (lhs === 'kind' && op === '=' && ['server', 'client', 'producer', 'consumer', 'internal'].includes(rhs)) form.kind = rhs as TraceSearchForm['kind']
    else if (lhs === 'duration' && op === '>=' && normDuration(rhs) && !form.minDuration) form.minDuration = rhs
    else if (lhs === 'duration' && op === '<=' && normDuration(rhs) && !form.maxDuration) form.maxDuration = rhs
    else if (lhs.startsWith('span.')) form.tags.push({ scope: 'span', key: lhs.slice(5), op: op as TagOp, value: rhs })
    else if (lhs.startsWith('resource.')) form.tags.push({ scope: 'resource', key: lhs.slice(9), op: op as TagOp, value: rhs })
    else if (lhs.startsWith('.')) form.tags.push({ scope: 'any', key: lhs.slice(1), op: op as TagOp, value: rhs })
    else return null
  }
  return form
}

/** Add an attribute comparison to the form, replacing an identical key + operator. */
export function withTag(form: TraceSearchForm, scope: 'span' | 'resource', key: string, value: string, op: TagOp = '='): TraceSearchForm {
  if (scope === 'resource' && key === 'service.name' && op === '=') return { ...form, service: value }
  const tags = form.tags.filter((t) => !(t.scope === scope && t.key === key && t.op === op))
  return { ...form, tags: [...tags, { scope, key, op, value }] }
}

export const HISTORY_KEY = 'adhar.discover.traceql-history'
const HISTORY_MAX = 15

/** Most recent first, no duplicates, the match-all query left out. */
export function pushQueryHistory(list: string[], query: string): string[] {
  const q = query.trim()
  if (!q || q === '{}') return list
  return [q, ...list.filter((x) => x !== q)].slice(0, HISTORY_MAX)
}

export function loadQueryHistory(storage: Pick<Storage, 'getItem'> | undefined): string[] {
  try {
    const v = JSON.parse(storage?.getItem(HISTORY_KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length < 4000).slice(0, HISTORY_MAX) : []
  } catch {
    return []
  }
}

export function saveQueryHistory(storage: Pick<Storage, 'setItem'> | undefined, list: string[]): void {
  try {
    storage?.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, HISTORY_MAX)))
  } catch {
    // blocked or full storage: history lasts for this visit
  }
}

/* ─────────── results ─────────── */

export interface HitFilter {
  text?: string
  errorsOnly?: boolean
  service?: string
  /** Inclusive lower, exclusive upper bound in ms. */
  duration?: { fromMs: number; toMs: number }
}

export function filterHits(hits: TraceHit[], f: HitFilter): TraceHit[] {
  const terms = (f.text ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean)
  return hits.filter((h) => {
    if (f.errorsOnly && !h.error) return false
    if (f.service && h.rootServiceName !== f.service) return false
    if (f.duration && !(h.durationMs >= f.duration.fromMs && h.durationMs < f.duration.toMs)) return false
    if (!terms.length) return true
    const hay = `${h.traceID} ${h.rootServiceName} ${h.rootTraceName} ${h.services.join(' ')} ${h.spans.map((s) => s.name ?? '').join(' ')}`.toLowerCase()
    return terms.every((t) => hay.includes(t))
  })
}

export interface DurationBin {
  fromMs: number
  toMs: number
  count: number
  errors: number
}

/**
 * The returned traces bucketed by duration. Buckets are log-spaced when the
 * slowest trace is 20× the fastest or more (latency is long-tailed), linear
 * otherwise. The last bucket's upper bound sits just above the maximum so the
 * slowest trace falls inside it.
 */
export function durationBins(hits: Array<Pick<TraceHit, 'durationMs' | 'error'>>, bins = 16): DurationBin[] {
  const ds = hits.map((h) => h.durationMs).filter((d) => Number.isFinite(d) && d >= 0)
  if (!ds.length) return []
  const min = Math.min(...ds)
  const max = Math.max(...ds)
  if (min === max) return [{ fromMs: min, toMs: max + Math.max(max * 1e-6, 1e-6), count: ds.length, errors: hits.filter((h) => h.error).length }]
  const log = min > 0 && max / min >= 20
  const edge = (i: number) => (log ? min * Math.pow(max / min, i / bins) : min + ((max - min) * i) / bins)
  const out: DurationBin[] = Array.from({ length: bins }, (_, i) => ({ fromMs: edge(i), toMs: i === bins - 1 ? max + Math.max(max * 1e-6, 1e-6) : edge(i + 1), count: 0, errors: 0 }))
  for (const h of hits) {
    const d = h.durationMs
    if (!Number.isFinite(d) || d < 0) continue
    const pos = log ? Math.log(d / min) / Math.log(max / min) : (d - min) / (max - min)
    const i = Math.min(bins - 1, Math.max(0, Math.floor(pos * bins)))
    out[i].count++
    if (h.error) out[i].errors++
  }
  return out
}

/** A duration as a TraceQL literal: whole units, rounded down so a `>=` bound still includes the bucket. */
export function durationLiteral(ms: number, round: 'down' | 'up' = 'down'): string {
  const r = round === 'down' ? Math.floor : Math.ceil
  if (ms >= 1000 && ms % 1000 === 0) return `${ms / 1000}s`
  if (ms >= 1) return `${r(ms)}ms`
  return `${Math.max(1, r(ms * 1000))}us`
}

export interface ServiceSummary {
  service: string
  traces: number
  /** Traces with a matched error span; `null` when the search did not report status. */
  errors: number | null
  p50Ms: number
  p95Ms: number
  maxMs: number
  lastMs: number
}

/** Per root service, from the traces a search returned — a sample, not a rate. */
export function summarizeServices(hits: TraceHit[]): ServiceSummary[] {
  const by = new Map<string, TraceHit[]>()
  for (const h of hits) by.set(h.rootServiceName || '—', [...(by.get(h.rootServiceName || '—') ?? []), h])
  return [...by.entries()]
    .map(([service, hs]) => {
      const d = hs.map((h) => h.durationMs)
      const known = hs.filter((h) => h.error !== undefined)
      return {
        service,
        traces: hs.length,
        errors: known.length ? known.filter((h) => h.error).length : null,
        p50Ms: percentile(d, 50),
        p95Ms: percentile(d, 95),
        maxMs: Math.max(...d),
        lastMs: Math.max(...hs.map((h) => h.startMs)),
      }
    })
    .sort((a, b) => b.traces - a.traces || a.service.localeCompare(b.service))
}

const csvCell = (v: unknown) => {
  const s = String(v ?? '')
  // A leading = + - @ would run as a formula when the file is opened in a spreadsheet.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}

export function hitsCsv(hits: TraceHit[]): string {
  const rows = [['trace_id', 'start', 'root_service', 'root_span', 'duration_ms', 'matched_spans', 'status', 'services']]
  for (const h of hits) {
    rows.push([h.traceID, new Date(h.startMs).toISOString(), h.rootServiceName, h.rootTraceName, String(Math.round(h.durationMs * 1000) / 1000), String(h.matched || h.spans.length), h.error === undefined ? '' : h.error ? 'error' : 'ok', h.services.join(' ')])
  }
  return rows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n'
}

/* ─────────── inside a trace ─────────── */

/** Does the span match every word — in its service, name, ids, status, kind, or any attribute key or value? */
export function spanMatches(s: TraceSpan, query: string): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!terms.length) return true
  const hay = [s.serviceName, s.name, s.spanID, s.kind, s.status, s.statusMessage ?? '', ...Object.entries(s.attributes).flat(), ...s.events.map((e) => e.name)].join('\n').toLowerCase()
  return terms.every((t) => hay.includes(t))
}

export interface OperationRow {
  key: string
  service: string
  name: string
  count: number
  totalMs: number
  selfMs: number
  avgMs: number
  maxMs: number
  errors: number
  /** The slowest span of this operation — what a click selects. */
  slowestId: string
}

/** Per (service, operation) inside one trace, by self time. */
export function operationBreakdown(spans: TraceSpan[]): OperationRow[] {
  const self = selfTimes(spans)
  const m = new Map<string, OperationRow>()
  for (const s of spans) {
    const key = `${s.serviceName}\u0000${s.name}`
    const r = m.get(key) ?? { key, service: s.serviceName, name: s.name, count: 0, totalMs: 0, selfMs: 0, avgMs: 0, maxMs: -1, errors: 0, slowestId: s.spanID }
    r.count++
    r.totalMs += s.durationMs
    r.selfMs += self.get(s.spanID) ?? 0
    if (s.durationMs > r.maxMs) {
      r.maxMs = s.durationMs
      r.slowestId = s.spanID
    }
    if (s.status === 'error') r.errors++
    m.set(key, r)
  }
  return [...m.values()].map((r) => ({ ...r, avgMs: r.totalMs / r.count })).sort((a, b) => b.selfMs - a.selfMs || b.totalMs - a.totalMs)
}

/** Clamp a zoom window (fractions of the trace) to a sane, non-empty range. */
export function clampZoom(a: number, b: number, minSpan = 0.002): [number, number] {
  let lo = Math.max(0, Math.min(a, b))
  let hi = Math.min(1, Math.max(a, b))
  if (hi - lo < minSpan) {
    const mid = (lo + hi) / 2
    lo = Math.max(0, mid - minSpan / 2)
    hi = Math.min(1, lo + minSpan)
    lo = Math.max(0, hi - minSpan)
  }
  return [lo, hi]
}

/** Zoom by `factor` (<1 in, >1 out) around the window's centre. */
export function zoomBy([a, b]: [number, number], factor: number): [number, number] {
  const mid = (a + b) / 2
  const half = ((b - a) * factor) / 2
  if (half >= 0.5) return [0, 1]
  let lo = mid - half
  let hi = mid + half
  if (lo < 0) {
    hi -= lo
    lo = 0
  }
  if (hi > 1) {
    lo -= hi - 1
    hi = 1
  }
  return clampZoom(lo, hi)
}
