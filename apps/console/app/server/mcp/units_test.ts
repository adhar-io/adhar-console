import { assert, assertEquals } from 'jsr:@std/assert@1'
import { normaliseResource, readMcpConfig, toolPermitted } from './config.ts'
import { ALL_MCP_TOOLS, validateArgs } from './catalog.ts'
import { SessionManager } from './session.ts'
import { classify, decodeHeaderValue } from './protocol.ts'
import { bearerFrom, resourceMetadataUrl, wwwAuthenticate } from './auth.ts'

Deno.test('config: secure defaults', () => {
  const cfg = readMcpConfig({ get: () => undefined, issuer: 'https://kc/realms/adhar', publicUrl: 'https://console.example.com/' })
  assertEquals(cfg.enabled, false)
  assertEquals(cfg.resource, 'https://console.example.com/api/mcp')
  assertEquals(cfg.audiences, ['https://console.example.com/api/mcp'])
  assertEquals(cfg.allowedClients, null)
  assertEquals(cfg.requiredScopes, [])
  assertEquals(cfg.rate.userPerMin, 60)
  assert(cfg.allowedOrigins.has('https://console.example.com'))
  // No public URL and no explicit resource → no resource (auth then answers 503, never "accept anything").
  assertEquals(readMcpConfig({ get: () => undefined }).audiences, [])
})

Deno.test('normaliseResource: case, trailing slash, fragment; non-URLs untouched', () => {
  assertEquals(normaliseResource('HTTPS://Console.Example.com/api/mcp/'), 'https://console.example.com/api/mcp')
  assertEquals(normaliseResource('https://console.example.com:443/api/mcp#x'), 'https://console.example.com/api/mcp')
  assertEquals(normaliseResource('kubernetes'), 'kubernetes')
})

Deno.test('toolPermitted: deny wins, prefix patterns, no allow-list = all', () => {
  assert(toolPermitted({ toolsAllow: null, toolsDeny: [] }, 'k8s_logs'))
  assert(!toolPermitted({ toolsAllow: null, toolsDeny: ['k8s_logs'] }, 'k8s_logs'))
  assert(toolPermitted({ toolsAllow: ['k8s_*'], toolsDeny: [] }, 'k8s_get'))
  assert(!toolPermitted({ toolsAllow: ['k8s_*'], toolsDeny: [] }, 'git_pr'))
  assert(!toolPermitted({ toolsAllow: ['k8s_*'], toolsDeny: ['k8s_l*'] }, 'k8s_logs'))
})

Deno.test('validateArgs: patterns, enums, types, no-arg tools', () => {
  const get = ALL_MCP_TOOLS.find((t) => t.name === 'k8s_get')!
  assertEquals(validateArgs(get, { version: 'v1', resource: 'pods', name: 'api-7d9f', namespace: 'payments' }), null)
  assertEquals(validateArgs(get, { group: '', version: 'v1', resource: 'pods', name: 'x' }), null)
  assert(validateArgs(get, { version: 'v1', resource: 'pods', name: 'a/b' }))
  assert(validateArgs(get, { version: 'v1; drop', resource: 'pods', name: 'a' }))
  const wl = ALL_MCP_TOOLS.find((t) => t.name === 'k8s_workload_health')!
  assert(validateArgs(wl, { kind: 'cronjob', namespace: 'a', name: 'b' }))
  const disc = ALL_MCP_TOOLS.find((t) => t.name === 'k8s_discovery')!
  assertEquals(validateArgs(disc, {}), null)
  assert(validateArgs(disc, { sneaky: 1 }))
  assert(validateArgs(get, 'not-an-object'))
})

Deno.test('session ids: bound, signed, expiring, revocable', async () => {
  let now = 1_000_000
  const a = new SessionManager('secret-a', () => now)
  const id = await a.issue({ sub: 's', client: 'c', version: '2025-06-18' }, 60)
  assertEquals((await a.verify(id))?.sub, 's')
  assertEquals(await new SessionManager('secret-b', () => now).verify(id), null)
  assertEquals(await a.verify(`${id}x`), null)
  a.revoke(id, now + 60_000)
  assertEquals(await a.verify(id), null)
  const id2 = await a.issue({ sub: 's', client: 'c', version: '2025-06-18' }, 60)
  now += 61_000
  assertEquals(await a.verify(id2), null)
})

Deno.test('protocol: classify + header value decoding', () => {
  assertEquals(classify({ jsonrpc: '2.0', id: 1, method: 'x' }).kind, 'request')
  assertEquals(classify({ jsonrpc: '2.0', method: 'x' }).kind, 'notification')
  assertEquals(classify({ jsonrpc: '2.0', id: null, method: 'x' }).kind, 'invalid')
  assertEquals(classify({ jsonrpc: '2.0', id: 1, result: {} }).kind, 'response')
  assertEquals(classify([]).kind, 'invalid')
  assertEquals(decodeHeaderValue('k8s_get'), 'k8s_get')
  assertEquals(decodeHeaderValue('=?base64?SGVsbG8sIOS4lueVjA==?='), 'Hello, 世界')
  assertEquals(decodeHeaderValue('bad\u0001'), null)
})

Deno.test('auth helpers: bearer parsing, metadata URL, challenge', () => {
  const r = (h?: string) => new Request('https://x/api/mcp', { headers: h ? { authorization: h } : {} })
  assertEquals(bearerFrom(r('Bearer abc.def.ghi')), 'abc.def.ghi')
  assertEquals(bearerFrom(r('bearer abc')), 'abc')
  assertEquals(bearerFrom(r('Basic abc')), null)
  assertEquals(bearerFrom(r()), null)
  assertEquals(resourceMetadataUrl('https://c.example.com/api/mcp'), 'https://c.example.com/.well-known/oauth-protected-resource/api/mcp')
  const cfg = readMcpConfig({ get: () => undefined, issuer: 'https://kc/realms/adhar', publicUrl: 'https://c.example.com' })
  assertEquals(
    wwwAuthenticate(cfg, { error: 'invalid_token' }),
    'Bearer resource_metadata="https://c.example.com/.well-known/oauth-protected-resource/api/mcp", scope="adhar-mcp", error="invalid_token"',
  )
})
