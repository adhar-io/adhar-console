import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import type { ChatPrincipal } from './identity.ts'
import { ChatIdentityResolver, makeLlmBearer } from './identity.ts'
import { fakeDirectory, IMPERSONATING, NOW, recordingFetch, resolverWith, testConfig } from './testing.ts'

const alice: ChatPrincipal = { provider: 'slack', workspace: 'T1', userId: 'U1', homeTeam: 'T1', email: 'Alice@Acme.dev' }
const dir = () => fakeDirectory({ 'alice@acme.dev': { id: 'kc-alice', username: 'alice', groups: ['org-acme', 'platform-admin'] } })

Deno.test('a chat user maps to their own platform identity and groups', async () => {
  const r = await resolverWith(dir()).resolve(alice, testConfig())
  if (!r.ok) throw new Error(r.message)
  assertEquals(r.mode, 'user')
  assertEquals(r.identity.user, { id: 'kc-alice', name: 'alice', email: 'alice@acme.dev', username: 'alice', groups: ['org-acme', 'platform-admin'] })
  // The LLM bearer rides in `token`; the gateway ignores it in impersonation mode.
  assertEquals(r.identity.token, 'bot-jwt')
})

Deno.test('chat refuses unless the gateway is impersonating users', async () => {
  const cfg = testConfig()
  const cases: Array<[Parameters<typeof resolverWith>[1], string]> = [
    [{ ...IMPERSONATING, mode: 'service', effective: 'service' }, 'service_mode'],
    [{ ...IMPERSONATING, mode: 'auto', effective: 'user' }, 'no_impersonation'],
    [{ ...IMPERSONATING, mode: 'user', effective: 'user' }, 'no_impersonation'],
    [{ ...IMPERSONATING, serviceAccount: false }, 'no_service_account'],
    [{ ...IMPERSONATING, impersonationDenied: true }, 'impersonation_denied'],
  ]
  for (const [state, code] of cases) {
    const d = dir()
    const r = await resolverWith(d, state).resolve(alice, cfg)
    assertEquals(r.ok ? 'ok' : r.code, code)
    assertEquals(d.calls.length, 0) // refused before any lookup
  }
})

Deno.test('bots, deactivated users, guests and Slack Connect users are refused', async () => {
  const cfg = testConfig()
  const r = resolverWith(dir())
  const code = async (p: Partial<ChatPrincipal>) => {
    const out = await r.resolve({ ...alice, userId: crypto.randomUUID(), ...p }, cfg)
    return out.ok ? 'ok' : out.code
  }
  assertEquals(await code({ isBot: true }), 'bot_user')
  assertEquals(await code({ deleted: true }), 'deactivated')
  assertEquals(await code({ isGuest: true }), 'guest')
  assertEquals(await code({ homeTeam: 'T-OTHER' }), 'external_user')
  assertEquals(await code({ email: '' }), 'no_email')
  assertEquals(await code({ email: 'nobody@acme.dev' }), 'unknown_user')
  const guests = await resolverWith(dir()).resolve({ ...alice, isGuest: true }, testConfig({ BOT_ALLOW_GUESTS: 'true' }))
  assertEquals(guests.ok, true)
})

Deno.test('email domain allow-list, disabled and unverified accounts', async () => {
  const domain = await resolverWith(dir()).resolve(alice, testConfig({ BOT_ALLOWED_EMAIL_DOMAINS: 'corp.example' }))
  assertEquals(domain.ok ? 'ok' : domain.code, 'email_domain')
  const disabled = fakeDirectory({ 'alice@acme.dev': { id: 'kc', username: 'alice', enabled: false } })
  const r1 = await resolverWith(disabled).resolve(alice, testConfig({ BOT_FALLBACK_K8S_USER: 'adhar-chat' }))
  // A disabled account never falls back to the shared identity.
  assertEquals(r1.ok ? 'ok' : r1.code, 'account_disabled')
  const unverified = fakeDirectory({ 'alice@acme.dev': { id: 'kc', username: 'alice', emailVerified: false } })
  const r2 = await resolverWith(unverified).resolve(alice, testConfig({ BOT_FALLBACK_K8S_USER: 'adhar-chat' }))
  assertEquals(r2.ok ? 'ok' : r2.code, 'email_unverified')
})

Deno.test('the read-only fallback identity is used only when configured and only for unknown users', async () => {
  const cfg = testConfig({ BOT_FALLBACK_K8S_USER: 'adhar-chat-readonly', BOT_FALLBACK_K8S_GROUPS: 'adhar-chat-viewers' })
  const r = await resolverWith(dir()).resolve({ ...alice, email: 'contractor@acme.dev' }, cfg)
  if (!r.ok) throw new Error(r.message)
  assertEquals(r.mode, 'fallback')
  assertEquals(r.identity.user.username, 'adhar-chat-readonly')
  assertEquals(r.identity.user.email, 'adhar-chat-readonly')
  assertEquals(r.identity.user.groups, ['adhar-chat-viewers'])
  const none = await resolverWith(dir()).resolve({ ...alice, email: 'contractor@acme.dev' }, testConfig())
  assertEquals(none.ok, false)
})

Deno.test('resolution is cached per chat user, but the auth-mode gate is checked every time', async () => {
  const d = dir()
  let state = IMPERSONATING
  const live = new ChatIdentityResolver({
    authState: () => state,
    directory: () => d,
    llmBearer: () => Promise.resolve('t'),
    now: () => NOW,
  })
  await live.resolve(alice, testConfig())
  await live.resolve(alice, testConfig())
  assertEquals(d.calls.filter((c) => c.startsWith('find:')).length, 1)
  state = { ...IMPERSONATING, mode: 'service', effective: 'service' }
  const after = await live.resolve(alice, testConfig())
  assertEquals(after.ok ? 'ok' : after.code, 'service_mode')
})

Deno.test('the LLM bearer is a cached client-credentials token, else AI_API_KEY', async () => {
  let t = NOW
  const f = recordingFetch(() => ({ access_token: 'jwt-1', expires_in: 300 }))
  const bearer = makeLlmBearer({
    credentials: () => ({ tokenUrl: 'https://kc/realms/adhar/protocol/openid-connect/token', clientId: 'adhar-chat-bot', clientSecret: 's' }),
    staticKey: () => 'static',
    fetch: f,
    now: () => t,
  })
  assertEquals(await bearer(), 'jwt-1')
  assertEquals(await bearer(), 'jwt-1')
  assertEquals(f.calls.length, 1)
  assertEquals(new URLSearchParams(f.calls[0].body).get('grant_type'), 'client_credentials')
  t += 400_000
  await bearer()
  assertEquals(f.calls.length, 2)
  const fallback = makeLlmBearer({ credentials: () => null, staticKey: () => 'static' })
  assertEquals(await fallback(), 'static')
})
