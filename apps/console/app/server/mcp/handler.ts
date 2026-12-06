import { env } from '@adhar/utils'
import { getServerAuthConfig } from '@adhar/auth/server'
import { originOk } from '../k8s/gateway.ts'
import { executeTool as defaultExecuteTool, type ToolResult } from '../ai/tools.ts'
import type { GitCaller } from '../ai/git-tools.ts'
import type { K8sIdentity } from '../k8s/gateway.ts'
import { giteaConn } from '../gitea-auth.ts'
import { type AiAuditEvent, buildAuditEvent, recordAiAudit } from '../ai/audit.ts'
import { type RunTrace, startRunTrace, type StartRunTrace, toolResultError } from '../ai/telemetry/langfuse.ts'
import { redactObject, redactText } from '../support/redact.ts'
import { Concurrency, RateLimiter } from '../bots/guard.ts'
import { type McpConfig, readMcpConfig } from './config.ts'
import {
  authenticate,
  defaultVerifyToken,
  type McpPrincipal,
  protectedResourceMetadata,
  resourceMetadataUrl,
  type VerifyToken,
  wwwAuthenticate,
} from './auth.ts'
import { defaultResolveCaller, type ResolveCaller, type ResolvedCaller } from './caller.ts'
import { getPrompt, listPrompts, type McpTool, readResource, RESOURCES, validateArgs, visibleTools } from './catalog.ts'
import {
  ALL_VERSIONS,
  classify,
  decodeHeaderValue,
  ERR,
  isLegacyVersion,
  isModernVersion,
  type JsonRpcId,
  type JsonRpcRequest,
  LATEST_LEGACY_VERSION,
  LEGACY_VERSIONS,
  META,
  NAMED_METHODS,
  rpcError,
  rpcResult,
} from './protocol.ts'
import { type SessionClaims, SessionManager } from './session.ts'

/**
 * The Adhar platform as an MCP server — `POST /api/mcp` (Streamable HTTP).
 *
 * Who it is for: MCP hosts outside the console (Claude Code, Cursor, VS Code,
 * other teams' agents) that should use the platform's capabilities with the
 * CALLER's own identity and permissions — never the console's.
 *
 * Request pipeline (every step fails closed):
 *
 *   1. MCP_SERVER_ENABLED=true, else 404 — the surface does not exist.
 *   2. Origin (DNS-rebinding guard): a browser Origin must be the console's
 *      own or listed in MCP_ALLOWED_ORIGINS, else 403.
 *   3. Bearer token: the BFF's verifier + audience (RFC 8707) + client/scope
 *      policy, else 401/403 with a WWW-Authenticate pointing at the RFC 9728
 *      metadata so the host can run the OAuth flow against Keycloak.
 *   4. Per-user request rate limit; body size cap; JSON-RPC shape.
 *   5. Era: modern (2026-07-28, per-request `_meta`, header/body agreement
 *      checked) or legacy (initialize → signed Mcp-Session-Id bound to the
 *      token's subject and client).
 *   6. tools/call: allow/deny policy, per-user + per-client rate limits,
 *      process-wide + per-user concurrency, argument validation, execution AS
 *      THE CALLER with a deadline, secret redaction of the result, an audit
 *      record and a trace span.
 */

export interface McpDeps {
  config: () => McpConfig
  verifyToken: VerifyToken
  resolveCaller: ResolveCaller
  executeTool: (name: string, argsJson: string, identity: K8sIdentity, source?: GitCaller) => Promise<ToolResult>
  gitAvailable: () => boolean
  audit: (event: AiAuditEvent) => unknown
  trace: (init: StartRunTrace) => RunTrace
  now: () => number
  /** How long a subscriptions/listen stream stays open before a graceful close. */
  listenMaxMs: number
  keepaliveMs: number
}

const SERVER_INFO = () => ({ name: 'adhar-console', title: 'Adhar Platform', version: env('ADHAR_CONSOLE_VERSION') ?? 'dev' })

const INSTRUCTIONS = [
  'Adhar platform tools (Kubernetes, Argo CD, the platform knowledge graph and Gitea source).',
  'Every call runs with YOUR identity and permissions; you can never see more than you could in the Adhar Console.',
  'Read-only: nothing can be changed through this server. propose_change returns a proposal for a human to apply.',
  'Start from graph_overview ("what is wrong right now") or graph_search (find a thing by name), then graph_node for context;',
  'use the k8s_* tools for logs, events and full manifests of the specific objects the graph identified.',
].join(' ')

const LIST_TTL_MS = 300_000
const MAX_LISTEN_PER_USER = 2

function defaultConfig(): McpConfig {
  let cfg: ReturnType<typeof getServerAuthConfig> = null
  try {
    cfg = getServerAuthConfig()
  } catch {
    cfg = null
  }
  return readMcpConfig({ issuer: cfg?.issuer ?? null, publicUrl: cfg?.publicUrl ?? null })
}

/** Per-key in-flight counter (per-user concurrency). */
class KeyedConcurrency {
  #active = new Map<string, number>()
  tryAcquire(key: string, max: number): (() => void) | null {
    const n = this.#active.get(key) ?? 0
    if (n >= max) return null
    this.#active.set(key, n + 1)
    let done = false
    return () => {
      if (done) return
      done = true
      const left = (this.#active.get(key) ?? 1) - 1
      if (left <= 0) this.#active.delete(key)
      else this.#active.set(key, left)
    }
  }
}

const enc = new TextEncoder()

async function sha256Hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)))
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Stable JSON (sorted keys) so equal arguments hash equally. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`
  }
  return JSON.stringify(v) ?? 'null'
}

const b64u = (s: string) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
function fromB64u(s: string): string | null {
  try {
    return atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4))
  } catch {
    return null
  }
}

function encodeCursor(kind: string, offset: number): string {
  return b64u(JSON.stringify({ k: kind, o: offset }))
}
function decodeCursor(kind: string, cursor: unknown): number | null {
  if (cursor === undefined || cursor === null) return 0
  if (typeof cursor !== 'string' || cursor.length > 200) return null
  const raw = fromB64u(cursor)
  if (!raw) return null
  try {
    const c = JSON.parse(raw) as { k?: unknown; o?: unknown }
    return c.k === kind && typeof c.o === 'number' && Number.isInteger(c.o) && c.o >= 0 ? c.o : null
  } catch {
    return null
  }
}

/** The MCP result for one executed tool: redacted text, structured content where the result is JSON, isError. */
export function shapeToolResult(tool: McpTool, r: ToolResult): { content: Array<{ type: 'text'; text: string }>; structuredContent?: unknown; isError: boolean } {
  const err = toolResultError(r.content)
  if (err) return { content: [{ type: 'text', text: redactText(err) }], isError: true }
  if (tool.name === 'propose_change' && r.proposal) {
    const structured = {
      status: 'proposed_for_human_review',
      applied: false,
      summary: redactText(String(r.proposal.summary ?? '')),
      manifest: redactObject(r.proposal.manifest ?? null),
      howToApply: 'Not applied. Review it in the Adhar Console or commit it through a GitOps pull request; the MCP server has no write path.',
    }
    return { content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured, isError: false }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(r.content)
  } catch {
    parsed = undefined
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const p = parsed as Record<string, unknown>
    // An apiserver Status failure (403 Forbidden, 404 NotFound) is an error, not data.
    if (p.kind === 'Status' && p.status === 'Failure') {
      const msg = `${p.code ?? ''} ${p.reason ?? 'Failure'}: ${p.message ?? ''}`.trim()
      return { content: [{ type: 'text', text: redactText(msg) }], isError: true }
    }
    const structured = redactObject(p)
    return { content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured, isError: false }
  }
  return { content: [{ type: 'text', text: redactText(r.content) }], isError: false }
}

type Era = { era: 'modern'; version: string } | { era: 'legacy'; version: string; sessionId: string; session: SessionClaims }

class HttpReply {
  constructor(
    readonly status: number,
    readonly body: unknown,
    readonly headers: Record<string, string> = {},
  ) {}
}

export interface McpServer {
  handleMcp(req: Request): Promise<Response>
  handleMetadata(req: Request): Response
}

export function createMcpServer(overrides: Partial<McpDeps> = {}): McpServer {
  const d: McpDeps = {
    config: defaultConfig,
    verifyToken: defaultVerifyToken,
    resolveCaller: defaultResolveCaller,
    executeTool: (n, a, i, s) => defaultExecuteTool(n, a, i, s),
    gitAvailable: () => giteaConn() !== null,
    audit: (e) => recordAiAudit(e),
    trace: startRunTrace,
    now: Date.now,
    listenMaxMs: 15 * 60_000,
    keepaliveMs: 20_000,
    ...overrides,
  }
  const limiter = new RateLimiter(d.now)
  const global = new Concurrency()
  const perUser = new KeyedConcurrency()
  const listens = new KeyedConcurrency()
  let sessions: { secret: string | null; mgr: SessionManager } | null = null
  const sessionMgr = (cfg: McpConfig) => {
    if (!sessions || sessions.secret !== cfg.sessionSecret) {
      sessions = { secret: cfg.sessionSecret, mgr: new SessionManager(cfg.sessionSecret, d.now) }
    }
    return sessions.mgr
  }

  /* ───────────── response helpers ───────────── */

  function corsHeaders(req: Request, cfg: McpConfig): Record<string, string> {
    const origin = req.headers.get('origin')
    if (!origin || !cfg.allowedOrigins.has(origin)) return {}
    return {
      'access-control-allow-origin': origin,
      'access-control-expose-headers': 'Mcp-Session-Id, WWW-Authenticate, Retry-After',
      vary: 'Origin',
    }
  }

  function respond(req: Request, cfg: McpConfig, r: HttpReply): Response {
    const headers = new Headers({ 'cache-control': 'no-store', ...corsHeaders(req, cfg), ...r.headers })
    if (r.body === null || r.body === undefined) return new Response(null, { status: r.status, headers })
    headers.set('content-type', 'application/json')
    return new Response(JSON.stringify(r.body), { status: r.status, headers })
  }

  function originAllowed(req: Request, cfg: McpConfig): boolean {
    const origin = req.headers.get('origin')
    if (!origin) return true
    if (cfg.allowedOrigins.has(origin)) return true
    return originOk(req)
  }

  /* ───────────── audit + trace ───────────── */

  async function recordCall(o: {
    req: Request
    p: McpPrincipal
    caller: ResolvedCaller | null
    tool: string
    args: unknown
    outcome: 'ok' | 'tool_error' | 'denied' | 'invalid_args' | 'rate_limited' | 'timeout' | 'error'
    error?: string
    latencyMs: number
    version: string
    sessionId?: string
    callId: string
  }) {
    try {
      const argsSha256 = await sha256Hex(canonical(o.args ?? {}))
      const base = buildAuditEvent(
        { id: o.p.sub, email: o.p.email, name: o.p.name, tenant: o.caller?.tenant ?? '', org: o.caller?.org ?? null },
        {
          type: 'run.finished',
          threadId: o.sessionId ? `mcp-session:${o.sessionId.slice(0, 24)}` : `mcp:${o.p.clientId}`.slice(0, 128),
          runId: o.callId,
          agent: { requested: 'mcp', answered: `mcp:${o.p.clientId}`.slice(0, 64) },
          tools: [o.tool.slice(0, 128)],
          toolCalls: o.outcome === 'ok' || o.outcome === 'tool_error' || o.outcome === 'timeout' ? 1 : 0,
          outcome: o.outcome === 'ok' ? 'complete' : 'error',
          ...(o.error ? { error: o.error.slice(0, 500) } : {}),
          durationMs: o.latencyMs,
          args: { sha256: argsSha256 },
        },
        o.req,
        new Date(d.now()),
      )
      // Extra, MCP-specific fields ride along on the same append-only record
      // (and its JSON log line) — `kind: ai.audit`, `source: mcp`.
      const event = Object.assign(base, {
        source: 'mcp',
        mcp: {
          client: o.p.clientId,
          tool: o.tool,
          argsSha256,
          outcome: o.outcome,
          latencyMs: o.latencyMs,
          protocolVersion: o.version,
        },
      })
      await d.audit(event)
    } catch {
      // audit must never break a call
    }
  }

  /* ───────────── method implementations ───────────── */

  type Ctx = {
    req: Request
    cfg: McpConfig
    p: McpPrincipal
    era: Era
    rpc: JsonRpcRequest
  }

  const capabilities = (era: Era['era']) =>
    era === 'modern'
      ? { tools: { listChanged: false }, prompts: { listChanged: false }, resources: { listChanged: false } }
      : { tools: { listChanged: false }, prompts: { listChanged: false }, resources: { subscribe: false, listChanged: false } }

  function paginate<T>(kind: string, items: T[], cursor: unknown, pageSize: number): { page: T[]; nextCursor?: string } | null {
    const off = decodeCursor(kind, cursor)
    if (off === null || off > items.length) return null
    const page = items.slice(off, off + pageSize)
    const next = off + pageSize < items.length ? encodeCursor(kind, off + pageSize) : undefined
    return { page, ...(next ? { nextCursor: next } : {}) }
  }

  /** Wrap a result for the era: modern adds resultType, serverInfo and (for lists) cache hints. */
  function ok(ctx: Ctx, result: Record<string, unknown>, cache?: { ttlMs: number; scope: 'public' | 'private' }): HttpReply {
    if (ctx.era.era === 'legacy') return new HttpReply(200, rpcResult(ctx.rpc.id, result))
    const meta = { ...(result._meta as Record<string, unknown> | undefined), [META.serverInfo]: SERVER_INFO() }
    return new HttpReply(
      200,
      rpcResult(ctx.rpc.id, {
        resultType: 'complete',
        ...result,
        ...(cache ? { ttlMs: cache.ttlMs, cacheScope: cache.scope } : {}),
        _meta: meta,
      }),
    )
  }

  function fail(ctx: Ctx, code: number, message: string, data?: unknown): HttpReply {
    // Modern: unknown methods are 404 so a client can tell them from a legacy server's 404.
    const status = ctx.era.era === 'modern' && code === ERR.METHOD_NOT_FOUND ? 404 : 200
    return new HttpReply(status, rpcError(ctx.rpc.id, code, message, data))
  }

  function tooMany(id: JsonRpcId | null, what: string, retryAfter: number): HttpReply {
    return new HttpReply(429, rpcError(id, ERR.RATE_LIMITED, `Rate limit exceeded: ${what}`, { retryAfterSeconds: retryAfter }), {
      'retry-after': String(retryAfter),
    })
  }

  async function callTool(ctx: Ctx): Promise<HttpReply | Response> {
    const { req, cfg, p, rpc, era } = ctx
    const params = rpc.params ?? {}
    const name = params.name
    const args = params.arguments ?? {}
    const callId = crypto.randomUUID()
    const started = d.now()
    const sessionId = era.era === 'legacy' ? era.sessionId : undefined
    const base = { req, p, args, version: era.version, sessionId, callId }
    if (typeof name !== 'string' || !name || name.length > 128) return fail(ctx, ERR.INVALID_PARAMS, 'params.name must be a tool name')
    // Limits first: probing for tools that do not exist spends the same budget as calling them.
    if (!limiter.take(`u:${p.sub}`, cfg.rate.userPerMin)) {
      void recordCall({ ...base, caller: null, tool: name, outcome: 'rate_limited', error: 'per-user tool rate', latencyMs: 0 })
      return tooMany(rpc.id, 'tool calls per user', Math.ceil(60 / cfg.rate.userPerMin))
    }
    if (!limiter.take(`c:${p.clientId}`, cfg.rate.clientPerMin)) {
      void recordCall({ ...base, caller: null, tool: name, outcome: 'rate_limited', error: 'per-client tool rate', latencyMs: 0 })
      return tooMany(rpc.id, 'tool calls per client', Math.ceil(60 / cfg.rate.clientPerMin))
    }
    const tool = visibleTools(cfg, { gitAvailable: d.gitAvailable() }).find((t) => t.name === name)
    if (!tool) {
      void recordCall({ ...base, caller: null, tool: name, outcome: 'denied', error: 'unknown or not permitted', latencyMs: 0 })
      return fail(ctx, ERR.INVALID_PARAMS, `Unknown tool: ${name}`)
    }
    const problem = validateArgs(tool, args)
    if (problem) {
      void recordCall({ ...base, caller: null, tool: name, outcome: 'invalid_args', error: problem, latencyMs: 0 })
      return ok(ctx, { content: [{ type: 'text', text: `Invalid arguments: ${problem}` }], isError: true })
    }
    const releaseGlobal = global.tryAcquire(cfg.maxConcurrent)
    if (!releaseGlobal) return tooMany(rpc.id, 'server is at its concurrent tool-call limit', 2)
    const releaseUser = perUser.tryAcquire(p.sub, cfg.maxConcurrentPerUser)
    if (!releaseUser) {
      releaseGlobal()
      return tooMany(rpc.id, 'too many concurrent tool calls for this user', 2)
    }
    const release = () => {
      releaseUser()
      releaseGlobal()
    }

    const argsJson = JSON.stringify(args)
    const run = async (): Promise<Record<string, unknown>> => {
      let caller: ResolvedCaller | null = null
      const trace = d.trace({
        threadId: sessionId ?? `mcp:${p.clientId}`,
        runId: callId,
        agentId: 'mcp',
        agentName: `MCP · ${p.clientId}`,
        user: p.email || p.sub,
        input: `${name} ${argsJson}`,
      })
      const span = trace.tool(name, { toolCallId: callId, args: argsJson, location: 'server' })
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        caller = await d.resolveCaller(p, req)
        const work = d.executeTool(name, argsJson, caller.identity, caller.source)
        // Concurrency is released when the work really ends, not at the deadline.
        work.finally(release).catch(() => {})
        const timeout = new Promise<'timeout'>((res) => {
          timer = setTimeout(() => res('timeout'), cfg.toolTimeoutMs)
        })
        const r = await Promise.race([work, timeout])
        const latencyMs = d.now() - started
        if (r === 'timeout') {
          const msg = `Tool ${name} did not finish within ${cfg.toolTimeoutMs} ms`
          span.end({ error: msg })
          trace.end({ error: msg })
          void recordCall({ ...base, caller, tool: name, outcome: 'timeout', error: msg, latencyMs })
          return { content: [{ type: 'text', text: msg }], isError: true }
        }
        const shaped = shapeToolResult(tool, r)
        const errText = shaped.isError ? shaped.content[0]?.text : undefined
        span.end({ output: shaped.content[0]?.text, error: errText })
        trace.end({ output: shaped.isError ? undefined : `${name} ok`, error: errText })
        void recordCall({ ...base, caller, tool: name, outcome: shaped.isError ? 'tool_error' : 'ok', error: errText, latencyMs })
        return shaped
      } catch (e) {
        release()
        const msg = e instanceof Error ? e.message : String(e)
        span.end({ error: msg })
        trace.end({ error: msg })
        void recordCall({ ...base, caller, tool: name, outcome: 'error', error: msg, latencyMs: d.now() - started })
        return { content: [{ type: 'text', text: `Tool ${name} failed: ${redactText(msg)}` }], isError: true }
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }

    // Streaming: a caller that asked for progress (and accepts SSE) gets an
    // SSE response — a progress notification now, keep-alives while the tool
    // runs (so idle-timeout proxies do not cut a slow call), then the result.
    const meta = (params._meta ?? {}) as Record<string, unknown>
    const token = meta.progressToken
    const wantsStream = (typeof token === 'string' || typeof token === 'number') &&
      (req.headers.get('accept') ?? '').includes('text/event-stream')
    if (!wantsStream) {
      const result = await run()
      return ok(ctx, result)
    }
    return sse(req, cfg, async (send, closed) => {
      send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: 0, total: 1, message: `Running ${name}` } })
      const ka = setInterval(() => send(null), d.keepaliveMs)
      try {
        const result = await run()
        if (closed()) return
        send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: 1, total: 1 } })
        send(ok(ctx, result).body)
      } finally {
        clearInterval(ka)
      }
    })
  }

  /** An SSE response scoped to one request. `send(null)` writes a keep-alive comment. */
  function sse(
    req: Request,
    cfg: McpConfig,
    body: (send: (msg: unknown) => void, closed: () => boolean) => Promise<void>,
  ): Response {
    let closed = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (msg: unknown) => {
          if (closed) return
          try {
            controller.enqueue(enc.encode(msg === null ? ':\n\n' : `event: message\ndata: ${JSON.stringify(msg)}\n\n`))
          } catch {
            closed = true
          }
        }
        req.signal?.addEventListener('abort', () => {
          closed = true
        })
        body(send, () => closed).finally(() => {
          if (!closed) {
            closed = true
            try {
              controller.close()
            } catch { /* already closed */ }
          }
        })
      },
      cancel() {
        closed = true
      },
    })
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        'x-accel-buffering': 'no',
        ...corsHeaders(req, cfg),
      },
    })
  }

  function listen(ctx: Ctx): HttpReply | Response {
    const { req, cfg, p, rpc } = ctx
    const acquired = listens.tryAcquire(p.sub, MAX_LISTEN_PER_USER)
    if (!acquired) return tooMany(rpc.id, 'too many open subscriptions for this user', 30)
    const release: () => void = acquired
    const subMeta = { [META.subscriptionId]: rpc.id }
    return sse(req, cfg, (send, closed) =>
      new Promise<void>((resolve) => {
        // Nothing here changes at runtime (no listChanged), so the agreed
        // filter is empty; the stream exists so a client that opens one gets
        // a conforming acknowledgment and a graceful close.
        send({ jsonrpc: '2.0', method: 'notifications/subscriptions/acknowledged', params: { _meta: subMeta, notifications: {} } })
        const ka = setInterval(() => {
          if (closed()) return finish()
          send(null)
        }, d.keepaliveMs)
        const end = setTimeout(() => {
          send(rpcResult(rpc.id, { resultType: 'complete', _meta: { ...subMeta, [META.serverInfo]: SERVER_INFO() } }))
          finish()
        }, d.listenMaxMs)
        function finish() {
          clearInterval(ka)
          clearTimeout(end)
          release()
          resolve()
        }
        req.signal?.addEventListener('abort', finish)
      })
    )
  }

  async function dispatch(ctx: Ctx): Promise<HttpReply | Response> {
    const { cfg, rpc, era } = ctx
    const params = rpc.params ?? {}
    const tools = () => visibleTools(cfg, { gitAvailable: d.gitAvailable() })
    switch (rpc.method) {
      case 'server/discover':
        if (era.era !== 'modern') break
        return ok(ctx, {
          supportedVersions: [...ALL_VERSIONS],
          capabilities: capabilities('modern'),
          instructions: INSTRUCTIONS,
        }, { ttlMs: 3_600_000, scope: 'private' })
      case 'ping':
        if (era.era !== 'legacy') break
        return ok(ctx, {})
      case 'tools/list': {
        const pg = paginate('tools', tools(), params.cursor, cfg.pageSize)
        if (!pg) return fail(ctx, ERR.INVALID_PARAMS, 'Invalid cursor')
        return ok(ctx, { tools: pg.page, ...(pg.nextCursor ? { nextCursor: pg.nextCursor } : {}) }, { ttlMs: LIST_TTL_MS, scope: 'private' })
      }
      case 'tools/call':
        return await callTool(ctx)
      case 'prompts/list': {
        const pg = paginate('prompts', listPrompts(), params.cursor, cfg.pageSize)
        if (!pg) return fail(ctx, ERR.INVALID_PARAMS, 'Invalid cursor')
        return ok(ctx, { prompts: pg.page, ...(pg.nextCursor ? { nextCursor: pg.nextCursor } : {}) }, { ttlMs: LIST_TTL_MS, scope: 'private' })
      }
      case 'prompts/get': {
        if (typeof params.name !== 'string') return fail(ctx, ERR.INVALID_PARAMS, 'params.name must be a prompt name')
        const args = params.arguments && typeof params.arguments === 'object' ? params.arguments as Record<string, unknown> : undefined
        const got = getPrompt(params.name, args, tools())
        if (!got) return fail(ctx, ERR.INVALID_PARAMS, `Unknown prompt: ${params.name}`)
        return ok(ctx, got)
      }
      case 'resources/list': {
        const pg = paginate('resources', RESOURCES, params.cursor, cfg.pageSize)
        if (!pg) return fail(ctx, ERR.INVALID_PARAMS, 'Invalid cursor')
        return ok(ctx, { resources: pg.page, ...(pg.nextCursor ? { nextCursor: pg.nextCursor } : {}) }, { ttlMs: LIST_TTL_MS, scope: 'private' })
      }
      case 'resources/templates/list':
        return ok(ctx, { resourceTemplates: [] }, { ttlMs: LIST_TTL_MS, scope: 'private' })
      case 'resources/read': {
        if (typeof params.uri !== 'string') return fail(ctx, ERR.INVALID_PARAMS, 'params.uri must be a string')
        const text = readResource(params.uri, cfg, tools())
        // 2026-07-28: resource not found is -32602 (2025-11-25 and earlier used -32002).
        if (text === null) return fail(ctx, era.era === 'modern' ? ERR.INVALID_PARAMS : -32002, `Resource not found: ${params.uri}`, { uri: params.uri })
        return ok(ctx, { contents: [{ uri: params.uri, mimeType: 'application/json', text }] }, { ttlMs: 60_000, scope: 'private' })
      }
      case 'subscriptions/listen':
        if (era.era !== 'modern') break
        return listen(ctx)
    }
    return fail(ctx, ERR.METHOD_NOT_FOUND, `Method not found: ${rpc.method}`)
  }

  /* ───────────── era handling ───────────── */

  /** 2026-07-28 request validation: `_meta`, version, and header/body agreement. */
  function checkModern(req: Request, method: string, params: Record<string, unknown>, id: JsonRpcId | null, isNotification: boolean): HttpReply | string {
    const meta = params._meta as Record<string, unknown>
    const version = meta[META.protocolVersion]
    if (!isModernVersion(version)) {
      return new HttpReply(400, rpcError(id, ERR.UNSUPPORTED_VERSION, 'Unsupported protocol version', { supported: [...ALL_VERSIONS], requested: version }))
    }
    if (isNotification) return version
    const hv = req.headers.get('mcp-protocol-version')
    if (hv !== version) {
      return new HttpReply(400, rpcError(id, ERR.HEADER_MISMATCH, hv ? `Header mismatch: MCP-Protocol-Version '${hv}' does not match body '${version}'` : 'Header mismatch: MCP-Protocol-Version header is required'))
    }
    const hm = req.headers.get('mcp-method')
    if (hm !== method) {
      return new HttpReply(400, rpcError(id, ERR.HEADER_MISMATCH, hm ? `Header mismatch: Mcp-Method '${hm}' does not match body '${method}'` : 'Header mismatch: Mcp-Method header is required'))
    }
    const field = NAMED_METHODS[method]
    if (field) {
      const raw = req.headers.get('mcp-name')
      const decoded = raw === null ? null : decodeHeaderValue(raw)
      const bodyVal = params[field]
      if (decoded === null || typeof bodyVal !== 'string' || decoded !== bodyVal) {
        return new HttpReply(400, rpcError(id, ERR.HEADER_MISMATCH, raw === null ? 'Header mismatch: Mcp-Name header is required' : `Header mismatch: Mcp-Name does not match params.${field}`))
      }
    }
    const caps = meta[META.clientCapabilities]
    if (!caps || typeof caps !== 'object' || Array.isArray(caps)) {
      return new HttpReply(400, rpcError(id, ERR.INVALID_PARAMS, `Missing required _meta field ${META.clientCapabilities}`))
    }
    return version
  }

  async function handlePost(req: Request, cfg: McpConfig, p: McpPrincipal): Promise<HttpReply | Response> {
    const ct = req.headers.get('content-type') ?? ''
    if (!/^application\/json\b/i.test(ct)) {
      return new HttpReply(415, rpcError(null, ERR.INVALID_REQUEST, 'Content-Type must be application/json'))
    }
    const declared = Number(req.headers.get('content-length') ?? '')
    if (Number.isFinite(declared) && declared > cfg.maxBodyBytes) {
      return new HttpReply(413, rpcError(null, ERR.INVALID_REQUEST, `Request body exceeds ${cfg.maxBodyBytes} bytes`))
    }
    let text: string
    try {
      text = await readCapped(req, cfg.maxBodyBytes)
    } catch (e) {
      if (e instanceof TooLarge) return new HttpReply(413, rpcError(null, ERR.INVALID_REQUEST, `Request body exceeds ${cfg.maxBodyBytes} bytes`))
      return new HttpReply(400, rpcError(null, ERR.PARSE, 'Could not read request body'))
    }
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      return new HttpReply(400, rpcError(null, ERR.PARSE, 'Parse error'))
    }
    const msg = classify(body)
    const sessionHeader = req.headers.get('mcp-session-id')
    if (msg.kind === 'invalid') return new HttpReply(400, rpcError(msg.id, ERR.INVALID_REQUEST, `Invalid Request: ${msg.reason}`))
    if (msg.kind === 'response') {
      // We never send requests to clients; a stray response is acknowledged and dropped.
      return new HttpReply(sessionHeader ? 202 : 400, sessionHeader ? null : rpcError(null, ERR.INVALID_REQUEST, 'Clients must not send responses'))
    }
    const m = msg.msg
    const params = m.params ?? {}
    const id = msg.kind === 'request' ? msg.msg.id : null
    const meta = params._meta
    const hasModernMeta = !!meta && typeof meta === 'object' && !Array.isArray(meta) &&
      META.protocolVersion in (meta as Record<string, unknown>)

    // ── legacy handshake ──
    if (m.method === 'initialize' && !hasModernMeta) {
      if (msg.kind !== 'request') return new HttpReply(400, rpcError(null, ERR.INVALID_REQUEST, 'initialize must be a request'))
      const requested = params.protocolVersion
      const version = isLegacyVersion(requested) ? requested : LATEST_LEGACY_VERSION
      const sid = await sessionMgr(cfg).issue({ sub: p.sub, client: p.clientId, version }, cfg.sessionTtlSeconds)
      return new HttpReply(
        200,
        rpcResult(msg.msg.id, { protocolVersion: version, capabilities: capabilities('legacy'), serverInfo: SERVER_INFO(), instructions: INSTRUCTIONS }),
        { 'mcp-session-id': sid },
      )
    }

    let era: Era
    if (hasModernMeta) {
      const v = checkModern(req, m.method, params, id, msg.kind === 'notification')
      if (v instanceof HttpReply) return v
      era = { era: 'modern', version: v }
      // A session header from an older client is ignored in the modern era.
    } else if (sessionHeader) {
      const s = await sessionMgr(cfg).verify(sessionHeader)
      // Bound to the token's subject AND client: a leaked id is useless to anyone else.
      if (!s || s.sub !== p.sub || s.client !== p.clientId) {
        return new HttpReply(404, rpcError(id, ERR.INVALID_REQUEST, 'Session not found or expired; send initialize again'))
      }
      const hv = req.headers.get('mcp-protocol-version')
      if (hv !== null && hv !== s.version && !isLegacyVersion(hv)) {
        return new HttpReply(400, rpcError(id, ERR.INVALID_REQUEST, `Unsupported MCP-Protocol-Version: ${hv}`, { supported: [...LEGACY_VERSIONS] }))
      }
      era = { era: 'legacy', version: s.version, sessionId: sessionHeader, session: s }
    } else {
      const hv = req.headers.get('mcp-protocol-version')
      if (isModernVersion(hv) && msg.kind === 'request') {
        return new HttpReply(400, rpcError(id, ERR.INVALID_PARAMS, `Missing required _meta field ${META.protocolVersion}`))
      }
      return new HttpReply(400, rpcError(id, ERR.INVALID_REQUEST, 'Bad Request: no valid Mcp-Session-Id; send initialize first'))
    }

    if (msg.kind === 'notification') return new HttpReply(202, null)
    return await dispatch({ req, cfg, p, era, rpc: msg.msg })
  }

  async function handleDelete(req: Request, cfg: McpConfig, p: McpPrincipal): Promise<HttpReply> {
    const sid = req.headers.get('mcp-session-id')
    if (!sid) return new HttpReply(400, rpcError(null, ERR.INVALID_REQUEST, 'Mcp-Session-Id header required'))
    const mgr = sessionMgr(cfg)
    const s = await mgr.verify(sid)
    if (!s || s.sub !== p.sub || s.client !== p.clientId) return new HttpReply(404, rpcError(null, ERR.INVALID_REQUEST, 'Session not found'))
    mgr.revoke(sid, s.exp)
    return new HttpReply(204, null)
  }

  /* ───────────── entry points ───────────── */

  async function handleMcp(req: Request): Promise<Response> {
    const cfg = d.config()
    if (!cfg.enabled) return Response.json({ error: 'not_found' }, { status: 404 })
    const method = req.method.toUpperCase()

    if (!originAllowed(req, cfg)) {
      return respond(req, cfg, new HttpReply(403, rpcError(null, ERR.INVALID_REQUEST, 'Origin not allowed')))
    }
    if (method === 'OPTIONS') {
      const origin = req.headers.get('origin')
      if (!origin || !cfg.allowedOrigins.has(origin)) return respond(req, cfg, new HttpReply(204, null))
      return respond(req, cfg, new HttpReply(204, null, {
        'access-control-allow-methods': 'POST, DELETE, OPTIONS',
        'access-control-allow-headers':
          'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id, X-Adhar-Org',
        'access-control-max-age': '600',
      }))
    }
    if (method !== 'POST' && method !== 'DELETE') {
      // No standalone GET stream (removed in 2026-07-28; optional before it).
      return respond(req, cfg, new HttpReply(405, null, { allow: 'POST, DELETE, OPTIONS' }))
    }

    const auth = await authenticate(req, cfg, d.verifyToken)
    if (!auth.ok) {
      const headers: Record<string, string> = {}
      if (auth.status !== 503) headers['www-authenticate'] = wwwAuthenticate(cfg, { error: auth.error, description: auth.description, scope: auth.scope })
      return respond(req, cfg, new HttpReply(auth.status, { error: auth.error ?? (auth.status === 503 ? 'unavailable' : 'unauthorized'), error_description: auth.description }, headers))
    }
    const p = auth.principal
    if (!limiter.take(`r:${p.sub}`, cfg.rate.requestsPerMin)) {
      return respond(req, cfg, tooMany(null, 'requests per user', Math.ceil(60 / cfg.rate.requestsPerMin)))
    }

    try {
      const out = method === 'DELETE' ? await handleDelete(req, cfg, p) : await handlePost(req, cfg, p)
      return out instanceof Response ? out : respond(req, cfg, out)
    } catch (e) {
      console.error('[mcp] unhandled error:', e instanceof Error ? e.message : e)
      return respond(req, cfg, new HttpReply(500, rpcError(null, ERR.INTERNAL, 'Internal error')))
    }
  }

  /** RFC 9728 metadata: `/.well-known/oauth-protected-resource[/api/mcp]`. Public, cacheable. */
  function handleMetadata(req: Request): Response {
    const cfg = d.config()
    if (!cfg.enabled) return Response.json({ error: 'not_found' }, { status: 404 })
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS' }
    const method = req.method.toUpperCase()
    if (method === 'OPTIONS') return new Response(null, { status: 204, headers: cors })
    if (method !== 'GET' && method !== 'HEAD') return new Response(null, { status: 405, headers: { allow: 'GET, HEAD, OPTIONS' } })
    const doc = protectedResourceMetadata(cfg)
    if (!doc) return Response.json({ error: 'not_configured', error_description: 'Authorization server or resource URI not configured' }, { status: 503, headers: cors })
    // Only the metadata URL that belongs to this resource (or the root) answers.
    const path = new URL(req.url).pathname
    const own = new URL(resourceMetadataUrl(cfg.resource!)).pathname
    if (path !== own && path !== '/.well-known/oauth-protected-resource') return Response.json({ error: 'not_found' }, { status: 404 })
    return Response.json(doc, { headers: { ...cors, 'cache-control': 'public, max-age=300' } })
  }

  return { handleMcp, handleMetadata }
}

class TooLarge extends Error {}

async function readCapped(req: Request, max: number): Promise<string> {
  if (!req.body) return ''
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel().catch(() => {})
      throw new TooLarge()
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.byteLength
  }
  return new TextDecoder().decode(out)
}

/* ───────────── process-wide instance for server.ts ───────────── */

let server: McpServer | null = null
const instance = () => (server ??= createMcpServer())

/** `/api/mcp` */
export function handleMcp(req: Request): Promise<Response> {
  return instance().handleMcp(req)
}

/** `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/api/mcp` */
export function handleMcpResourceMetadata(req: Request): Response {
  return instance().handleMetadata(req)
}
