import { assertEquals, assertStringIncludes } from 'jsr:@std/assert@^1.0.0'
import { handleMattermostCommand, sameHost, type MattermostDeps } from './mattermost.ts'
import { ANSWER_EVENTS, cannedRun, fakeDirectory, guards, recordingFetch, resolverWith, testConfig } from './testing.ts'

const mm = { url: 'https://chat.acme.dev', commandTokens: ['mm-token'], botToken: 'mm-bot' }

function deps(run = cannedRun(ANSWER_EVENTS)): MattermostDeps & { pending: Promise<void>[]; run: typeof run } {
  const pending: Promise<void>[] = []
  return {
    mattermost: mm,
    config: testConfig({ BOT_ALLOWED_TEAMS: 'team1' }),
    identity: resolverWith(fakeDirectory({ 'bob@acme.dev': { id: 'kc-bob', username: 'bob' } })),
    runAgent: run,
    fetch: recordingFetch((url) => (url.includes('/api/v4/users/') ? { id: 'u1', email: 'bob@acme.dev', roles: 'system_user' } : { ok: true })),
    defer: (p) => pending.push(p),
    ...guards(),
    pending,
    run,
  }
}

function form(over: Record<string, string> = {}): Request {
  return new Request('https://console.example.com/api/bots/mattermost/commands', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      token: 'mm-token',
      team_id: 'team1',
      channel_id: 'ch1',
      channel_name: 'town-square',
      user_id: 'u1',
      text: 'what is degraded?',
      response_url: 'https://chat.acme.dev/hooks/commands/xyz',
      trigger_id: 'trig',
      ...over,
    }).toString(),
  })
}

Deno.test('a Mattermost slash command with a bad token is refused', async () => {
  const d = deps()
  const res = await handleMattermostCommand(form({ token: 'nope' }), d)
  assertEquals(res.status, 401)
  assertEquals(d.pending.length, 0)
})

Deno.test('a Mattermost slash command is acknowledged, then answered via response_url as the mapped user', async () => {
  const d = deps()
  const res = await handleMattermostCommand(form(), d)
  assertEquals(res.status, 200)
  assertStringIncludes((await res.json()).text, 'Asking Adhar AI')
  await Promise.all(d.pending)
  const input = d.run.inputs[0] as { tools: unknown[] }
  assertEquals(input.tools, [])
  assertEquals((d.run.identities[0] as { user: { username: string } }).user.username, 'bob')
  const calls = (d.fetch as ReturnType<typeof recordingFetch>).calls
  assertEquals(calls[0].url, 'https://chat.acme.dev/api/v4/users/u1')
  assertEquals(calls[0].headers.authorization, 'Bearer mm-bot')
  const reply = calls.at(-1)!
  assertEquals(reply.url, 'https://chat.acme.dev/hooks/commands/xyz')
  const body = JSON.parse(reply.body)
  assertEquals(body.response_type, 'ephemeral')
  assertStringIncludes(body.text, 'checkout is CrashLooping')
})

Deno.test('a response_url on another host is never called', async () => {
  const d = deps()
  const res = await handleMattermostCommand(form({ response_url: 'https://evil.example/hook' }), d)
  assertEquals(res.status, 200)
  assertEquals(d.pending.length, 0)
  assertEquals(sameHost('https://chat.acme.dev/x', 'https://chat.acme.dev'), true)
  assertEquals(sameHost('https://chat.acme.dev.evil/x', 'https://chat.acme.dev'), false)
})
