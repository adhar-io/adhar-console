import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { mcpServerEnabled } from './config.ts'
import { defaultGatewayUrl, loadServerConfigs } from '../ai/mcp/registry.ts'

/** MCP is ON in production by default — both the server and the gateway client. */

const env = (vars: Record<string, string>) => (k: string) => vars[k]
const PLATFORM_AI = 'http://adhar-ai-gateway.adhar-system.svc.cluster.local:8080/v1'

Deno.test('the MCP server is on in production unless switched off, and off elsewhere unless switched on', () => {
  assertEquals(mcpServerEnabled(env({ NODE_ENV: 'production' })), true)
  assertEquals(mcpServerEnabled(env({ NODE_ENV: 'production', MCP_SERVER_ENABLED: 'false' })), false)
  assertEquals(mcpServerEnabled(env({ NODE_ENV: 'production', MCP_SERVER_ENABLED: ' FALSE ' })), false)
  assertEquals(mcpServerEnabled(env({})), false)
  assertEquals(mcpServerEnabled(env({ NODE_ENV: 'development' })), false)
  assertEquals(mcpServerEnabled(env({ NODE_ENV: 'development', MCP_SERVER_ENABLED: 'true' })), true)
})

Deno.test('in production the platform gateway is found from AI_BASE_URL', () => {
  assertEquals(
    defaultGatewayUrl(env({ NODE_ENV: 'production', AI_BASE_URL: PLATFORM_AI })),
    'http://adhar-ai-gateway.adhar-system.svc.cluster.local:8080/mcp',
  )
  const { servers, errors } = loadServerConfigs(env({ NODE_ENV: 'production', AI_BASE_URL: PLATFORM_AI }))
  assertEquals(errors, [])
  assertEquals(servers.map((s) => [s.id, s.url, s.auth]), [['platform', 'http://adhar-ai-gateway.adhar-system.svc.cluster.local:8080/mcp', 'user']])
})

Deno.test('no guess: not production, a foreign model endpoint, or explicitly off', () => {
  assertEquals(defaultGatewayUrl(env({ AI_BASE_URL: PLATFORM_AI })), undefined)
  assertEquals(defaultGatewayUrl(env({ NODE_ENV: 'production', AI_BASE_URL: 'https://api.openai.com/v1' })), undefined)
  assertEquals(defaultGatewayUrl(env({ NODE_ENV: 'production', AI_BASE_URL: 'http://evil-adhar-ai-gateway.example/v1' })), undefined)
  assertEquals(defaultGatewayUrl(env({ NODE_ENV: 'production' })), undefined)
  assertEquals(loadServerConfigs(env({ NODE_ENV: 'production', AI_BASE_URL: PLATFORM_AI, MCP_GATEWAY_URL: 'off' })).servers, [])
  // An explicit URL still wins over the default.
  assertEquals(
    loadServerConfigs(env({ NODE_ENV: 'production', AI_BASE_URL: PLATFORM_AI, MCP_GATEWAY_URL: 'http://other.svc:9000/mcp' })).servers[0]?.url,
    'http://other.svc:9000/mcp',
  )
})
