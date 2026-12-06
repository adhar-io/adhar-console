import { assert, assertEquals, assertRejects } from 'jsr:@std/assert@^1.0.0'
import { encodeHeaderValue, headerParamsOf, McpClient, McpError, MCP_PROTOCOL_VERSION, paramHeaders } from './client.ts'
import { fakeMcp } from './fake_mcp_test_util.ts'

const URL_ = 'http://mcp.test/mcp'
const ctx = (over: Record<string, unknown> = {}) => ({ sessionKey: 'u1', bearer: 'tok-u1', ...over })

Deno.test('modern server: stateless requests carry version, method, name and _meta', async () => {
  const fake = fakeMcp({
    era: 'modern',
    tools: [{ name: 'get_weather', annotations: { readOnlyHint: true }, run: (a) => ({ content: [{ type: 'text', text: `sunny in ${a.city}` }] }) }],
  })
  const c = new McpClient({ url: URL_, fetch: fake.fetch })
  const list = await c.listTools(ctx())
  assertEquals(c.era, 'modern')
  assertEquals(c.protocolVersion, MCP_PROTOCOL_VERSION)
  assertEquals(list.tools.map((t) => t.name), ['get_weather'])
  assertEquals(list.tools[0].annotations?.readOnlyHint, true)
  assertEquals(c.serverInfo?.name, 'fake-modern')

  const out = await c.callTool(list.tools[0], { city: 'Pune' }, ctx())
  assertEquals(out.content[0].text, 'sunny in Pune')
  const last = fake.recorded.at(-1)!
  assertEquals(last.headers['mcp-protocol-version'], '2026-07-28')
  assertEquals(last.headers['mcp-method'], 'tools/call')
  assertEquals(last.headers['mcp-name'], 'get_weather')
  assertEquals(last.headers.authorization, 'Bearer tok-u1')
  assertEquals(last.headers['mcp-session-id'], undefined)
  const meta = (last.body!.params as Record<string, Record<string, unknown>>)._meta
  assertEquals(meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28')
  assert(meta['io.modelcontextprotocol/clientCapabilities'])
  // No handshake, ever.
  assertEquals(fake.recorded.some((r) => r.body?.method === 'initialize'), false)
})

Deno.test('legacy server: falls back to initialize, keeps a session per caller, re-inits on 404', async () => {
  const fake = fakeMcp({ era: 'legacy', tools: [{ name: 'list_apps' }] })
  const c = new McpClient({ url: URL_, fetch: fake.fetch })
  const list = await c.listTools(ctx())
  assertEquals(c.era, 'legacy')
  assertEquals(c.protocolVersion, '2025-11-25')
  assertEquals(list.tools.length, 1)
  const methods = fake.recorded.map((r) => r.body?.method)
  assertEquals(methods, ['tools/list', 'initialize', 'notifications/initialized', 'tools/list'])
  const sid = fake.recorded.at(-1)!.headers['mcp-session-id']
  assert(sid)
  assertEquals(fake.recorded.at(-1)!.headers['mcp-protocol-version'], '2025-11-25')

  // Era is cached: the next call goes straight to the session.
  fake.recorded.length = 0
  await c.callTool(list.tools[0], {}, ctx())
  assertEquals(fake.recorded.map((r) => r.body?.method), ['tools/call'])

  // Another caller never borrows that session.
  fake.recorded.length = 0
  await c.listTools(ctx({ sessionKey: 'u2', bearer: 'tok-u2' }))
  assertEquals(fake.recorded[0].body?.method, 'initialize')
  assert(fake.recorded.at(-1)!.headers['mcp-session-id'] !== sid)

  // Server restarted: 404 on the old session → one re-initialize, then success.
  fake.dropSessions()
  fake.recorded.length = 0
  const again = await c.callTool(list.tools[0], {}, ctx())
  assertEquals(again.isError, false)
  assertEquals(fake.recorded.map((r) => r.body?.method), ['tools/call', 'initialize', 'notifications/initialized', 'tools/call'])
})

Deno.test('SSE responses are read until the matching response; notifications are skipped', async () => {
  const fake = fakeMcp({ era: 'modern', sse: true, tools: [{ name: 't' }] })
  const c = new McpClient({ url: URL_, fetch: fake.fetch })
  const list = await c.listTools(ctx())
  assertEquals(list.tools.map((t) => t.name), ['t'])
  const out = await c.callTool(list.tools[0], {}, ctx())
  assertEquals(out.content[0].text, 't ok')
})

Deno.test('legacy SSE server works too', async () => {
  const fake = fakeMcp({ era: 'legacy', sse: true, tools: [{ name: 't' }] })
  const c = new McpClient({ url: URL_, fetch: fake.fetch })
  assertEquals((await c.listTools(ctx())).tools.length, 1)
})

Deno.test('tools/list pagination follows nextCursor', async () => {
  const fake = fakeMcp({ era: 'modern', pageSize: 2, tools: ['a', 'b', 'c', 'd', 'e'].map((name) => ({ name })) })
  const c = new McpClient({ url: URL_, fetch: fake.fetch })
  assertEquals((await c.listTools(ctx())).tools.map((t) => t.name), ['a', 'b', 'c', 'd', 'e'])
})

Deno.test('a recognised modern error is not mistaken for a legacy server', async () => {
  const fetch = (() => Promise.resolve(Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32020, message: 'Header mismatch' } }, { status: 400 }))) as typeof globalThis.fetch
  const c = new McpClient({ url: URL_, fetch })
  const e = await assertRejects(() => c.listTools(ctx()), McpError)
  assertEquals(e.code, -32020)
  assertEquals(c.era, null)
})

Deno.test('401/403 surface as auth errors; 5xx as transport', async () => {
  const fake = fakeMcp({ era: 'modern', bearer: 'right', tools: [] })
  const c = new McpClient({ url: URL_, fetch: fake.fetch })
  assertEquals((await assertRejects(() => c.listTools(ctx({ bearer: 'wrong' })), McpError)).kind, 'auth')
  const down = new McpClient({ url: URL_, fetch: (() => Promise.resolve(new Response('x', { status: 503 }))) as typeof fetch })
  assertEquals((await assertRejects(() => down.listTools(ctx()), McpError)).kind, 'transport')
})

Deno.test('timeouts and oversized responses fail cleanly', async () => {
  const slow = ((_: unknown, init?: RequestInit) =>
    new Promise<Response>((_res, rej) => init?.signal?.addEventListener('abort', () => rej(init.signal!.reason)))) as typeof fetch
  const c = new McpClient({ url: URL_, fetch: slow, timeoutMs: 30 })
  assertEquals((await assertRejects(() => c.listTools(ctx()), McpError)).kind, 'timeout')

  const big = (() => Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [], pad: 'x'.repeat(5000) } }), { headers: { 'content-type': 'application/json' } }))) as typeof fetch
  const capped = new McpClient({ url: URL_, fetch: big, maxBytes: 1000 })
  assertEquals((await assertRejects(() => capped.listTools(ctx()), McpError)).kind, 'too_large')
})

Deno.test('input_required results are refused (no elicitation surface in an agent run)', async () => {
  const fetch = (() => Promise.resolve(Response.json({ jsonrpc: '2.0', id: 1, result: { resultType: 'input_required', inputRequests: {} } }))) as typeof globalThis.fetch
  const c = new McpClient({ url: URL_, fetch })
  const e = await assertRejects(() => c.callTool({ name: 'x', headerParams: [] }, {}, ctx()), McpError)
  assertEquals(e.kind, 'input_required')
})

Deno.test('x-mcp-header: valid annotations are mirrored, invalid tools are dropped', async () => {
  const ok = headerParamsOf({ type: 'object', properties: { region: { type: 'string', 'x-mcp-header': 'Region' }, opts: { type: 'object', properties: { n: { type: 'integer', 'x-mcp-header': 'N' } } } } })
  assert(ok.ok)
  assertEquals(paramHeaders({ headerParams: ok.ok ? ok.params : [] }, { region: 'us-west1', opts: { n: 3 } }), { 'mcp-param-region': 'us-west1', 'mcp-param-n': '3' })
  assertEquals(headerParamsOf({ type: 'object', properties: { a: { type: 'array', items: { type: 'string', 'x-mcp-header': 'A' } } } }).ok, false)
  assertEquals(headerParamsOf({ type: 'object', properties: { a: { type: 'number', 'x-mcp-header': 'A' } } }).ok, false)
  assertEquals(headerParamsOf({ type: 'object', properties: { a: { type: 'string', 'x-mcp-header': 'X' }, b: { type: 'string', 'x-mcp-header': 'x' } } }).ok, false)

  const fake = fakeMcp({
    era: 'modern',
    tools: [
      { name: 'good', inputSchema: { type: 'object', properties: { region: { type: 'string', 'x-mcp-header': 'Region' } } } },
      { name: 'bad', inputSchema: { type: 'object', properties: { r: { type: 'string', 'x-mcp-header': 'bad header' } } } },
    ],
  })
  const c = new McpClient({ url: URL_, fetch: fake.fetch })
  const list = await c.listTools(ctx())
  assertEquals(list.tools.map((t) => t.name), ['good'])
  assertEquals(list.rejected.map((r) => r.name), ['bad'])
  await c.callTool(list.tools[0], { region: 'Zürich' }, ctx())
  assertEquals(fake.recorded.at(-1)!.headers['mcp-param-region'], encodeHeaderValue('Zürich'))
})

Deno.test('header values outside visible ASCII use the base64 sentinel', () => {
  assertEquals(encodeHeaderValue('us-west1'), 'us-west1')
  assertEquals(encodeHeaderValue('Hello, 世界'), '=?base64?SGVsbG8sIOS4lueVjA==?=')
  assertEquals(encodeHeaderValue(' padded '), '=?base64?IHBhZGRlZCA=?=')
  assertEquals(encodeHeaderValue('=?base64?literal?='), '=?base64?PT9iYXNlNjQ/bGl0ZXJhbD89?=')
})
