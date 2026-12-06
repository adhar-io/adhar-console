import { env } from '@adhar/utils'
import type { DocumentQuery } from '@adhar/db'
import { type AiCaller, callerIsPlatformAdmin, resolveAiCaller, withCookie } from './caller.ts'
import { type AiStore, openAiStore } from './history-store.ts'

/**
 * Append-only audit of Adhar AI activity.
 *
 *   POST /api/ai/audit   → record an approval decision (any signed-in user)
 *   GET  /api/ai/audit   → read the trail (platform admins only)
 *
 * What is recorded:
 *   run.started / run.finished — who, which agent (asked for / answered), which
 *     model, thread + run ids, the tools the run called, outcome, duration.
 *     Written by the BFF itself from the run's own event stream
 *     (`observeRun`), so a browser cannot skip or forge them.
 *   approval.decided — a page action the agent wanted (action, args, risk) and
 *     whether the operator approved it. The decision is made in the browser, so
 *     the browser reports it, but only the facts it alone knows: actor, tenant,
 *     time, IP and user agent are attached HERE from the session. A body that
 *     claims an actor is ignored, not trusted.
 *
 * Storage: Postgres `documents`, tenant `_ai` (a system tenant id — no
 * organisation can hold one, tenancy/directory.ts), kind `ai.audit`, one row
 * per event, never updated. Every event is also logged as one JSON line
 * (`kind: "ai.audit"`) so it reaches the log pipeline even with no database.
 * Retention: `AI_AUDIT_RETENTION_DAYS` (default 365), swept at most every 6 h.
 */

export const AI_AUDIT_TENANT = '_ai'
export const AI_AUDIT_KIND = 'ai.audit'

export type AiAuditType = 'run.started' | 'run.finished' | 'approval.decided' | 'mcp.call' | 'mcp.policy.changed'
export type RunOutcome = 'complete' | 'awaiting_tool' | 'error' | 'aborted'

/** What an event says about the activity — everything but the server-stamped facts. */
export type AiAuditPayload = {
  type: AiAuditType
  threadId?: string
  runId?: string
  agent?: { requested?: string; answered?: string }
  model?: string
  /** run.finished: the model that answered, when a completion failed over to the secondary. */
  modelAnswered?: string
  tools?: string[]
  toolCalls?: number
  outcome?: RunOutcome
  error?: string
  durationMs?: number
  /** approval.decided */
  action?: string
  title?: string
  risk?: 'read' | 'write' | 'destructive'
  toolCallId?: string
  args?: Record<string, unknown>
  approved?: boolean
  /**
   * mcp.call / mcp.policy.changed, and approval.decided for an MCP tool. Always
   * written by the BFF (ai/mcp/*), never accepted from a browser.
   */
  mcp?: {
    server: string
    tool: string
    mode?: 'auto' | 'approval'
    ok?: boolean
    durationMs?: number
    error?: string
    /** Why a call or decision was refused (forged/expired/replayed token, policy). */
    refused?: string
    policy?: Record<string, unknown>
  }
}

export type AiAuditEvent = AiAuditPayload & {
  at: string
  /** Server-attached, from the session. */
  actor: { id: string; email: string; name: string }
  /** The tenant (and organisation) the caller had active. */
  org: { tenant: string; slug: string | null }
  ip?: string
  userAgent?: string
}

const num = (name: string, dflt: number) => {
  const v = Number(env(name) ?? '')
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : dflt
}

export const AUDIT_LIMITS = {
  retentionDays: num('AI_AUDIT_RETENTION_DAYS', 365),
  /** Serialised page-action args kept per event; larger ones are summarised. */
  maxArgsBytes: 8 * 1024,
  maxTools: 64,
  /** Client-reported events per user per minute. */
  postsPerMinute: 120,
}

const SWEEP_EVERY_MS = 6 * 3_600_000
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const ACTION_RE = /^[a-z][a-z0-9_]{2,63}$/
const RISKS = new Set(['read', 'write', 'destructive'])

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** Stamp an event with the server-known facts. `partial` never supplies them. */
export function buildAuditEvent(
  caller: Pick<AiCaller, 'id' | 'email' | 'name' | 'tenant' | 'org'>,
  partial: AiAuditPayload,
  req?: Request,
  now = new Date(),
): AiAuditEvent {
  const ip = req?.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  const ua = req?.headers.get('user-agent')
  // Spread first, stamp after: whatever `partial` carried, these are ours.
  const event: AiAuditEvent = {
    ...partial,
    at: now.toISOString(),
    actor: { id: caller.id, email: caller.email, name: caller.name },
    org: { tenant: caller.tenant, slug: caller.org },
  }
  if (ip) event.ip = ip
  if (ua) event.userAgent = clip(ua, 300)
  return event
}

/** Bound page-action args: kept verbatim when small, otherwise a marker. */
export function boundArgs(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {}
  let text: string
  try {
    text = JSON.stringify(args)
  } catch {
    return { unserialisable: true }
  }
  const bytes = new TextEncoder().encode(text).length
  if (bytes <= AUDIT_LIMITS.maxArgsBytes) return JSON.parse(text) as Record<string, unknown>
  return { truncated: true, bytes, keys: Object.keys(args as Record<string, unknown>).slice(0, 32) }
}

export type ParsedClientEvent =
  | { ok: true; value: AiAuditPayload }
  | { ok: false; error: string }

/**
 * The only event a browser may report: an approval decision. Shape-checked
 * field by field and rebuilt from the checked fields only — nothing else in
 * the body (an `actor`, an `org`, a timestamp) survives.
 */
export function parseClientAuditEvent(body: unknown): ParsedClientEvent {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'event_must_be_object' }
  const b = body as Record<string, unknown>
  if (b.type !== 'approval.decided') return { ok: false, error: 'unsupported_type' }
  if (typeof b.action !== 'string' || !ACTION_RE.test(b.action)) return { ok: false, error: 'invalid_action' }
  if (typeof b.approved !== 'boolean') return { ok: false, error: 'approved_must_be_boolean' }
  if (typeof b.threadId !== 'string' || !ID_RE.test(b.threadId)) return { ok: false, error: 'invalid_thread_id' }
  if (b.toolCallId !== undefined && (typeof b.toolCallId !== 'string' || b.toolCallId.length > 200)) {
    return { ok: false, error: 'invalid_tool_call_id' }
  }
  if (b.risk !== undefined && (typeof b.risk !== 'string' || !RISKS.has(b.risk))) return { ok: false, error: 'invalid_risk' }
  if (b.args !== undefined && (typeof b.args !== 'object' || b.args === null || Array.isArray(b.args))) {
    return { ok: false, error: 'args_must_be_object' }
  }
  return {
    ok: true,
    value: {
      type: 'approval.decided',
      threadId: b.threadId,
      action: b.action,
      approved: b.approved,
      ...(typeof b.toolCallId === 'string' ? { toolCallId: b.toolCallId } : {}),
      ...(typeof b.risk === 'string' ? { risk: b.risk as AiAuditEvent['risk'] } : {}),
      ...(typeof b.title === 'string' ? { title: clip(b.title, 200) } : {}),
      args: boundArgs(b.args),
    },
  }
}

/* ─────────────────────────── writing ─────────────────────────── */

let lastSweep = 0

/** Test hook: forget when the retention sweep last ran. */
export function resetAuditSweep(): void {
  lastSweep = 0
}

/**
 * Append one event. Never throws and never blocks a run on the database: an
 * audit write that fails is logged, and the JSON log line is written first so
 * the event is not lost with it.
 */
export async function recordAiAudit(
  event: AiAuditEvent,
  openStore: () => Promise<AiStore | null> = openAiStore,
): Promise<boolean> {
  try {
    console.log(JSON.stringify({ ts: event.at, kind: 'ai.audit', ...event }))
  } catch {
    // never let logging break a request
  }
  try {
    const store = await openStore()
    if (!store) return false
    await store.put(AI_AUDIT_TENANT, AI_AUDIT_KIND, crypto.randomUUID(), event, event.actor.id)
    const now = Date.parse(event.at) || Date.now()
    if (now - lastSweep > SWEEP_EVERY_MS) {
      lastSweep = now
      const cutoff = new Date(now - AUDIT_LIMITS.retentionDays * 86_400_000)
      await store.purgeBefore(AI_AUDIT_TENANT, AI_AUDIT_KIND, cutoff, 'created')
    }
    return true
  } catch (e) {
    console.warn('[ai] audit write failed:', e instanceof Error ? e.message : e)
    return false
  }
}

/* ─────────────────────────── run observation ─────────────────────────── */

export interface RunAuditMeta {
  caller: Pick<AiCaller, 'id' | 'email' | 'name' | 'tenant' | 'org'>
  req?: Request
  threadId: string
  runId: string
  requestedAgent?: string
  model?: string
}

/**
 * Pass an AG-UI SSE body through untouched while noting what the run did, and
 * record `run.started` now and `run.finished` when the stream ends — however
 * it ends: RUN_FINISHED, RUN_ERROR, the server closing it, or the browser
 * going away (`aborted`).
 *
 * Only the few frames that matter are parsed (a cheap prefix test first): the
 * token-by-token text deltas, which are nearly all of a run, are not.
 */
export function observeRun(
  body: ReadableStream<Uint8Array>,
  meta: RunAuditMeta,
  record: (e: AiAuditEvent) => unknown = (e) => recordAiAudit(e),
  clock: () => number = Date.now,
): ReadableStream<Uint8Array> {
  const started = clock()
  const base = { threadId: meta.threadId, runId: meta.runId, ...(meta.model ? { model: meta.model } : {}) }
  void record(buildAuditEvent(meta.caller, { type: 'run.started', ...base, agent: { requested: meta.requestedAgent } }, meta.req))

  const tools: string[] = []
  let toolCalls = 0
  let answered: string | undefined
  let modelAnswered: string | undefined
  let outcome: RunOutcome | null = null
  let error: string | undefined
  let finished = false
  const decoder = new TextDecoder()
  let buf = ''

  const onFrame = (frame: string) => {
    const m = /^data: ?\{"type":"([A-Z_]+)"/.exec(frame)
    if (!m) return
    const type = m[1]
    if (type === 'TEXT_MESSAGE_CONTENT' || type === 'TOOL_CALL_ARGS') return
    if (type === 'STATE_DELTA' && !frame.includes('"/agent"')) return
    if (type === 'CUSTOM' && !frame.includes('"name":"adhar.model"')) return
    if (type !== 'TOOL_CALL_START' && type !== 'RUN_FINISHED' && type !== 'RUN_ERROR' && type !== 'STATE_SNAPSHOT' && type !== 'STATE_DELTA' && type !== 'CUSTOM') return
    let e: Record<string, unknown>
    try {
      e = JSON.parse(frame.replace(/^data: ?/, '')) as Record<string, unknown>
    } catch {
      return
    }
    if (type === 'TOOL_CALL_START' && typeof e.toolCallName === 'string') {
      toolCalls++
      if (!tools.includes(e.toolCallName) && tools.length < AUDIT_LIMITS.maxTools) tools.push(e.toolCallName)
    } else if (type === 'STATE_SNAPSHOT') {
      const id = ((e.snapshot as { agent?: { id?: unknown } } | undefined)?.agent?.id)
      if (typeof id === 'string') answered = id
    } else if (type === 'STATE_DELTA') {
      for (const op of (e.delta as Array<{ path?: string; value?: { id?: unknown } }>) ?? []) {
        if (op.path === '/agent' && typeof op.value?.id === 'string') answered = op.value.id
      }
    } else if (type === 'CUSTOM') {
      // agui/run.ts: a completion failed over to the secondary model.
      const v = e.value as { answered?: unknown } | undefined
      if (e.name === 'adhar.model' && typeof v?.answered === 'string') modelAnswered = clip(v.answered, 128)
    } else if (type === 'RUN_FINISHED') {
      const status = (e.result as { status?: unknown } | undefined)?.status
      outcome = status === 'awaiting_tool_result' ? 'awaiting_tool' : 'complete'
    } else if (type === 'RUN_ERROR') {
      outcome = 'error'
      if (typeof e.message === 'string') error = clip(e.message, 300)
    }
  }

  const scan = (chunk: Uint8Array | undefined, end = false) => {
    buf += chunk ? decoder.decode(chunk, { stream: !end }) : decoder.decode()
    let i: number
    while ((i = buf.indexOf('\n\n')) >= 0) {
      onFrame(buf.slice(0, i))
      buf = buf.slice(i + 2)
    }
    // A frame that never ends is not one we can read; do not hold it forever.
    if (buf.length > 1_000_000) buf = ''
  }

  const finish = (fallback: RunOutcome) => {
    if (finished) return
    finished = true
    void record(buildAuditEvent(meta.caller, {
      type: 'run.finished',
      ...base,
      agent: { requested: meta.requestedAgent, ...(answered ? { answered } : {}) },
      ...(modelAnswered ? { modelAnswered } : {}),
      tools,
      toolCalls,
      outcome: outcome ?? fallback,
      ...(error ? { error } : {}),
      durationMs: Math.max(0, clock() - started),
    }, meta.req))
  }

  const reader = body.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await reader.read()
        if (done) {
          scan(undefined, true)
          finish('aborted')
          controller.close()
          return
        }
        try {
          scan(value)
        } catch {
          // observation must never break the stream
        }
        controller.enqueue(value)
      } catch (e) {
        error ??= clip(e instanceof Error ? e.message : String(e), 300)
        finish('error')
        controller.error(e)
      }
    },
    cancel(reason) {
      finish('aborted')
      return reader.cancel(reason)
    },
  })
}

/* ─────────────────────────── HTTP ─────────────────────────── */

export interface AuditDeps {
  caller(req: Request): Promise<AiCaller | null>
  isPlatformAdmin(c: AiCaller): Promise<boolean>
  store(): Promise<AiStore | null>
  now(): Date
}

const DEFAULT_DEPS: AuditDeps = {
  caller: resolveAiCaller,
  isPlatformAdmin: callerIsPlatformAdmin,
  store: openAiStore,
  now: () => new Date(),
}

const posts = new Map<string, number[]>()
function postLimited(userId: string, now: number): boolean {
  const recent = (posts.get(userId) ?? []).filter((t) => now - t < 60_000)
  if (recent.length >= AUDIT_LIMITS.postsPerMinute) return true
  recent.push(now)
  if (posts.size > 10_000) posts.clear()
  posts.set(userId, recent)
  return false
}

const TYPES = new Set<AiAuditType>(['run.started', 'run.finished', 'approval.decided', 'mcp.call', 'mcp.policy.changed'])

/** The admin listing's filters, from query parameters. */
export function auditQuery(params: URLSearchParams): DocumentQuery {
  const limit = Math.min(Math.max(Number(params.get('limit') ?? '50') || 50, 1), 200)
  const offset = Math.max(Number(params.get('offset') ?? '0') || 0, 0)
  const equals: Array<{ path: string; value: string }> = []
  const type = params.get('type')
  if (type && TYPES.has(type as AiAuditType)) equals.push({ path: 'type', value: type })
  const user = params.get('user')?.trim()
  if (user) equals.push({ path: user.includes('@') ? 'actor.email' : 'actor.id', value: user })
  const org = params.get('org')?.trim()
  if (org) equals.push({ path: 'org.slug', value: org })
  const thread = params.get('thread')?.trim()
  if (thread) equals.push({ path: 'threadId', value: thread })
  const q = params.get('q')?.trim()
  const from = params.get('from') ?? undefined
  const to = params.get('to') ?? undefined
  const iso = (s?: string) => (s && Number.isFinite(Date.parse(s)) ? new Date(s).toISOString() : undefined)
  return {
    equals,
    ...(q ? { search: { text: q, paths: ['actor.email', 'actor.name', 'action', 'title', 'threadId', 'model', 'agent.answered', 'error', 'mcp.tool', 'mcp.server'] } } : {}),
    ...(iso(from) || iso(to) ? { range: { from: iso(from), to: iso(to) } } : {}),
    sort: { direction: 'desc' },
    limit,
    offset,
  }
}

export async function handleAiAudit(req: Request, overrides: Partial<AuditDeps> = {}): Promise<Response> {
  const deps: AuditDeps = { ...DEFAULT_DEPS, ...overrides }
  const caller = await deps.caller(req)
  if (!caller) return Response.json({ error: 'unauthenticated' }, { status: 401 })
  const reply = (body: unknown, status = 200) => withCookie(Response.json(body, { status }), caller.refreshedCookie)
  const method = req.method.toUpperCase()

  if (method === 'POST') {
    if (postLimited(caller.id, deps.now().getTime())) return reply({ error: 'rate_limited' }, 429)
    let body: unknown
    try {
      body = await req.json()
    } catch {
      return reply({ error: 'invalid_json' }, 400)
    }
    const parsed = parseClientAuditEvent(body)
    if (!parsed.ok) return reply({ error: parsed.error }, 400)
    const event = buildAuditEvent(caller, parsed.value, req, deps.now())
    const stored = await recordAiAudit(event, deps.store)
    return reply({ ok: true, stored }, 202)
  }

  if (method === 'GET') {
    if (!(await deps.isPlatformAdmin(caller))) {
      return reply({ error: 'requires_platform_admin', detail: 'Only platform admins can read the AI audit trail.' }, 403)
    }
    const store = await deps.store().catch(() => null)
    if (!store) return reply({ error: 'store_unavailable', detail: 'the AI audit trail needs the console database' }, 503)
    const page = await store.query(AI_AUDIT_TENANT, AI_AUDIT_KIND, auditQuery(new URL(req.url).searchParams))
    return reply({ items: page.items.map((d) => ({ id: d.id, ...d.data })), total: page.total })
  }

  return reply({ error: 'method_not_allowed' }, 405)
}
