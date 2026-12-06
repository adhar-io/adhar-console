/**
 * Browser half of governed MCP (server: apps/console/app/server/ai/mcp/).
 *
 * Two things live here:
 *   - the approval a paused run carries (`McpApprovalPause`) and what the
 *     browser sends back on resume (`McpApprovalDecision`) — the token is
 *     opaque here; the server verifies it against the call it proposed;
 *   - the registry/policy endpoints the inspector's MCP view reads and, for
 *     platform admins, writes.
 */

export interface McpApprovalPause {
  kind: 'mcp'
  token: string
  expiresAt: string
  server: { id: string; name: string }
  tool: { id: string; name: string; title?: string; description?: string }
  args: Record<string, unknown>
  risk: 'write' | 'destructive'
  reason: string
}

export interface McpApprovalDecision {
  toolCallId: string
  token: string
  approved: boolean
}

/** Narrow an untrusted RUN_FINISHED `result.approval` to an MCP pause. */
export function asMcpApproval(v: unknown): McpApprovalPause | undefined {
  if (!v || typeof v !== 'object') return undefined
  const a = v as Partial<McpApprovalPause>
  if (a.kind !== 'mcp' || typeof a.token !== 'string' || !a.server || !a.tool || typeof a.tool.name !== 'string') return undefined
  return {
    kind: 'mcp',
    token: a.token,
    expiresAt: typeof a.expiresAt === 'string' ? a.expiresAt : '',
    server: { id: String(a.server.id ?? ''), name: String(a.server.name ?? a.server.id ?? '') },
    tool: { id: String(a.tool.id ?? ''), name: a.tool.name, title: a.tool.title, description: a.tool.description },
    args: a.args && typeof a.args === 'object' ? a.args : {},
    risk: a.risk === 'destructive' ? 'destructive' : 'write',
    reason: typeof a.reason === 'string' ? a.reason : '',
  }
}

/* ─────────────────────────── registry API ─────────────────────────── */

export type McpMode = 'auto' | 'approval'

export interface McpToolPolicy {
  server: string
  tool: string
  enabled: boolean
  mode: McpMode
  agents: string[]
  source: 'default' | 'admin'
  reason: string
  defaults: { enabled: boolean; mode: McpMode }
  serverDisabled?: boolean
  updatedAt?: string
  updatedBy?: string
}

export interface McpServerInfo {
  id: string
  name: string
  endpoint: string
  auth: 'user' | 'none'
  trustAnnotations: boolean
  status: 'ok' | 'degraded' | 'down' | 'unknown'
  breaker: 'closed' | 'open' | 'half-open'
  era?: 'modern' | 'legacy'
  protocolVersion?: string
  serverInfo?: { name?: string; version?: string }
  lastOkAt?: string
  lastError?: string
  latencyMs?: number
  toolCount?: number
  rejectedTools?: Array<{ name: string; reason: string }>
  disabled?: boolean
}

export interface McpToolInfo {
  id: string
  server: string
  name: string
  title?: string
  description?: string
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean } | null
  params: string[]
  policy: McpToolPolicy
}

export interface McpRegistryView {
  configured: boolean
  canManage: boolean
  servers: McpServerInfo[]
  tools: McpToolInfo[]
  errors: Record<string, string>
  agents: Array<{ id: string; name: string }>
  configErrors?: string[]
}

const JSON_HEADERS = { accept: 'application/json', 'content-type': 'application/json' }

async function readError(res: Response): Promise<string> {
  try {
    const b = (await res.json()) as { error?: string; detail?: string }
    return b.detail ?? b.error ?? `HTTP ${res.status}`
  } catch {
    return `HTTP ${res.status}`
  }
}

/** The registry as the signed-in user sees it. `refresh` re-lists now. */
export async function getMcpRegistry(opts: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<McpRegistryView> {
  const res = await fetch(opts.refresh ? '/api/ai/mcp/refresh' : '/api/ai/mcp', {
    method: opts.refresh ? 'POST' : 'GET',
    credentials: 'include',
    headers: JSON_HEADERS,
    signal: opts.signal,
  })
  if (!res.ok) throw new Error(await readError(res))
  return (await res.json()) as McpRegistryView
}

/** Platform admins: set one tool's (or, with tool `*`, a server's) policy. */
export async function putMcpPolicy(p: { server: string; tool: string; enabled: boolean; mode?: McpMode; agents?: string[] }): Promise<void> {
  const res = await fetch('/api/ai/mcp/policy', { method: 'PUT', credentials: 'include', headers: JSON_HEADERS, body: JSON.stringify(p) })
  if (!res.ok) throw new Error(await readError(res))
}

/** Platform admins: drop an override, back to the annotation defaults. */
export async function resetMcpPolicy(server: string, tool: string): Promise<void> {
  const q = new URLSearchParams({ server, tool })
  const res = await fetch(`/api/ai/mcp/policy?${q}`, { method: 'DELETE', credentials: 'include', headers: JSON_HEADERS })
  if (!res.ok) throw new Error(await readError(res))
}
