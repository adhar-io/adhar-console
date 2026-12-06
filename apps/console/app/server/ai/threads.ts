import { env } from '@adhar/utils'
import { personalTenantId } from '../tenancy/entitlement.ts'
import { type AiCaller, resolveAiCaller, withCookie } from './caller.ts'
import { type AiStore, openAiStore } from './history-store.ts'

/**
 * Adhar AI conversation history, server-side and per user.
 *
 *   GET    /api/ai/threads        → { owner, threads: ThreadSummary[], limits }
 *   GET    /api/ai/threads/<id>   → { thread }
 *   PUT    /api/ai/threads/<id>   → { ok, savedAt }      body: { thread }
 *   DELETE /api/ai/threads/<id>   → { ok }
 *   DELETE /api/ai/threads        → { ok, removed }      (clear all)
 *
 * SCOPING. Threads live under the caller's PERSONAL tenant (`_u_<sha256(sub)>`,
 * tenancy/entitlement.ts), derived from the session subject on every request.
 * No route takes a user or tenant from the browser, so there is no parameter a
 * caller could change to reach someone else's threads — another user's id
 * simply is not addressable. `ai.*` kinds are also reserved in `/api/store`
 * (api-handlers.ts), so the generic document store cannot read or write them.
 *
 * BOUNDS. One thread ≤ `maxBytes` serialised and ≤ `maxMessages` entries; at
 * most `maxThreads` per user (oldest beyond that are dropped on write); threads
 * not written for `retentionDays` are purged. All overridable by env.
 */

export const THREAD_KIND = 'ai.thread'

const num = (name: string, dflt: number) => {
  const v = Number(env(name) ?? '')
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : dflt
}

export const THREAD_LIMITS = {
  maxThreads: num('AI_THREAD_MAX_PER_USER', 100),
  maxMessages: num('AI_THREAD_MAX_MESSAGES', 300),
  maxBytes: num('AI_THREAD_MAX_BYTES', 512 * 1024),
  retentionDays: num('AI_THREAD_RETENTION_DAYS', 90),
  titleMax: 200,
}

/** Client-chosen thread id (`thread_<ts36>_<rand>` today). */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const DAY_MS = 86_400_000
/** Clock skew tolerated on a client `updatedAt` before it is clamped to now. */
const FUTURE_SKEW_MS = 5 * 60_000

export interface StoredThread extends Record<string, unknown> {
  id: string
  title: string
  agentId: string
  createdAt: string
  updatedAt: string
  messageCount: number
  /** The tenant the caller had active when the thread was last saved. */
  org: string
  messages: Array<Record<string, unknown>>
}

export interface ThreadSummary {
  id: string
  title: string
  agentId: string
  createdAt: string
  /** The conversation's own last-change time — what clients merge on. */
  updatedAt: string
  messageCount: number
  /** When the server last stored it. */
  savedAt: string
}

const SUMMARY_FIELDS = ['title', 'agentId', 'createdAt', 'updatedAt', 'messageCount']

export type SanitizeResult =
  | { ok: true; thread: StoredThread }
  | { ok: false; status: 400 | 413; error: string; detail?: string }

const isoOr = (v: unknown, dflt: string): string => {
  if (typeof v !== 'string') return dflt
  const t = Date.parse(v)
  return Number.isFinite(t) ? new Date(t).toISOString() : dflt
}

/**
 * Validate and normalise a thread the browser wants stored. Messages are kept
 * as the client shaped them (tool calls, generative UI, grounding) — the
 * console renders them, nothing on the server interprets them — but each must
 * at least be a message, and the whole thing is size-bounded.
 */
export function sanitizeThread(raw: unknown, id: string, tenant: string, now = new Date()): SanitizeResult {
  if (!ID_RE.test(id)) return { ok: false, status: 400, error: 'invalid_id' }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, status: 400, error: 'thread_must_be_object' }
  const t = raw as Record<string, unknown>
  if (t.id !== undefined && t.id !== id) return { ok: false, status: 400, error: 'id_mismatch' }
  if (!Array.isArray(t.messages)) return { ok: false, status: 400, error: 'messages_must_be_array' }
  if (t.messages.length > THREAD_LIMITS.maxMessages) {
    return { ok: false, status: 413, error: 'thread_too_long', detail: `at most ${THREAD_LIMITS.maxMessages} messages` }
  }
  const messages: Array<Record<string, unknown>> = []
  for (const m of t.messages) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) return { ok: false, status: 400, error: 'invalid_message' }
    const msg = m as Record<string, unknown>
    if (typeof msg.id !== 'string' || (msg.role !== 'user' && msg.role !== 'assistant') || typeof msg.content !== 'string') {
      return { ok: false, status: 400, error: 'invalid_message', detail: 'each message needs id, role (user|assistant) and content' }
    }
    // A saved message is never mid-stream.
    const { streaming: _s, ...rest } = msg
    messages.push(rest)
  }
  const nowIso = now.toISOString()
  let updatedAt = isoOr(t.updatedAt, nowIso)
  if (Date.parse(updatedAt) > now.getTime() + FUTURE_SKEW_MS) updatedAt = nowIso
  const title = (typeof t.title === 'string' && t.title.trim() ? t.title.trim() : 'Conversation').slice(0, THREAD_LIMITS.titleMax)
  const thread: StoredThread = {
    id,
    title,
    agentId: typeof t.agentId === 'string' ? t.agentId.slice(0, 64) : '',
    createdAt: isoOr(t.createdAt, updatedAt),
    updatedAt,
    messageCount: messages.length,
    org: tenant,
    messages,
  }
  const bytes = new TextEncoder().encode(JSON.stringify(thread)).length
  if (bytes > THREAD_LIMITS.maxBytes) {
    return { ok: false, status: 413, error: 'thread_too_large', detail: `${bytes} bytes; the limit is ${THREAD_LIMITS.maxBytes}` }
  }
  return { ok: true, thread }
}

/** The client-facing thread (server bookkeeping stripped). */
function publicThread(data: Record<string, unknown>) {
  const { org: _org, messageCount: _n, ...rest } = data
  return rest
}

export interface ThreadDeps {
  caller(req: Request): Promise<AiCaller | null>
  store(): Promise<AiStore | null>
  now(): Date
}

const DEFAULT_DEPS: ThreadDeps = { caller: resolveAiCaller, store: openAiStore, now: () => new Date() }

const json = (body: unknown, status = 200) => Response.json(body, { status })

/** Drop what retention says must go: expired threads, then the oldest beyond the cap. */
export async function pruneThreads(store: AiStore, tenant: string, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - THREAD_LIMITS.retentionDays * DAY_MS)
  let removed = await store.purgeBefore(tenant, THREAD_KIND, cutoff, 'updated')
  const all = await store.summaries(tenant, THREAD_KIND, [], THREAD_LIMITS.maxThreads * 2)
  if (all.length > THREAD_LIMITS.maxThreads) {
    removed += await store.remove(tenant, THREAD_KIND, all.slice(THREAD_LIMITS.maxThreads).map((s) => s.id))
  }
  return removed
}

export async function handleThreads(req: Request, rest: string, overrides: Partial<ThreadDeps> = {}): Promise<Response> {
  const deps: ThreadDeps = { ...DEFAULT_DEPS, ...overrides }
  const caller = await deps.caller(req)
  if (!caller) return json({ error: 'unauthenticated' }, 401)
  const reply = (body: unknown, status = 200) => withCookie(json(body, status), caller.refreshedCookie)

  const id = rest.replace(/^\/+|\/+$/g, '')
  if (id && !ID_RE.test(id)) return reply({ error: 'invalid_id' }, 400)
  const method = req.method.toUpperCase()

  const store = await deps.store().catch(() => null)
  if (!store) return reply({ error: 'store_unavailable', detail: 'conversation history needs the console database' }, 503)

  // The one place a thread's owner is decided: the session's own subject.
  const tenant = await personalTenantId(caller.id)
  const now = deps.now()
  const cutoff = now.getTime() - THREAD_LIMITS.retentionDays * DAY_MS

  try {
    if (!id) {
      if (method === 'GET') {
        await store.purgeBefore(tenant, THREAD_KIND, new Date(cutoff), 'updated')
        const rows = await store.summaries(tenant, THREAD_KIND, SUMMARY_FIELDS, THREAD_LIMITS.maxThreads)
        const threads: ThreadSummary[] = rows
          .filter((r) => Date.parse(r.updatedAt) >= cutoff)
          .map((r) => ({
            id: r.id,
            title: typeof r.fields.title === 'string' ? r.fields.title : 'Conversation',
            agentId: typeof r.fields.agentId === 'string' ? r.fields.agentId : '',
            createdAt: typeof r.fields.createdAt === 'string' ? r.fields.createdAt : r.createdAt,
            updatedAt: typeof r.fields.updatedAt === 'string' ? r.fields.updatedAt : r.updatedAt,
            messageCount: typeof r.fields.messageCount === 'number' ? r.fields.messageCount : 0,
            savedAt: r.updatedAt,
          }))
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        return reply({ owner: tenant, threads, limits: THREAD_LIMITS })
      }
      if (method === 'DELETE') {
        const all = await store.summaries(tenant, THREAD_KIND, [], THREAD_LIMITS.maxThreads * 2)
        const removed = await store.remove(tenant, THREAD_KIND, all.map((s) => s.id))
        return reply({ ok: true, removed })
      }
      return reply({ error: 'method_not_allowed' }, 405)
    }

    if (method === 'GET') {
      const doc = await store.get(tenant, THREAD_KIND, id)
      if (!doc || Date.parse(doc.updatedAt) < cutoff) return reply({ error: 'not_found' }, 404)
      return reply({ thread: publicThread(doc.data) })
    }

    if (method === 'PUT') {
      // Refuse a body bigger than any valid thread before parsing it.
      const declared = Number(req.headers.get('content-length') ?? '0')
      if (declared > THREAD_LIMITS.maxBytes * 2) return reply({ error: 'thread_too_large' }, 413)
      let body: unknown
      try {
        body = await req.json()
      } catch {
        return reply({ error: 'invalid_json' }, 400)
      }
      const raw = body && typeof body === 'object' && 'thread' in body ? (body as { thread: unknown }).thread : body
      const clean = sanitizeThread(raw, id, caller.tenant, now)
      if (!clean.ok) return reply({ error: clean.error, ...(clean.detail ? { detail: clean.detail } : {}) }, clean.status)
      const saved = await store.put(tenant, THREAD_KIND, id, clean.thread, caller.id)
      await pruneThreads(store, tenant, now).catch((e) => console.warn('[ai] thread retention sweep failed:', e))
      return reply({ ok: true, savedAt: saved.updatedAt })
    }

    if (method === 'DELETE') {
      const removed = await store.remove(tenant, THREAD_KIND, [id])
      return reply({ ok: removed > 0 }, removed > 0 ? 200 : 404)
    }
    return reply({ error: 'method_not_allowed' }, 405)
  } catch (e) {
    console.warn('[ai] thread store error:', e instanceof Error ? e.message : e)
    return reply({ error: 'store_error' }, 502)
  }
}
