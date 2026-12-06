import { assert, assertEquals, assertRejects, assertStringIncludes } from 'jsr:@std/assert@^1.0.0'
import {
  type AiConfig,
  aiNotConfiguredReason,
  AiProviderError,
  type ChatMessage,
  type FailoverNote,
  getAiConfig,
  isAiConfigured,
  shouldFailOver,
  type StreamDelta,
  streamChatWithFailover,
} from './provider.ts'

function withEnv(vars: Record<string, string | undefined>, fn: () => void | Promise<void>) {
  const prev: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = Deno.env.get(k)
    if (v === undefined) Deno.env.delete(k)
    else Deno.env.set(k, v)
  }
  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) Deno.env.delete(k)
      else Deno.env.set(k, v)
    }
  }
  try {
    const out = fn()
    if (out instanceof Promise) return out.finally(restore)
    restore()
  } catch (e) {
    restore()
    throw e
  }
}

/* ───────────────────────── not configured ───────────────────────── */

Deno.test('an endpoint with no model is NOT configured, and the reason names the missing key', () => {
  withEnv({ AI_BASE_URL: 'http://gw/v1', AI_MODEL: undefined, AI_MODELS: undefined }, () => {
    assertEquals(getAiConfig('tok'), null)
    assertEquals(isAiConfigured(), false)
    const why = aiNotConfiguredReason() ?? ''
    assertStringIncludes(why, 'AI_MODEL')
    assertStringIncludes(why, 'PRIMARY_MODEL')
    assertStringIncludes(why, 'adhar-ai-llm')
  })
})

Deno.test('a configured endpoint sends the model it was given, never `default`', () => {
  withEnv({ AI_BASE_URL: 'http://gw/v1/', AI_MODEL: 'local/default', AI_MODELS: undefined }, () => {
    assertEquals(getAiConfig('tok'), { baseUrl: 'http://gw/v1', apiKey: 'tok', model: 'local/default' })
    assertEquals(aiNotConfiguredReason(), null)
  })
  withEnv({ AI_BASE_URL: undefined, AI_MODEL: 'local/default' }, () => {
    assertEquals(getAiConfig(), null)
    assertStringIncludes(aiNotConfiguredReason() ?? '', 'AI_BASE_URL')
  })
})

/* ───────────────────────── failover ───────────────────────── */

const CFG: AiConfig = { baseUrl: 'http://gw/v1', apiKey: 't', model: 'local/default' }
const MSGS: ChatMessage[] = [{ role: 'user', content: 'hi' }]

type Behaviour = { fail?: unknown; failAfterContent?: unknown; content?: string; reportModel?: string }

/** A stand-in for streamChat whose behaviour is chosen per model. */
function fakeStream(by: Record<string, Behaviour>) {
  const asked: string[] = []
  async function* stream(cfg: AiConfig): AsyncGenerator<StreamDelta> {
    asked.push(cfg.model)
    const b = by[cfg.model] ?? {}
    if (b.fail !== undefined) throw b.fail
    yield { content: b.content ?? `from ${cfg.model}` }
    if (b.failAfterContent !== undefined) throw b.failAfterContent
    yield { finishReason: 'stop', ...(b.reportModel ? { model: b.reportModel } : {}) }
  }
  return { stream: stream as unknown as Parameters<typeof streamChatWithFailover>[3] & object, asked }
}

async function collect(gen: AsyncGenerator<StreamDelta>): Promise<StreamDelta[]> {
  const out: StreamDelta[] = []
  for await (const d of gen) out.push(d)
  return out
}

Deno.test('a primary that answers is used, and the closing delta names it', async () => {
  const { stream, asked } = fakeStream({})
  const notes: FailoverNote[] = []
  const out = await collect(streamChatWithFailover(CFG, MSGS, { secondary: 'openai/gpt-4o-mini', onFailover: (n) => notes.push(n) }, stream))
  assertEquals(asked, ['local/default'])
  assertEquals(notes, [])
  assertEquals(out.at(-1)?.model, 'local/default')
  assertEquals(out[0], { content: 'from local/default' })
})

for (const [label, fail] of [
  ['a 503 (no ready model pod)', new AiProviderError(503, 'no healthy upstream')],
  ['a 502', new AiProviderError(502, 'bad gateway')],
  ['a 504 timeout', new AiProviderError(504, 'upstream request timeout')],
  ['a refused connection', new TypeError('error sending request: Connection refused')],
  ['a fetch timeout', new DOMException('signal timed out', 'TimeoutError')],
] as const) {
  Deno.test(`${label} before anything streamed fails over to the secondary, once`, async () => {
    const { stream, asked } = fakeStream({ 'local/default': { fail } })
    const notes: FailoverNote[] = []
    const out = await collect(streamChatWithFailover(CFG, MSGS, { secondary: 'openai/gpt-4o-mini', onFailover: (n) => notes.push(n) }, stream))
    assertEquals(asked, ['local/default', 'openai/gpt-4o-mini'])
    assertEquals(notes.length, 1)
    assertEquals([notes[0].from, notes[0].to], ['local/default', 'openai/gpt-4o-mini'])
    assertEquals(out[0], { content: 'from openai/gpt-4o-mini' })
    // The answering model is what usage/trace/audit record.
    assertEquals(out.at(-1)?.model, 'openai/gpt-4o-mini')
  })
}

for (const status of [400, 401, 403, 404, 429]) {
  Deno.test(`a ${status} is a decision about the request: no failover, the error stands`, async () => {
    const { stream, asked } = fakeStream({ 'local/default': { fail: new AiProviderError(status, 'no') } })
    const notes: FailoverNote[] = []
    await assertRejects(
      () => collect(streamChatWithFailover(CFG, MSGS, { secondary: 'openai/gpt-4o-mini', onFailover: (n) => notes.push(n) }, stream)),
      AiProviderError,
      `AI provider error ${status}`,
    )
    assertEquals(asked, ['local/default'])
    assertEquals(notes, [])
  })
}

Deno.test('a failure AFTER content streamed is never retried on another model', async () => {
  const { stream, asked } = fakeStream({ 'local/default': { failAfterContent: new TypeError('connection reset') } })
  const seen: StreamDelta[] = []
  await assertRejects(async () => {
    for await (const d of streamChatWithFailover(CFG, MSGS, { secondary: 'openai/gpt-4o-mini' }, stream)) seen.push(d)
  }, TypeError)
  assertEquals(asked, ['local/default'])
  assertEquals(seen, [{ content: 'from local/default' }])
})

Deno.test('no secondary, or a secondary equal to the primary: the error stands', async () => {
  for (const secondary of [undefined, null, '', 'local/default']) {
    const { stream, asked } = fakeStream({ 'local/default': { fail: new AiProviderError(503, 'down') } })
    await assertRejects(() => collect(streamChatWithFailover(CFG, MSGS, { secondary }, stream)), AiProviderError)
    assertEquals(asked, ['local/default'])
  }
})

Deno.test('a caller who closed the panel is not failed over', async () => {
  const ctl = new AbortController()
  ctl.abort()
  const { stream, asked } = fakeStream({ 'local/default': { fail: new DOMException('aborted', 'AbortError') } })
  await assertRejects(() => collect(streamChatWithFailover(CFG, MSGS, { secondary: 'openai/gpt-4o-mini', signal: ctl.signal }, stream)))
  assertEquals(asked, ['local/default'])
})

Deno.test('a secondary that also fails surfaces ITS error; there is no third try', async () => {
  const { stream, asked } = fakeStream({
    'local/default': { fail: new AiProviderError(503, 'down') },
    'openai/gpt-4o-mini': { fail: new AiProviderError(502, 'provider down') },
  })
  await assertRejects(() => collect(streamChatWithFailover(CFG, MSGS, { secondary: 'openai/gpt-4o-mini' }, stream)), AiProviderError, '502')
  assertEquals(asked, ['local/default', 'openai/gpt-4o-mini'])
})

Deno.test('shouldFailOver: the classification on its own', () => {
  assert(shouldFailOver(new AiProviderError(500, '')))
  assert(shouldFailOver(new AiProviderError(408, '')))
  assert(!shouldFailOver(new AiProviderError(429, '')))
  assert(!shouldFailOver(new Error('AI provider error 503: looks like one but is not typed')))
  const ctl = new AbortController()
  ctl.abort()
  assert(!shouldFailOver(new TypeError('x'), ctl.signal))
})
