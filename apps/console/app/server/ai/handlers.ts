import { resolveIdentity } from '../k8s/gateway.ts'
import { requirePermission } from '../k8s/access.ts'
import { CONSOLE_PERMISSIONS } from '@adhar/auth/server'
import { aiNotConfiguredReason, getAiConfig, isAiConfigured } from './provider.ts'
import { getRequestContext, getRequestUser } from '../request-user.ts'
import { isPlatformAdmin } from '../tenancy/org-access.ts'
import { sharedLiveGroups } from '../tenancy/entitlement.ts'
import { openStore } from '../workspace/store.ts'
import { emitNotification } from '../notify.ts'
import { runAgent } from './agui/run.ts'
import { AGENTS, DEFAULT_AGENT } from './agui/agents.ts'
import { giteaConn } from '../gitea-auth.ts'
import { handleThreads } from './threads.ts'
import { availableModels, secondaryModel } from './models.ts'
import { handleRuntimeTask } from './runtime-tasks.ts'
import { handleAiAudit, observeRun } from './audit.ts'
import { handleMcp } from './mcp/handlers.ts'
import {
  adharAiAddNote,
  adharAiFeedback,
  adharAiFindings,
  adharAiHealth,
  adharAiKnowledgeSearch,
  adharAiKnowledgeStats,
  adharAiRuntimeConfig,
  isAdharAiConfigured,
} from './adhar-ai.ts'

/**
 * Adhar AI endpoints (`/api/ai/*`) — an AG-UI (Agent-User Interaction Protocol)
 * server.
 *
 *   GET  /api/ai/config  → { configured, model, models, protocol, agents }
 *   GET  /api/ai/agents  → the agent roster (id, name, description, starters)
 *   POST /api/ai/run     → RunAgentInput in, AG-UI SSE event stream out
 *
 * `/run` is the whole conversation surface: the browser posts a canonical
 * `RunAgentInput` (thread, run, messages, its own frontend tools, context,
 * forwardedProps.agent) and reads back canonical AG-UI events. Anything that
 * speaks AG-UI can drive this console's agents; see app/server/ai/agui/run.ts.
 *
 * Policy is unchanged: the agent reads the cluster with the SIGNED-IN USER's
 * RBAC, and it can only ever *propose* a change for a human to apply.
 */

export async function handleAi(req: Request, name: string): Promise<Response> {
  if (name === 'config') {
    const cfg = getAiConfig()
    const reason = aiNotConfiguredReason()
    return Response.json({
      configured: cfg !== null,
      // Why not, when it is not: the chat shows this instead of a dead panel.
      ...(cfg === null && reason ? { reason } : {}),
      model: cfg?.model,
      // The model a failed completion falls over to (AI_SECONDARY_MODEL).
      ...(cfg && secondaryModel(cfg.model) ? { secondaryModel: secondaryModel(cfg.model) } : {}),
      // What the model picker may offer (AI_MODELS, else just AI_MODEL). A run
      // naming anything else runs on the default — see models.ts.
      models: availableModels(),
      protocol: 'ag-ui',
      defaultAgent: DEFAULT_AGENT,
      // Reported separately from `configured`: the console's own agents and the
      // agentic runtime fail independently, and collapsing them into one flag
      // would blame the wrong thing.
      adharAi: { configured: isAdharAiConfigured() },
      agents: availableAgents().map(publicAgent),
    })
  }

  if (name === 'agents') {
    return Response.json({ agents: availableAgents().map(publicAgent), defaultAgent: DEFAULT_AGENT })
  }

  /*
   * Operator findings from adhar-ai — the agentic surface that exists whether
   * or not anyone is chatting. Its operators watch Alertmanager and Argo CD
   * notifications and record what they conclude; this is how the console shows
   * that work. Gated on the signed-in user and forwarded with their token,
   * because a finding carries the cluster detail the read tools are RBAC-scoped
   * to protect.
   */
  if (name === 'findings') {
    if (!isAdharAiConfigured()) {
      return Response.json({ error: 'adhar_ai_not_configured', hint: 'set ADHAR_AI_URL' }, { status: 503 })
    }
    const who = await resolveIdentity(req)
    if (!who) return Response.json({ error: 'unauthenticated' }, { status: 401 })
    const limit = Number(new URL(req.url).searchParams.get('limit') ?? '20')
    const res = await adharAiFindings({ bearer: who.token, limit: Number.isFinite(limit) ? limit : 20 })
    if (!res.ok) {
      return Response.json({ error: 'adhar_ai_unavailable', detail: res.error }, { status: 502 })
    }
    const body = res.data
    return Response.json({ findings: body.findings ?? body.items ?? [] })
  }

  /*
   * The runtime's own shape — which MCP servers are live, which tools they
   * expose, how grounding is retrieved, which operators are loaded. Shown in
   * the assistant so "what can you actually do" has an answer that comes from
   * the runtime rather than from marketing copy. `/healthz` is unauthenticated
   * on the runtime (it is the probe) but `/config` is not, so the merged view
   * is gated on the signed-in user like everything else here.
   */
  if (name === 'runtime') {
    if (!isAdharAiConfigured()) {
      return Response.json({ configured: false })
    }
    const who = await resolveIdentity(req)
    if (!who) return Response.json({ error: 'unauthenticated' }, { status: 401 })
    const [health, cfg] = await Promise.all([adharAiHealth(), adharAiRuntimeConfig({ bearer: who.token })])
    if (!health.ok) {
      return Response.json({ configured: true, reachable: false, error: health.error })
    }
    const h = health.data
    return Response.json({
      configured: true,
      reachable: true,
      status: h.status,
      autonomyDefault: h.autonomy_default,
      operators: cfg.ok ? cfg.data.operators ?? {} : Object.fromEntries((h.operators ?? []).map((o) => [o, {}])),
      mcp: {
        connected: h.mcp_servers_connected ?? [],
        unreachable: h.mcp_servers_unreachable ?? {},
      },
      tools: h.tools ?? [],
      rag: h.rag,
      findingsHeld: h.findings_held ?? 0,
      limits: cfg.ok ? cfg.data.limits : undefined,
      writePolicy: cfg.ok ? cfg.data.writePolicy : undefined,
    })
  }

  /*
   * Knowledge base. GET is the stats; POST with `{query}` is a search, with
   * `{title, body}` a note to remember. Retrieval without an agent run is the
   * cheap way to ask "what does the platform know about X", and adding a note
   * is the human half of the learning loop — indexed immediately, so an outage
   * written up at 02:00 is askable at 02:01.
   */
  if (name === 'knowledge') {
    if (!isAdharAiConfigured()) {
      return Response.json({ error: 'adhar_ai_not_configured' }, { status: 503 })
    }
    const who = await resolveIdentity(req)
    if (!who) return Response.json({ error: 'unauthenticated' }, { status: 401 })

    if (req.method === 'GET') {
      const res = await adharAiKnowledgeStats({ bearer: who.token })
      return res.ok ? Response.json(res.data) : Response.json({ error: 'adhar_ai_unavailable', detail: res.error }, { status: 502 })
    }
    if (req.method !== 'POST') return Response.json({ error: 'method_not_allowed' }, { status: 405 })

    let body: { query?: unknown; k?: unknown; kinds?: unknown; title?: unknown; body?: unknown; kind?: unknown; tags?: unknown }
    try {
      body = (await req.json()) as typeof body
    } catch {
      return Response.json({ error: 'invalid_json' }, { status: 400 })
    }

    if (typeof body.title === 'string' && typeof body.body === 'string') {
      // Notes are retrieved into everyone's answers: RBAC `create ai-knowledge`.
      const denied = await requirePermission(req, CONSOLE_PERMISSIONS.aiKnowledgeAdd, { id: who })
      if (denied) return denied
      const kind = body.kind === 'runbook' || body.kind === 'incident' ? body.kind : 'note'
      const tags = Array.isArray(body.tags) ? body.tags.filter((t): t is string => typeof t === 'string').slice(0, 10) : []
      const res = await adharAiAddNote({ title: body.title.slice(0, 200), body: body.body.slice(0, 20_000), kind, tags }, { bearer: who.token })
      return res.ok ? Response.json(res.data) : Response.json({ error: 'adhar_ai_unavailable', detail: res.error }, { status: 502 })
    }

    const query = typeof body.query === 'string' ? body.query.trim() : ''
    if (!query) return Response.json({ error: 'query_required' }, { status: 400 })
    const k = typeof body.k === 'number' && body.k > 0 ? Math.min(body.k, 20) : 6
    const kinds = Array.isArray(body.kinds) ? body.kinds.filter((x): x is string => typeof x === 'string') : []
    const res = await adharAiKnowledgeSearch({ query, k, kinds }, { bearer: who.token })
    return res.ok ? Response.json(res.data) : Response.json({ error: 'adhar_ai_unavailable', detail: res.error }, { status: 502 })
  }

  /*
   * Feedback on an answer's grounding. The chunk ids arrive with the answer as
   * an AG-UI event; the verdict goes back here. The store nudges those chunks'
   * ranking — bounded, so one vote cannot bury the only document that answers
   * a question.
   */
  if (name === 'feedback') {
    if (!isAdharAiConfigured()) {
      return Response.json({ error: 'adhar_ai_not_configured' }, { status: 503 })
    }
    if (req.method !== 'POST') return Response.json({ error: 'method_not_allowed' }, { status: 405 })
    const who = await resolveIdentity(req)
    if (!who) return Response.json({ error: 'unauthenticated' }, { status: 401 })
    // A vote re-ranks shared knowledge: RBAC `update ai-knowledge`.
    const denied = await requirePermission(req, CONSOLE_PERMISSIONS.aiKnowledgeRate, { id: who })
    if (denied) return denied
    let body: { chunkIds?: unknown; helpful?: unknown }
    try {
      body = (await req.json()) as typeof body
    } catch {
      return Response.json({ error: 'invalid_json' }, { status: 400 })
    }
    const chunkIds = Array.isArray(body.chunkIds) ? body.chunkIds.filter((x): x is number => typeof x === 'number' && Number.isInteger(x)) : []
    if (!chunkIds.length) return Response.json({ error: 'chunk_ids_required' }, { status: 400 })
    const res = await adharAiFeedback({ chunk_ids: chunkIds.slice(0, 50), helpful: body.helpful !== false }, { bearer: who.token })
    return res.ok ? Response.json(res.data) : Response.json({ error: 'adhar_ai_unavailable', detail: res.error }, { status: 502 })
  }

  /*
   * Conversation history (per user, server-side) and the AI audit trail.
   * See threads.ts and audit.ts for scoping, bounds and who may read what.
   */
  if (name === 'threads' || name.startsWith('threads/')) {
    return handleThreads(req, name.slice('threads'.length))
  }
  if (name === 'audit') return handleAiAudit(req)
  // Governed MCP: registry, health and per-tool policy (mcp/handlers.ts).
  if (name === 'mcp' || name.startsWith('mcp/')) return handleMcp(req, name.slice('mcp'.length))

  // adhar-ai's approval gate: read a paused task, approve or decline its plan —
  // always as the caller (runtime-tasks.ts).
  if (name.startsWith('tasks/')) return handleRuntimeTask(req, name.slice('tasks/'.length))

  if (name !== 'run') {
    return Response.json({ error: 'unknown_ai_endpoint', endpoint: name }, { status: 404 })
  }
  if (req.method !== 'POST') {
    return Response.json({ error: 'method_not_allowed' }, { status: 405 })
  }
  if (!isAiConfigured()) {
    return Response.json({ error: 'ai_not_configured', hint: aiNotConfiguredReason() ?? 'set AI_BASE_URL / AI_MODEL' }, { status: 503 })
  }

  const identity = await resolveIdentity(req)
  if (!identity) return Response.json({ error: 'unauthenticated' }, { status: 401 })

  let input: unknown
  try {
    input = await req.json()
  } catch {
    return Response.json({ error: 'invalid_json' }, { status: 400 })
  }

  const auth = await getRequestUser(req)
  // Whose source the agent may read: the caller's organisation, as the caller.
  const ctx = await getRequestContext(req).catch(() => null)
  const live = ctx ? await sharedLiveGroups.get(ctx.user.id, 0).catch(() => null) : null
  const source = ctx
    ? {
      staff: (live ? isPlatformAdmin(live) : false),
      orgSlug: ctx.org?.slug ?? null,
      subject: ctx.user.id,
      email: ctx.user.email,
      username: (ctx.user as { username?: string }).username,
    }
    : undefined
  const res = runAgent(input, {
    identity,
    source,
    auditCaller: runAuditMeta(req, input, identity, ctx).caller,
    signal: req.signal,
    onComplete: ({ findings, agent }) => {
      // A run that reached a real conclusion is worth a notification — the
      // operator may have navigated away while it worked. Never let this
      // affect the stream.
      const notable = findings.filter((f) => f.severity === 'critical' || f.severity === 'warning')
      if (!notable.length || !auth) return
      void (async () => {
        try {
          const store = await openStore(auth.activeTenant)
          if (!store) return
          await emitNotification(
            store,
            {
              kind: 'insight',
              title: `${agent.name} agent found ${notable.length} issue${notable.length === 1 ? '' : 's'}`,
              description: notable[0].title,
              source: 'ai',
              href: '/',
              audience: [auth.user.id],
              at: new Date().toISOString(),
              prompt: `Summarise your last findings and what I should do first.`,
            },
            auth.user.id,
          )
        } catch {
          // notifications are best-effort
        }
      })()
    },
  })

  // Audit: run.started now, run.finished from the run's own event stream
  // (audit.ts). Only a run that actually streams is recorded; a rejected input
  // never started one.
  const audited = res.ok && res.body && res.headers.get('content-type')?.startsWith('text/event-stream')
    ? new Response(observeRun(res.body, runAuditMeta(req, input, identity, ctx)), { status: res.status, headers: res.headers })
    : res

  if (identity.refreshedCookie && audited.body) {
    const headers = new Headers(audited.headers)
    headers.append('set-cookie', identity.refreshedCookie)
    return new Response(audited.body, { status: audited.status, headers })
  }
  return audited
}

/** Who ran what, for the audit trail — identity from the session, never the body. */
function runAuditMeta(
  req: Request,
  input: unknown,
  identity: { user: { id: string; name: string; email: string } },
  ctx: { user: { id: string; name?: string; email?: string }; activeTenant: string; org: { slug: string } | null } | null,
) {
  const i = (input ?? {}) as { threadId?: unknown; runId?: unknown; forwardedProps?: Record<string, unknown> }
  const props = i.forwardedProps ?? {}
  const model = typeof props.model === 'string' && props.model ? props.model : getAiConfig()?.model
  return {
    caller: ctx
      ? { id: ctx.user.id, email: ctx.user.email ?? '', name: ctx.user.name ?? '', tenant: ctx.activeTenant, org: ctx.org?.slug ?? null }
      : { id: identity.user.id, email: identity.user.email, name: identity.user.name, tenant: '', org: null },
    req,
    threadId: typeof i.threadId === 'string' ? i.threadId.slice(0, 128) : '',
    runId: typeof i.runId === 'string' ? i.runId.slice(0, 128) : '',
    requestedAgent: typeof props.agent === 'string' ? props.agent.slice(0, 64) : undefined,
    ...(model ? { model: String(model).slice(0, 128) } : {}),
  }
}

function publicAgent(a: (typeof AGENTS)[number]) {
  return {
    id: a.id,
    name: a.name,
    description: a.description,
    accent: a.accent,
    icon: a.icon,
    starters: a.starters,
    tools: a.tools.length,
    /** True for agents handled by an external runtime rather than this loop. */
    delegated: Boolean(a.delegateTo),
  }
}

/**
 * The roster the UI may offer.
 *
 * An agent is listed only when the thing it reads actually exists, because a
 * choice in the switcher whose every message fails is worse than no choice:
 *
 *   • delegated agents ("Adhar AI") need `ADHAR_AI_URL`;
 *   • Review and Design read source, so they need Gitea — without it every
 *     one of their tools returns "not configured" and the agent can only
 *     apologise. The rest read the cluster through the gateway this handler
 *     has already checked, so they need no gate.
 */
function availableAgents() {
  const adharAi = isAdharAiConfigured()
  const source = giteaConn() !== null
  return AGENTS.filter((a) => {
    if (a.delegateTo === 'adhar-ai') return adharAi
    if (a.id === 'review' || a.id === 'design') return source
    return true
  })
}
