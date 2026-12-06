import { resolveIdentity } from '../../k8s/gateway.ts'
import { type AiAuditEvent, buildAuditEvent, recordAiAudit } from '../audit.ts'
import { type AiCaller, callerIsPlatformAdmin, resolveAiCaller, withCookie } from '../caller.ts'
import { AGENTS } from '../agui/agents.ts'
import { defaultEnabled, effectivePolicy, parsePolicyInput, type PolicyStore, SERVER_WIDE } from './policy.ts'
import { getMcpRegistry, type McpRegistry } from './registry.ts'
import { mcpPolicyStore } from './runtime.ts'

/**
 * MCP registry + policy endpoints.
 *
 *   GET    /api/ai/mcp              servers (health), tools as the caller sees
 *                                   them (annotations + effective policy), the
 *                                   console agents a policy may name
 *   POST   /api/ai/mcp/refresh      re-list now (drops this caller's cached
 *                                   lists; an admin also closes the breakers)
 *   GET    /api/ai/mcp/policy       stored overrides                 — admin
 *   PUT    /api/ai/mcp/policy       write one override               — admin
 *   DELETE /api/ai/mcp/policy?server=&tool=   back to defaults       — admin
 *
 * Tool lists are fetched AS THE CALLER (their bearer), so the page shows what
 * this person's agents could actually use — the gateway filters per group.
 * Policy is global (it governs every console agent run), so only platform
 * admins — read live from Keycloak (caller.ts) — may read or change overrides,
 * and every change is audited as `mcp.policy.changed`.
 */

export interface McpHandlerDeps {
  caller(req: Request): Promise<AiCaller | null>
  bearer(req: Request): Promise<string | undefined>
  isPlatformAdmin(c: AiCaller): Promise<boolean>
  registry(): McpRegistry
  policies(): PolicyStore
  audit(e: AiAuditEvent): unknown
}

const DEFAULT_DEPS: McpHandlerDeps = {
  caller: resolveAiCaller,
  bearer: async (req) => (await resolveIdentity(req).catch(() => null))?.token,
  isPlatformAdmin: callerIsPlatformAdmin,
  registry: getMcpRegistry,
  policies: mcpPolicyStore,
  audit: (e) => recordAiAudit(e),
}

/** The console agents a policy may name (delegated runtimes own their own tools). */
export function policyAgents() {
  return AGENTS.filter((a) => !a.delegateTo).map((a) => ({ id: a.id, name: a.name }))
}

export async function handleMcp(req: Request, rest: string, overrides: Partial<McpHandlerDeps> = {}): Promise<Response> {
  const deps: McpHandlerDeps = { ...DEFAULT_DEPS, ...overrides }
  const caller = await deps.caller(req)
  if (!caller) return Response.json({ error: 'unauthenticated' }, { status: 401 })
  const reply = (body: unknown, status = 200) => withCookie(Response.json(body, { status }), caller.refreshedCookie)
  const method = req.method.toUpperCase()
  const path = rest.replace(/^\/+|\/+$/g, '')
  const registry = deps.registry()

  if (path === '' || path === 'tools' || path === 'refresh') {
    if (path === 'refresh' ? method !== 'POST' : method !== 'GET') return reply({ error: 'method_not_allowed' }, 405)
    const admin = await deps.isPlatformAdmin(caller)
    if (path === 'refresh') {
      registry.invalidate(caller.id)
      deps.policies().invalidate()
      if (admin) registry.resetBreakers()
    }
    const servers = registry.servers()
    if (!servers.length) {
      return reply({ configured: false, canManage: admin, servers: [], tools: [], errors: {}, agents: policyAgents(), ...(admin ? { configErrors: registry.configErrors() } : {}) })
    }
    const bearer = await deps.bearer(req)
    const [listed, stored] = await Promise.all([
      registry.listAll({ id: caller.id, bearer }, { force: path === 'refresh', signal: req.signal }),
      deps.policies().all(),
    ])
    const tools = listed.tools.map((t) => ({
      id: t.id,
      server: t.server.id,
      name: t.tool.name,
      title: t.tool.title ?? t.tool.annotations?.title,
      description: t.tool.description?.slice(0, 600),
      annotations: t.tool.annotations ?? null,
      params: Object.keys((t.tool.inputSchema.properties as Record<string, unknown> | undefined) ?? {}).slice(0, 24),
      policy: effectivePolicy(stored, t.server.id, t.tool.name, t.tool.annotations, t.server.trustAnnotations),
    }))
    return reply({
      configured: true,
      canManage: admin,
      defaults: { enabled: defaultEnabled() },
      servers: registry.healthAll().map((h) => ({
        ...h,
        disabled: stored.get(`${h.id}\u0000${SERVER_WIDE}`)?.enabled === false,
      })),
      tools,
      errors: listed.errors,
      agents: policyAgents(),
      ...(admin ? { configErrors: registry.configErrors() } : {}),
    })
  }

  if (path === 'policy') {
    if (!(await deps.isPlatformAdmin(caller))) {
      return reply({ error: 'requires_platform_admin', detail: 'Only platform admins can read or change MCP tool policy.' }, 403)
    }
    const policies = deps.policies()

    if (method === 'GET') {
      return reply({ policies: [...(await policies.all()).values()] })
    }

    if (method === 'PUT') {
      let body: unknown
      try {
        body = await req.json()
      } catch {
        return reply({ error: 'invalid_json' }, 400)
      }
      const parsed = parsePolicyInput(body, policyAgents().map((a) => a.id))
      if (!parsed.ok) return reply({ error: parsed.error }, 400)
      if (!registry.server(parsed.value.server)) return reply({ error: 'unknown_server' }, 404)
      const before = (await policies.all()).get(`${parsed.value.server}\u0000${parsed.value.tool}`)
      const saved = await policies.put(parsed.value, caller)
      if (!saved) return reply({ error: 'store_unavailable', detail: 'MCP tool policy needs the console database' }, 503)
      void deps.audit(buildAuditEvent(caller, {
        type: 'mcp.policy.changed',
        action: 'mcp_policy_put',
        mcp: {
          server: saved.server,
          tool: saved.tool,
          policy: { enabled: saved.enabled, mode: saved.mode, agents: saved.agents, ...(before ? { previous: { enabled: before.enabled, mode: before.mode, agents: before.agents } } : {}) },
        },
      }, req))
      return reply({ ok: true, policy: saved })
    }

    if (method === 'DELETE') {
      const q = new URL(req.url).searchParams
      const server = q.get('server') ?? ''
      const tool = q.get('tool') ?? ''
      if (!server || !tool) return reply({ error: 'server_and_tool_required' }, 400)
      const removed = await policies.reset(server, tool)
      if (removed === null) return reply({ error: 'store_unavailable' }, 503)
      void deps.audit(buildAuditEvent(caller, {
        type: 'mcp.policy.changed',
        action: 'mcp_policy_reset',
        mcp: { server, tool, policy: { reset: true } },
      }, req))
      return reply({ ok: true, removed })
    }
    return reply({ error: 'method_not_allowed' }, 405)
  }

  return reply({ error: 'unknown_mcp_endpoint' }, 404)
}
