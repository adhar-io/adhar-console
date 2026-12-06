import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@^1.0.0'
import { buildRunInput, consumeAgui, runChatAgent } from './agent.ts'
import { renderAnswer, toMrkdwn } from './slack-render.ts'
import { defang, renderMattermost } from './mattermost.ts'
import { ANSWER_EVENTS, sse } from './testing.ts'

const identity = { token: 'bot-jwt', user: { id: 'kc-alice', name: 'Alice', email: 'alice@acme.dev', username: 'alice', groups: ['org-acme'] } }

Deno.test('a chat run declares no frontend tools and names the surface', () => {
  const input = buildRunInput({
    provider: 'slack',
    threadKey: 'T1:C1:100.1',
    question: 'why?',
    history: [{ role: 'user', content: 'earlier' }, { role: 'assistant', content: 'answer' }],
    agent: 'sre',
    surface: 'Slack',
    runId: 'r1',
  }) as { tools: unknown[]; messages: Array<{ role: string; content: string; id: string }>; context: Array<{ value: string }>; threadId: string }
  assertEquals(input.tools, [])
  assertEquals(input.threadId, 'chat:slack:T1:C1:100.1')
  assertEquals(input.messages.map((m) => m.role), ['user', 'assistant', 'user'])
  assertStringIncludes(input.context[0].value, 'never applied from chat')
})

Deno.test('an AG-UI stream folds into answer, findings, tools, proposals and follow-ups', async () => {
  const events = [
    ...ANSWER_EVENTS.slice(0, -1),
    { type: 'CUSTOM', name: 'adhar.ui', value: { id: 'u1', component: 'proposal', props: { summary: 'Raise memory to 512Mi', manifest: 'kind: Deployment # SECRET-MANIFEST' } } },
    { type: 'CUSTOM', name: 'adhar.ui', value: { id: 'u2', component: 'time-series', title: 'Memory', props: {} } },
    { type: 'CUSTOM', name: 'adhar.followups', value: { items: ['Show the logs', 'Who changed it?'] } },
    ANSWER_EVENTS.at(-1)!,
  ]
  const out = await consumeAgui(sse(events).body!)
  assertEquals(out.text, '**checkout** is out of memory.')
  assertEquals(out.agentName, 'SRE')
  assertEquals(out.tools, ['k8s_events_scan'])
  assertEquals(out.findings.map((f) => f.title), ['checkout is CrashLooping'])
  assertEquals(out.proposals, [{ summary: 'Raise memory to 512Mi' }])
  assertEquals(out.visuals, ['Memory'])
  assertEquals(out.followups, ['Show the logs', 'Who changed it?'])

  const msg = renderAnswer(out, { agent: 'sre', runAs: 'alice@acme.dev', consoleUrl: 'https://console.example.com' })
  const json = JSON.stringify(msg.blocks)
  assertStringIncludes(json, '*checkout* is out of memory.')
  assertStringIncludes(json, ':red_circle: *checkout is CrashLooping* — OOMKilled 14 times')
  assertStringIncludes(json, 'Proposed change')
  assertStringIncludes(json, 'Chat never applies changes')
  // The manifest never reaches chat; there is no apply control.
  assertEquals(json.includes('SECRET-MANIFEST'), false)
  assertEquals(/apply_|"action_id":"(?!adhar_open_console)/.test(json), false)
  assertStringIncludes(json, '`k8s_events_scan`')
  assertEquals(json.includes('update_plan'), false)
  const actions = msg.blocks.find((b) => b.type === 'actions') as { elements: Array<{ url: string; text: { text: string } }> }
  assertEquals(actions.elements[0].url, 'https://console.example.com')
  assertEquals(actions.elements[0].text.text, 'Continue in Adhar Console')
})

Deno.test('a run that pauses for a browser tool tells the person to continue in the console', async () => {
  const out = await consumeAgui(sse([
    { type: 'RUN_STARTED', threadId: 't', runId: 'r' },
    { type: 'TOOL_CALL_START', toolCallId: 'c', toolCallName: 'navigate' },
    { type: 'RUN_FINISHED', threadId: 't', runId: 'r', result: { status: 'awaiting_tool_result', toolCallId: 'c', toolName: 'navigate' } },
  ]).body!)
  assertEquals(out.needsConsole, { tool: 'navigate' })
  assertStringIncludes(JSON.stringify(renderAnswer(out, { agent: 'sre', runAs: 'a', consoleUrl: '' }).blocks), 'needs the console')
})

Deno.test('RUN_ERROR and a non-SSE refusal become an error outcome, never a throw', async () => {
  const errored = await consumeAgui(sse([{ type: 'RUN_ERROR', message: 'AI provider error 401' }]).body!)
  assertEquals(errored.error, 'AI provider error 401')
  const refused = await runChatAgent(() => Response.json({ error: 'ai_not_configured' }, { status: 503 }), {}, identity)
  assertEquals(refused.error, 'Adhar AI is not configured on this console.')
  const thrown = await runChatAgent(() => {
    throw new Error('boom')
  }, {}, identity)
  assertEquals(thrown.error, 'boom')
})

Deno.test('model output cannot mention @channel or inject links in Slack', () => {
  const md = 'Ping <!channel> and <@U123>; see [docs](https://docs.example.com) & [x](javascript:alert(1))\n## Root cause\n- one\n```ts\nconst a = 1 < 2\n```'
  const out = toMrkdwn(md)
  assertEquals(out.includes('<!channel>'), false)
  assertStringIncludes(out, '&lt;!channel&gt;')
  assertStringIncludes(out, '&lt;@U123&gt;')
  assertStringIncludes(out, '<https://docs.example.com|docs>')
  assertEquals(out.includes('<javascript'), false)
  assertStringIncludes(out, '*Root cause*')
  assertStringIncludes(out, '• one')
  assertStringIncludes(out, '```\nconst a = 1 &lt; 2\n```')
})

Deno.test('a long answer is split into sections under the Block Kit limit', () => {
  const long = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n')
  const msg = renderAnswer({ text: long, findings: [], tools: [], proposals: [], visuals: [], followups: [] }, { agent: 'sre', runAs: 'a', consoleUrl: '' })
  const sections = msg.blocks.filter((b) => b.type === 'section') as Array<{ text: { text: string } }>
  assert(sections.length > 1)
  assert(sections.every((s) => s.text.text.length <= 3000))
  assert(msg.blocks.length <= 50)
  assert(msg.text.length <= 3000)
})

Deno.test('Mattermost rendering keeps Markdown and defangs channel-wide mentions', () => {
  assertEquals(defang('hey @channel and @all'), 'hey @​channel and @​all')
  const text = renderMattermost({
    kind: 'answer',
    agent: 'sre',
    runAs: 'alice@acme.dev',
    consoleUrl: 'https://console.example.com',
    outcome: { text: '**ok** @here', findings: [{ severity: 'warning', title: 'x' }], tools: ['k8s_list'], proposals: [{ summary: 's' }], visuals: [], followups: [] },
  })
  assertStringIncludes(text, '**ok** @​here')
  assertStringIncludes(text, '[Continue in Adhar Console](https://console.example.com)')
  assertStringIncludes(text, 'Chat never applies changes')
})
