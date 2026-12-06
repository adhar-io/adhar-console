import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@^1.0.0'
import type { RunAgentFn } from './agent.ts'
import type { SlackConfig } from './config.ts'
import { cleanText, handleSlackCommand, handleSlackEvents, isSlackResponseUrl, slackSignature, verifySlackRequest, type SlackDeps } from './slack.ts'
import { ANSWER_EVENTS, cannedRun, fakeDirectory, guards, NOW, recordingFetch, resolverWith, testConfig } from './testing.ts'

const SECRET = '8f742231b10e8888abcd99yyyzzz85a5'
const slack: SlackConfig = { signingSecret: SECRET, botToken: 'xoxb-test', apiBase: 'https://slack.com/api' }
const nowS = String(Math.floor(NOW / 1000))

async function signed(path: string, body: string, opts: { ts?: string; secret?: string; headers?: Record<string, string>; type?: string } = {}): Promise<Request> {
  const ts = opts.ts ?? nowS
  return new Request(`https://console.example.com${path}`, {
    method: 'POST',
    headers: {
      'content-type': opts.type ?? 'application/json',
      'x-slack-request-timestamp': ts,
      'x-slack-signature': await slackSignature(opts.secret ?? SECRET, ts, body),
      ...opts.headers,
    },
    body,
  })
}

function slackApi(url: string) {
  if (url.includes('users.info')) {
    return { ok: true, user: { id: 'U1', team_id: 'T1', profile: { email: 'alice@acme.dev', real_name: 'Alice' } } }
  }
  if (url.includes('chat.postMessage')) return { ok: true, ts: '200.1', channel: 'C1' }
  return { ok: true }
}

function deps(over: Partial<SlackDeps> & { run?: RunAgentFn } = {}): SlackDeps & { pending: Promise<void>[] } {
  const pending: Promise<void>[] = []
  const g = guards()
  return {
    slack,
    config: testConfig({ BOT_PUBLIC_CHANNELS: 'C1' }),
    identity: resolverWith(fakeDirectory({ 'alice@acme.dev': { id: 'kc-alice', username: 'alice', groups: ['org-acme'] } })),
    runAgent: over.run ?? cannedRun(ANSWER_EVENTS),
    fetch: recordingFetch(slackApi),
    now: () => NOW,
    defer: (p) => pending.push(p),
    ...g,
    ...over,
    pending,
  }
}

const mention = (over: Record<string, unknown> = {}) => JSON.stringify({
  type: 'event_callback',
  team_id: 'T1',
  event_id: 'Ev1',
  authorizations: [{ user_id: 'UBOT', is_bot: true }],
  event: { type: 'app_mention', user: 'U1', text: '<@UBOT> why is checkout down?', channel: 'C1', ts: '100.1', ...over },
})

/* ── signature ── */

Deno.test('a correctly signed request verifies', async () => {
  const body = 'token=x&text=hi'
  const req = await signed('/x', body)
  assertEquals(await verifySlackRequest(SECRET, req.headers, body, NOW), { ok: true })
})

Deno.test("Slack's documented example signature verifies", async () => {
  // From Slack's "Verifying requests from Slack" guide.
  const body =
    'token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c'
  const headers = new Headers({
    'x-slack-request-timestamp': '1531420618',
    'x-slack-signature': 'v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503',
  })
  assertEquals(await verifySlackRequest('8f742231b10e8888abcd99yyyzzz85a5', headers, body, 1531420618_000), { ok: true })
})

Deno.test('a tampered body or wrong secret is refused', async () => {
  const req = await signed('/x', '{"a":1}')
  assertEquals(await verifySlackRequest(SECRET, req.headers, '{"a":2}', NOW), { ok: false, reason: 'bad_signature' })
  const other = await signed('/x', '{"a":1}', { secret: 'nope' })
  assertEquals(await verifySlackRequest(SECRET, other.headers, '{"a":1}', NOW), { ok: false, reason: 'bad_signature' })
})

Deno.test('a request older than five minutes is refused as a replay', async () => {
  const old = String(Math.floor(NOW / 1000) - 301)
  const req = await signed('/x', '{}', { ts: old })
  assertEquals(await verifySlackRequest(SECRET, req.headers, '{}', NOW), { ok: false, reason: 'stale' })
  const future = String(Math.floor(NOW / 1000) + 301)
  const req2 = await signed('/x', '{}', { ts: future })
  assertEquals(await verifySlackRequest(SECRET, req2.headers, '{}', NOW), { ok: false, reason: 'stale' })
})

Deno.test('missing signature headers are refused', async () => {
  assertEquals(await verifySlackRequest(SECRET, new Headers(), '{}', NOW), { ok: false, reason: 'missing' })
})

Deno.test('the events endpoint answers 401 to a bad signature and starts no work', async () => {
  const d = deps()
  const req = await signed('/api/bots/slack/events', mention(), { secret: 'wrong' })
  const res = await handleSlackEvents(req, d)
  assertEquals(res.status, 401)
  assertEquals(d.pending.length, 0)
})

/* ── url_verification ── */

Deno.test('url_verification echoes the challenge', async () => {
  const body = JSON.stringify({ type: 'url_verification', challenge: 'abc123', token: 'x' })
  const res = await handleSlackEvents(await signed('/api/bots/slack/events', body), deps())
  assertEquals(res.status, 200)
  assertEquals(await res.json(), { challenge: 'abc123' })
})

/* ── ack fast, work later ── */

Deno.test('an app_mention is acknowledged before the agent runs, then answered in the thread', async () => {
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const inner = cannedRun(ANSWER_EVENTS)
  const slow: RunAgentFn = async (input, opts) => {
    await gate
    return inner(input, opts)
  }
  const d = deps({ run: slow })
  const res = await handleSlackEvents(await signed('/api/bots/slack/events', mention()), d)
  // Acknowledged while the run is still blocked.
  assertEquals(res.status, 200)
  assertEquals(d.pending.length, 1)
  assertEquals(inner.inputs.length, 0)

  release()
  await Promise.all(d.pending)
  const calls = (d.fetch as ReturnType<typeof recordingFetch>).calls
  const methods = calls.map((c) => new URL(c.url).pathname.split('/').pop())
  assertEquals(methods, ['users.info', 'chat.postMessage', 'chat.update'])
  const update = JSON.parse(calls[2].body)
  assertEquals(update.ts, '200.1')
  assertStringIncludes(JSON.stringify(update.blocks), 'checkout is CrashLooping')
  assertEquals(calls.every((c) => c.headers.authorization === 'Bearer xoxb-test'), true)

  // The run: the mention is stripped, no frontend tools, threadId = channel + thread.
  const input = inner.inputs[0] as { threadId: string; tools: unknown[]; messages: Array<{ content: string }>; forwardedProps: { agent: string } }
  assertEquals(input.tools, [])
  assertEquals(input.threadId, 'chat:slack:T1:C1:100.1')
  assertEquals(input.messages.at(-1)?.content, 'why is checkout down?')
  assertEquals(input.forwardedProps.agent, 'sre')
  // …as alice, impersonated with her own groups, never with a user token.
  const id = inner.identities[0] as { token: string; user: { username: string; groups: string[] } }
  assertEquals(id.user.username, 'alice')
  assertEquals(id.user.groups, ['org-acme'])
  assertEquals(id.token, 'bot-jwt')
})

Deno.test('a Slack retry of an event already taken is acknowledged and dropped', async () => {
  const d = deps()
  const first = await handleSlackEvents(await signed('/api/bots/slack/events', mention()), d)
  const retry = await handleSlackEvents(
    await signed('/api/bots/slack/events', mention(), { headers: { 'x-slack-retry-num': '1', 'x-slack-retry-reason': 'http_timeout' } }),
    d,
  )
  assertEquals(first.status, 200)
  assertEquals(retry.status, 200)
  assertEquals(d.pending.length, 1)
})

Deno.test('messages from bots (including itself) and edits are ignored', async () => {
  const d = deps()
  await handleSlackEvents(await signed('/x', mention({ bot_id: 'B1' })), d)
  const own = JSON.parse(mention({ user: 'UBOT' }))
  own.event_id = 'Ev2'
  await handleSlackEvents(await signed('/x', JSON.stringify(own)), d)
  const edit = JSON.parse(mention({ subtype: 'message_changed' }))
  edit.event_id = 'Ev3'
  await handleSlackEvents(await signed('/x', JSON.stringify(edit)), d)
  assertEquals(d.pending.length, 0)
})

Deno.test('a channel message that does not mention the bot is not answered; a DM is', async () => {
  const d = deps()
  const plain = JSON.parse(mention({ type: 'message', channel_type: 'channel' }))
  await handleSlackEvents(await signed('/x', JSON.stringify(plain)), d)
  assertEquals(d.pending.length, 0)
  const dm = JSON.parse(mention({ type: 'message', channel_type: 'im', channel: 'D1', text: 'hello there' }))
  dm.event_id = 'Ev9'
  await handleSlackEvents(await signed('/x', JSON.stringify(dm)), d)
  assertEquals(d.pending.length, 1)
})

/* ── allow-list ── */

Deno.test('a workspace not on BOT_ALLOWED_TEAMS gets a refusal and no agent run', async () => {
  const run = cannedRun(ANSWER_EVENTS)
  const d = deps({ run })
  const other = JSON.parse(mention())
  other.team_id = 'T999'
  await handleSlackEvents(await signed('/x', JSON.stringify(other)), d)
  await Promise.all(d.pending)
  assertEquals(run.inputs.length, 0)
  const calls = (d.fetch as ReturnType<typeof recordingFetch>).calls
  assertEquals(calls.length, 1)
  assertStringIncludes(calls[0].body, 'T999')
})

Deno.test('a channel not on BOT_ALLOWED_CHANNELS is refused', async () => {
  const run = cannedRun(ANSWER_EVENTS)
  const d = deps({ run, config: testConfig({ BOT_ALLOWED_CHANNELS: 'C2' }) })
  await handleSlackEvents(await signed('/x', mention()), d)
  await Promise.all(d.pending)
  assertEquals(run.inputs.length, 0)
})

Deno.test('outside BOT_PUBLIC_CHANNELS the answer is ephemeral to the asker', async () => {
  const d = deps({ config: testConfig() })
  await handleSlackEvents(await signed('/x', mention()), d)
  await Promise.all(d.pending)
  const calls = (d.fetch as ReturnType<typeof recordingFetch>).calls
  const last = calls.at(-1)!
  assert(last.url.endsWith('chat.postEphemeral'))
  assertEquals(JSON.parse(last.body).user, 'U1')
  assertEquals(calls.some((c) => c.url.endsWith('chat.postMessage')), false)
})

Deno.test('the per-user rate limit refuses the burst beyond it', async () => {
  const run = cannedRun(ANSWER_EVENTS)
  const d = deps({ run, config: testConfig({ BOT_RATE_USER_PER_MIN: '2' }) })
  for (let i = 0; i < 3; i++) {
    const e = JSON.parse(mention())
    e.event_id = `E${i}`
    e.event.ts = `10${i}.1`
    await handleSlackEvents(await signed('/x', JSON.stringify(e)), d)
  }
  await Promise.all(d.pending)
  assertEquals(run.inputs.length, 2)
})

/* ── slash command ── */

function command(over: Record<string, string> = {}): string {
  return new URLSearchParams({
    team_id: 'T1',
    channel_id: 'C1',
    user_id: 'U1',
    command: '/adhar',
    text: 'security: anything exposed?',
    response_url: 'https://hooks.slack.com/commands/T1/1/abc',
    trigger_id: 'trig-1',
    ...over,
  }).toString()
}

Deno.test('/adhar acknowledges at once and answers through response_url with the chosen agent', async () => {
  const run = cannedRun(ANSWER_EVENTS)
  const d = deps({ run })
  const res = await handleSlackCommand(await signed('/api/bots/slack/commands', command(), { type: 'application/x-www-form-urlencoded' }), d)
  assertEquals(res.status, 200)
  assertEquals((await res.json()).response_type, 'ephemeral')
  await Promise.all(d.pending)
  const input = run.inputs[0] as { forwardedProps: { agent: string }; messages: Array<{ content: string }>; tools: unknown[] }
  assertEquals(input.forwardedProps.agent, 'security')
  assertEquals(input.messages.at(-1)?.content, 'anything exposed?')
  assertEquals(input.tools, [])
  const calls = (d.fetch as ReturnType<typeof recordingFetch>).calls
  const reply = calls.at(-1)!
  assertEquals(reply.url, 'https://hooks.slack.com/commands/T1/1/abc')
  // C1 is a public channel in this config.
  assertEquals(JSON.parse(reply.body).response_type, 'in_channel')
  // The response_url is not sent the bot token.
  assertEquals(reply.headers.authorization, undefined)
})

Deno.test('/adhar help answers inline without running anything', async () => {
  const run = cannedRun(ANSWER_EVENTS)
  const d = deps({ run })
  const res = await handleSlackCommand(await signed('/x', command({ text: 'help' }), { type: 'application/x-www-form-urlencoded' }), d)
  assertStringIncludes((await res.json()).text, 'read-only')
  assertEquals(d.pending.length, 0)
})

Deno.test('a response_url that is not Slack is refused (no SSRF through the reply)', async () => {
  const d = deps()
  const res = await handleSlackCommand(
    await signed('/x', command({ response_url: 'https://evil.example/hook' }), { type: 'application/x-www-form-urlencoded' }),
    d,
  )
  assertEquals(res.status, 400)
  assertEquals(d.pending.length, 0)
  assertEquals(isSlackResponseUrl('http://hooks.slack.com/x'), false)
  assertEquals(isSlackResponseUrl('https://hooks.slack.com.evil.example/x'), false)
})

Deno.test('bot mentions and entities are cleaned from the question', () => {
  assertEquals(cleanText('<@UBOT> is a &lt; b &amp;&amp; c?', 'UBOT'), 'is a < b && c?')
  assertEquals(cleanText('<@UBOT|adhar> hi', 'UBOT'), 'hi')
})
