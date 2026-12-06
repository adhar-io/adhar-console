import { env } from '@adhar/utils'

/**
 * MCP server configuration — environment only, read per request (cheap) so a
 * test can swap it and an operator change needs no code path of its own.
 *
 *   MCP_SERVER_ENABLED                  The whole surface (/api/mcp and the
 *                                       protected-resource metadata). ON in
 *                                       production (NODE_ENV=production, which
 *                                       the release image sets) unless this is
 *                                       "false"; elsewhere 404 unless "true".
 *                                       Safe to default on: without the
 *                                       Keycloak audience set up every call is
 *                                       a 401, and every tool is read-only.
 *   MCP_RESOURCE_URL                    Canonical resource URI (RFC 8707 /
 *                                       RFC 9728 `resource`). Default
 *                                       `<AUTH_PUBLIC_URL>/api/mcp`.
 *   MCP_ALLOWED_AUDIENCES               Extra `aud` values accepted besides the
 *                                       resource URI (comma/space separated),
 *                                       e.g. the agentgateway resource
 *                                       `https://mcp.<host>/mcp` when federated.
 *   MCP_ALLOWED_CLIENTS                 Optional allow-list of OAuth client ids
 *                                       (`azp`). Unset = any client whose token
 *                                       carries the audience.
 *   MCP_SCOPES                          Scopes advertised in the metadata and
 *                                       the 401 challenge (default `adhar-mcp`).
 *   MCP_REQUIRED_SCOPES                 Scopes every token must carry (default
 *                                       none: the audience is the binding).
 *   MCP_TOOLS_ALLOW / MCP_TOOLS_DENY    Tool name allow/deny lists (comma
 *                                       separated; `*` suffix = prefix match,
 *                                       e.g. `git_*`). Deny wins.
 *   MCP_RATE_LIMIT_USER_PER_MIN         tools/call per user per minute (60)
 *   MCP_RATE_LIMIT_CLIENT_PER_MIN       tools/call per OAuth client per minute (600)
 *   MCP_RATE_LIMIT_REQUESTS_PER_MIN     any request per user per minute (600)
 *   MCP_MAX_CONCURRENT                  tools/call in flight, process-wide (32)
 *   MCP_MAX_CONCURRENT_PER_USER         tools/call in flight per user (4)
 *   MCP_MAX_BODY_BYTES                  request body cap (1 MiB)
 *   MCP_TOOL_TIMEOUT_MS                 per-call deadline (60 000)
 *   MCP_ALLOWED_ORIGINS                 browser origins allowed besides the
 *                                       console's own (DNS-rebinding guard)
 *   MCP_SESSION_TTL_SECONDS             legacy (≤2025-11-25) session lifetime (43 200)
 *   MCP_SESSION_SECRET                  HMAC key for legacy session ids
 *                                       (default: derived from AUTH_COOKIE_SECRET)
 *   MCP_PAGE_SIZE                       list page size (50)
 */
export interface McpConfig {
  enabled: boolean
  /** Canonical resource URI, or null when it cannot be determined (auth not configured). */
  resource: string | null
  /** Normalised audiences a token may carry to be accepted here. */
  audiences: string[]
  allowedClients: Set<string> | null
  scopes: string[]
  requiredScopes: string[]
  toolsAllow: string[] | null
  toolsDeny: string[]
  rate: { userPerMin: number; clientPerMin: number; requestsPerMin: number }
  maxConcurrent: number
  maxConcurrentPerUser: number
  maxBodyBytes: number
  toolTimeoutMs: number
  allowedOrigins: Set<string>
  sessionTtlSeconds: number
  sessionSecret: string | null
  pageSize: number
  /** Platform authorization server(s) — the Keycloak realm issuer. */
  authorizationServers: string[]
}

type Getter = (key: string) => string | undefined

const list = (raw: string | undefined): string[] =>
  (raw ?? '').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)

function int(get: Getter, key: string, dflt: number, min = 1): number {
  const raw = get(key)
  if (raw === undefined || raw.trim() === '') return dflt
  const n = Number(raw)
  return Number.isFinite(n) && n >= min ? Math.floor(n) : dflt
}

/**
 * The comparable form of a resource / audience URI: lower-case scheme and
 * host, no default port, no trailing slash, no fragment. Non-URL audiences
 * (`kubernetes`, a client id) are returned as-is.
 */
export function normaliseResource(raw: string): string {
  const s = raw.trim()
  try {
    const u = new URL(s)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return s
    u.hash = ''
    const path = u.pathname.replace(/\/+$/, '')
    return `${u.protocol}//${u.host.toLowerCase()}${path}${u.search}`
  } catch {
    return s
  }
}

export interface ConfigInputs {
  get?: Getter
  /** Keycloak realm issuer (`<KEYCLOAK_URL>/realms/<realm>`), when auth is configured. */
  issuer?: string | null
  /** The console's public origin (AUTH_PUBLIC_URL / console.<domain>). */
  publicUrl?: string | null
}

export function readMcpConfig(inputs: ConfigInputs = {}): McpConfig {
  const get = inputs.get ?? env
  const publicUrl = inputs.publicUrl?.replace(/\/+$/, '') || null
  const explicit = get('MCP_RESOURCE_URL')?.trim()
  const resource = explicit ? normaliseResource(explicit) : publicUrl ? normaliseResource(`${publicUrl}/api/mcp`) : null
  const audiences = [...new Set([...(resource ? [resource] : []), ...list(get('MCP_ALLOWED_AUDIENCES')).map(normaliseResource)])]
  const clients = list(get('MCP_ALLOWED_CLIENTS'))
  const allow = list(get('MCP_TOOLS_ALLOW'))
  const origins = new Set<string>()
  if (publicUrl) {
    try {
      origins.add(new URL(publicUrl).origin)
    } catch { /* ignore */ }
  }
  for (const o of list(get('MCP_ALLOWED_ORIGINS'))) {
    try {
      origins.add(new URL(o).origin)
    } catch { /* ignore malformed */ }
  }
  const scopesRaw = get('MCP_SCOPES')
  return {
    enabled: mcpServerEnabled(get),
    resource,
    audiences,
    allowedClients: clients.length ? new Set(clients) : null,
    scopes: scopesRaw === undefined ? ['adhar-mcp'] : list(scopesRaw),
    requiredScopes: list(get('MCP_REQUIRED_SCOPES')),
    toolsAllow: allow.length ? allow : null,
    toolsDeny: list(get('MCP_TOOLS_DENY')),
    rate: {
      userPerMin: int(get, 'MCP_RATE_LIMIT_USER_PER_MIN', 60),
      clientPerMin: int(get, 'MCP_RATE_LIMIT_CLIENT_PER_MIN', 600),
      requestsPerMin: int(get, 'MCP_RATE_LIMIT_REQUESTS_PER_MIN', 600),
    },
    maxConcurrent: int(get, 'MCP_MAX_CONCURRENT', 32),
    maxConcurrentPerUser: int(get, 'MCP_MAX_CONCURRENT_PER_USER', 4),
    maxBodyBytes: int(get, 'MCP_MAX_BODY_BYTES', 1024 * 1024, 1024),
    toolTimeoutMs: int(get, 'MCP_TOOL_TIMEOUT_MS', 60_000, 1000),
    allowedOrigins: origins,
    sessionTtlSeconds: int(get, 'MCP_SESSION_TTL_SECONDS', 12 * 3600, 60),
    sessionSecret: get('MCP_SESSION_SECRET') || get('AUTH_COOKIE_SECRET') || null,
    pageSize: int(get, 'MCP_PAGE_SIZE', 50),
    authorizationServers: inputs.issuer ? [inputs.issuer] : [],
  }
}

/** Does `name` match an allow/deny entry (`exact` or `prefix*`)? */
function matches(name: string, pattern: string): boolean {
  return pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern
}

/** Whether policy exposes this tool. Deny wins over allow; no allow-list = all. */
export function toolPermitted(cfg: Pick<McpConfig, 'toolsAllow' | 'toolsDeny'>, name: string): boolean {
  if (cfg.toolsDeny.some((p) => matches(name, p))) return false
  if (cfg.toolsAllow && !cfg.toolsAllow.some((p) => matches(name, p))) return false
  return true
}

/**
 * Whether the MCP server is on: an explicit `MCP_SERVER_ENABLED=true|false`
 * wins; unset, it follows the environment — on in production, off in dev and
 * tests (a developer's laptop should not grow an MCP endpoint by surprise).
 */
export function mcpServerEnabled(get: (k: string) => string | undefined = env): boolean {
  const v = (get('MCP_SERVER_ENABLED') ?? '').trim().toLowerCase()
  if (v === 'true') return true
  if (v === 'false') return false
  return get('NODE_ENV') === 'production'
}
