import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { RunAgentInputSchema } from '@ag-ui/core/schemas'
import { AguiStream } from './protocol.ts'

/**
 * The wire contract with the browser, pinned against the AG-UI version in the
 * import map (1.0 moved the validators to `@ag-ui/core/schemas`). `AguiStream`
 * validates every event outside production and DROPS one that fails, logging
 * "refusing to emit" — so a protocol upgrade that changes an event's shape
 * would silently delete it from the stream. These catch that.
 */

function capture(run: (s: AguiStream) => void): { events: Array<Record<string, unknown>>; refused: string[] } {
  const chunks: Uint8Array[] = []
  const controller = {
    enqueue: (c: Uint8Array) => void chunks.push(c),
    close: () => {},
  } as unknown as ReadableStreamDefaultController<Uint8Array>
  const refused: string[] = []
  const err = console.error
  console.error = (...a: unknown[]) => void refused.push(a.map(String).join(' '))
  try {
    run(new AguiStream(controller, 'thread_1', 'run_1'))
  } finally {
    console.error = err
  }
  const text = new TextDecoder().decode(new Uint8Array(chunks.flatMap((c) => [...c])))
  const events = text.split('\n\n').filter(Boolean).map((f) => JSON.parse(f.replace(/^data: /, '')) as Record<string, unknown>)
  return { events, refused }
}

Deno.test('every event the server emits passes the AG-UI schemas', () => {
  const { events, refused } = capture((s) => {
    s.runStarted()
    s.setState({ phase: 'planning', plan: [], findings: [] })
    s.patchState([{ op: 'replace', path: '/phase', value: 'working' }])
    s.stepStarted('step-1')
    s.textStart('msg_1')
    s.textDelta('msg_1', 'Looking at the pods…')
    s.textEnd('msg_1')
    s.toolStart('call_1', 'k8s_list', 'msg_1')
    s.toolArgs('call_1', '{"resource":"pods"}')
    s.toolEnd('call_1')
    s.toolResult('call_1', '{"items":[]}')
    s.ui({ id: 'ui_1', component: 'resource-table', props: { rows: [] }, title: 'Pods', toolCallId: 'call_1' })
    s.custom('adhar.followups', { items: ['Why?'] })
    s.stepFinished('step-1')
    s.runFinished({ status: 'awaiting_tool_result', toolCallId: 'call_2', toolName: 'scale_workload' })
    s.runError('boom', 'test')
  })
  assertEquals(refused, [], 'the emitter refused events as invalid')
  assertEquals(
    events.map((e) => e.type),
    [
      'RUN_STARTED', 'STATE_SNAPSHOT', 'STATE_DELTA', 'STEP_STARTED', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END', 'TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT', 'CUSTOM', 'CUSTOM',
      'STEP_FINISHED', 'RUN_FINISHED', 'RUN_ERROR',
    ],
  )
  // The browser's resume loop keys on this result shape (agui/store.ts).
  assertEquals((events.find((e) => e.type === 'RUN_FINISHED')?.result as { status?: string })?.status, 'awaiting_tool_result')
})

Deno.test('what the browser sends is a valid RunAgentInput (frontend tools, page context, a resumed tool call)', () => {
  const input = {
    threadId: 'thread_1',
    runId: 'run_2',
    state: {},
    messages: [
      { id: 'u1', role: 'user', content: 'Scale checkout to 3' },
      {
        id: 'a1',
        role: 'assistant',
        toolCalls: [{ id: 'call_2', type: 'function', function: { name: 'scale_workload', arguments: '{"replicas":3}' } }],
      },
      { id: 'call_2_result', role: 'tool', toolCallId: 'call_2', content: '{"ok":true}' },
    ],
    tools: [{
      name: 'scale_workload',
      description: 'Set the replica count. The operator must approve each call.',
      parameters: { type: 'object', properties: { replicas: { type: 'integer' } }, required: ['replicas'] },
    }],
    context: [{ description: 'The console page the operator has open', value: '/platform?section=deployments' }],
    forwardedProps: { agent: 'sre', autonomy: 'read-only' },
  }
  const parsed = RunAgentInputSchema.safeParse(input)
  assert(parsed.success, parsed.success ? '' : parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '))
})
