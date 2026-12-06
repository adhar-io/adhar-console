import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { botConfig, mattermostConfig, slackConfig } from './config.ts'
import { Concurrency, Deduper, placeAllowed, RateLimiter, timingSafeEqual } from './guard.ts'
import { pickAgent } from './pipeline.ts'
import { testConfig } from './testing.ts'

Deno.test('workspaces fail closed; channels and DMs follow the allow-lists', () => {
  const none = botConfig(() => undefined)
  assertEquals(placeAllowed(none, { workspace: 'T1', channel: 'C1', isDirect: false }), 'team_not_allowed')
  const any = testConfig({ BOT_ALLOWED_TEAMS: '*' })
  assertEquals(placeAllowed(any, { workspace: 'T9', channel: 'C1', isDirect: false }), null)
  const ch = testConfig({ BOT_ALLOWED_CHANNELS: 'C1,C2', BOT_ALLOW_DMS: 'false' })
  assertEquals(placeAllowed(ch, { workspace: 'T1', channel: 'C2', isDirect: false }), null)
  assertEquals(placeAllowed(ch, { workspace: 'T1', channel: 'C3', isDirect: false }), 'channel_not_allowed')
  assertEquals(placeAllowed(ch, { workspace: 'T1', channel: 'D1', isDirect: true }), 'dm_not_allowed')
})

Deno.test('providers are off until their secrets are set', () => {
  assertEquals(slackConfig(() => undefined), null)
  assertEquals(slackConfig((k) => (k === 'SLACK_SIGNING_SECRET' ? 's' : undefined)), null)
  assertEquals(slackConfig((k) => ({ SLACK_SIGNING_SECRET: 's', SLACK_BOT_TOKEN: 'xoxb' } as Record<string, string>)[k])?.botToken, 'xoxb')
  assertEquals(mattermostConfig((k) => ({ MATTERMOST_COMMAND_TOKEN: 't' } as Record<string, string>)[k]), null)
})

Deno.test('BOT_AGENTS can only narrow the chat agents; adhar-ai is never reachable', () => {
  const cfg = testConfig({ BOT_AGENTS: 'security,adhar-ai,design', BOT_DEFAULT_AGENT: 'adhar-ai' })
  assertEquals(cfg.agents, ['security'])
  assertEquals(cfg.defaultAgent, 'security')
  assertEquals(pickAgent('adhar-ai: open a PR', testConfig()).agent, 'sre')
  assertEquals(pickAgent('finops: what is wasting money?', testConfig()), { agent: 'finops', question: 'what is wasting money?' })
  assertEquals(pickAgent('Security is it exposed?', testConfig()), { agent: 'security', question: 'is it exposed?' })
  assertEquals(pickAgent('why is checkout down?', testConfig()).agent, 'sre')
})

Deno.test('the rate limiter refills over time', () => {
  let t = 0
  const rl = new RateLimiter(() => t)
  assertEquals([rl.take('u', 2), rl.take('u', 2), rl.take('u', 2)], [true, true, false])
  t += 30_000
  assertEquals(rl.take('u', 2), true)
  assertEquals(rl.take('other', 2), true)
})

Deno.test('the deduper remembers ids for its TTL', () => {
  let t = 0
  const d = new Deduper(() => t, 1_000)
  assertEquals([d.seen('a'), d.seen('a'), d.seen('b')], [false, true, false])
  t += 2_000
  assertEquals(d.seen('a'), false)
})

Deno.test('concurrency ceiling and constant-time compare', () => {
  const c = new Concurrency()
  const r1 = c.tryAcquire(1)
  assertEquals(c.tryAcquire(1), null)
  r1!()
  r1!()
  assertEquals(c.active, 0)
  assertEquals(timingSafeEqual('abc', 'abc'), true)
  assertEquals(timingSafeEqual('abc', 'abd'), false)
  assertEquals(timingSafeEqual('', ''), false)
})
