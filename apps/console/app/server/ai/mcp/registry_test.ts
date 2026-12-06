import { assert, assertEquals, assertRejects, assertStringIncludes } from 'jsr:@std/assert@^1.0.0'
import { formatToolResult, loadServerConfigs, McpRegistry, type McpServerConfig } from './registry.ts'
import { fakeMcp } from './fake_mcp_test_util.ts'
import { namespacedToolName, serverOfToolName } from './names.ts'

const server = (over: Partial<McpServerConfig> = {}): McpServerConfig => ({
  id: 'tickets',
  name: 'Tickets',
  url: 'http://mcp.test/mcp',
  auth: 'user',
  trustAnnotations: true,
  ...over,
})

function registry(fake: ReturnType<typeof fakeMcp>, clock: { t: number }, servers = [server()]) {
  return new McpRegistry({ configs: () => ({ servers, errors: [] }), fetch: fake.fetch, now: () => clock.t })
}

const u1 = { id: 'u1', bearer: 'tok-1' }
const u2 = { id: 'u2', bearer: 'tok-2' }
const lists = (fake: ReturnType<typeof fakeMcp>) => fake.recorded.filter((r) => r.body?.method === 'tools/list').length

Deno.test('config: gateway + MCP_SERVERS, validated', () => {
  const env: Record<string, string> = {
    MCP_GATEWAY_URL: 'http://adhar-ai-gateway.adhar-system.svc.cluster.local:8080/mcp',
    MCP_SERVERS: JSON.stringify([
      { id: 'tickets', name: 'Tickets', url: 'https://tickets.example.com/mcp' },
      { id: 'Bad_Id', url: 'https://x.example.com/mcp' },
      { id: 'leaky', url: 'https://user:pw@x.example.com/mcp' },
      { id: 'plain', url: 'http://x.example.com/mcp' },
      { id: 'public', url: 'http://x.example.com/mcp', auth: 'none' },
      { id: 'tickets', url: 'https://dup.example.com/mcp' },
    ]),
  }
  const { servers, errors } = loadServerConfigs((k) => env[k])
  assertEquals(servers.map((s) => s.id), ['platform', 'tickets', 'public'])
  assertEquals(servers[0].auth, 'user')
  assertEquals(errors.length, 4)
  assert(errors.some((e) => e.includes('credentials')))
  assert(errors.some((e) => e.includes('https')))
  assert(errors.some((e) => e.includes('duplicate')))
  assertEquals(loadServerConfigs((k) => (k === 'MCP_SERVERS' ? '{nope' : undefined)).errors, ['MCP_SERVERS is not valid JSON'])
})

Deno.test('names: namespaced, model-safe, reversible to the server', () => {
  assertEquals(namespacedToolName('tickets', 'create_issue'), 'mcp__tickets__create_issue')
  const dotted = namespacedToolName('tickets', 'admin.tools.list')
  assert(/^[A-Za-z0-9_-]{1,64}$/.test(dotted))
  assert(dotted !== namespacedToolName('tickets', 'admin_tools_list'))
  const long = namespacedToolName('platform', 'x'.repeat(120))
  assert(long.length <= 64)
  assertEquals(serverOfToolName(long), 'platform')
  assertEquals(serverOfToolName('k8s_list'), null)
})

Deno.test('cache: per caller by default, TTL honoured (bounded), public shared', async () => {
  const clock = { t: 1_000_000 }
  const fake = fakeMcp({ era: 'modern', tools: [{ name: 'a' }], ttlMs: 5_000 })
  const r = registry(fake, clock)
  await r.listTools(server(), u1)
  await r.listTools(server(), u1)
  assertEquals(lists(fake), 1)
  // Another person's authorization context is never served from u1's cache.
  await r.listTools(server(), u2)
  assertEquals(lists(fake), 2)
  clock.t += 5_001
  await r.listTools(server(), u1)
  assertEquals(lists(fake), 3)
  // force bypasses
  await r.listTools(server(), u1, { force: true })
  assertEquals(lists(fake), 4)

  const pub = fakeMcp({ era: 'modern', tools: [{ name: 'a' }], ttlMs: 60_000, cacheScope: 'public' })
  const rp = registry(pub, clock)
  await rp.listTools(server(), u1)
  await rp.listTools(server(), u2)
  assertEquals(lists(pub), 1)

  // A server asking for an hour is held to MCP_TOOLS_TTL_MS (60 s default).
  const greedy = fakeMcp({ era: 'modern', tools: [{ name: 'a' }], ttlMs: 3_600_000 })
  const rg = registry(greedy, clock)
  await rg.listTools(server(), u1)
  clock.t += 61_000
  await rg.listTools(server(), u1)
  assertEquals(lists(greedy), 2)
})

Deno.test('breaker: opens after consecutive transport failures, half-opens after cooldown', async () => {
  const clock = { t: 0 }
  const fake = fakeMcp({ era: 'modern', tools: [{ name: 'a' }], ttlMs: 0 })
  const r = registry(fake, clock)
  fake.failNext(3)
  for (let i = 0; i < 3; i++) await assertRejects(() => r.listTools(server(), u1))
  assertEquals(r.healthAll()[0].breaker, 'open')
  assertEquals(r.healthAll()[0].status, 'down')
  const before = fake.recorded.length
  const e = await assertRejects(() => r.listTools(server(), u1))
  assertStringIncludes((e as Error).message, 'circuit open')
  assertEquals(fake.recorded.length, before, 'no request while open')

  clock.t += 30_001
  const tools = await r.listTools(server(), u1)
  assertEquals(tools.length, 1)
  assertEquals(r.healthAll()[0].breaker, 'closed')
  assertEquals(r.healthAll()[0].status, 'ok')
  assertEquals(r.healthAll()[0].era, 'modern')
})

Deno.test('breaker: a caller being refused (401) is not a server outage', async () => {
  const clock = { t: 0 }
  const fake = fakeMcp({ era: 'modern', tools: [], bearer: 'tok-1' })
  const r = registry(fake, clock)
  for (let i = 0; i < 5; i++) await assertRejects(() => r.listTools(server(), u2, { force: true }))
  assertEquals(r.healthAll()[0].breaker, 'closed')
  assertEquals((await r.listTools(server(), u1)).length, 0)
})

Deno.test('a failing server contributes no tools; the others still list', async () => {
  const clock = { t: 0 }
  const good = fakeMcp({ era: 'modern', tools: [{ name: 'a' }] })
  const bad = (() => Promise.reject(new Error('connection refused'))) as typeof fetch
  const r = new McpRegistry({
    configs: () => ({ servers: [server(), server({ id: 'down', url: 'http://down.test/mcp' })], errors: [] }),
    fetch: ((i: RequestInfo | URL, init?: RequestInit) => String(i).includes('down.test') ? bad(i, init) : good.fetch(i, init)) as typeof fetch,
    now: () => clock.t,
  })
  const { tools, errors } = await r.listAll(u1)
  assertEquals(tools.map((t) => t.id), ['mcp__tickets__a'])
  assertStringIncludes(errors.down, 'connection refused')
})

Deno.test('results: text only, secrets redacted, size capped, errors flagged', () => {
  const r = formatToolResult({
    content: [
      { type: 'text', text: 'db password=hunter2 and Authorization: Bearer abcdefghijklmnop' },
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      { type: 'resource_link', uri: 'file:///x', name: 'x' },
    ],
    isError: false,
  }, 10_000)
  const body = JSON.parse(r.content) as { result: string }
  assert(!body.result.includes('hunter2'))
  assert(!body.result.includes('abcdefghijklmnop'))
  assertStringIncludes(body.result, '[image omitted: image/png')
  assertStringIncludes(body.result, '[resource link: file:///x (x)]')

  const big = formatToolResult({ content: [{ type: 'text', text: 'x'.repeat(500) }], isError: false }, 100)
  assert(big.truncated)
  assertStringIncludes((JSON.parse(big.content) as { result: string }).result, 'truncated 400 characters')

  const err = formatToolResult({ content: [{ type: 'text', text: 'no such issue' }], isError: true })
  assertEquals((JSON.parse(err.content) as { error: string }).error, 'no such issue')

  const structured = formatToolResult({ content: [], structuredContent: { n: 1 }, isError: false })
  assertEquals((JSON.parse(structured.content) as { result: string }).result, '{"n":1}')
})
