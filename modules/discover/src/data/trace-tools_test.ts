import { assertEquals } from 'jsr:@std/assert@1'
import { buildTraceQL, EMPTY_FORM, type TraceHit, type TraceSearchForm, type TraceSpan } from './traceql.ts'
import { clampZoom, cleanTraceId, durationBins, durationLiteral, filterHits, hitsCsv, operationBreakdown, parseTraceQL, pushQueryHistory, spanMatches, summarizeServices, validateTraceQL, withTag, zoomBy } from './trace-tools.ts'

const hit = (id: string, svc: string, ms: number, o: Partial<TraceHit> = {}): TraceHit => ({ traceID: id, rootServiceName: svc, rootTraceName: 'GET /x', startMs: 1_000, durationMs: ms, spans: [], matched: 1, services: [svc], ...o })
const span = (id: string, o: Partial<TraceSpan> = {}): TraceSpan => ({ spanID: id, traceID: 't', serviceName: 'api', name: 'op', kind: 'server', startMs: 0, endMs: 10, durationMs: 10, status: 'unset', attributes: {}, resource: {}, events: [], links: [], ...o })

Deno.test('cleanTraceId accepts 16 / 32 hex digits, however they were pasted', () => {
  assertEquals(cleanTraceId(' 4BF92F3577B34DA6A3CE929D0E0E4736 '), '4bf92f3577b34da6a3ce929d0e0e4736')
  assertEquals(cleanTraceId('4bf92f35-77b34da6'), '4bf92f3577b34da6')
  assertEquals(cleanTraceId('0x4bf92f3577b34da6'), '4bf92f3577b34da6')
  assertEquals(cleanTraceId('not-a-trace'), null)
  assertEquals(cleanTraceId('4bf92f3577b34da6a3'), null)
})

Deno.test('validateTraceQL catches unbalanced braces and quotes, nothing more', () => {
  assertEquals(validateTraceQL('{ status = error }'), null)
  assertEquals(validateTraceQL('{ name = "a } b" } | count() > 2'), null)
  assertEquals(validateTraceQL('({ a = 1 } >> { b = 2 })'), null)
  assertEquals(validateTraceQL(''), null)
  assertEquals(validateTraceQL('{ status = error'), 'Missing closing “}”')
  assertEquals(validateTraceQL('{ name = "x }'), 'A quoted string is not closed')
  assertEquals(validateTraceQL('{ a = 1 })'), 'Unexpected “)” at position 10')
  assertEquals(validateTraceQL('status = error'), 'A TraceQL query starts with a span set, e.g. { status = error }')
})

Deno.test('parseTraceQL reads back what the builder writes', () => {
  const form: TraceSearchForm = {
    service: 'check"out', operation: 'POST /pay && go', status: 'error', kind: 'server', minDuration: '250ms', maxDuration: '5s',
    tags: [{ scope: 'span', key: 'http.status_code', op: '>=', value: '500' }, { scope: 'resource', key: 'k8s.namespace.name', op: '=~', value: 'prod-.*' }, { scope: 'any', key: 'peer', op: '!=', value: 'db 1' }],
  }
  assertEquals(parseTraceQL(buildTraceQL(form)), form)
  assertEquals(parseTraceQL('{}'), { ...EMPTY_FORM, tags: [] })
  assertEquals(parseTraceQL('{ }'), { ...EMPTY_FORM, tags: [] })
})

Deno.test('parseTraceQL declines anything the builder cannot show', () => {
  assertEquals(parseTraceQL('{ status = error } | count() > 2'), null)
  assertEquals(parseTraceQL('{ status = error || kind = server }'), null)
  assertEquals(parseTraceQL('{ a = 1 } >> { b = 2 }'), null)
  assertEquals(parseTraceQL('{ rootName = "x" }'), null)
  assertEquals(parseTraceQL('{ duration > 2s }'), null)
})

Deno.test('withTag replaces the same key + operator and maps service.name to the service field', () => {
  const f = withTag(withTag(EMPTY_FORM, 'span', 'http.route', '/a'), 'span', 'http.route', '/b')
  assertEquals(f.tags, [{ scope: 'span', key: 'http.route', op: '=', value: '/b' }])
  assertEquals(withTag(EMPTY_FORM, 'resource', 'service.name', 'api').service, 'api')
})

Deno.test('query history: newest first, unique, match-all ignored', () => {
  assertEquals(pushQueryHistory(['{ a = 1 }', '{ b = 2 }'], '{ b = 2 }'), ['{ b = 2 }', '{ a = 1 }'])
  assertEquals(pushQueryHistory(['{ a = 1 }'], '{}'), ['{ a = 1 }'])
  assertEquals(pushQueryHistory(Array.from({ length: 15 }, (_, i) => `{ n = ${i} }`), '{ x = 1 }').length, 15)
})

Deno.test('filterHits: text, errors, service and duration range', () => {
  const hits = [hit('aa', 'api', 10, { error: true }), hit('bb', 'web', 200, { error: false, rootTraceName: 'GET /cart' }), hit('cc', 'api', 900)]
  assertEquals(filterHits(hits, { text: 'cart' }).map((h) => h.traceID), ['bb'])
  assertEquals(filterHits(hits, { errorsOnly: true }).map((h) => h.traceID), ['aa'])
  assertEquals(filterHits(hits, { service: 'api', duration: { fromMs: 100, toMs: 1000 } }).map((h) => h.traceID), ['cc'])
  assertEquals(filterHits(hits, { duration: { fromMs: 10, toMs: 200 } }).map((h) => h.traceID), ['aa'])
  assertEquals(filterHits(hits, {}).length, 3)
})

Deno.test('durationBins: every trace lands in a bucket; log spacing for long tails', () => {
  const lin = durationBins([10, 12, 14, 20].map((d) => ({ durationMs: d, error: d === 20 })), 5)
  assertEquals(lin.map((b) => b.count), [1, 1, 1, 0, 1])
  assertEquals(lin[4].errors, 1)
  assertEquals(lin[0].fromMs, 10)
  const log = durationBins([1, 10, 100, 1000].map((d) => ({ durationMs: d })), 3)
  assertEquals(log.map((b) => b.count), [1, 1, 2])
  assertEquals(Math.round(log[1].fromMs), 10)
  assertEquals(durationBins([{ durationMs: 5 }, { durationMs: 5 }]).map((b) => b.count), [2])
  assertEquals(durationBins([]), [])
})

Deno.test('durationLiteral writes whole TraceQL units', () => {
  assertEquals(durationLiteral(2000), '2s')
  assertEquals(durationLiteral(250.7), '250ms')
  assertEquals(durationLiteral(250.2, 'up'), '251ms')
  assertEquals(durationLiteral(0.4), '400us')
})

Deno.test('summarizeServices groups by root service; errors unknown stays unknown', () => {
  const rows = summarizeServices([hit('a', 'api', 10, { error: true }), hit('b', 'api', 30, { error: false }), hit('c', 'web', 5)])
  assertEquals(rows.map((r) => [r.service, r.traces, r.errors, r.p50Ms, r.maxMs]), [['api', 2, 1, 10, 30], ['web', 1, null, 5, 5]])
})

Deno.test('hitsCsv quotes and neutralises formula cells', () => {
  const csv = hitsCsv([hit('aa', '=cmd', 1.23456, { rootTraceName: 'GET "/a,b"', error: true })])
  assertEquals(csv.split('\n')[1], `aa,1970-01-01T00:00:01.000Z,'=cmd,"GET ""/a,b""",1.235,1,error,=cmd`.replace(/,=cmd$/, `,'=cmd`))
})

Deno.test('spanMatches looks at names, ids, status and attributes', () => {
  const s = span('abc123', { name: 'SELECT orders', status: 'error', attributes: { 'db.system': 'postgresql' } })
  assertEquals(spanMatches(s, 'select POSTGRES'), true)
  assertEquals(spanMatches(s, 'error api'), true)
  assertEquals(spanMatches(s, 'abc1'), true)
  assertEquals(spanMatches(s, 'mysql'), false)
  assertEquals(spanMatches(s, '  '), true)
})

Deno.test('operationBreakdown totals per service · operation with self time', () => {
  const spans = [
    span('r', { name: 'GET /', startMs: 0, endMs: 100, durationMs: 100 }),
    span('a', { parentSpanID: 'r', serviceName: 'db', name: 'query', startMs: 10, endMs: 40, durationMs: 30 }),
    span('b', { parentSpanID: 'r', serviceName: 'db', name: 'query', startMs: 50, endMs: 90, durationMs: 40, status: 'error' }),
  ]
  const rows = operationBreakdown(spans)
  assertEquals(rows.map((r) => [r.service, r.name, r.count, r.totalMs, r.selfMs, r.maxMs, r.errors, r.slowestId]), [['db', 'query', 2, 70, 70, 40, 1, 'b'], ['api', 'GET /', 1, 100, 30, 100, 0, 'r']])
})

Deno.test('zoom window stays inside the trace and never collapses', () => {
  assertEquals(clampZoom(0.8, 0.2), [0.2, 0.8])
  assertEquals(clampZoom(-1, 2), [0, 1])
  const [a, b] = clampZoom(0.5, 0.5)
  assertEquals(Math.round((b - a) * 1000), 2)
  assertEquals(zoomBy([0, 1], 0.5), [0.25, 0.75])
  assertEquals(zoomBy([0.25, 0.75], 4), [0, 1])
  assertEquals(zoomBy([0, 0.2], 2), [0, 0.4])
})
