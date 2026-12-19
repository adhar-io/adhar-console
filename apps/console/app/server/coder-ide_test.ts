import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@1'
import { type CoderAccountIo, coderUsernames, desktopDeepLink, mayHaveEnvironment, needsWake, newCoderUserBody, SEEN_REFRESH_MS, wakeCoderAccount } from './coder-ide.ts'

const p = {
  owner: 'tapas',
  workspace: 'repo-adhar-console',
  agent: 'main',
  url: 'https://coder.example.com',
  token: 'abc-123',
  folder: '/home/coder/adhar-console',
}

Deno.test('VS Code Desktop opens the repo folder through the Coder extension', () => {
  const u = new URL(desktopDeepLink('vscode-desktop', p))
  assertEquals(u.protocol, 'vscode:')
  assertEquals(u.host + u.pathname, 'coder.coder-remote/open')
  assertEquals(u.searchParams.get('owner'), 'tapas')
  assertEquals(u.searchParams.get('workspace'), 'repo-adhar-console')
  assertEquals(u.searchParams.get('agent'), 'main')
  assertEquals(u.searchParams.get('url'), 'https://coder.example.com')
  assertEquals(u.searchParams.get('token'), 'abc-123')
  assertEquals(u.searchParams.get('folder'), '/home/coder/adhar-console')
})

Deno.test('IntelliJ goes through Gateway with both agent spellings and the folder', () => {
  const link = desktopDeepLink('intellij', p)
  assertStringIncludes(link, 'jetbrains-gateway://connect#type=coder&')
  const hash = new URLSearchParams(link.split('#')[1])
  assertEquals(hash.get('agent'), 'main')
  assertEquals(hash.get('agent_name'), 'main')
  assertEquals(hash.get('ide_product_code'), 'IU')
  assertEquals(hash.get('folder'), '/home/coder/adhar-console')
  assertEquals(hash.get('url'), 'https://coder.example.com')
})

/* ───────── Coder accounts the console creates must stay usable ─────────
 * Coder 2.37 creates accounts `dormant`, and its dormancy job (every 15 min)
 * re-marks dormant every account unseen for 90 days — which an account the
 * console created and the person never used ALWAYS is (last_seen_at
 * 0001-01-01). A dormant owner's workspace agent is refused with 401, so the
 * environment never connects (2026-12-06: activated at 13:11, re-dormant at
 * 13:25). Waking = what a sign-in does: one request with the person's own key.
 */

const NOW = Date.parse('2026-12-06T14:00:00Z')
const NEVER = '0001-01-01T00:00:00Z'

Deno.test('a dormant, never-seen or long-unseen account is woken; a suspended one never', () => {
  assert(needsWake({ status: 'dormant', last_seen_at: new Date(NOW).toISOString() }, NOW))
  assert(needsWake({ status: 'active', last_seen_at: NEVER }, NOW), 'active but never seen: the dormancy job takes it within 15 minutes')
  assert(needsWake({ status: 'active' }, NOW))
  assert(needsWake({ status: 'active', last_seen_at: new Date(NOW - SEEN_REFRESH_MS).toISOString() }, NOW))
  assert(!needsWake({ status: 'active', last_seen_at: new Date(NOW - 60_000).toISOString() }, NOW))
  assert(!needsWake({ status: 'suspended', last_seen_at: NEVER }, NOW), 'suspended is an administrator decision')
  assert(SEEN_REFRESH_MS < 90 * 24 * 3600 * 1000, 'the refresh must come well before Coder\'s 90-day threshold')
})

function recorder(whoAmIStatus = 200, failMint = false) {
  const calls: string[] = []
  const io: CoderAccountIo = {
    mintKey: (who) => {
      calls.push(`mint ${who}`)
      return failMint ? Promise.reject(new Error('Coder 403: forbidden')) : Promise.resolve('keyid1-secretpart')
    },
    whoAmI: (key) => (calls.push(`me ${key}`), Promise.resolve(whoAmIStatus)),
    deleteKey: (who, id) => (calls.push(`delete ${who} ${id}`), Promise.resolve()),
    activate: (who) => (calls.push(`activate ${who}`), Promise.resolve()),
  }
  return { io, calls }
}

Deno.test('waking uses the person\'s own key once and deletes it', async () => {
  const { io, calls } = recorder()
  const msg = await wakeCoderAccount({ id: 'u1', username: 'tapas', status: 'dormant', last_seen_at: NEVER }, io, NOW)
  assertEquals(msg, undefined)
  assertEquals(calls, ['mint u1', 'me keyid1-secretpart', 'delete u1 keyid1'])
})

Deno.test('a recently seen active account costs no Coder call', async () => {
  const { io, calls } = recorder()
  await wakeCoderAccount({ id: 'u1', username: 'tapas', status: 'active', last_seen_at: new Date(NOW - 3600_000).toISOString() }, io, NOW)
  assertEquals(calls, [])
})

Deno.test('a suspended account is never woken, activated or given a key', async () => {
  const { io, calls } = recorder()
  await wakeCoderAccount({ id: 'u1', username: 'tapas', status: 'suspended', last_seen_at: NEVER }, io, NOW)
  assertEquals(calls, [])
})

Deno.test('when the key is refused the key is still deleted and a dormant account is at least activated', async () => {
  const { io, calls } = recorder(401)
  const msg = await wakeCoderAccount({ id: 'u1', username: 'tapas', status: 'dormant', last_seen_at: NEVER }, io, NOW)
  assertEquals(msg, undefined)
  assertEquals(calls, ['mint u1', 'me keyid1-secretpart', 'delete u1 keyid1', 'activate u1'])
})

Deno.test('a dormant account that cannot be woken at all is reported, not swallowed', async () => {
  const { io } = recorder(200, true)
  io.activate = () => Promise.reject(new Error('Coder 403: forbidden'))
  const msg = await wakeCoderAccount({ id: 'u1', username: 'tapas', status: 'dormant', last_seen_at: NEVER }, io, NOW)
  assertStringIncludes(msg ?? '', 'is dormant and could not be reactivated')
})

Deno.test('the console creates Coder accounts ACTIVE, never with Coder\'s default dormant status', () => {
  const body = newCoderUserBody('a@corp.test', 'a', 'A Person', ['org'])
  assertEquals(body.user_status, 'active')
  assertEquals(body.login_type, 'oidc')
  assertEquals(body.organization_ids, ['org'])
})

/* ───────── Who gets an account, and what it is called ─────────
 * Anybody may register in Keycloak and an environment is a shell in the cluster.
 * The platform's CronJob coder-access suspends whoever does not meet this rule
 * and creates accounts by it, so the two must agree on both rule and name.
 */
Deno.test('only members of an organisation and the platform\'s people get an environment', () => {
  for (const groups of [['org-acme'], ['org-acme-admin'], ['ws-team-acme.web'], ['platform-viewer'], ['application-developer'], ['security-reviewer'], ['admin']]) {
    assert(mayHaveEnvironment(groups, null), groups.join())
  }
  assert(!mayHaveEnvironment([], null))
  assert(!mayHaveEnvironment(['base-user', 'my-org-x'], null))
  assert(mayHaveEnvironment([], 'acme'), 'an invitation accepted after sign-in is not in the token\'s groups yet')
})

Deno.test('usernames are valid in Coder, and two people called user1 get different ones', async () => {
  assertEquals((await coderUsernames('a._b__c@x.io'))[0], 'a-b-c', 'Coder refuses doubled dashes')
  const [a, a2] = await coderUsernames('User1@globex.io')
  const [b, b2] = await coderUsernames('user1@anvita.io')
  assertEquals([a, b], ['user1', 'user1'])
  assertEquals(a2, 'user1-98c8a8', 'the name coder-access gives the same address')
  assert(a2 !== b2)
  assert((await coderUsernames('a'.repeat(40) + '@x.io'))[1].length <= 32)
})
