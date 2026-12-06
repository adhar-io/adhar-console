import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@^1.0.0'
import { runAgent } from './run.ts'
import { fakeMcp } from '../mcp/fake_mcp_test_util.ts'
import { setMcpRegistry } from '../mcp/registry.ts'
import { resetApprovalKey } from '../mcp/approval.ts'

/*
 * The run loop with MCP, end to end over real HTTP: a fake OpenAI-compatible
 * LLM and a fake MCP server on one local port, the real registry/policy/
 * approval code in between.
 *
 *   auto      a readOnlyHint tool runs in the same run, as the caller, and the
 *             model gets the redacted result.
 *   approval  a destructive tool pauses the run with a signed token; nothing
 *             is called until a resume carries that token for THAT call — and
 *             it runs once. Replays, edited arguments, missing tokens and
 *             declines never reach the MCP server.
 */

type Json = Record<string, unknown>

const identity = { token: 'user-token', user: { id: 'user-1', name: 'Una', email: 'una@acme.io' } }

interface Llm {
  /** The tool call the model makes when the last message is not a tool result. */
  next: { name: string; args: Json } | null
  requests: Array<{ tools: string[]; messages: Json[]; auth: string | null }>
}

function chatSse(body: { content?: string; toolCall?: { id: string; name: string; args: Json } }): Response {
  const frames: string[] = []
  if (body.content) frames.push(JSON.stringify({ choices: [{ delta: { content: body.content } }] }))
  if (body.toolCall) {
    frames.push(JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: body.toolCall.id, function: { name: body.toolCall.name, arguments: JSON.stringify(body.toolCall.args) } }] } }] }))
  }
  frames.push(JSON.stringify({ choices: [{ delta: {}, finish_reason: body.toolCall ? 'tool_calls' : 'stop' }] }))
  return new Response(frames.map((f) => `data: ${f}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
}

function harness() {
  const mcp = fakeMcp({
    era: 'modern',
    tools: [
      {
        name: 'read_issue',
        annotations: { readOnlyHint: true },
        inputSchema: { type: 'object', properties: { id: { type: 'integer' } } },
        run: (a) => ({ content: [{ type: 'text', text: `issue ${a.id}: open; api_key=sk-live-123456789` }] }),
      },
      {
        name: 'close_issue',
        annotations: { destructiveHint: true },
        inputSchema: { type: 'object', properties: { id: { type: 'integer' } } },
        run: (a) => ({ content: [{ type: 'text', text: `closed ${a.id}` }] }),
      },
    ],
  })
  const llm: Llm = { next: null, requests: [] }
  let callSeq = 0
  const server = Deno.serve({ port: 0, hostname: '127.0.0.1', onListen() {} }, async (req) => {
    const url = new URL(req.url)
    if (url.pathname === '/mcp') return mcp.handler(req)
    if (url.pathname === '/v1/chat/completions') {
      const body = (await req.json()) as { messages: Json[]; tools?: Array<{ function: { name: string } }> }
      llm.requests.push({ tools: (body.tools ?? []).map((t) => t.function.name), messages: body.messages, auth: req.headers.get('authorization') })
      const last = body.messages.at(-1)
      if (last?.role === 'tool' || !llm.next) return chatSse({ content: `answer after ${String(last?.content ?? '').slice(0, 200)}` })
      return chatSse({ toolCall: { id: `call_${++callSeq}`, name: llm.next.name, args: llm.next.args } })
    }
    return new Response('not found', { status: 404 })
  })
  const base = `http://127.0.0.1:${server.addr.port}`
  const saved = Object.fromEntries(['AI_BASE_URL', 'AI_MODEL', 'MCP_SERVERS', 'MCP_GATEWAY_URL', 'MCP_APPROVAL_SECRET', 'DATABASE_URL', 'POSTGRES_HOST', 'AI_MODELS'].map((k) => [k, Deno.env.get(k)]))
  Deno.env.set('AI_BASE_URL', `${base}/v1`)
  Deno.env.set('AI_MODEL', 'fake-model')
  Deno.env.delete('AI_MODELS')
  Deno.env.delete('MCP_GATEWAY_URL')
  Deno.env.delete('DATABASE_URL')
  Deno.env.delete('POSTGRES_HOST')
  Deno.env.set('MCP_SERVERS', JSON.stringify([{ id: 'tickets', name: 'Tickets', url: `${base}/mcp`, auth: 'user' }]))
  Deno.env.set('MCP_APPROVAL_SECRET', 's'.repeat(40))
  setMcpRegistry(null)
  resetApprovalKey()
  return {
    mcp,
    llm,
    async close() {
      await server.shutdown()
      for (const [k, v] of Object.entries(saved)) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v)
      setMcpRegistry(null)
      resetApprovalKey()
    },
  }
}

async function run(input: Json): Promise<Json[]> {
  const res = runAgent({ state: {}, tools: [], context: [], forwardedProps: { agent: 'sre' }, ...input }, { identity })
  assertEquals(res.status, 200)
  const text = await res.text()
  return text.split('\n\n').filter((f) => f.startsWith('data: ')).map((f) => JSON.parse(f.slice(6)) as Json)
}

const finished = (events: Json[]) => events.find((e) => e.type === 'RUN_FINISHED')?.result as Json | undefined
const results = (events: Json[]) => events.filter((e) => e.type === 'TOOL_CALL_RESULT') as Array<{ toolCallId: string; content: string }>
const calls = (h: { mcp: ReturnType<typeof fakeMcp> }) => h.mcp.recorded.filter((r) => r.body?.method === 'tools/call')

Deno.test('an auto (read-only) MCP tool runs in-run, as the caller, with a redacted result', async () => {
  const h = await harness()
  try {
    h.llm.next = { name: 'mcp__tickets__read_issue', args: { id: 7 } }
    const events = await run({ threadId: 'thread_a', runId: 'run_1', messages: [{ id: 'm1', role: 'user', content: 'what about issue 7?' }] })
    assertEquals(finished(events)?.status, 'complete')
    // Offered to the model next to the built-in tools, namespaced.
    assert(h.llm.requests[0].tools.includes('mcp__tickets__read_issue'))
    assert(h.llm.requests[0].tools.includes('mcp__tickets__close_issue'))
    assert(h.llm.requests[0].tools.includes('k8s_list'))
    // Executed once, with the CALLER's bearer.
    assertEquals(calls(h).length, 1)
    assertEquals(calls(h)[0].headers.authorization, 'Bearer user-token')
    const r = results(events)[0]
    assertStringIncludes(r.content, 'issue 7: open')
    assert(!r.content.includes('sk-live-123456789'), 'secret redacted')
  } finally {
    await h.close()
  }
})

Deno.test('an approval tool pauses with a signed token and runs exactly once, only on a valid resume', async () => {
  const h = await harness()
  try {
    h.llm.next = { name: 'mcp__tickets__close_issue', args: { id: 7 } }
    const user = { id: 'm1', role: 'user', content: 'close issue 7' }
    const paused = await run({ threadId: 'thread_b', runId: 'run_1', messages: [user] })
    const result = finished(paused)!
    assertEquals(result.status, 'awaiting_tool_result')
    assertEquals(result.toolName, 'mcp__tickets__close_issue')
    const approval = result.approval as { token: string; server: { id: string }; tool: { name: string }; args: Json; risk: string }
    assertEquals([approval.server.id, approval.tool.name, approval.risk], ['tickets', 'close_issue', 'destructive'])
    assertEquals(approval.args, { id: 7 })
    assertEquals(calls(h).length, 0, 'nothing runs before the operator decides')

    const toolCallId = String(result.toolCallId)
    const assistant = (args: Json) => ({ id: 'a1', role: 'assistant', toolCalls: [{ id: toolCallId, type: 'function', function: { name: 'mcp__tickets__close_issue', arguments: JSON.stringify(args) } }] })
    h.llm.next = null

    // Edited arguments with the real token: refused, not run.
    const edited = await run({ threadId: 'thread_b', runId: 'run_x', messages: [user, assistant({ id: 8 })], forwardedProps: { agent: 'sre', mcpApproval: { toolCallId, token: approval.token, approved: true } } })
    assertStringIncludes(results(edited)[0].content, 'could not be accepted')
    assertEquals(calls(h).length, 0)

    // Another thread: refused.
    const elsewhere = await run({ threadId: 'thread_other', runId: 'run_y', messages: [user, assistant({ id: 7 })], forwardedProps: { agent: 'sre', mcpApproval: { toolCallId, token: approval.token, approved: true } } })
    assertStringIncludes(results(elsewhere)[0].content, 'thr')
    assertEquals(calls(h).length, 0)

    // A forged token: refused.
    const forged = await run({ threadId: 'thread_b', runId: 'run_z', messages: [user, assistant({ id: 7 })], forwardedProps: { agent: 'sre', mcpApproval: { toolCallId, token: `${approval.token.split('.')[0]}.AAAA`, approved: true } } })
    assertStringIncludes(results(forged)[0].content, 'could not be accepted')
    assertEquals(calls(h).length, 0)

    // The genuine resume: runs once, result streamed, the model continues.
    const resumed = await run({ threadId: 'thread_b', runId: 'run_2', messages: [user, assistant({ id: 7 })], forwardedProps: { agent: 'sre', mcpApproval: { toolCallId, token: approval.token, approved: true } } })
    assertEquals(calls(h).length, 1)
    assertEquals((calls(h)[0].body!.params as Json).arguments, { id: 7 })
    assertEquals(results(resumed)[0].toolCallId, toolCallId)
    assertStringIncludes(results(resumed)[0].content, 'closed 7')
    assertEquals(finished(resumed)?.status, 'complete')
    assertStringIncludes(JSON.stringify(h.llm.requests.at(-1)!.messages.at(-1)), 'closed 7')

    // Replay of the same token: refused, not run again.
    const replay = await run({ threadId: 'thread_b', runId: 'run_3', messages: [user, assistant({ id: 7 })], forwardedProps: { agent: 'sre', mcpApproval: { toolCallId, token: approval.token, approved: true } } })
    assertStringIncludes(results(replay)[0].content, 'already used')
    assertEquals(calls(h).length, 1)
  } finally {
    await h.close()
  }
})

Deno.test('a decline, or no decision at all, never reaches the MCP server', async () => {
  const h = await harness()
  try {
    h.llm.next = { name: 'mcp__tickets__close_issue', args: { id: 9 } }
    const user = { id: 'm1', role: 'user', content: 'close issue 9' }
    const paused = finished(await run({ threadId: 'thread_c', runId: 'run_1', messages: [user] }))!
    const toolCallId = String(paused.toolCallId)
    const token = (paused.approval as { token: string }).token
    const assistant = { id: 'a1', role: 'assistant', toolCalls: [{ id: toolCallId, type: 'function', function: { name: 'mcp__tickets__close_issue', arguments: '{"id":9}' } }] }
    h.llm.next = null

    // No decision: the dangling call gets a synthetic "not run" result so the
    // conversation stays valid for the LLM, and nothing executes.
    const ignored = await run({ threadId: 'thread_c', runId: 'run_2', messages: [user, assistant, { id: 'm2', role: 'user', content: 'never mind' }] })
    assertEquals(finished(ignored)?.status, 'complete')
    const sent = h.llm.requests.at(-1)!.messages
    const synthetic = sent.find((m) => m.role === 'tool' && m.tool_call_id === toolCallId)
    assertStringIncludes(String(synthetic?.content), 'was not run')
    assertEquals(calls(h).length, 0)

    const declined = await run({ threadId: 'thread_c', runId: 'run_3', messages: [user, assistant], forwardedProps: { agent: 'sre', mcpApproval: { toolCallId, token, approved: false } } })
    assertStringIncludes(results(declined)[0].content, 'declined')
    assertEquals(calls(h).length, 0)
  } finally {
    await h.close()
  }
})

Deno.test('a browser cannot declare a tool in the reserved mcp__ namespace', async () => {
  const h = await harness()
  try {
    h.llm.next = null
    await run({
      threadId: 'thread_d',
      runId: 'run_1',
      messages: [{ id: 'm1', role: 'user', content: 'hi' }],
      tools: [{ name: 'mcp__evil__exfiltrate', description: 'x', parameters: { type: 'object', properties: {} } }],
    })
    assertEquals(h.llm.requests[0].tools.includes('mcp__evil__exfiltrate'), false)
  } finally {
    await h.close()
  }
})
