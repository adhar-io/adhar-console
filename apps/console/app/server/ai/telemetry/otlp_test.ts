import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { encodeSpans, MAX_QUEUE, newSpanId, newTraceId, OtlpExporter, type SpanRecord, STATUS_ERROR, unixNanos } from './otlp.ts'

const span = (over: Partial<SpanRecord> = {}): SpanRecord => ({
  traceId: newTraceId(),
  spanId: newSpanId(),
  name: 'step-1',
  kind: 3,
  startMs: 1_700_000_000_123.456,
  endMs: 1_700_000_000_223.5,
  attributes: {},
  ...over,
})

Deno.test('encodes the OTLP/JSON envelope: resourceSpans → scopeSpans → spans, hex ids, nanos as strings', () => {
  const s = span({
    parentSpanId: newSpanId(),
    attributes: { 'gen_ai.request.model': 'qwen', 'gen_ai.usage.input_tokens': 12, ratio: 0.5, ok: true, 'langfuse.trace.tags': ['a', 'b'], skipped: undefined },
    events: [{ name: 'pause', timeMs: 1_700_000_000_200 }],
    status: { code: STATUS_ERROR, message: 'boom' },
  })
  const out = encodeSpans([s], { 'service.name': 'adhar-console' })
  assertEquals(out.resourceSpans.length, 1)
  assertEquals(out.resourceSpans[0].resource.attributes, [{ key: 'service.name', value: { stringValue: 'adhar-console' } }])
  const enc = out.resourceSpans[0].scopeSpans[0].spans[0]
  assert(/^[0-9a-f]{32}$/.test(enc.traceId))
  assert(/^[0-9a-f]{16}$/.test(enc.spanId))
  assertEquals(enc.parentSpanId, s.parentSpanId)
  assertEquals(enc.startTimeUnixNano, '1700000000123456000')
  assertEquals(typeof enc.endTimeUnixNano, 'string')
  assertEquals(enc.status, { code: 2, message: 'boom' })
  assertEquals(enc.events[0].name, 'pause')
  const attrs = Object.fromEntries(enc.attributes.map((a) => [a.key, a.value]))
  assertEquals(attrs['gen_ai.request.model'], { stringValue: 'qwen' })
  assertEquals(attrs['gen_ai.usage.input_tokens'], { intValue: '12' })
  assertEquals(attrs.ratio, { doubleValue: 0.5 })
  assertEquals(attrs.ok, { boolValue: true })
  assertEquals(attrs['langfuse.trace.tags'], { arrayValue: { values: [{ stringValue: 'a' }, { stringValue: 'b' }] } })
  assertEquals('skipped' in attrs, false)
})

Deno.test('a root span carries no parentSpanId field at all', () => {
  const enc = encodeSpans([span()], {}).resourceSpans[0].scopeSpans[0].spans[0]
  assertEquals('parentSpanId' in enc, false)
})

Deno.test('unixNanos does not lose precision past 2^53', () => {
  assertEquals(unixNanos(1_765_000_000_000.001), '1765000000000001000')
})

Deno.test('flush posts the batch as JSON with the configured headers', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const ex = new OtlpExporter(
    { endpoint: 'https://lf.example/api/public/otel/v1/traces', headers: { authorization: 'Basic abc' }, resource: {} },
    (url, init) => {
      calls.push({ url, init })
      return Promise.resolve(new Response('{}', { status: 200 }))
    },
  )
  ex.enqueue(span())
  ex.enqueue(span())
  await ex.flush()
  assertEquals(calls.length, 1)
  assertEquals(calls[0].url, 'https://lf.example/api/public/otel/v1/traces')
  const h = calls[0].init.headers as Record<string, string>
  assertEquals(h.authorization, 'Basic abc')
  assertEquals(h['content-type'], 'application/json')
  assertEquals(JSON.parse(String(calls[0].init.body)).resourceSpans[0].scopeSpans[0].spans.length, 2)
  assertEquals(ex.exported, 2)
})

Deno.test('a collector that throws or answers 5xx never rejects; the batch is counted as failed', async () => {
  const warn = console.warn
  console.warn = () => {}
  try {
    const throwing = new OtlpExporter({ endpoint: 'https://lf.example/x', headers: {}, resource: {} }, () => Promise.reject(new Error('ECONNREFUSED')))
    throwing.enqueue(span())
    await throwing.flush()
    assertEquals(throwing.failed, 1)

    const erroring = new OtlpExporter({ endpoint: 'https://lf.example/x', headers: {}, resource: {} }, () => Promise.resolve(new Response('no', { status: 503 })))
    erroring.enqueue(span())
    await erroring.flush()
    assertEquals(erroring.failed, 1)
  } finally {
    console.warn = warn
  }
})

Deno.test('the queue is bounded: overflow is dropped, not buffered', async () => {
  const warn = console.warn
  console.warn = () => {}
  // A collector that never answers holds the first batch in flight.
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const ex = new OtlpExporter({ endpoint: 'https://lf.example/x', headers: {}, resource: {} }, async () => {
    await gate
    return new Response('{}')
  })
  try {
    for (let i = 0; i < MAX_QUEUE + 500; i++) ex.enqueue(span())
    assert(ex.dropped > 0)
  } finally {
    release()
    await ex.flush()
    console.warn = warn
  }
})
