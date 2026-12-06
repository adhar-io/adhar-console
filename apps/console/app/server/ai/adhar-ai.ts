import { env } from '@adhar/utils'

/**
 * Client for **adhar-ai**, the platform's agentic runtime.
 *
 * The console already runs agents of its own: a tool loop against an
 * OpenAI-compatible endpoint, with read-only tools scoped to the signed-in
 * user, streamed to the browser as AG-UI. That stays. adhar-ai is a different
 * thing and worth having alongside it — a governed runtime with its own tool
 * contract, retrieval grounding, operators that react to cluster events, and
 * one structural guarantee the console's own loop cannot make:
 *
 *   **Read tools read. Write tools open a pull request. Nothing applies to a
 *   cluster.** That is enforced at adhar-ai's source level, not by prompting.
 *
 * So the integration is delegation, not duplication: a run addressed to the
 * `adhar-ai` agent is handed to the runtime whole, and its answer is
 * translated into the same AG-UI events every other agent emits. The browser
 * cannot tell the difference, which is the point — one protocol, one surface.
 *
 * **Identity travels with the request.** adhar-ai resolves a Principal from the
 * caller's bearer token and pins autonomy to what that principal is allowed
 * (`ceiling`). Forwarding the console's own credential would collapse every
 * user into one identity and hand anonymous callers the runtime's authority, so
 * the SIGNED-IN USER's access token goes instead — the same token the console
 * already forwards to the apiserver for per-user RBAC.
 *
 *   ADHAR_AI_URL   e.g. http://adhar-ai-runtime.adhar-system.svc.cluster.local:8080
 */

/**
 * The autonomy ladder, exactly as adhar-ai defines it
 * (`runtime/autonomy.py: LADDER`). Authority only ever narrows as it flows: the
 * ConfigMap sets a ceiling, a request may ask for LESS, and an unauthenticated
 * or non-write-group caller is pinned lower still. Sending a value outside this
 * set is an error there, not a silent downgrade — hence the exact spelling,
 * hyphens included.
 */
export const AUTONOMY_LADDER = ['read-only', 'suggest', 'approve-to-apply', 'scoped'] as const
export type Autonomy = (typeof AUTONOMY_LADDER)[number]

/**
 * One tool the runtime called.
 *
 * Field names verified against a live run, not guessed: adhar-ai emits
 * `{tool, args, decision}` — NOT the OpenAI-shaped `{name, arguments, result}`
 * an LLM tool call uses. `decision` is the outcome ("ok", "error", or a policy
 * refusal), and there is no result payload: the transcript records what was
 * asked and how it went, not what came back.
 */
export interface AdharAiToolCall {
  tool?: string
  args?: Record<string, unknown>
  decision?: string
  [k: string]: unknown
}

export interface AdharAiPullRequest {
  url?: string
  title?: string
  repo?: string
  branch?: string
  number?: number
  [k: string]: unknown
}

/** The `/chat` payload — `AgentResult.as_dict()` plus the route's additions. */
export interface AdharAiResult {
  kind: 'answer' | 'proposed' | 'budget_exhausted' | 'error'
  text: string
  pull_requests: AdharAiPullRequest[]
  tool_calls: AdharAiToolCall[]
  steps: number
  audit_id: string
  error: string
  /** First heading of each retrieved document the answer was grounded on. */
  grounded_on?: string[]
  /**
   * Ids of the knowledge chunks behind `grounded_on`. Posting them back to
   * `/feedback` with a verdict is how the store learns which chunks are worth
   * ranking — the closed loop, and the reason the ids ride on every answer.
   */
  grounding_chunk_ids?: number[]
  principal?: {
    subject?: string
    method?: string
    authenticated?: boolean
    groups?: string[]
    write_allowed?: boolean
  }
  autonomy?: Autonomy
}

export interface AdharAiFinding {
  id?: string
  operator?: string
  severity?: string
  title?: string
  summary?: string
  created_at?: string
  [k: string]: unknown
}

export interface AdharAiRuntimeConfig {
  operators?: Record<string, { autonomy?: string; allowedTools?: string[] }>
  mcpServers?: unknown
  [k: string]: unknown
}

function baseUrl(): string | null {
  const raw = env('ADHAR_AI_URL')?.replace(/\/+$/, '')
  return raw || null
}

export function isAdharAiConfigured(): boolean {
  return baseUrl() !== null
}

/**
 * Timeout for a full agentic run.
 *
 * Generous on purpose: an adhar-ai run is a multi-step tool loop against a real
 * cluster, not one completion, and cutting it off at a typical HTTP default
 * would fail exactly the useful investigations. Still bounded, so a wedged
 * runtime surfaces as an error rather than a stream that never ends.
 */
const RUN_TIMEOUT_MS = 180_000
const META_TIMEOUT_MS = 10_000

async function call<T>(
  path: string,
  init: RequestInit & { bearer?: string; timeoutMs?: number },
): Promise<{ ok: true; data: T } | { ok: false; status: number; error: string }> {
  const base = baseUrl()
  if (!base) return { ok: false, status: 0, error: 'adhar-ai is not configured (ADHAR_AI_URL)' }

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), init.timeoutMs ?? META_TIMEOUT_MS)
  // Honour a caller's cancellation too — a closed browser tab should not leave
  // a three-minute request running server-side.
  init.signal?.addEventListener('abort', () => ctrl.abort(), { once: true })

  try {
    const res = await fetch(`${base}${path}`, {
      ...init,
      signal: ctrl.signal,
      headers: {
        accept: 'application/json',
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...(init.bearer ? { authorization: `Bearer ${init.bearer}` } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
    })
    const text = await res.text()
    if (!res.ok) {
      // FastAPI puts the useful part in `detail`; fall back to the raw body.
      let detail = text.slice(0, 400)
      try {
        const parsed = JSON.parse(text) as { detail?: unknown }
        if (parsed.detail) detail = typeof parsed.detail === 'string' ? parsed.detail : JSON.stringify(parsed.detail)
      } catch { /* not JSON — the raw body is the best we have */ }
      return { ok: false, status: res.status, error: detail || `HTTP ${res.status}` }
    }
    return { ok: true, data: (text ? JSON.parse(text) : {}) as T }
  } catch (e) {
    const aborted = (e as Error)?.name === 'AbortError' || (e as Error)?.name === 'TimeoutError'
    return {
      ok: false,
      status: 0,
      error: aborted ? 'adhar-ai did not answer in time' : `adhar-ai unreachable: ${(e as Error).message}`,
    }
  } finally {
    clearTimeout(timer)
  }
}

/** Run one agentic turn. `bearer` is the signed-in user's access token. */
export function adharAiChat(
  body: { prompt: string; autonomy?: Autonomy; model?: string; session?: string; user?: string },
  opts: { bearer?: string; signal?: AbortSignal } = {},
) {
  return call<AdharAiResult>('/chat', {
    method: 'POST',
    body: JSON.stringify(body),
    bearer: opts.bearer,
    signal: opts.signal,
    timeoutMs: RUN_TIMEOUT_MS,
  })
}

/* ─────────────────────────── streaming (AG-UI) ─────────────────────────── */

/**
 * The runtime's streaming surface: `POST /agui`, an AG-UI `RunAgentInput` in
 * and AG-UI events out over SSE — the same governed run as `/chat`, with
 * steps, tool calls and tokens as they happen. Older runtimes do not have it;
 * a 404/405 is remembered for a while so every turn does not pay a failed
 * round trip before falling back to `/chat`.
 */
const CAPABILITY_TTL_MS = 10 * 60_000
let aguiUnsupportedUntil = 0

/** Forget what was learned about the runtime's endpoints (tests; a rollout). */
export function resetAdharAiCapabilities(): void {
  aguiUnsupportedUntil = 0
}

export interface AdharAiRunInput {
  threadId: string
  runId: string
  messages: Array<{ id: string; role: 'user'; content: string }>
  forwardedProps: { autonomy?: Autonomy; model?: string; agent?: string; user?: string }
}

export type AdharAiEvent = { type: string; [k: string]: unknown }

export type AdharAiStreamOpen =
  | { ok: true; events: AsyncGenerator<AdharAiEvent> }
  | { ok: false; status: number; error: string; unsupported?: boolean }

/**
 * Open a streamed run. `timeoutMs` caps the WHOLE run, not the time to first
 * byte: a stream that keeps sending is still bounded, exactly as the `/chat`
 * request was.
 */
export async function adharAiStream(
  input: AdharAiRunInput,
  opts: { bearer?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<AdharAiStreamOpen> {
  const base = baseUrl()
  if (!base) return { ok: false, status: 0, error: 'adhar-ai is not configured (ADHAR_AI_URL)' }
  if (Date.now() < aguiUnsupportedUntil) {
    return { ok: false, status: 404, unsupported: true, error: 'adhar-ai has no streaming endpoint' }
  }

  const ctrl = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    ctrl.abort()
  }, opts.timeoutMs ?? RUN_TIMEOUT_MS)
  const onAbort = () => ctrl.abort()
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  const cleanup = () => {
    clearTimeout(timer)
    opts.signal?.removeEventListener('abort', onAbort)
  }

  let res: Response
  try {
    res = await fetch(`${base}/agui`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        accept: 'text/event-stream',
        'content-type': 'application/json',
        ...(opts.bearer ? { authorization: `Bearer ${opts.bearer}` } : {}),
      },
      body: JSON.stringify({ ...input, state: {}, tools: [], context: [] }),
    })
  } catch (e) {
    cleanup()
    return {
      ok: false,
      status: 0,
      error: timedOut ? 'adhar-ai did not answer in time' : `adhar-ai unreachable: ${(e as Error).message}`,
    }
  }

  if (res.status === 404 || res.status === 405) {
    cleanup()
    await res.body?.cancel().catch(() => {})
    aguiUnsupportedUntil = Date.now() + CAPABILITY_TTL_MS
    return { ok: false, status: res.status, unsupported: true, error: 'adhar-ai has no streaming endpoint' }
  }
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '')
    cleanup()
    let detail = text.slice(0, 400)
    try {
      const parsed = JSON.parse(text) as { detail?: unknown }
      if (parsed.detail) detail = typeof parsed.detail === 'string' ? parsed.detail : JSON.stringify(parsed.detail)
    } catch { /* not JSON */ }
    return { ok: false, status: res.status, error: detail || `HTTP ${res.status}` }
  }

  const body = res.body
  async function* read(): AsyncGenerator<AdharAiEvent> {
    const reader = body.pipeThrough(new TextDecoderStream()).getReader()
    let buf = ''
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buf += value
        let at: number
        while ((at = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, at)
          buf = buf.slice(at + 2)
          // `: keepalive` comments and anything else without data are skipped.
          const data = frame.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n')
          if (!data) continue
          try {
            const event = JSON.parse(data) as AdharAiEvent
            if (event && typeof event.type === 'string') yield event
          } catch { /* a malformed frame is dropped, not fatal */ }
        }
      }
    } catch (e) {
      if (timedOut) throw new Error('adhar-ai did not finish in time')
      throw e
    } finally {
      cleanup()
      // A consumer that stops early (or a run that ended) must not leave the
      // runtime streaming into a socket nobody reads: it cancels its run when
      // the connection closes.
      reader.cancel().catch(() => {})
      if (!ctrl.signal.aborted) ctrl.abort()
    }
  }
  return { ok: true, events: read() }
}

/* ─────────────────────────── tasks / approvals ─────────────────────────── */

/** A task as the runtime reports it (`Task.as_dict()`). */
export interface AdharAiTask {
  id: string
  state: string
  agent?: string
  autonomy?: string
  prompt?: string
  result?: string
  error?: string
  waiting_on?: string
  plan?: Array<{ description: string; done?: boolean }>
  artifacts?: AdharAiPullRequest[]
  [k: string]: unknown
}

/** Task ids are `task-<hex>`; anything else never reaches the runtime's URL. */
export const TASK_ID = /^task-[a-z0-9]{4,64}$/

/** Read one task — how an approved plan's progress is followed. */
export function adharAiTask(id: string, opts: { bearer?: string } = {}) {
  return call<AdharAiTask>(`/tasks/${encodeURIComponent(id)}`, { method: 'GET', bearer: opts.bearer })
}

/**
 * Approve or decline a plan a task is waiting on. The CALLER's bearer, always:
 * the runtime releases a plan only for a write-capable principal, and that
 * decision must be about the person who clicked, never about the console.
 */
export function adharAiDecideTask(
  id: string,
  body: { approve: boolean; note?: string },
  opts: { bearer?: string } = {},
) {
  return call<AdharAiTask>(`/tasks/${encodeURIComponent(id)}/approve`, {
    method: 'POST',
    body: JSON.stringify({ approve: body.approve, note: (body.note ?? '').slice(0, 500) }),
    bearer: opts.bearer,
  })
}

/** Operators and MCP servers the runtime has loaded. */
export function adharAiRuntimeConfig(opts: { bearer?: string } = {}) {
  return call<AdharAiRuntimeConfig>('/config', { method: 'GET', bearer: opts.bearer })
}

/** Findings the operators have produced (newest first). */
export function adharAiFindings(opts: { bearer?: string; limit?: number; operator?: string } = {}) {
  const q = new URLSearchParams()
  if (opts.limit) q.set('limit', String(opts.limit))
  if (opts.operator) q.set('operator', opts.operator)
  const qs = q.toString()
  return call<{ findings?: AdharAiFinding[]; items?: AdharAiFinding[] }>(
    `/findings${qs ? `?${qs}` : ''}`,
    { method: 'GET', bearer: opts.bearer },
  )
}

/** Liveness, for the config endpoint's status pill. */
export async function adharAiHealthy(): Promise<boolean> {
  const res = await call<unknown>('/healthz', { method: 'GET', timeoutMs: 4_000 })
  return res.ok
}

/**
 * What the runtime is made of right now — `/healthz`, which is derived from
 * LIVE MCP sessions rather than start-up state, so a tool server that died
 * shows as unreachable instead of connected-but-failing.
 */
export interface AdharAiHealth {
  status?: string
  autonomy_default?: string
  operators?: string[]
  mcp_servers_connected?: string[]
  mcp_servers_unreachable?: Record<string, string>
  tools?: string[]
  rag?: string
  auth?: unknown
  findings_held?: number
  [k: string]: unknown
}

export function adharAiHealth() {
  return call<AdharAiHealth>('/healthz', { method: 'GET', timeoutMs: 4_000 })
}

/* ─────────────────────────── knowledge ─────────────────────────── */

/** One retrieved chunk, as `/knowledge/search` returns it. */
export interface AdharAiKnowledgeHit {
  chunk_id: number
  source: string
  kind: string
  origin: string
  retrieval: string
  score: number
  text: string
}

export interface AdharAiKnowledgeStats {
  mode?: string
  sources?: string[]
  lastRefresh?: string | null
  lexicalChunks?: number
  [k: string]: unknown
}

/** Knowledge-base size, mode (pgvector / lexical / none) and last refresh. */
export function adharAiKnowledgeStats(opts: { bearer?: string } = {}) {
  return call<AdharAiKnowledgeStats>('/knowledge', { method: 'GET', bearer: opts.bearer })
}

/**
 * Retrieve grounding WITHOUT running the agent — "what does the platform know
 * about X" at a fraction of a run's cost, and the way to check what an agent
 * was given when an answer disappoints.
 */
export function adharAiKnowledgeSearch(
  body: { query: string; k?: number; kinds?: string[] },
  opts: { bearer?: string } = {},
) {
  return call<{ query: string; mode: string; hits: AdharAiKnowledgeHit[] }>('/knowledge/search', {
    method: 'POST',
    body: JSON.stringify({ query: body.query, k: body.k ?? 6, kinds: body.kinds ?? [] }),
    bearer: opts.bearer,
  })
}

/**
 * Add something a human learned to the knowledge base — indexed at once, not
 * at the next sweep. Not a platform write: it touches the agent's own store,
 * never a cluster or a repository.
 */
export function adharAiAddNote(
  body: { title: string; body: string; kind?: 'note' | 'runbook' | 'incident'; tags?: string[] },
  opts: { bearer?: string } = {},
) {
  return call<Record<string, unknown>>('/knowledge', {
    method: 'POST',
    body: JSON.stringify({ title: body.title, body: body.body, kind: body.kind ?? 'note', tags: body.tags ?? [] }),
    bearer: opts.bearer,
  })
}

/** Say whether an answer's grounding helped. Bounded server-side: one vote nudges, never buries. */
export function adharAiFeedback(body: { chunk_ids: number[]; helpful: boolean }, opts: { bearer?: string } = {}) {
  return call<{ updated: number; helpful: boolean }>('/feedback', {
    method: 'POST',
    body: JSON.stringify(body),
    bearer: opts.bearer,
  })
}
