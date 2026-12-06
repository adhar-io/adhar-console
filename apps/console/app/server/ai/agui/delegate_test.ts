import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@^1.0.0'
import { AguiStream } from './protocol.ts'
import { delegateToAdharAi } from './delegate.ts'
import { resetAdharAiCapabilities } from '../adhar-ai.ts'

/**
 * Delegation to adhar-ai, against a scripted runtime.
 *
 * The streamed path forwards the runtime's own AG-UI events, so the things to
 * pin are: every forwarded event still passes the console's schema validation
 * (AguiStream drops and logs one that does not), the runtime's ids never leak
 * into this run's id space, lifecycle stays the console's, a pause for approval
 * becomes the `runtime-approval` card, and a runtime without `/agui` is
 * replayed through `/chat` exactly as before.
 */

type Ev = Record<string, unknown>

function capture() {
  const chunks: Uint8Array[] = []
  const controller = {
    enqueue: (c: Uint8Array) => void chunks.push(c),
    close: () => {},
  } as unknown as ReadableStreamDefaultController<Uint8Array>
  const stream = new AguiStream(controller, 'thread_c', 'run_c')
  const events = (): Ev[] =>
    new TextDecoder()
      .decode(new Uint8Array(chunks.flatMap((c) => [...c])))
      .split('\n\n')
      .filter(Boolean)
      .map((f) => JSON.parse(f.replace(/^data: /, '')) as Ev)
  return { stream, events }
}

function sse(events: Ev[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + ': keepalive\n\n'
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

interface Seen {
  url: string
  body: Record<string, unknown>
  auth: string | null
}

async function withRuntime(
  handler: (url: string, body: Record<string, unknown>) => Response,
  fn: (seen: Seen[]) => Promise<void>,
) {
  const realFetch = globalThis.fetch
  const prevUrl = Deno.env.get('ADHAR_AI_URL')
  const seen: Seen[] = []
  const refused: string[] = []
  const err = console.error
  Deno.env.set('ADHAR_AI_URL', 'http://runtime.test')
  resetAdharAiCapabilities()
  console.error = (...a: unknown[]) => void refused.push(a.map(String).join(' '))
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
    const auth = new Headers(init?.headers).get('authorization')
    seen.push({ url, body, auth })
    return Promise.resolve(handler(url, body))
  }) as typeof fetch
  try {
    await fn(seen)
  } finally {
    globalThis.fetch = realFetch
    console.error = err
    if (prevUrl === undefined) Deno.env.delete('ADHAR_AI_URL')
    else Deno.env.set('ADHAR_AI_URL', prevUrl)
    resetAdharAiCapabilities()
  }
  assertEquals(refused, [], 'every forwarded event must pass the AG-UI schemas')
}

const CHAT_PAYLOAD = {
  kind: 'answer',
  text: 'checkout is Degraded.',
  pull_requests: [],
  tool_calls: [{ tool: 'app_status', args: { app: 'checkout' }, decision: 'ok' }],
  steps: 2,
  audit_id: 'aud-1',
  error: '',
  grounded_on: ['ADR 0024'],
  grounding_chunk_ids: [7],
  principal: { subject: 'ada', authenticated: true, write_allowed: true },
  autonomy: 'read-only',
}

const RUNTIME_STREAM: Ev[] = [
  { type: 'RUN_STARTED', threadId: 't', runId: 'r' },
  { type: 'STATE_SNAPSHOT', snapshot: { phase: 'thinking', tools: { called: 0 } } },
  { type: 'STEP_STARTED', stepName: 'step-1' },
  { type: 'STATE_DELTA', delta: [{ op: 'replace', path: '/phase', value: 'working' }, { op: 'add', path: '/agent', value: 'incident' }] },
  { type: 'TOOL_CALL_START', toolCallId: 'call_1', toolCallName: 'app_status' },
  { type: 'TOOL_CALL_ARGS', toolCallId: 'call_1', delta: '{"app":"checkout"}' },
  { type: 'TOOL_CALL_END', toolCallId: 'call_1' },
  { type: 'TOOL_CALL_RESULT', messageId: 'tool_r_1', toolCallId: 'call_1', content: '{"tool":"app_status","decision":"ok"}', role: 'tool' },
  { type: 'STEP_FINISHED', stepName: 'step-1' },
  { type: 'STEP_STARTED', stepName: 'step-2' },
  { type: 'REASONING_START', messageId: 'reasoning_1' },
  { type: 'TEXT_MESSAGE_START', messageId: 'msg_r_2', role: 'assistant' },
  { type: 'TEXT_MESSAGE_CONTENT', messageId: 'msg_r_2', delta: 'checkout is ' },
  { type: 'TEXT_MESSAGE_CONTENT', messageId: 'msg_r_2', delta: 'Degraded.' },
  { type: 'TEXT_MESSAGE_END', messageId: 'msg_r_2' },
  { type: 'STEP_FINISHED', stepName: 'step-2' },
  { type: 'RUN_FINISHED', threadId: 't', runId: 'r', result: CHAT_PAYLOAD },
]

Deno.test('a streamed run is forwarded as validated events in this run\'s id space', async () => {
  await withRuntime(
    (url) => (url.endsWith('/agui') ? sse(RUNTIME_STREAM) : new Response('unexpected', { status: 500 })),
    async (seen) => {
      const { stream, events } = capture()
      const out = await delegateToAdharAi(stream, {
        prompt: 'why is checkout degraded?',
        bearer: 'user-token',
        autonomy: 'read-only',
        model: 'claude-haiku-4-5',
        session: 'thread_c',
        runId: 'run_c',
      })
      assertEquals(out.via, 'stream')
      assertEquals(out.text, 'checkout is Degraded.')
      assertEquals(out.error, undefined)

      // The request: caller's bearer, an AG-UI RunAgentInput, the picked model.
      assertEquals(seen.length, 1)
      assertEquals(seen[0].auth, 'Bearer user-token')
      assertEquals(seen[0].body.threadId, 'thread_c')
      assertEquals((seen[0].body.forwardedProps as Record<string, unknown>).model, 'claude-haiku-4-5')
      assertEquals((seen[0].body.forwardedProps as Record<string, unknown>).autonomy, 'read-only')

      const evs = events()
      const types = evs.map((e) => e.type)
      // Lifecycle is the console's: the runtime's RUN_* never cross.
      assert(!types.includes('RUN_STARTED') && !types.includes('RUN_FINISHED'))
      // Tokens arrive as they streamed, under a console id.
      const content = evs.filter((e) => e.type === 'TEXT_MESSAGE_CONTENT')
      assertEquals(content.map((e) => e.delta), ['checkout is ', 'Degraded.'])
      assertStringIncludes(String(content[0].messageId), 'run_c')
      const tool = evs.find((e) => e.type === 'TOOL_CALL_START')!
      assertStringIncludes(String(tool.toolCallId), 'run_c')
      assertEquals(tool.toolCallName, 'app_status')
      const result = evs.find((e) => e.type === 'TOOL_CALL_RESULT')!
      assertEquals(result.toolCallId, tool.toolCallId)
      // Only progress state crosses; the runtime's own fields do not.
      const ops = evs.filter((e) => e.type === 'STATE_DELTA').flatMap((e) => e.delta as Ev[])
      assert(ops.some((o) => o.path === '/phase' && o.value === 'working'))
      assert(!ops.some((o) => o.path === '/agent'))
      // The ending: grounding on the streamed message, the audit facts.
      const grounding = evs.find((e) => e.type === 'CUSTOM' && e.name === 'adhar.grounding')!
      assertEquals((grounding.value as Ev).messageId, content[0].messageId)
      const audit = ops.find((o) => o.path === '/adharAi')!
      assertEquals((audit.value as Ev).auditId, 'aud-1')
      assertEquals((audit.value as Ev).model, 'claude-haiku-4-5')
    },
  )
})

Deno.test('a runtime without /agui is replayed through /chat, and that is remembered', async () => {
  await withRuntime(
    (url) => (url.endsWith('/agui') ? new Response('{"detail":"Not Found"}', { status: 404 }) : Response.json(CHAT_PAYLOAD)),
    async (seen) => {
      const first = await delegateToAdharAi(capture().stream, { prompt: 'q', model: 'm1' })
      assertEquals(first.via, 'replay')
      assertEquals(first.text, 'checkout is Degraded.')
      assertEquals(seen.map((s) => new URL(s.url).pathname), ['/agui', '/chat'])
      assertEquals(seen[1].body.model, 'm1')

      const { stream, events } = capture()
      await delegateToAdharAi(stream, { prompt: 'again' })
      // The 404 is cached: no second probe.
      assertEquals(seen.map((s) => new URL(s.url).pathname), ['/agui', '/chat', '/chat'])
      assert(events().some((e) => e.type === 'TEXT_MESSAGE_CONTENT'))
    },
  )
})

Deno.test('a run paused for approval becomes a runtime-approval card', async () => {
  const paused: Ev[] = [
    { type: 'RUN_STARTED', threadId: 't', runId: 'r' },
    { type: 'STEP_STARTED', stepName: 'plan' },
    { type: 'STEP_FINISHED', stepName: 'plan' },
    { type: 'STATE_DELTA', delta: [{ op: 'replace', path: '/phase', value: 'awaiting-approval' }] },
    {
      type: 'RUN_FINISHED',
      threadId: 't',
      runId: 'r',
      result: { status: 'awaiting_approval', principal: { write_allowed: true } },
      outcome: {
        type: 'interrupt',
        interrupts: [{
          id: 'task-abc123',
          reason: 'approval',
          message: '2 step(s) proposed by incident; approve to run',
          metadata: { taskId: 'task-abc123', plan: ['1. read the chart', '2. open a PR'], agent: 'incident', autonomy: 'approve-to-apply' },
        }],
      },
    },
  ]
  await withRuntime(() => sse(paused), async () => {
    const { stream, events } = capture()
    const out = await delegateToAdharAi(stream, { prompt: 'roll back payments' })
    assertEquals(out.approval, { taskId: 'task-abc123' })
    assert(out.text.length > 0, 'a pause is an answer, not a failure — no SRE fallback')
    const card = events().find((e) => e.type === 'CUSTOM' && e.name === 'adhar.ui')!
    const value = card.value as { component: string; props: Ev }
    assertEquals(value.component, 'runtime-approval')
    assertEquals(value.props.taskId, 'task-abc123')
    assertEquals(value.props.plan, ['1. read the chart', '2. open a PR'])
    const ops = events().filter((e) => e.type === 'STATE_DELTA').flatMap((e) => e.delta as Ev[])
    assert(ops.some((o) => o.path === '/phase' && o.value === 'awaiting-input'))
  })
})

Deno.test('a run that errors mid-stream closes what it opened and reports the error', async () => {
  const broken: Ev[] = [
    { type: 'RUN_STARTED', threadId: 't', runId: 'r' },
    { type: 'STEP_STARTED', stepName: 'step-1' },
    { type: 'TEXT_MESSAGE_START', messageId: 'm', role: 'assistant' },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'Partial' },
    { type: 'RUN_ERROR', message: 'gateway went away', code: 'runtime_error' },
  ]
  await withRuntime(() => sse(broken), async () => {
    const { stream, events } = capture()
    const out = await delegateToAdharAi(stream, { prompt: 'q' })
    assertEquals(out.error, 'gateway went away')
    const types = events().map((e) => e.type)
    assertEquals(types.filter((t) => t === 'TEXT_MESSAGE_START').length, types.filter((t) => t === 'TEXT_MESSAGE_END').length)
    assertEquals(types.filter((t) => t === 'STEP_STARTED').length, types.filter((t) => t === 'STEP_FINISHED').length)
  })
})

Deno.test('a stream that ends without RUN_FINISHED is an error, not an empty answer', async () => {
  await withRuntime(() => sse([{ type: 'RUN_STARTED', threadId: 't', runId: 'r' }]), async () => {
    const out = await delegateToAdharAi(capture().stream, { prompt: 'q' })
    assertStringIncludes(out.error ?? '', 'ended before the run finished')
  })
})

Deno.test('a refusal from the runtime is an error the caller can fall back on', async () => {
  await withRuntime(() => Response.json({ detail: { error: 'rate limited' } }, { status: 429 }), async (seen) => {
    const out = await delegateToAdharAi(capture().stream, { prompt: 'q' })
    assertStringIncludes(out.error ?? '', 'rate limited')
    // A 429 is not "no streaming endpoint": /chat is not tried behind it.
    assertEquals(seen.length, 1)
  })
})
