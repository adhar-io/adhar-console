import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@^1.0.0'
import { runAgent } from '../ai/agui/run.ts'
import { isServerTool } from '../ai/agui/agents.ts'
import { buildRunInput, runChatAgent } from './agent.ts'
import { handleBots } from './handlers.ts'
import { renderAnswer } from './slack-render.ts'

/*
 * End-to-end against the REAL run loop (agui/run.ts) with the LLM endpoint
 * stubbed at `fetch`: proves what a chat run actually offers the model and
 * what comes back out — no cluster, no network.
 */

function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>): () => Promise<void> {
  return async () => {
    const before: Record<string, string | undefined> = {}
    for (const [k, v] of Object.entries(vars)) {
      before[k] = Deno.env.get(k)
      if (v === undefined) Deno.env.delete(k)
      else Deno.env.set(k, v)
    }
    try {
      await fn()
    } finally {
      for (const [k, v] of Object.entries(before)) {
        if (v === undefined) Deno.env.delete(k)
        else Deno.env.set(k, v)
      }
    }
  }
}

function chatCompletion(chunks: Array<Record<string, unknown>>): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify({ choices: [c] })}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

Deno.test({
  name: 'a chat run offers the model server tools only, and a proposal comes back as a console link',
  sanitizeResources: false,
  sanitizeOps: false,
  fn: withEnv({ AI_BASE_URL: 'https://llm.test/v1', AI_MODEL: 'm', NODE_ENV: 'test' }, async () => {
    const requests: Array<{ tools?: Array<{ function: { name: string } }>; messages: Array<{ role: string; content: string | null }>; auth: string | null }> = []
    const realFetch = globalThis.fetch
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      if (!url.startsWith('https://llm.test/')) return Promise.reject(new Error(`unexpected network call to ${url}`))
      const body = JSON.parse(String(init?.body ?? '{}'))
      requests.push({ ...body, auth: new Headers(init?.headers).get('authorization') })
      if (requests.length === 1) {
        return Promise.resolve(chatCompletion([
          {
            delta: {
              tool_calls: [{
                index: 0,
                id: 'call_1',
                function: { name: 'propose_change', arguments: JSON.stringify({ summary: 'Raise checkout memory to 512Mi', manifest: 'kind: Deployment # FULL-MANIFEST' }) },
              }],
            },
          },
          { delta: {}, finish_reason: 'tool_calls' },
        ]))
      }
      return Promise.resolve(chatCompletion([{ delta: { content: 'Checkout is OOMKilled; I proposed more memory.' } }, { delta: {}, finish_reason: 'stop' }]))
    }) as typeof fetch
    try {
      const input = buildRunInput({ provider: 'slack', threadKey: 'T1:C1:1.1', question: 'why is checkout down?', history: [], agent: 'sre', surface: 'Slack' })
      const identity = { token: 'bot-jwt', user: { id: 'kc-alice', name: 'Alice', email: 'alice@acme.dev', username: 'alice', groups: [] } }
      const out = await runChatAgent(runAgent, input, identity)

      assertEquals(out.error, undefined)
      assertEquals(requests.length, 2)
      for (const r of requests) {
        const names = (r.tools ?? []).map((t) => t.function.name)
        assert(names.length > 0)
        // Every tool offered is server-side (read-only cluster/graph tools,
        // UI bookkeeping, propose_change) — nothing a browser would execute.
        assertEquals(names.filter((n) => !isServerTool(n)), [])
        assertEquals(r.auth, 'Bearer bot-jwt')
      }
      // The chat surface reached the model as context.
      assertStringIncludes(JSON.stringify(requests[0].messages), 'not the console')

      assertEquals(out.proposals, [{ summary: 'Raise checkout memory to 512Mi' }])
      assertEquals(out.tools, ['propose_change'])
      const msg = renderAnswer(out, { agent: 'sre', runAs: 'alice@acme.dev', consoleUrl: 'https://console.example.com' })
      const json = JSON.stringify(msg.blocks)
      assertStringIncludes(json, 'Checkout is OOMKilled')
      assertStringIncludes(json, 'Review the manifest and apply it in Adhar Console')
      assertEquals(json.includes('FULL-MANIFEST'), false)
      assertStringIncludes(json, 'https://console.example.com')
    } finally {
      globalThis.fetch = realFetch
    }
  }),
})

Deno.test({
  name: 'bot endpoints are 404 until the provider is configured',
  sanitizeResources: false,
  sanitizeOps: false,
  fn: withEnv({ SLACK_SIGNING_SECRET: undefined, SLACK_BOT_TOKEN: undefined, MATTERMOST_COMMAND_TOKEN: undefined }, async () => {
    for (const path of ['slack/events', 'slack/commands', 'mattermost/commands', 'teams/messages', '']) {
      const res = await handleBots(new Request(`https://c/api/bots/${path}`, { method: 'POST', body: '{}' }), path)
      assertEquals(res.status, 404, path)
    }
  }),
})

Deno.test({
  name: 'a configured Slack endpoint refuses an unsigned request',
  sanitizeResources: false,
  sanitizeOps: false,
  fn: withEnv({ SLACK_SIGNING_SECRET: 'sec', SLACK_BOT_TOKEN: 'xoxb' }, async () => {
    const res = await handleBots(new Request('https://c/api/bots/slack/events', { method: 'POST', body: '{"type":"url_verification","challenge":"x"}' }), 'slack/events')
    assertEquals(res.status, 401)
    const get = await handleBots(new Request('https://c/api/bots/slack/events'), 'slack/events')
    assertEquals(get.status, 405)
  }),
})
