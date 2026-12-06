import { assert, assertEquals, assertMatch, assertStringIncludes } from 'jsr:@std/assert@1'
import { NOOP_TRACE } from '../ai/telemetry/langfuse.ts'
import type { AiAuditEvent } from '../ai/audit.ts'
import type { GitCaller } from '../ai/git-tools.ts'
import type { K8sIdentity } from '../k8s/gateway.ts'
import type { ToolResult } from '../ai/tools.ts'
import { readMcpConfig } from './config.ts'
import { createMcpServer, type McpDeps } from './handler.ts'
import { k8sIdentityFor } from './caller.ts'
import type { VerifiedToken } from './auth.ts'
import { LATEST_VERSION } from './protocol.ts'

const ISSUER = 'https://keycloak.example.com/realms/adhar'
const PUBLIC = 'https://console.example.com'
const RESOURCE = `${PUBLIC}/api/mcp`
const NOW_S = Math.floor(Date.now() / 1000)

const base = (over: Record<string, unknown> = {}) => ({
  sub: 'u-alice',
  typ: 'Bearer',
  azp: 'claude-code',
  aud: [RESOURCE, 'kubernetes'],
  scope: 'openid adhar-mcp',
  email: 'alice@example.com',
  name: 'Alice',
  preferred_username: 'alice',
  groups: ['/platform-developer', 'org-acme'],
  exp: NOW_S + 600,
  iat: NOW_S,
  ...over,
})

const TOKENS: Record<string, Record<string, unknown>> = {
  alice: base(),
  bob: base({ sub: 'u-bob', preferred_username: 'bob', email: 'bob@example.com', name: 'Bob' }),
  // Minted for the console BFF / kubectl — same realm, wrong audience.
  console: base({ aud: ['adhar-console', 'kubernetes'] }),
  idtoken: base({ typ: 'ID' }),
  other_client: base({ azp: 'rogue-cli' }),
  noscope: base({ scope: 'openid' }),
}

const verifyToken = (t: string): Promise<VerifiedToken> => {
  const p = TOKENS[t]
  if (!p) return Promise.reject(new Error('signature verification failed'))
  return Promise.resolve({
    claims: {
      sub: p.sub as string,
      email: p.email as string,
      name: p.name as string,
      preferred_username: p.preferred_username as string,
      groups: p.groups as string[],
      exp: p.exp as number,
      iat: p.iat as number,
    },
    payload: p,
  })
}

type Call = { name: string; args: unknown; identity: K8sIdentity; source?: GitCaller }

function setup(env: Record<string, string> = {}, over: Partial<McpDeps> = {}) {
  const ENV: Record<string, string> = { MCP_SERVER_ENABLED: 'true', MCP_SESSION_SECRET: 'x'.repeat(40), ...env }
  const cfg = readMcpConfig({ get: (k) => ENV[k], issuer: ISSUER, publicUrl: PUBLIC })
  const calls: Call[] = []
  const audits: AiAuditEvent[] = []
  let result: ToolResult = { content: JSON.stringify({ count: 1, items: [{ name: 'api', namespace: 'payments' }] }) }
  const server = createMcpServer({
    config: () => cfg,
    verifyToken,
    resolveCaller: (p) =>
      Promise.resolve({
        identity: k8sIdentityFor(p),
        source: { staff: false, orgSlug: 'acme', email: p.email, username: p.username },
        tenant: 't-acme',
        org: 'acme',
      }),
    executeTool: (name, argsJson, identity, source) => {
      calls.push({ name, args: JSON.parse(argsJson), identity, source })
      return Promise.resolve(result)
    },
    gitAvailable: () => true,
    audit: (e) => {
      audits.push(e)
    },
    trace: () => NOOP_TRACE,
    ...over,
  })
  return {
    server,
    calls,
    audits,
    setResult: (r: ToolResult) => {
      result = r
    },
  }
}

const settle = () => new Promise((r) => setTimeout(r, 20))

function post(body: unknown, o: { token?: string | null; headers?: Record<string, string> } = {}): Request {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(o.token === null ? {} : { authorization: `Bearer ${o.token ?? 'alice'}` }),
    ...o.headers,
  }
  return new Request(RESOURCE, { method: 'POST', headers, body: JSON.stringify(body) })
}

/** A 2026-07-28 request: `_meta` in the body, mirrored headers. */
function modern(method: string, params: Record<string, unknown> = {}, o: { token?: string; id?: number; headers?: Record<string, string>; version?: string } = {}) {
  const version = o.version ?? LATEST_VERSION
  const headers: Record<string, string> = { 'mcp-protocol-version': version, 'mcp-method': method }
  if (method === 'tools/call' || method === 'prompts/get') headers['mcp-name'] = String(params.name)
  if (method === 'resources/read') headers['mcp-name'] = String(params.uri)
  return post({
    jsonrpc: '2.0',
    id: o.id ?? 1,
    method,
    params: {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': version,
        'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {},
        ...(params._meta as Record<string, unknown> | undefined),
      },
    },
  }, { token: o.token, headers: { ...headers, ...o.headers } })
}

async function legacySession(server: ReturnType<typeof setup>['server'], token = 'alice', version = '2025-06-18') {
  const res = await server.handleMcp(post({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: version, capabilities: {}, clientInfo: { name: 't', version: '1' } } }, { token }))
  assertEquals(res.status, 200)
  const sid = res.headers.get('mcp-session-id')
  assert(sid)
  return { sid, body: await res.json() }
}

const legacy = (sid: string, method: string, params: Record<string, unknown> = {}, token = 'alice', id = 7) =>
  post({ jsonrpc: '2.0', id, method, params }, { token, headers: { 'mcp-session-id': sid, 'mcp-protocol-version': '2025-06-18' } })

/* ───────────── enablement ───────────── */

Deno.test('disabled unless MCP_SERVER_ENABLED=true: both endpoints 404', async () => {
  const { server } = setup({ MCP_SERVER_ENABLED: '' })
  assertEquals((await server.handleMcp(modern('tools/list'))).status, 404)
  assertEquals(server.handleMetadata(new Request(`${PUBLIC}/.well-known/oauth-protected-resource/api/mcp`)).status, 404)
})

/* ───────────── authorization ───────────── */

Deno.test('401 without a token carries WWW-Authenticate resource_metadata + scope', async () => {
  const { server } = setup()
  const res = await server.handleMcp(post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { token: null }))
  assertEquals(res.status, 401)
  const h = res.headers.get('www-authenticate') ?? ''
  assertStringIncludes(h, `resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource/api/mcp"`)
  assertStringIncludes(h, 'scope="adhar-mcp"')
})

Deno.test('protected resource metadata (RFC 9728) names the resource and the Keycloak realm', async () => {
  const { server } = setup()
  for (const path of ['/.well-known/oauth-protected-resource/api/mcp', '/.well-known/oauth-protected-resource']) {
    const res = server.handleMetadata(new Request(`${PUBLIC}${path}`))
    assertEquals(res.status, 200)
    const doc = await res.json()
    assertEquals(doc.resource, RESOURCE)
    assertEquals(doc.authorization_servers, [ISSUER])
    assertEquals(doc.bearer_methods_supported, ['header'])
    assertEquals(doc.scopes_supported, ['adhar-mcp'])
  }
  assertEquals(server.handleMetadata(new Request(`${PUBLIC}/.well-known/oauth-protected-resource/elsewhere`)).status, 404)
})

Deno.test('tokens minted for other audiences (console BFF, kubectl) are rejected', async () => {
  const { server, calls } = setup()
  const res = await server.handleMcp(modern('tools/call', { name: 'k8s_discovery', arguments: {} }, { token: 'console' }))
  assertEquals(res.status, 401)
  assertStringIncludes(res.headers.get('www-authenticate') ?? '', 'error="invalid_token"')
  assertEquals(calls.length, 0)
})

Deno.test('MCP_ALLOWED_AUDIENCES admits an alias (e.g. the agentgateway resource)', async () => {
  TOKENS.gw = base({ aud: ['https://mcp.example.com/mcp'] })
  const { server } = setup({ MCP_ALLOWED_AUDIENCES: 'https://MCP.example.com/mcp/' })
  assertEquals((await server.handleMcp(modern('tools/list', {}, { token: 'gw' }))).status, 200)
  assertEquals((await setup().server.handleMcp(modern('tools/list', {}, { token: 'gw' }))).status, 401)
})

Deno.test('bad signature, ID tokens, disallowed clients and missing scopes are refused', async () => {
  const { server } = setup({ MCP_ALLOWED_CLIENTS: 'claude-code,vscode', MCP_REQUIRED_SCOPES: 'adhar-mcp' })
  assertEquals((await server.handleMcp(modern('tools/list', {}, { token: 'forged' }))).status, 401)
  assertEquals((await server.handleMcp(modern('tools/list', {}, { token: 'idtoken' }))).status, 401)
  assertEquals((await server.handleMcp(modern('tools/list', {}, { token: 'other_client' }))).status, 403)
  const scoped = await server.handleMcp(modern('tools/list', {}, { token: 'noscope' }))
  assertEquals(scoped.status, 403)
  assertStringIncludes(scoped.headers.get('www-authenticate') ?? '', 'error="insufficient_scope"')
  assertEquals((await server.handleMcp(modern('tools/list'))).status, 200)
})

Deno.test('cookies are not credentials here', async () => {
  const { server } = setup()
  const res = await server.handleMcp(post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { token: null, headers: { cookie: '__Host-adhar_session=abc' } }))
  assertEquals(res.status, 401)
})

/* ───────────── Origin (DNS rebinding) + transport ───────────── */

Deno.test('foreign Origin is refused with 403; the console origin and listed origins pass', async () => {
  const { server } = setup({ MCP_ALLOWED_ORIGINS: 'https://inspector.example.org' })
  assertEquals((await server.handleMcp(modern('tools/list', {}, { headers: { origin: 'https://evil.example' } }))).status, 403)
  assertEquals((await server.handleMcp(modern('tools/list', {}, { headers: { origin: PUBLIC } }))).status, 200)
  const listed = await server.handleMcp(modern('tools/list', {}, { headers: { origin: 'https://inspector.example.org' } }))
  assertEquals(listed.status, 200)
  assertEquals(listed.headers.get('access-control-allow-origin'), 'https://inspector.example.org')
})

Deno.test('GET is 405, oversized bodies 413, non-JSON 415, batches 400', async () => {
  const { server } = setup({ MCP_MAX_BODY_BYTES: '2048' })
  assertEquals((await server.handleMcp(new Request(RESOURCE, { headers: { authorization: 'Bearer alice' } }))).status, 405)
  const big = await server.handleMcp(post({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(5000) } }))
  assertEquals(big.status, 413)
  const txt = await server.handleMcp(new Request(RESOURCE, { method: 'POST', headers: { authorization: 'Bearer alice', 'content-type': 'text/plain' }, body: '{}' }))
  assertEquals(txt.status, 415)
  const batch = await server.handleMcp(post([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]))
  assertEquals(batch.status, 400)
  assertEquals((await batch.json()).error.code, -32600)
})

/* ───────────── modern (2026-07-28) ───────────── */

Deno.test('modern: server/discover lists versions, capabilities, serverInfo and cache hints', async () => {
  const { server } = setup()
  const res = await server.handleMcp(modern('server/discover'))
  assertEquals(res.status, 200)
  const { result } = await res.json()
  assertEquals(result.resultType, 'complete')
  assertEquals(result.supportedVersions[0], '2026-07-28')
  assert(result.supportedVersions.includes('2025-11-25'))
  assert(result.capabilities.tools)
  assertEquals(result._meta['io.modelcontextprotocol/serverInfo'].name, 'adhar-console')
  assertEquals(typeof result.ttlMs, 'number')
  assertEquals(result.cacheScope, 'private')
})

Deno.test('modern: unsupported version → 400 UnsupportedProtocolVersion (-32022)', async () => {
  const { server } = setup()
  const res = await server.handleMcp(modern('tools/list', {}, { version: '1900-01-01' }))
  assertEquals(res.status, 400)
  const { error } = await res.json()
  assertEquals(error.code, -32022)
  assertEquals(error.data.requested, '1900-01-01')
  assert(error.data.supported.includes('2026-07-28'))
})

Deno.test('modern: header/body disagreement → 400 HeaderMismatch (-32020)', async () => {
  const { server } = setup()
  const wrongMethod = await server.handleMcp(modern('tools/list', {}, { headers: { 'mcp-method': 'tools/call' } }))
  assertEquals(wrongMethod.status, 400)
  assertEquals((await wrongMethod.json()).error.code, -32020)
  const wrongName = await server.handleMcp(modern('tools/call', { name: 'k8s_discovery', arguments: {} }, { headers: { 'mcp-name': 'k8s_logs' } }))
  assertEquals((await wrongName.json()).error.code, -32020)
  // Base64 sentinel encoding of Mcp-Name is decoded before comparing.
  const encoded = await server.handleMcp(modern('tools/call', { name: 'k8s_discovery', arguments: {} }, { headers: { 'mcp-name': `=?base64?${btoa('k8s_discovery')}?=` } }))
  assertEquals(encoded.status, 200)
  const noVersionHeader = await server.handleMcp(modern('tools/list', {}, { headers: { 'mcp-protocol-version': '2025-11-25' } }))
  assertEquals((await noVersionHeader.json()).error.code, -32020)
})

Deno.test('modern: missing clientCapabilities → 400 -32602; unknown method (incl. ping) → 404 -32601', async () => {
  const { server } = setup()
  const req = post({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
    params: { _meta: { 'io.modelcontextprotocol/protocolVersion': LATEST_VERSION } },
  }, { headers: { 'mcp-protocol-version': LATEST_VERSION, 'mcp-method': 'tools/list' } })
  const res = await server.handleMcp(req)
  assertEquals(res.status, 400)
  assertEquals((await res.json()).error.code, -32602)
  const ping = await server.handleMcp(modern('ping'))
  assertEquals(ping.status, 404)
  assertEquals((await ping.json()).error.code, -32601)
})

Deno.test('modern: stateless — Mcp-Session-Id is ignored, never minted', async () => {
  const { server } = setup()
  const res = await server.handleMcp(modern('tools/list', {}, { headers: { 'mcp-session-id': 'whatever' } }))
  assertEquals(res.status, 200)
  assertEquals(res.headers.get('mcp-session-id'), null)
})

/* ───────────── legacy (≤ 2025-11-25) ───────────── */

Deno.test('legacy: initialize negotiates the version and mints a session id', async () => {
  const { server } = setup()
  const a = await legacySession(server, 'alice', '2025-06-18')
  assertEquals(a.body.result.protocolVersion, '2025-06-18')
  assertEquals(a.body.result.serverInfo.name, 'adhar-console')
  assert(a.body.result.capabilities.tools)
  assertEquals(a.body.result.resultType, undefined)
  const b = await legacySession(server, 'alice', '1999-01-01')
  assertEquals(b.body.result.protocolVersion, '2025-11-25')
})

Deno.test('legacy: session lifecycle — initialized 202, ping, list, missing 400, foreign 404, DELETE', async () => {
  const { server } = setup()
  const { sid } = await legacySession(server)
  const initd = await server.handleMcp(post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { headers: { 'mcp-session-id': sid } }))
  assertEquals(initd.status, 202)
  assertEquals((await (await server.handleMcp(legacy(sid, 'ping'))).json()).result, {})
  const list = await server.handleMcp(legacy(sid, 'tools/list'))
  assertEquals(list.status, 200)
  assert((await list.json()).result.tools.length > 5)
  // No session → 400; someone else's session (different subject) → 404.
  assertEquals((await server.handleMcp(post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))).status, 400)
  assertEquals((await server.handleMcp(legacy(sid, 'tools/list', {}, 'bob'))).status, 404)
  // A tampered id → 404.
  assertEquals((await server.handleMcp(legacy(sid.slice(0, -2) + 'AA', 'tools/list'))).status, 404)
  const del = await server.handleMcp(new Request(RESOURCE, { method: 'DELETE', headers: { authorization: 'Bearer alice', 'mcp-session-id': sid } }))
  assertEquals(del.status, 204)
  assertEquals((await server.handleMcp(legacy(sid, 'tools/list'))).status, 404)
})

Deno.test('legacy: session ids work across server instances (replicas) sharing the secret', async () => {
  const one = setup().server
  const two = setup().server
  const { sid } = await legacySession(one)
  assertEquals((await two.handleMcp(legacy(sid, 'tools/list'))).status, 200)
})

/* ───────────── tools ───────────── */

Deno.test('tools/list: annotations mark every tool read-only, non-destructive; schemas present', async () => {
  const { server } = setup()
  const { result } = await (await server.handleMcp(modern('tools/list'))).json()
  const tools = result.tools as Array<Record<string, any>>
  assert(tools.length >= 20)
  for (const t of tools) {
    assertEquals(t.annotations.readOnlyHint, true, t.name)
    assertEquals(t.annotations.destructiveHint, false, t.name)
    assertEquals(t.annotations.idempotentHint, true, t.name)
    assertEquals(t.annotations.openWorldHint, false, t.name)
    assertEquals(t.inputSchema.type, 'object', t.name)
    assert(t.title, t.name)
  }
  const names = tools.map((t) => t.name)
  for (const n of ['k8s_list', 'k8s_logs', 'argocd_app_status', 'graph_overview', 'git_pr_diff', 'propose_change']) assert(names.includes(n), n)
  for (const n of ['update_plan', 'render_ui', 'record_finding', 'suggest_followups']) assert(!names.includes(n), n)
  const propose = tools.find((t) => t.name === 'propose_change')!
  assertStringIncludes(propose.description, 'NEVER applies')
  assert(tools.find((t) => t.name === 'k8s_list')!.outputSchema)
  assertEquals(tools.find((t) => t.name === 'k8s_discovery')!.inputSchema.additionalProperties, false)
})

Deno.test('tools/list: paginates with an opaque cursor; a bad cursor is -32602', async () => {
  const { server } = setup({ MCP_PAGE_SIZE: '5' })
  const seen: string[] = []
  let cursor: string | undefined
  for (let i = 0; i < 20; i++) {
    const { result } = await (await server.handleMcp(modern('tools/list', cursor ? { cursor } : {}))).json()
    seen.push(...result.tools.map((t: { name: string }) => t.name))
    cursor = result.nextCursor
    if (!cursor) break
  }
  assertEquals(new Set(seen).size, seen.length)
  assert(seen.length >= 20)
  const bad = await (await server.handleMcp(modern('tools/list', { cursor: 'nope' }))).json()
  assertEquals(bad.error.code, -32602)
})

Deno.test('tools/call runs AS THE CALLER (token, username, groups, org) and returns structured content', async () => {
  const { server, calls, audits } = setup()
  const res = await server.handleMcp(modern('tools/call', { name: 'k8s_list', arguments: { version: 'v1', resource: 'pods', namespace: 'payments' } }))
  assertEquals(res.status, 200)
  const { result } = await res.json()
  assertEquals(result.isError, false)
  assertEquals(result.structuredContent.count, 1)
  assertEquals(JSON.parse(result.content[0].text).count, 1)
  assertEquals(calls.length, 1)
  const c = calls[0]
  assertEquals(c.name, 'k8s_list')
  assertEquals(c.identity.token, 'alice')
  assertEquals(c.identity.user.id, 'u-alice')
  assertEquals(c.identity.user.username, 'alice')
  assertEquals(c.identity.user.groups, ['platform-developer', 'org-acme'])
  assertEquals(c.source?.orgSlug, 'acme')
  await settle()
  assertEquals(audits.length, 1)
  const a = audits[0] as AiAuditEvent & { source: string; mcp: Record<string, unknown> }
  assertEquals(a.source, 'mcp')
  assertEquals(a.actor.id, 'u-alice')
  assertEquals(a.org.slug, 'acme')
  assertEquals(a.mcp.client, 'claude-code')
  assertEquals(a.mcp.tool, 'k8s_list')
  assertEquals(a.mcp.outcome, 'ok')
  assertMatch(String(a.mcp.argsSha256), /^[0-9a-f]{64}$/)
  assertEquals(typeof a.mcp.latencyMs, 'number')
  // The arguments themselves are not stored — only their hash.
  assertEquals(JSON.stringify(a).includes('payments'), false)
})

Deno.test('tools/call: secrets in results are redacted', async () => {
  const { server, setResult } = setup()
  setResult({ content: '2026-12-01T00:00:00Z connecting with password=hunter2 Authorization: Bearer abcdefghijklmnop' })
  const { result } = await (await server.handleMcp(modern('tools/call', { name: 'k8s_logs', arguments: { namespace: 'a', pod: 'b' } }))).json()
  assert(!result.content[0].text.includes('hunter2'))
  assert(!result.content[0].text.includes('abcdefghijklmnop'))
  setResult({ content: JSON.stringify({ kind: 'ConfigMap', data: { DB_PASSWORD: 's3cret', host: 'db' } }) })
  const r2 = (await (await server.handleMcp(modern('tools/call', { name: 'k8s_get', arguments: { version: 'v1', resource: 'configmaps', name: 'x' } }))).json()).result
  assertEquals(r2.structuredContent.data.DB_PASSWORD, '[REDACTED]')
  assertEquals(r2.structuredContent.data.host, 'db')
})

Deno.test('tools/call: tool errors and apiserver Status failures are isError results', async () => {
  const { server, setResult } = setup()
  setResult({ content: JSON.stringify({ error: 'get pod x failed (HTTP 403)' }) })
  const a = (await (await server.handleMcp(modern('tools/call', { name: 'k8s_pod_diagnostics', arguments: { namespace: 'a', pod: 'x' } }))).json()).result
  assertEquals(a.isError, true)
  assertStringIncludes(a.content[0].text, '403')
  setResult({ content: JSON.stringify({ kind: 'Status', status: 'Failure', code: 403, reason: 'Forbidden', message: 'pods "x" is forbidden' }) })
  const b = (await (await server.handleMcp(modern('tools/call', { name: 'k8s_get', arguments: { version: 'v1', resource: 'pods', name: 'x' } }))).json()).result
  assertEquals(b.isError, true)
  assertStringIncludes(b.content[0].text, 'Forbidden')
})

Deno.test('tools/call: invalid arguments never reach the executor (path traversal, types, required)', async () => {
  const { server, calls } = setup()
  for (const args of [
    { version: 'v1', resource: 'pods', name: '../../../apis' },
    { version: 'v1', resource: 'pods' },
    { version: 1, resource: 'pods', name: 'x' },
  ]) {
    const { result } = await (await server.handleMcp(modern('tools/call', { name: 'k8s_get', arguments: args }))).json()
    assertEquals(result.isError, true)
    assertStringIncludes(result.content[0].text, 'Invalid arguments')
  }
  assertEquals(calls.length, 0)
})

Deno.test('tools/call: unknown tool is a protocol error (-32602)', async () => {
  const { server } = setup()
  const { error } = await (await server.handleMcp(modern('tools/call', { name: 'k8s_delete', arguments: {} }))).json()
  assertEquals(error.code, -32602)
})

Deno.test('propose_change only returns a proposal (never applied), secrets redacted', async () => {
  const { server, setResult } = setup()
  setResult({
    content: JSON.stringify({ status: 'proposed_for_human_review', summary: 'bump replicas' }),
    proposal: { summary: 'bump replicas', manifest: { kind: 'Secret', data: { token: 'abc' } } },
  })
  const { result } = await (await server.handleMcp(modern('tools/call', { name: 'propose_change', arguments: { summary: 'bump replicas', manifest: { kind: 'Secret' } } }))).json()
  assertEquals(result.structuredContent.applied, false)
  assertEquals(result.structuredContent.status, 'proposed_for_human_review')
  assertEquals(result.structuredContent.manifest.data, '[REDACTED]')
})

Deno.test('MCP_TOOLS_ALLOW / MCP_TOOLS_DENY shape the list and refuse the call', async () => {
  const { server, calls, audits } = setup({ MCP_TOOLS_ALLOW: 'k8s_*,graph_overview', MCP_TOOLS_DENY: 'k8s_logs' })
  const names = (await (await server.handleMcp(modern('tools/list'))).json()).result.tools.map((t: { name: string }) => t.name)
  assert(names.includes('k8s_list'))
  assert(names.includes('graph_overview'))
  assert(!names.includes('k8s_logs'))
  assert(!names.includes('git_pr'))
  assert(!names.includes('graph_search'))
  const { error } = await (await server.handleMcp(modern('tools/call', { name: 'k8s_logs', arguments: { namespace: 'a', pod: 'b' } }))).json()
  assertEquals(error.code, -32602)
  assertEquals(calls.length, 0)
  await settle()
  assertEquals((audits[0] as unknown as { mcp: { outcome: string } }).mcp.outcome, 'denied')
})

Deno.test('git tools are hidden when Gitea is not configured', async () => {
  const { server } = setup({}, { gitAvailable: () => false })
  const names = (await (await server.handleMcp(modern('tools/list'))).json()).result.tools.map((t: { name: string }) => t.name)
  assert(!names.some((n: string) => n.startsWith('git_')))
})

Deno.test('rate limits: per user, per client → 429 with Retry-After', async () => {
  const { server } = setup({ MCP_RATE_LIMIT_USER_PER_MIN: '2', MCP_RATE_LIMIT_CLIENT_PER_MIN: '3' })
  const call = (token: string) => server.handleMcp(modern('tools/call', { name: 'k8s_discovery', arguments: {} }, { token }))
  assertEquals((await call('alice')).status, 200)
  assertEquals((await call('alice')).status, 200)
  const limited = await call('alice')
  assertEquals(limited.status, 429)
  assert(limited.headers.get('retry-after'))
  assertEquals((await limited.json()).error.code, -31429)
  // bob has his own user budget but shares the client's (3/min). alice's refused call never reached the
  // client bucket, so bob gets the third client call, then the client limit bites.
  assertEquals((await call('bob')).status, 200)
  assertEquals((await call('bob')).status, 429)
})

Deno.test('concurrency: per-user in-flight ceiling', async () => {
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  const { server } = setup({ MCP_MAX_CONCURRENT_PER_USER: '1' }, {
    executeTool: async () => {
      await gate
      return { content: '{"kinds":[]}' }
    },
  })
  const first = server.handleMcp(modern('tools/call', { name: 'k8s_discovery', arguments: {} }))
  await settle()
  const second = await server.handleMcp(modern('tools/call', { name: 'k8s_discovery', arguments: {} }))
  assertEquals(second.status, 429)
  // Another user is unaffected.
  const bobP = server.handleMcp(modern('tools/call', { name: 'k8s_discovery', arguments: {} }, { token: 'bob' }))
  release()
  assertEquals((await first).status, 200)
  assertEquals((await bobP).status, 200)
})

Deno.test('tool deadline: a hung tool returns an isError result', async () => {
  const { server, audits } = setup({ MCP_TOOL_TIMEOUT_MS: '1000' }, {
    executeTool: () => new Promise((r) => setTimeout(() => r({ content: '{}' }), 1500)),
  })
  const { result } = await (await server.handleMcp(modern('tools/call', { name: 'k8s_discovery', arguments: {} }))).json()
  assertEquals(result.isError, true)
  assertStringIncludes(result.content[0].text, 'did not finish')
  await new Promise((r) => setTimeout(r, 600))
  assertEquals((audits[0] as unknown as { mcp: { outcome: string } }).mcp.outcome, 'timeout')
})

Deno.test('tools/call streams over SSE when the client asks for progress', async () => {
  const { server } = setup()
  const res = await server.handleMcp(modern('tools/call', { name: 'k8s_discovery', arguments: {}, _meta: { progressToken: 'p1' } }))
  assertEquals(res.headers.get('content-type'), 'text/event-stream')
  const text = await res.text()
  const events = text.split('\n\n').filter((b) => b.startsWith('event: message')).map((b) => JSON.parse(b.split('data: ')[1]))
  assertEquals(events[0].method, 'notifications/progress')
  assertEquals(events[0].params.progressToken, 'p1')
  const last = events[events.length - 1]
  assertEquals(last.id, 1)
  assertEquals(last.result.resultType, 'complete')
})

Deno.test('subscriptions/listen: acknowledged first, graceful completion result at the end', async () => {
  const { server } = setup({}, { listenMaxMs: 60, keepaliveMs: 20 })
  const res = await server.handleMcp(modern('subscriptions/listen', { notifications: { toolsListChanged: true } }, { id: 9 }))
  const text = await res.text()
  const events = text.split('\n\n').filter((b) => b.startsWith('event: message')).map((b) => JSON.parse(b.split('data: ')[1]))
  assertEquals(events[0].method, 'notifications/subscriptions/acknowledged')
  assertEquals(events[0].params._meta['io.modelcontextprotocol/subscriptionId'], 9)
  assertEquals(events[0].params.notifications, {})
  assertEquals(events[events.length - 1].id, 9)
  assertEquals(events[events.length - 1].result.resultType, 'complete')
})

/* ───────────── prompts + resources ───────────── */

Deno.test('prompts carry the console agents\' briefs; resources describe the catalog and policy', async () => {
  const { server } = setup()
  const prompts = (await (await server.handleMcp(modern('prompts/list'))).json()).result.prompts
  assert(prompts.some((p: { name: string }) => p.name === 'agent-sre'))
  assert(!prompts.some((p: { name: string }) => p.name === 'agent-adhar-ai'))
  const got = (await (await server.handleMcp(modern('prompts/get', { name: 'agent-sre', arguments: { task: 'why is checkout down?' } }))).json()).result
  assertEquals(got.messages[0].role, 'user')
  assertStringIncludes(got.messages[0].content.text, 'why is checkout down?')
  assertStringIncludes(got.messages[0].content.text, 'Running over the Adhar MCP server')
  const resources = (await (await server.handleMcp(modern('resources/list'))).json()).result.resources
  assertEquals(resources.map((r: { uri: string }) => r.uri), ['adhar://agents', 'adhar://mcp/policy'])
  const policy = (await (await server.handleMcp(modern('resources/read', { uri: 'adhar://mcp/policy' }))).json()).result
  assertStringIncludes(JSON.parse(policy.contents[0].text).writes, 'read-only')
  const missing = (await (await server.handleMcp(modern('resources/read', { uri: 'adhar://nope' }))).json())
  assertEquals(missing.error.code, -32602)
})
