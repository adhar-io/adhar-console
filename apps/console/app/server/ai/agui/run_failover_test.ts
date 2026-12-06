import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@^1.0.0'
import { runAgent } from './run.ts'
import { type AiAuditEvent, observeRun } from '../audit.ts'
import { setMcpRegistry } from '../mcp/registry.ts'

/*
 * The run loop against a real local OpenAI-compatible endpoint:
 *   - with no model configured the console refuses (503) and sends nothing —
 *     it used to send the literal model `default`, which agentgateway routed
 *     to the external provider: "400: default is not a valid model ID";
 *   - a primary that fails before streaming is answered by AI_SECONDARY_MODEL,
 *     the user is told, and the audit records the model that answered.
 */

type Json = Record<string, unknown>
const identity = { token: 'user-token', user: { id: 'user-1', name: 'Una', email: 'una@acme.io' } }

function sse(content: string): Response {
  const frames = [
    { choices: [{ delta: { content } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ]
  return new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}

const KEYS = ['AI_BASE_URL', 'AI_MODEL', 'AI_MODELS', 'AI_SECONDARY_MODEL', 'MCP_SERVERS', 'MCP_GATEWAY_URL', 'DATABASE_URL', 'POSTGRES_HOST']

function harness(env: Record<string, string | undefined>, down: Record<string, number> = {}) {
  const models: string[] = []
  const server = Deno.serve({ port: 0, hostname: '127.0.0.1', onListen() {} }, async (req) => {
    if (new URL(req.url).pathname !== '/v1/chat/completions') return new Response('not found', { status: 404 })
    const body = (await req.json()) as { model: string }
    models.push(body.model)
    if (down[body.model]) return new Response('no healthy upstream', { status: down[body.model] })
    return sse(`answered by ${body.model}`)
  })
  const saved = Object.fromEntries(KEYS.map((k) => [k, Deno.env.get(k)]))
  for (const k of KEYS) Deno.env.delete(k)
  Deno.env.set('AI_BASE_URL', `http://127.0.0.1:${server.addr.port}/v1`)
  for (const [k, v] of Object.entries(env)) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v)
  setMcpRegistry(null)
  return {
    models,
    async close() {
      await server.shutdown()
      for (const [k, v] of Object.entries(saved)) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v)
      setMcpRegistry(null)
    },
  }
}

const input = (runId: string): Json => ({
  threadId: 'thread_f',
  runId,
  state: {},
  tools: [],
  context: [],
  forwardedProps: { agent: 'sre' },
  messages: [{ id: 'm1', role: 'user', content: 'is anything broken?' }],
})

function events(text: string): Json[] {
  return text.split('\n\n').filter((f) => f.startsWith('data: ')).map((f) => JSON.parse(f.slice(6)) as Json)
}

Deno.test('no model configured: the run is refused with the reason and NOTHING reaches the endpoint', async () => {
  const h = harness({ AI_MODEL: undefined })
  try {
    const res = runAgent(input('run_1'), { identity })
    assertEquals(res.status, 503)
    const body = (await res.json()) as { error: string; hint: string }
    assertEquals(body.error, 'ai_not_configured')
    assertStringIncludes(body.hint, 'PRIMARY_MODEL')
    // Even a browser that asks for `default` by name does not get it sent.
    const asked = runAgent({ ...input('run_2'), forwardedProps: { agent: 'sre', model: 'default' } }, { identity })
    assertEquals(asked.status, 503)
    await asked.body?.cancel()
    assertEquals(h.models, [])
  } finally {
    await h.close()
  }
})

Deno.test('a primary that is down is answered by the secondary; the user is told and the audit names it', async () => {
  const h = harness({ AI_MODEL: 'local/default', AI_SECONDARY_MODEL: 'openai/gpt-4o-mini' }, { 'local/default': 503 })
  try {
    const res = runAgent(input('run_3'), { identity })
    assertEquals(res.status, 200)
    const recorded: AiAuditEvent[] = []
    const meta = {
      caller: { id: 'user-1', email: 'una@acme.io', name: 'Una', tenant: 't', org: null },
      threadId: 'thread_f',
      runId: 'run_3',
      requestedAgent: 'sre',
      model: 'local/default',
    }
    const text = await new Response(observeRun(res.body!, meta, (e) => recorded.push(e))).text()
    const evs = events(text)
    assertEquals(h.models, ['local/default', 'openai/gpt-4o-mini'])
    const said = evs.filter((e) => e.type === 'TEXT_MESSAGE_CONTENT').map((e) => e.delta).join('')
    assertStringIncludes(said, 'The model local/default did not answer')
    assertStringIncludes(said, 'Answering with openai/gpt-4o-mini instead')
    assertStringIncludes(said, 'answered by openai/gpt-4o-mini')
    const custom = evs.find((e) => e.type === 'CUSTOM' && e.name === 'adhar.model')
    assertEquals((custom?.value as Json | undefined)?.answered, 'openai/gpt-4o-mini')
    assertEquals((evs.find((e) => e.type === 'RUN_FINISHED')?.result as Json | undefined)?.status, 'complete')
    const finished = recorded.find((e) => e.type === 'run.finished')
    assertEquals(finished?.modelAnswered, 'openai/gpt-4o-mini')
    assertEquals(finished?.outcome, 'complete')
  } finally {
    await h.close()
  }
})

Deno.test('a primary refusing the CALLER (403) is not failed over: the run errors, the secondary is never asked', async () => {
  const h = harness({ AI_MODEL: 'local/default', AI_SECONDARY_MODEL: 'openai/gpt-4o-mini' }, { 'local/default': 403 })
  try {
    const evs = events(await runAgent(input('run_4'), { identity }).text())
    assertEquals(h.models, ['local/default'])
    const err = evs.find((e) => e.type === 'RUN_ERROR')
    assert(err, 'the run reports the error')
    assertStringIncludes(String(err.message), 'AI provider error 403')
  } finally {
    await h.close()
  }
})

Deno.test('a healthy primary answers on its own and no failover note is shown', async () => {
  const h = harness({ AI_MODEL: 'local/default', AI_SECONDARY_MODEL: 'openai/gpt-4o-mini' })
  try {
    const evs = events(await runAgent(input('run_5'), { identity }).text())
    assertEquals(h.models, ['local/default'])
    const said = evs.filter((e) => e.type === 'TEXT_MESSAGE_CONTENT').map((e) => e.delta).join('')
    assertEquals(said, 'answered by local/default')
    assertEquals(evs.some((e) => e.type === 'CUSTOM' && e.name === 'adhar.model'), false)
  } finally {
    await h.close()
  }
})
