import { env } from '@adhar/utils'
import type { AiStore } from '../history-store.ts'
import type { ToolAnnotations } from './client.ts'

/**
 * Per-tool policy for MCP tools: whether console agents may use a tool at all,
 * which agents, and whether a call runs straight away (`auto`) or waits for
 * the operator (`approval`).
 *
 * DEFAULTS come from the tool's annotations, read conservatively:
 *
 *   readOnlyHint: true (and not destructive)   → auto
 *   destructiveHint: true                      → approval
 *   anything else — a write tool, no hints     → approval
 *   server not trusted for annotations         → approval
 *
 * The spec's own defaults agree (readOnlyHint=false, destructiveHint=true when
 * absent), and the spec says annotations are untrusted unless the server is:
 * a server the operator did not mark trusted cannot talk its tools into auto.
 *
 * OVERRIDES are what a platform admin set, stored server-side in the console's
 * Postgres `documents` table (tenant `_ai`, kind `ai.mcp.policy`, one row per
 * tool, `*` for a whole server's kill switch). Only platform admins can write
 * them (handlers.ts); every change is audited.
 */

export const POLICY_TENANT = '_ai'
export const POLICY_KIND = 'ai.mcp.policy'
/** The `tool` value that addresses a whole server. */
export const SERVER_WIDE = '*'

export type McpMode = 'auto' | 'approval'

export interface McpToolPolicy {
  server: string
  tool: string
  enabled: boolean
  mode: McpMode
  /** Console agent ids allowed to use the tool; `['*']` = every console agent. */
  agents: string[]
}

export interface StoredPolicy extends McpToolPolicy {
  updatedAt?: string
  updatedBy?: string
}

export type PolicyReason = 'read-only' | 'destructive' | 'write-or-unannotated' | 'untrusted-server' | 'admin'

export interface EffectivePolicy extends McpToolPolicy {
  /** Where the effective values came from. */
  source: 'default' | 'admin'
  /** Why approval is (or is not) required by default. */
  reason: PolicyReason
  /** The default this tool would have without an admin override. */
  defaults: { enabled: boolean; mode: McpMode }
  /** The whole server is switched off. */
  serverDisabled?: boolean
  updatedAt?: string
  updatedBy?: string
}

/** Whether newly discovered tools start enabled. MCP_TOOLS_DEFAULT=disabled for default-deny. */
export function defaultEnabled(): boolean {
  return (env('MCP_TOOLS_DEFAULT') ?? 'enabled').toLowerCase() !== 'disabled'
}

export function defaultMode(annotations: ToolAnnotations | undefined, trusted: boolean): { mode: McpMode; reason: PolicyReason } {
  if (!trusted) return { mode: 'approval', reason: 'untrusted-server' }
  if (annotations?.destructiveHint === true) return { mode: 'approval', reason: 'destructive' }
  if (annotations?.readOnlyHint === true) return { mode: 'auto', reason: 'read-only' }
  return { mode: 'approval', reason: 'write-or-unannotated' }
}

export const policyKey = (server: string, tool: string) => `${server}\u0000${tool}`

export function effectivePolicy(
  stored: Map<string, StoredPolicy>,
  server: string,
  tool: string,
  annotations: ToolAnnotations | undefined,
  trusted: boolean,
  enabledByDefault = defaultEnabled(),
): EffectivePolicy {
  const d = defaultMode(annotations, trusted)
  const defaults = { enabled: enabledByDefault, mode: d.mode }
  const own = stored.get(policyKey(server, tool))
  const wide = stored.get(policyKey(server, SERVER_WIDE))
  const base: EffectivePolicy = own
    ? { server, tool, enabled: own.enabled, mode: own.mode, agents: own.agents, source: 'admin', reason: 'admin', defaults, updatedAt: own.updatedAt, updatedBy: own.updatedBy }
    : { server, tool, enabled: enabledByDefault, mode: d.mode, agents: ['*'], source: 'default', reason: d.reason, defaults }
  if (wide && !wide.enabled) return { ...base, enabled: false, serverDisabled: true }
  return base
}

export function agentAllowed(p: Pick<McpToolPolicy, 'agents'>, agentId: string): boolean {
  return p.agents.includes('*') || p.agents.includes(agentId)
}

export type PolicyInput = { ok: true; value: McpToolPolicy } | { ok: false; error: string }

/**
 * Validate an admin's policy write. Rebuilt from checked fields only. `agents`
 * must name console agents (`knownAgents`) or be `['*']`.
 */
export function parsePolicyInput(body: unknown, knownAgents: string[]): PolicyInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'policy_must_be_object' }
  const b = body as Record<string, unknown>
  if (typeof b.server !== 'string' || !/^[a-z][a-z0-9-]{0,23}$/.test(b.server)) return { ok: false, error: 'invalid_server' }
  if (typeof b.tool !== 'string' || !b.tool || b.tool.length > 128) return { ok: false, error: 'invalid_tool' }
  if (typeof b.enabled !== 'boolean') return { ok: false, error: 'enabled_must_be_boolean' }
  const mode = b.mode === undefined ? 'approval' : b.mode
  if (mode !== 'auto' && mode !== 'approval') return { ok: false, error: 'mode_must_be_auto_or_approval' }
  let agents: string[] = ['*']
  if (b.agents !== undefined) {
    if (!Array.isArray(b.agents) || b.agents.some((a) => typeof a !== 'string')) return { ok: false, error: 'agents_must_be_string_array' }
    const list = [...new Set(b.agents as string[])]
    if (list.includes('*')) agents = ['*']
    else {
      const unknown = list.filter((a) => !knownAgents.includes(a))
      if (unknown.length) return { ok: false, error: `unknown_agents:${unknown.join(',')}` }
      agents = list
    }
  }
  if (b.tool === SERVER_WIDE) return { ok: true, value: { server: b.server, tool: SERVER_WIDE, enabled: b.enabled, mode: 'approval', agents: ['*'] } }
  return { ok: true, value: { server: b.server, tool: b.tool, enabled: b.enabled, mode, agents } }
}

/* ─────────────────────────── storage ─────────────────────────── */

const docId = (server: string, tool: string) => `${server}:${encodeURIComponent(tool)}`.slice(0, 250)
const CACHE_MS = 10_000

export class PolicyStore {
  private cached: { at: number; map: Map<string, StoredPolicy> } | null = null

  constructor(
    private readonly open: () => Promise<AiStore | null>,
    private readonly now: () => number = Date.now,
  ) {}

  /** Every stored override. Without a database there are none — defaults rule. */
  async all(): Promise<Map<string, StoredPolicy>> {
    if (this.cached && this.now() - this.cached.at < CACHE_MS) return this.cached.map
    const map = new Map<string, StoredPolicy>()
    const store = await this.open().catch(() => null)
    if (store) {
      const page = await store.query(POLICY_TENANT, POLICY_KIND, { limit: 2000, offset: 0 }).catch((e) => {
        console.warn('[mcp] policy read failed:', e instanceof Error ? e.message : e)
        return { items: [], total: 0 }
      })
      for (const d of page.items) {
        const p = d.data as unknown as StoredPolicy
        if (typeof p.server !== 'string' || typeof p.tool !== 'string') continue
        map.set(policyKey(p.server, p.tool), {
          server: p.server,
          tool: p.tool,
          enabled: p.enabled !== false,
          mode: p.mode === 'auto' ? 'auto' : 'approval',
          // An empty list is a real choice (no agent may use it), not "unset".
          agents: Array.isArray(p.agents) ? p.agents.filter((a) => typeof a === 'string') : ['*'],
          updatedAt: d.updatedAt,
          updatedBy: typeof p.updatedBy === 'string' ? p.updatedBy : undefined,
        })
      }
    }
    this.cached = { at: this.now(), map }
    return map
  }

  /** Write one override. Null when there is no database to write to. */
  async put(p: McpToolPolicy, by: { id: string; email: string }): Promise<StoredPolicy | null> {
    const store = await this.open().catch(() => null)
    if (!store) return null
    const saved = await store.put(POLICY_TENANT, POLICY_KIND, docId(p.server, p.tool), { ...p, updatedBy: by.email || by.id }, by.id)
    this.cached = null
    return { ...p, updatedAt: saved.updatedAt, updatedBy: by.email || by.id }
  }

  /** Remove an override (back to defaults). */
  async reset(server: string, tool: string): Promise<boolean | null> {
    const store = await this.open().catch(() => null)
    if (!store) return null
    const n = await store.remove(POLICY_TENANT, POLICY_KIND, [docId(server, tool)])
    this.cached = null
    return n > 0
  }

  invalidate(): void {
    this.cached = null
  }
}
