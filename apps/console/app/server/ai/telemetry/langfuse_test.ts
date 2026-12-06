import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@^1.0.0'
import {
  boundedMessages,
  flushTelemetry,
  MAX_FIELD_CHARS,
  NOOP_TRACE,
  scrub,
  setTelemetryForTests,
  startRunTrace,
  type TelemetryConfig,
  telemetryConfigFromEnv,
  toolResultError,
} from './langfuse.ts'
import { OtlpExporter } from './otlp.ts'
import { runAgent } from '../agui/run.ts'

type Posted = { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<Record<string, unknown>> }> }> }
type EncodedAttr = { key: string; value: Record<string, unknown> }

const CFG: TelemetryConfig = {
  endpoint: 'https://langfuse.test/api/public/otel/v1/traces',
  headers: { authorization: 'Basic x' },
  sampleRate: 1,
  linkBase: 'https://langfuse.example',
  projectId: 'proj1',
}

/** Install a capturing exporter; returns the spans it posted, attributes flattened. */
function capture(fetchFn?: (u: string, i: RequestInit) => Promise<Response>) {
  const posted: Array<{ name: string; parentSpanId?: string; traceId: string; status: { code: number }; attrs: Record<string, unknown> }> = []
  const exporter = new OtlpExporter({ endpoint: CFG.endpoint, headers: CFG.headers, resource: {} }, fetchFn ?? ((_u, init) => {
    const body = JSON.parse(String(init.body)) as Posted
    for (const s of body.resourceSpans[0].scopeSpans[0].spans) {
      const attrs = Object.fromEntries((s.attributes as EncodedAttr[]).map((a) => [a.key, Object.values(a.value)[0]]))
      posted.push({ name: s.name as string, parentSpanId: s.parentSpanId as string | undefined, traceId: s.traceId as string, status: s.status as { code: number }, attrs })
    }
    return Promise.resolve(new Response('{}'))
  }))
  setTelemetryForTests({ cfg: CFG, exporter })
  return { posted, exporter }
}

/* ───────────── config ───────────── */

Deno.test('no Langfuse or OTLP env → disabled', () => {
  assertEquals(telemetryConfigFromEnv(() => undefined), null)
  // Keys without a host (or a host without keys) is still off, not half-on.
  assertEquals(telemetryConfigFromEnv((k) => ({ LANGFUSE_PUBLIC_KEY: 'pk', LANGFUSE_SECRET_KEY: 'sk' } as Record<string, string>)[k]), null)
})

Deno.test('Langfuse env → OTLP traces endpoint with Basic auth and the v4 ingestion header', () => {
  const env: Record<string, string> = {
    LANGFUSE_BASE_URL: 'http://langfuse-web.langfuse.svc:3000/',
    LANGFUSE_PUBLIC_KEY: 'pk-lf-1',
    LANGFUSE_SECRET_KEY: 'sk-lf-2',
    LANGFUSE_PUBLIC_URL: 'https://langfuse.example.io',
    LANGFUSE_PROJECT_ID: 'p1',
    LANGFUSE_SAMPLE_RATE: '0.25',
  }
  const cfg = telemetryConfigFromEnv((k) => env[k])!
  assertEquals(cfg.endpoint, 'http://langfuse-web.langfuse.svc:3000/api/public/otel/v1/traces')
  assertEquals(cfg.headers.authorization, `Basic ${btoa('pk-lf-1:sk-lf-2')}`)
  assertEquals(cfg.headers['x-langfuse-ingestion-version'], '4')
  assertEquals(cfg.linkBase, 'https://langfuse.example.io')
  assertEquals(cfg.sampleRate, 0.25)
})

Deno.test('generic OTLP endpoint is honoured when no Langfuse keys are set', () => {
  const env: Record<string, string> = {
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://otel-collector:4318/v1/traces',
    OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Basic%20abc, x-tenant=adhar',
  }
  const cfg = telemetryConfigFromEnv((k) => env[k])!
  assertEquals(cfg.endpoint, 'http://otel-collector:4318/v1/traces')
  assertEquals(cfg.headers, { authorization: 'Basic abc', 'x-tenant': 'adhar' })
  assertEquals(cfg.linkBase, undefined)
})

Deno.test('a sample rate of 0 disables tracing', () => {
  const env: Record<string, string> = { LANGFUSE_HOST: 'https://lf', LANGFUSE_PUBLIC_KEY: 'pk', LANGFUSE_SECRET_KEY: 'sk', LANGFUSE_SAMPLE_RATE: '0' }
  assertEquals(telemetryConfigFromEnv((k) => env[k]), null)
})

Deno.test('disabled tracing hands out the shared no-op trace and mints no id', () => {
  setTelemetryForTests(null)
  const t = startRunTrace({ threadId: 't', runId: 'r', agentId: 'sre', agentName: 'SRE' })
  assertEquals(t, NOOP_TRACE)
  assertEquals(t.traceId, undefined)
  t.generation('step-1', { model: 'm', messages: [] }).end({ output: 'x' })
  t.end({ output: 'x' })
  setTelemetryForTests(undefined)
})

/* ───────────── redaction + bounding ───────────── */

Deno.test('scrub redacts secrets and bounds size', () => {
  const s = scrub({ password: 'hunter2', header: 'Authorization: Bearer abcdefghijklmnop', ok: 'fine' })
  assertEquals(s.includes('hunter2'), false)
  assertEquals(s.includes('abcdefghijklmnop'), false)
  assertStringIncludes(s, 'fine')
  const big = scrub('x'.repeat(MAX_FIELD_CHARS * 10))
  assert(big.length < MAX_FIELD_CHARS + 50)
  assertStringIncludes(big, '[truncated')
})

Deno.test('a generation input keeps the system prompt and the newest turns, within budget', () => {
  const msgs = [{ role: 'system', content: 'You are SRE.' }]
  for (let i = 0; i < 60; i++) msgs.push({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i} ` + 'y'.repeat(3000) })
  const out = JSON.parse(boundedMessages(msgs)) as Array<{ role: string; content: string }>
  assertEquals(out[0], { role: 'system', content: 'You are SRE.' })
  assertEquals(out[1].role, 'note')
  assert(out.at(-1)!.content.startsWith('turn 59 '))
  assert(JSON.stringify(out).length < 40_000)
})

Deno.test('toolResultError reads the console tools\' {"error": …} convention', () => {
  assertEquals(toolResultError('{"error":"get pod x failed (HTTP 403)"}'), 'get pod x failed (HTTP 403)')
  assertEquals(toolResultError('{"items":[]}'), undefined)
  assertEquals(toolResultError('{"error":'), undefined)
})

/* ───────────── trace shape ───────────── */

Deno.test('a run trace exports root + generation + tool + agent + event observations with Langfuse attributes', async () => {
  const { posted } = capture()
  const t = startRunTrace({ threadId: 'thread-1', runId: 'run-1', agentId: 'sre', agentName: 'SRE', user: 'ada@example.com', input: 'why is x down?' })
  assert(t.traceId && /^[0-9a-f]{32}$/.test(t.traceId))
  assertEquals(t.url, `https://langfuse.example/project/proj1/traces/${t.traceId}`)

  const g = t.generation('step-1', { model: 'qwen3', messages: [{ role: 'user', content: 'why is x down?' }], temperature: 0.2, tools: ['get_pod'] })
  g.firstToken()
  g.end({ output: 'checking', toolCalls: [{ id: 'c1', function: { name: 'get_pod', arguments: '{"token":"s3cr3t-value"}' } }], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }, finishReason: 'tool_calls' })
  t.tool('get_pod', { toolCallId: 'c1', args: '{"name":"x","apiKey":"zzz"}', location: 'server' }).end({ output: '{"error":"nope"}', error: 'nope' })
  t.agent('adhar-ai', { input: 'q' }).end({ output: 'a' })
  t.event('browser-tool.pause', { input: { tool: 'navigate' } })
  t.end({ output: 'done', result: { status: 'complete' } })
  await flushTelemetry()

  const by = (name: string) => posted.find((p) => p.name === name)!
  const root = by('adhar-ai.run sre')
  assertEquals(root.parentSpanId, undefined)
  assertEquals(root.attrs['langfuse.trace.name'], 'Adhar AI · SRE')
  assertEquals(root.attrs['langfuse.session.id'], 'thread-1')
  assertEquals(root.attrs['langfuse.user.id'], 'ada@example.com')
  assertEquals(root.attrs['langfuse.observation.input'], 'why is x down?')
  assertEquals(root.attrs['langfuse.observation.output'], 'done')
  assertEquals(root.attrs['langfuse.trace.metadata.status'], 'complete')

  const gen = by('step-1')
  assertEquals(gen.attrs['langfuse.observation.type'], 'generation')
  assertEquals(gen.attrs['gen_ai.request.model'], 'qwen3')
  assertEquals(JSON.parse(gen.attrs['langfuse.observation.usage_details'] as string), { input: 10, output: 4, total: 14 })
  assertEquals(typeof gen.attrs['langfuse.observation.completion_start_time'], 'string')
  assertEquals(String(gen.attrs['langfuse.observation.output']).includes('s3cr3t-value'), false)

  const tool = by('tool get_pod')
  assertEquals(tool.attrs['langfuse.observation.type'], 'tool')
  assertEquals(tool.attrs['langfuse.session.id'], 'thread-1')
  assertEquals(String(tool.attrs['langfuse.observation.input']).includes('zzz'), false)
  assertEquals(tool.attrs['langfuse.observation.level'], 'ERROR')
  assertEquals(tool.status.code, 2)

  assertEquals(by('agent adhar-ai').attrs['langfuse.observation.type'], 'agent')
  assertEquals(by('browser-tool.pause').attrs['langfuse.observation.type'], 'event')
  for (const p of posted) {
    assertEquals(p.traceId, t.traceId)
    if (p !== root) assertEquals(p.parentSpanId !== undefined, true)
  }
  setTelemetryForTests(undefined)
})

Deno.test('ending a trace closes children a throw left open, as errors', async () => {
  const { posted } = capture()
  const t = startRunTrace({ threadId: 't', runId: 'r', agentId: 'sre', agentName: 'SRE' })
  t.generation('step-1', { model: 'm', messages: [] })
  t.end({ error: 'AI provider error 500' })
  t.end({ error: 'twice' }) // idempotent
  await flushTelemetry()
  assertEquals(posted.length, 2)
  assertEquals(posted.find((p) => p.name === 'step-1')!.status.code, 2)
  setTelemetryForTests(undefined)
})

/* ───────────── runAgent integration ───────────── */

function sse(chunks: unknown[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

async function runWithFakeModel(): Promise<Array<Record<string, unknown>>> {
  const prevBase = Deno.env.get('AI_BASE_URL')
  const prevModel = Deno.env.get('AI_MODEL')
  Deno.env.set('AI_BASE_URL', 'http://llm.test/v1')
  // A model must be named: the console no longer invents `default` (models.ts).
  Deno.env.set('AI_MODEL', 'qwen3')
  const realFetch = globalThis.fetch
  let call = 0
  const sent: Array<Record<string, unknown>> = []
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (!url.startsWith('http://llm.test/')) return realFetch(input, init)
    sent.push(JSON.parse(String(init?.body)))
    call++
    if (call === 1) {
      return Promise.resolve(sse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'update_plan', arguments: '{"steps":[{"label":"look","status":"active"}]}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      ]))
    }
    return Promise.resolve(sse([
      { model: 'qwen3-resolved', choices: [{ delta: { content: 'All healthy.' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 50, completion_tokens: 3, total_tokens: 53 } },
    ]))
  }) as typeof fetch
  try {
    const res = runAgent(
      { threadId: 'th', runId: 'ru', messages: [{ id: 'm1', role: 'user', content: 'status?' }], tools: [], context: [], state: {}, forwardedProps: { agent: 'sre' } },
      { identity: 'user-token' },
    )
    const text = await res.text()
    const events = text.split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)))
    return Object.assign(events, { sent }) as unknown as Array<Record<string, unknown>>
  } finally {
    globalThis.fetch = realFetch
    if (prevBase === undefined) Deno.env.delete('AI_BASE_URL')
    else Deno.env.set('AI_BASE_URL', prevBase)
    if (prevModel === undefined) Deno.env.delete('AI_MODEL')
    else Deno.env.set('AI_MODEL', prevModel)
  }
}

Deno.test('a traced run announces adhar.trace, returns traceId, asks for usage, and exports the steps', async () => {
  const { posted } = capture()
  const events = await runWithFakeModel()
  const sent = (events as unknown as { sent: Array<Record<string, unknown>> }).sent
  const traceEv = events.find((e) => e.type === 'CUSTOM' && e.name === 'adhar.trace') as { value: { traceId: string; url?: string } }
  assert(traceEv, 'adhar.trace custom event')
  assertEquals(traceEv.value.url, `https://langfuse.example/project/proj1/traces/${traceEv.value.traceId}`)
  const finished = events.find((e) => e.type === 'RUN_FINISHED') as { result: { traceId: string; status: string } }
  assertEquals(finished.result.status, 'complete')
  assertEquals(finished.result.traceId, traceEv.value.traceId)
  assertEquals(sent[0].stream_options, { include_usage: true })

  await flushTelemetry()
  const names = posted.map((p) => p.name).sort()
  assertEquals(names, ['adhar-ai.run sre', 'step-1', 'step-2', 'tool update_plan'])
  const step2 = posted.find((p) => p.name === 'step-2')!
  assertEquals(step2.attrs['gen_ai.response.model'], 'qwen3-resolved')
  assertEquals(JSON.parse(step2.attrs['langfuse.observation.usage_details'] as string), { input: 50, output: 3, total: 53 })
  setTelemetryForTests(undefined)
})

Deno.test('an untraced run sends no stream_options and emits no trace id', async () => {
  setTelemetryForTests(null)
  const events = await runWithFakeModel()
  const sent = (events as unknown as { sent: Array<Record<string, unknown>> }).sent
  assertEquals('stream_options' in sent[0], false)
  assertEquals(events.some((e) => e.name === 'adhar.trace'), false)
  const finished = events.find((e) => e.type === 'RUN_FINISHED') as { result: Record<string, unknown> }
  assertEquals('traceId' in finished.result, false)
  setTelemetryForTests(undefined)
})

Deno.test('a collector that is down never fails the run', async () => {
  const warn = console.warn
  console.warn = () => {}
  try {
    const { exporter } = capture(() => Promise.reject(new Error('connect ECONNREFUSED')))
    const events = await runWithFakeModel()
    assertEquals(events.some((e) => e.type === 'RUN_ERROR'), false)
    assertEquals((events.find((e) => e.type === 'RUN_FINISHED') as { result: { status: string } }).result.status, 'complete')
    await flushTelemetry()
    assert(exporter.failed > 0)
  } finally {
    console.warn = warn
    setTelemetryForTests(undefined)
  }
})
