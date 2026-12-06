import { env } from '@adhar/utils'
import { redactText } from '../../support/redact.ts'
import { type ContentBlock, McpClient, McpError, type McpTool, type ToolCallResult } from './client.ts'
import { namespacedToolName, SERVER_ID_RE } from './names.ts'

/**
 * The MCP server registry: which servers exist, what tools they expose to a
 * given caller right now, and whether each server is healthy.
 *
 * SERVERS come from the environment, set by the platform operator — never
 * from a browser:
 *
 *   MCP_GATEWAY_URL   the platform's agentgateway MCP federation, e.g.
 *                     http://adhar-ai-gateway.adhar-system.svc.cluster.local:8080/mcp
 *                     Registered as server `platform`, caller's bearer forwarded.
 *                     In production it defaults to the gateway the console
 *                     already uses for models: AI_BASE_URL's origin + /mcp when
 *                     that is the platform's `adhar-ai-gateway` (the platform
 *                     routes /mcp there — agentgateway mcp-federation.yaml).
 *                     `off` disables it.
 *   MCP_SERVERS       JSON array of further servers:
 *                     [{"id":"tickets","name":"Ticketing","url":"https://…/mcp",
 *                       "auth":"user"|"none","trustAnnotations":true}]
 *
 * IDENTITY (ADR-0025). `auth: "user"` forwards the CALLER's own bearer — the
 * agent acts as the person who asked, never as the console. There is no
 * service-token mode. Because that bearer is the person's platform token, it is
 * only sent over https, or plain http to a cluster-internal / loopback host.
 *
 * CACHING. A tool list is cached per (server, authorization context): the
 * gateway filters `tools/list` by the caller's groups, so one person's list is
 * never served to another — unless the server marked it `cacheScope: public`.
 * Freshness is the server's `ttlMs`, bounded by MCP_TOOLS_TTL_MS (default 60 s,
 * also the default when the server gives none).
 *
 * BREAKER. Per server: MCP_BREAKER_THRESHOLD consecutive transport failures
 * (network, timeout, 5xx — never a caller's 401/403) open it for
 * MCP_BREAKER_COOLDOWN_MS; then one probe is let through (half-open).
 */

export interface McpServerConfig {
  id: string
  name: string
  url: string
  auth: 'user' | 'none'
  /**
   * Whether this server's tool annotations (readOnlyHint, destructiveHint) may
   * set default policy. The spec says annotations are untrusted unless the
   * server is; untrusted servers default every tool to approval.
   */
  trustAnnotations: boolean
}

export type BreakerState = 'closed' | 'open' | 'half-open'

export interface ServerHealth {
  id: string
  name: string
  /** Scheme + host + path; never credentials. */
  endpoint: string
  auth: McpServerConfig['auth']
  trustAnnotations: boolean
  status: 'ok' | 'degraded' | 'down' | 'unknown'
  breaker: BreakerState
  era?: 'modern' | 'legacy'
  protocolVersion?: string
  serverInfo?: { name?: string; version?: string }
  lastOkAt?: string
  lastError?: string
  lastErrorAt?: string
  latencyMs?: number
  /** Tools the last listing returned (for the caller who listed). */
  toolCount?: number
  rejectedTools?: Array<{ name: string; reason: string }>
}

/** One discovered tool, resolved to its server. */
export interface RegistryTool {
  /** The model-facing name: mcp__<server>__<tool>. */
  id: string
  server: { id: string; name: string; trustAnnotations: boolean }
  tool: McpTool
}

const num = (name: string, dflt: number, max = Number.MAX_SAFE_INTEGER) => {
  const v = Number(env(name) ?? '')
  return Number.isFinite(v) && v > 0 ? Math.min(Math.floor(v), max) : dflt
}

export function mcpLimits() {
  return {
    timeoutMs: num('MCP_TIMEOUT_MS', 20_000, 120_000),
    listTimeoutMs: num('MCP_LIST_TIMEOUT_MS', 8_000, 60_000),
    toolsTtlMs: num('MCP_TOOLS_TTL_MS', 60_000, 300_000),
    responseMaxBytes: num('MCP_RESPONSE_MAX_BYTES', 4 * 1024 * 1024, 32 * 1024 * 1024),
    resultMaxChars: num('MCP_RESULT_MAX_CHARS', 16_000, 200_000),
    breakerThreshold: num('MCP_BREAKER_THRESHOLD', 3, 100),
    breakerCooldownMs: num('MCP_BREAKER_COOLDOWN_MS', 30_000, 3_600_000),
    maxToolsPerRun: num('MCP_MAX_TOOLS_PER_RUN', 24, 128),
    maxCallsPerRun: num('MCP_MAX_CALLS_PER_RUN', 12, 100),
  }
}

/* ─────────────────────────── configuration ─────────────────────────── */

const LOCAL_HOST_RE = /(^localhost$)|(^127\.\d+\.\d+\.\d+$)|(^\[::1\]$)|(\.svc$)|(\.svc\.cluster\.local$)|(^[a-z0-9-]+$)/

function parseServer(raw: unknown, i: number): McpServerConfig | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return `MCP_SERVERS[${i}] is not an object`
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' ? r.id.trim() : ''
  if (!SERVER_ID_RE.test(id)) return `MCP_SERVERS[${i}].id must match ${SERVER_ID_RE} (lowercase, digits, hyphens)`
  let url: URL
  try {
    url = new URL(String(r.url ?? ''))
  } catch {
    return `MCP_SERVERS[${i}] (${id}): url is not a URL`
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return `${id}: url must be http(s)`
  if (url.username || url.password) return `${id}: credentials in the URL are not allowed`
  const auth = r.auth === 'none' ? 'none' : 'user'
  if (auth === 'user' && url.protocol === 'http:' && !LOCAL_HOST_RE.test(url.hostname)) {
    return `${id}: forwarding a person's token needs https (plain http is allowed only to cluster-internal or loopback hosts)`
  }
  return {
    id,
    name: typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 80) : id,
    url: url.toString(),
    auth,
    trustAnnotations: r.trustAnnotations !== false,
  }
}

/**
 * The platform's MCP federation when nothing is configured: production only,
 * and only when AI_BASE_URL points at the platform's own agentgateway Service —
 * any other model endpoint says nothing about where MCP lives.
 */
export function defaultGatewayUrl(get: (k: string) => string | undefined = env): string | undefined {
  if (get('NODE_ENV') !== 'production') return undefined
  try {
    const u = new URL(get('AI_BASE_URL') ?? '')
    const host = u.hostname.toLowerCase()
    if (host !== 'adhar-ai-gateway' && !host.startsWith('adhar-ai-gateway.')) return undefined
    return `${u.origin}/mcp`
  } catch {
    return undefined
  }
}

/** Servers from MCP_GATEWAY_URL + MCP_SERVERS, with any configuration errors. */
export function loadServerConfigs(get: (k: string) => string | undefined = env): { servers: McpServerConfig[]; errors: string[] } {
  const servers: McpServerConfig[] = []
  const errors: string[] = []
  const set = get('MCP_GATEWAY_URL')?.trim()
  const gateway = set && /^(off|none|false)$/i.test(set) ? '' : set || defaultGatewayUrl(get)
  if (gateway) {
    const s = parseServer({ id: 'platform', name: get('MCP_GATEWAY_NAME') || 'Platform tools', url: gateway, auth: 'user' }, -1)
    if (typeof s === 'string') errors.push(s.replace('MCP_SERVERS[-1]', 'MCP_GATEWAY_URL'))
    else servers.push(s)
  }
  const raw = get('MCP_SERVERS')?.trim()
  if (raw) {
    let list: unknown
    try {
      list = JSON.parse(raw)
    } catch {
      errors.push('MCP_SERVERS is not valid JSON')
    }
    if (list !== undefined && !Array.isArray(list)) errors.push('MCP_SERVERS must be a JSON array')
    for (const [i, item] of (Array.isArray(list) ? list : []).entries()) {
      const s = parseServer(item, i)
      if (typeof s === 'string') errors.push(s)
      else if (servers.some((x) => x.id === s.id)) errors.push(`duplicate MCP server id ${s.id}`)
      else servers.push(s)
    }
  }
  return { servers: servers.slice(0, 32), errors }
}

/* ─────────────────────────── result shaping ─────────────────────────── */

function describeBlock(b: ContentBlock): string {
  switch (b.type) {
    case 'text':
      return b.text ?? ''
    case 'image':
    case 'audio':
      return `[${b.type} omitted: ${b.mimeType ?? 'unknown type'}, ${Math.round(((b.data ?? '').length * 3) / 4)} bytes]`
    case 'resource_link':
      return `[resource link: ${b.uri ?? ''}${b.name ? ` (${b.name})` : ''}]`
    case 'resource':
      if (typeof b.resource?.text === 'string') return `[resource ${b.resource.uri ?? ''}]\n${b.resource.text}`
      return `[resource ${b.resource?.uri ?? ''}: binary content omitted]`
    default:
      return `[${b.type} content omitted]`
  }
}

/**
 * A tool result as the model sees it: text only, secrets redacted, size-capped.
 * Binary content (images, audio, blobs) is described, never inlined — it would
 * cost the whole context window and the model cannot use base64 anyway.
 */
export function formatToolResult(r: ToolCallResult, maxChars = mcpLimits().resultMaxChars): { content: string; truncated: boolean } {
  let text = r.content.map(describeBlock).filter(Boolean).join('\n\n')
  if (!text.trim() && r.structuredContent !== undefined) {
    try {
      text = JSON.stringify(r.structuredContent)
    } catch {
      text = '[structured content could not be serialised]'
    }
  }
  text = redactText(text)
  const truncated = text.length > maxChars
  if (truncated) text = `${text.slice(0, maxChars)}\n…[truncated ${text.length - maxChars} characters]`
  return {
    content: JSON.stringify(r.isError ? { error: text || 'the tool reported an error', truncated } : { result: text, truncated }),
    truncated,
  }
}

/* ─────────────────────────── the registry ─────────────────────────── */

interface Breaker {
  state: BreakerState
  failures: number
  openedAt: number
  probing: boolean
}

interface CacheEntry {
  at: number
  ttl: number
  tools: RegistryTool[]
}

export interface McpCaller {
  /** Stable subject — the cache and legacy-session key. */
  id: string
  bearer?: string
}

export interface RegistryDeps {
  configs(): { servers: McpServerConfig[]; errors: string[] }
  fetch?: typeof fetch
  now(): number
}

export class McpRegistry {
  private readonly clients = new Map<string, { url: string; client: McpClient }>()
  private readonly breakers = new Map<string, Breaker>()
  private readonly health = new Map<string, ServerHealth>()
  private readonly cache = new Map<string, CacheEntry>()

  constructor(private readonly deps: RegistryDeps) {}

  servers(): McpServerConfig[] {
    return this.deps.configs().servers
  }

  configErrors(): string[] {
    return this.deps.configs().errors
  }

  server(id: string): McpServerConfig | undefined {
    return this.servers().find((s) => s.id === id)
  }

  private client(s: McpServerConfig): McpClient {
    const have = this.clients.get(s.id)
    if (have && have.url === s.url) return have.client
    const limits = mcpLimits()
    const client = new McpClient({ url: s.url, fetch: this.deps.fetch, timeoutMs: limits.timeoutMs, maxBytes: limits.responseMaxBytes })
    this.clients.set(s.id, { url: s.url, client })
    return client
  }

  private breaker(id: string): Breaker {
    let b = this.breakers.get(id)
    if (!b) this.breakers.set(id, (b = { state: 'closed', failures: 0, openedAt: 0, probing: false }))
    return b
  }

  /** Whether a request may go out now; flips open → half-open after the cooldown. */
  private admit(id: string): boolean {
    const b = this.breaker(id)
    if (b.state === 'closed') return true
    if (b.state === 'open' && this.deps.now() - b.openedAt >= mcpLimits().breakerCooldownMs) {
      b.state = 'half-open'
      b.probing = false
    }
    if (b.state === 'half-open' && !b.probing) {
      b.probing = true
      return true
    }
    return false
  }

  private succeed(s: McpServerConfig, startedAt: number) {
    const b = this.breaker(s.id)
    b.state = 'closed'
    b.failures = 0
    b.probing = false
    const c = this.client(s)
    this.patchHealth(s, {
      status: 'ok',
      lastOkAt: new Date(this.deps.now()).toISOString(),
      latencyMs: Math.max(0, this.deps.now() - startedAt),
      era: c.era ?? undefined,
      protocolVersion: c.era ? c.protocolVersion : undefined,
      serverInfo: c.serverInfo,
    })
  }

  private fail(s: McpServerConfig, e: unknown) {
    const err = e instanceof McpError ? e : new McpError(e instanceof Error ? e.message : String(e), 'transport')
    const at = new Date(this.deps.now()).toISOString()
    // A caller's 401/403, a tool asking for input, an unknown tool: the server
    // is up and answering — none of that says anything about its health.
    const transport = err.kind === 'transport' || err.kind === 'timeout' || err.kind === 'too_large' || err.kind === 'protocol'
    if (!transport) {
      this.patchHealth(s, { lastError: redactText(err.message).slice(0, 300), lastErrorAt: at })
      return
    }
    const b = this.breaker(s.id)
    b.failures++
    b.probing = false
    if (b.state === 'half-open' || b.failures >= mcpLimits().breakerThreshold) {
      b.state = 'open'
      b.openedAt = this.deps.now()
    }
    this.patchHealth(s, {
      status: b.state === 'open' ? 'down' : 'degraded',
      lastError: redactText(err.message).slice(0, 300),
      lastErrorAt: at,
    })
  }

  private patchHealth(s: McpServerConfig, patch: Partial<ServerHealth>) {
    const prev = this.health.get(s.id)
    this.health.set(s.id, { ...this.baseHealth(s), ...prev, ...patch })
  }

  private baseHealth(s: McpServerConfig): ServerHealth {
    const u = new URL(s.url)
    return {
      id: s.id,
      name: s.name,
      endpoint: `${u.protocol}//${u.host}${u.pathname}`,
      auth: s.auth,
      trustAnnotations: s.trustAnnotations,
      status: 'unknown',
      breaker: 'closed',
    }
  }

  /** Every configured server's health, as last observed. */
  healthAll(): ServerHealth[] {
    return this.servers().map((s) => ({ ...this.baseHealth(s), ...this.health.get(s.id), breaker: this.breaker(s.id).state }))
  }

  private ctx(s: McpServerConfig, caller: McpCaller, signal?: AbortSignal) {
    return { bearer: s.auth === 'user' ? caller.bearer : undefined, sessionKey: s.auth === 'user' ? caller.id : '_anon', signal }
  }

  /** One server's tools for this caller — cached per authorization context. */
  async listTools(s: McpServerConfig, caller: McpCaller, opts: { force?: boolean; signal?: AbortSignal } = {}): Promise<RegistryTool[]> {
    const now = this.deps.now()
    const privateKey = `${s.id}\u0000${s.auth === 'user' ? caller.id : '_anon'}`
    const publicKey = `${s.id}\u0000_public`
    if (!opts.force) {
      for (const key of [privateKey, publicKey]) {
        const hit = this.cache.get(key)
        if (hit && now - hit.at < hit.ttl) return hit.tools
      }
    }
    if (!this.admit(s.id)) {
      // Breaker open: serve what we have, even stale (the spec allows it on
      // errors), else nothing.
      const stale = this.cache.get(privateKey) ?? this.cache.get(publicKey)
      if (stale) return stale.tools
      throw new McpError(`${s.name} is unavailable (circuit open)`, 'transport')
    }
    const started = now
    const limits = mcpLimits()
    const signal = opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(limits.listTimeoutMs)]) : AbortSignal.timeout(limits.listTimeoutMs)
    try {
      const list = await this.client(s).listTools(this.ctx(s, caller, signal))
      const tools = withIds(s, list.tools)
      const ttl = Math.min(list.ttlMs ?? limits.toolsTtlMs, limits.toolsTtlMs)
      const key = list.cacheScope === 'public' ? publicKey : privateKey
      if (ttl > 0) this.cache.set(key, { at: this.deps.now(), ttl, tools })
      if (this.cache.size > 5_000) this.cache.clear()
      this.succeed(s, started)
      this.patchHealth(s, { toolCount: tools.length, rejectedTools: list.rejected.slice(0, 20) })
      return tools
    } catch (e) {
      this.fail(s, e)
      const stale = this.cache.get(privateKey) ?? this.cache.get(publicKey)
      if (stale && !(e instanceof McpError && e.kind === 'auth')) return stale.tools
      throw e
    }
  }

  /** Every server's tools for this caller; a failing server contributes none. */
  async listAll(caller: McpCaller, opts: { force?: boolean; signal?: AbortSignal } = {}): Promise<{ tools: RegistryTool[]; errors: Record<string, string> }> {
    const servers = this.servers()
    const settled = await Promise.allSettled(servers.map((s) => this.listTools(s, caller, opts)))
    const tools: RegistryTool[] = []
    const errors: Record<string, string> = {}
    settled.forEach((r, i) => {
      if (r.status === 'fulfilled') tools.push(...r.value)
      else errors[servers[i].id] = redactText(r.reason instanceof Error ? r.reason.message : String(r.reason)).slice(0, 300)
    })
    return { tools, errors }
  }

  /** Resolve a namespaced tool for this caller (from the cache when fresh). */
  async resolve(id: string, caller: McpCaller, signal?: AbortSignal): Promise<RegistryTool | null> {
    for (const s of this.servers()) {
      if (!id.startsWith(`mcp__${s.id}__`)) continue
      const tools = await this.listTools(s, caller, { signal }).catch(() => [] as RegistryTool[])
      return tools.find((t) => t.id === id) ?? null
    }
    return null
  }

  /** Call a tool as the caller. Throws McpError; the run loop turns it into a tool result. */
  async call(t: RegistryTool, args: Record<string, unknown>, caller: McpCaller, signal?: AbortSignal): Promise<ToolCallResult> {
    const s = this.server(t.server.id)
    if (!s) throw new McpError(`MCP server ${t.server.id} is no longer configured`, 'protocol')
    if (!this.admit(s.id)) throw new McpError(`${s.name} is unavailable (circuit open)`, 'transport')
    const started = this.deps.now()
    try {
      const out = await this.client(s).callTool(t.tool, args, this.ctx(s, caller, signal))
      this.succeed(s, started)
      return out
    } catch (e) {
      this.fail(s, e)
      throw e
    }
  }

  /** Drop cached tool lists (one caller's, or everyone's) and legacy sessions. */
  invalidate(callerId?: string): void {
    for (const key of [...this.cache.keys()]) {
      if (!callerId || key.endsWith(`\u0000${callerId}`) || key.endsWith('\u0000_public')) this.cache.delete(key)
    }
    for (const { client } of this.clients.values()) client.dropSessions(callerId)
  }

  /** Close every breaker (admin "retry now"). */
  resetBreakers(): void {
    this.breakers.clear()
  }
}

function withIds(s: McpServerConfig, tools: McpTool[]): RegistryTool[] {
  const used = new Set<string>()
  const out: RegistryTool[] = []
  for (const tool of tools) {
    let id = namespacedToolName(s.id, tool.name)
    // Two names that sanitise identically (a.b and a_b): the second gets the hashed form.
    if (used.has(id)) id = namespacedToolName(s.id, `${tool.name}\u0000`)
    if (used.has(id)) continue
    used.add(id)
    out.push({ id, server: { id: s.id, name: s.name, trustAnnotations: s.trustAnnotations }, tool })
  }
  return out
}

/* ─────────────────────────── singleton ─────────────────────────── */

let registry: McpRegistry | null = null
let configMemo: { raw: string; value: ReturnType<typeof loadServerConfigs> } | null = null

function envConfigs() {
  const raw = `${env('MCP_GATEWAY_URL') ?? ''}\u0000${env('MCP_GATEWAY_NAME') ?? ''}\u0000${env('MCP_SERVERS') ?? ''}`
  if (configMemo?.raw !== raw) {
    const value = loadServerConfigs()
    for (const e of value.errors) console.warn(`[mcp] configuration: ${e}`)
    configMemo = { raw, value }
  }
  return configMemo.value
}

export function getMcpRegistry(): McpRegistry {
  registry ??= new McpRegistry({ configs: envConfigs, now: Date.now })
  return registry
}

/** Test hook: replace (or reset, with no argument) the process registry. */
export function setMcpRegistry(r: McpRegistry | null): void {
  registry = r
}

export function isMcpConfigured(): boolean {
  return envConfigs().servers.length > 0
}
