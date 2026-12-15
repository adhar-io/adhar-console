import { EventType } from '@ag-ui/core'
import type {
  BaseEvent,
  CustomEvent as AguiCustomEvent,
  RunErrorEvent,
  RunFinishedEvent,
  RunStartedEvent,
  StateDeltaEvent,
  StateSnapshotEvent,
  StepFinishedEvent,
  StepStartedEvent,
  TextMessageContentEvent,
  TextMessageEndEvent,
  TextMessageStartEvent,
  ToolCallArgsEvent,
  ToolCallEndEvent,
  ToolCallResultEvent,
  ToolCallStartEvent,
} from '@ag-ui/core'

/**
 * AG-UI client transport for Adhar AI.
 *
 * The console's BFF (`POST /api/ai/run`) is an AG-UI server: it takes a
 * `RunAgentInput` and streams canonical AG-UI events over SSE. This module is
 * the browser half — it posts the input and yields typed events.
 *
 * We use the protocol's own `EventType` enum and event types rather than
 * re-declaring them, so a protocol upgrade surfaces as a type error here
 * instead of a silently ignored event at runtime. We do NOT use
 * `@ag-ui/client`'s `HttpAgent`: it brings an rxjs + protobuf runtime for a
 * transport we need to control anyway (same-origin cookie auth, the console's
 * 401 → re-login handling, and abort on panel close).
 */

/** The subset of AG-UI events this console reacts to. */
export type AguiEvent =
  | RunStartedEvent
  | RunFinishedEvent
  | RunErrorEvent
  | StepStartedEvent
  | StepFinishedEvent
  | TextMessageStartEvent
  | TextMessageContentEvent
  | TextMessageEndEvent
  | ToolCallStartEvent
  | ToolCallArgsEvent
  | ToolCallEndEvent
  | ToolCallResultEvent
  | StateSnapshotEvent
  | StateDeltaEvent
  | AguiCustomEvent

/** A message in AG-UI's canonical shape — what we send back on a resume. */
export interface AguiMessage {
  id: string
  role: 'user' | 'assistant' | 'system' | 'tool'
  content?: string
  name?: string
  toolCallId?: string
  toolCalls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>
}

/** A frontend tool the browser executes on the agent's behalf. */
export interface FrontendTool {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface RunAgentRequest {
  threadId: string
  runId: string
  messages: AguiMessage[]
  tools?: FrontendTool[]
  context?: Array<{ description: string; value: string }>
  state?: Record<string, unknown>
  forwardedProps?: Record<string, unknown>
  signal?: AbortSignal
}

export interface AgentInfo {
  id: string
  name: string
  description: string
  accent: string
  icon: string
  starters: Array<{ label: string; prompt: string }>
  tools: number
  /** Handled by the external adhar-ai runtime rather than the console's own loop. */
  delegated?: boolean
}

export interface AiConfig {
  configured: boolean
  /** Why AI is off, when `configured` is false (e.g. no model published yet). */
  reason?: string
  model?: string
  /** The model a failed completion falls over to. */
  secondaryModel?: string
  /** Models the platform lets a person pick (`AI_MODELS`); one entry → no picker. */
  models?: string[]
  protocol?: string
  defaultAgent?: string
  agents?: AgentInfo[]
}

let configCache: AiConfig | null = null

/**
 * The console's AI settings. Only a CONFIGURED answer is cached.
 *
 * Every answer used to be cached for the life of the page, failures included,
 * so one unreadable response — an SSO redirect served as HTML while the session
 * refreshed, a 5xx during a rollout, a network blip — told the person "AI isn't
 * configured on this cluster yet (set AI_BASE_URL / AI_MODEL)" until they
 * reloaded, on a cluster whose server answered `configured: true` the whole
 * time (DigitalOcean, 2026-12-15). A "not configured" from the server is not
 * cached either: the model Secret is published after the console starts, and
 * the next open should see it.
 */
export async function getAiConfig(): Promise<AiConfig> {
  if (configCache) return configCache
  let cfg: AiConfig
  try {
    const res = await fetch('/api/ai/config', { credentials: 'include', headers: { accept: 'application/json' } })
    if (!res.ok) {
      cfg = { configured: false, reason: `The console could not read its AI settings (HTTP ${res.status}); it asks again when you reopen this panel.` }
    } else {
      const body = (await res.json()) as AiConfig
      cfg = body && typeof body === 'object' && typeof body.configured === 'boolean'
        ? body
        : { configured: false, reason: 'The console could not read its AI settings (an unexpected answer); it asks again when you reopen this panel.' }
    }
  } catch {
    cfg = { configured: false, reason: 'The console could not read its AI settings (the request failed or the answer was not JSON — often a signed-out session); it asks again when you reopen this panel.' }
  }
  if (cfg.configured) configCache = cfg
  return cfg
}

/** For tests: forget the cached settings. */
export function resetAiConfigCache() {
  configCache = null
}

/** One thing adhar-ai's operators concluded on their own, without being asked. */
export interface OperatorFinding {
  id?: string
  operator?: string
  severity?: string
  title?: string
  summary?: string
  created_at?: string
}

/**
 * What the platform's operators have noticed.
 *
 * This is the half of the agentic runtime that works whether or not anyone is
 * chatting: operators watch Alertmanager and Argo CD and record what they
 * conclude. Failure is silent and returns nothing — an idle panel that cannot
 * reach the runtime should show no findings, not an error where an operator
 * expects a summary.
 */
export async function getOperatorFindings(limit = 6): Promise<OperatorFinding[]> {
  try {
    const res = await fetch(`/api/ai/findings?limit=${limit}`, { credentials: 'include', headers: { accept: 'application/json' } })
    if (!res.ok) return []
    const body = (await res.json()) as { findings?: OperatorFinding[] }
    return Array.isArray(body.findings) ? body.findings : []
  } catch {
    return []
  }
}

/* ─────────────────────── runtime / knowledge / feedback ─────────────────────── */

/** The agentic runtime's live shape, from `/api/ai/runtime`. */
export interface RuntimeInfo {
  configured: boolean
  reachable?: boolean
  error?: string
  status?: string
  autonomyDefault?: string
  operators?: Record<string, { trigger?: string; autonomy?: string; allowedTools?: string[] }>
  mcp?: { connected: string[]; unreachable: Record<string, string> }
  tools?: string[]
  /** How grounding is retrieved: e.g. `pgvector`, `lexical`, `none`. */
  rag?: string
  findingsHeld?: number
  limits?: { maxSteps?: number; maxToolCallsPerOp?: number }
  writePolicy?: { allowedRepos?: string[]; allowedPathPrefixes?: string[] }
}

export async function getRuntimeInfo(): Promise<RuntimeInfo> {
  try {
    const res = await fetch('/api/ai/runtime', { credentials: 'include', headers: { accept: 'application/json' } })
    if (!res.ok) return { configured: false }
    return (await res.json()) as RuntimeInfo
  } catch {
    return { configured: false }
  }
}

/** One retrieved chunk of platform knowledge. */
export interface KnowledgeHit {
  chunk_id: number
  source: string
  kind: string
  origin: string
  retrieval: string
  score: number
  text: string
}

export interface KnowledgeStats {
  mode?: string
  sources?: string[]
  lastRefresh?: string | null
  lexicalChunks?: number
  documents?: number
  chunks?: number
  [k: string]: unknown
}

export async function getKnowledgeStats(): Promise<KnowledgeStats | null> {
  try {
    const res = await fetch('/api/ai/knowledge', { credentials: 'include', headers: { accept: 'application/json' } })
    return res.ok ? ((await res.json()) as KnowledgeStats) : null
  } catch {
    return null
  }
}

export async function searchKnowledge(query: string, opts: { k?: number; kinds?: string[]; signal?: AbortSignal } = {}): Promise<{ mode?: string; hits: KnowledgeHit[] }> {
  const res = await fetch('/api/ai/knowledge', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ query, k: opts.k ?? 6, kinds: opts.kinds ?? [] }),
    signal: opts.signal,
  })
  if (!res.ok) throw new AgentRunError(`knowledge search failed (${res.status})`, res.status)
  const body = (await res.json()) as { mode?: string; hits?: KnowledgeHit[] }
  return { mode: body.mode, hits: Array.isArray(body.hits) ? body.hits : [] }
}

export async function addKnowledgeNote(note: { title: string; body: string; kind?: 'note' | 'runbook' | 'incident'; tags?: string[] }): Promise<boolean> {
  try {
    const res = await fetch('/api/ai/knowledge', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(note),
    })
    return res.ok
  } catch {
    return false
  }
}

/** Tell the runtime whether an answer's grounding helped. */
export async function sendGroundingFeedback(chunkIds: number[], helpful: boolean): Promise<boolean> {
  try {
    const res = await fetch('/api/ai/feedback', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ chunkIds, helpful }),
    })
    return res.ok
  } catch {
    return false
  }
}

/* ─────────────────────── conversation history + audit ─────────────────────── */

/** One stored conversation, without its transcript (`GET /api/ai/threads`). */
export interface ServerThreadSummary {
  id: string
  title: string
  agentId: string
  createdAt: string
  updatedAt: string
  messageCount: number
  savedAt: string
}

export interface ServerThreadList {
  /** Opaque id of the signed-in user's history — changes when someone else signs in. */
  owner: string
  threads: ServerThreadSummary[]
}

const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json' }

/**
 * The signed-in user's stored conversations, or null when the server cannot
 * keep history (no database, offline, signed out) — the caller then keeps
 * working from its local copy and never discards it.
 */
export async function listServerThreads(): Promise<ServerThreadList | null> {
  try {
    const res = await fetch('/api/ai/threads', { credentials: 'include', headers: { accept: 'application/json' } })
    if (!res.ok) return null
    const body = (await res.json()) as Partial<ServerThreadList>
    if (typeof body.owner !== 'string' || !Array.isArray(body.threads)) return null
    return { owner: body.owner, threads: body.threads }
  } catch {
    return null
  }
}

export async function getServerThread<T>(id: string): Promise<T | null> {
  try {
    const res = await fetch(`/api/ai/threads/${encodeURIComponent(id)}`, { credentials: 'include', headers: { accept: 'application/json' } })
    if (!res.ok) return null
    return ((await res.json()) as { thread?: T }).thread ?? null
  } catch {
    return null
  }
}

/** Store one conversation. False when it was not kept (it stays local and is retried on the next sync). */
export async function putServerThread(thread: { id: string }): Promise<boolean> {
  try {
    const res = await fetch(`/api/ai/threads/${encodeURIComponent(thread.id)}`, {
      method: 'PUT',
      credentials: 'include',
      headers: JSON_HEADERS,
      body: JSON.stringify({ thread }),
    })
    return res.ok
  } catch {
    return false
  }
}

/** Delete one conversation. True when it is gone (including "was never there"). */
export async function deleteServerThread(id: string): Promise<boolean> {
  try {
    const res = await fetch(`/api/ai/threads/${encodeURIComponent(id)}`, { method: 'DELETE', credentials: 'include', headers: JSON_HEADERS })
    return res.ok || res.status === 404
  } catch {
    return false
  }
}

export async function clearServerThreads(): Promise<boolean> {
  try {
    const res = await fetch('/api/ai/threads', { method: 'DELETE', credentials: 'include', headers: JSON_HEADERS })
    return res.ok
  } catch {
    return false
  }
}

/**
 * An operator's decision on a page action, for the AI audit trail. Who decided
 * and when is attached by the server from the session — not sent from here.
 */
export interface ApprovalAuditEvent {
  threadId: string
  toolCallId?: string
  action: string
  title?: string
  risk?: 'read' | 'write' | 'destructive'
  args?: Record<string, unknown>
  approved: boolean
}

export async function postApprovalAudit(e: ApprovalAuditEvent): Promise<boolean> {
  try {
    const body = JSON.stringify({ type: 'approval.decided', ...e })
    const res = await fetch('/api/ai/audit', {
      method: 'POST',
      credentials: 'include',
      headers: JSON_HEADERS,
      // Survives the panel closing straight after the click (browsers cap
      // keepalive bodies at 64 KB; the server bounds args far below that).
      keepalive: body.length < 60_000,
      body,
    })
    return res.ok
  } catch {
    return false
  }
}

/* ─────────────────────── runtime approvals ─────────────────────── */

/** A task adhar-ai is holding, as `/api/ai/tasks/:id` reports it. */
export interface RuntimeTask {
  id: string
  state: string
  agent?: string
  autonomy?: string
  result?: string
  error?: string
  waiting_on?: string
  plan?: Array<{ description: string; done?: boolean }>
  artifacts?: Array<{ url?: string; title?: string; repo?: string }>
}

export type RuntimeTaskResult = { ok: true; task: RuntimeTask } | { ok: false; status: number; error: string }

async function runtimeTaskCall(path: string, init?: RequestInit): Promise<RuntimeTaskResult> {
  try {
    const res = await fetch(`/api/ai/tasks/${path}`, {
      credentials: 'include',
      ...init,
      headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}) },
    })
    const body = (await res.json().catch(() => ({}))) as RuntimeTask & { error?: string; detail?: string }
    if (!res.ok) {
      const error = res.status === 403
        ? 'Approving this plan needs a write-capable role (platform-admin).'
        : res.status === 409
          ? 'This plan is no longer waiting for a decision.'
          : res.status === 404
            ? 'The runtime no longer has this task.'
            : body.detail || body.error || `Request failed (${res.status})`
      return { ok: false, status: res.status, error }
    }
    return { ok: true, task: body }
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) }
  }
}

/** Approve or decline a plan the runtime paused on. Sent as the signed-in user. */
export function decideRuntimeTask(taskId: string, approve: boolean, note = ''): Promise<RuntimeTaskResult> {
  return runtimeTaskCall(`${encodeURIComponent(taskId)}/${approve ? 'approve' : 'decline'}`, {
    method: 'POST',
    body: JSON.stringify({ note }),
  })
}

/** Read a task — how the card follows an approved plan to its result. */
export function getRuntimeTask(taskId: string): Promise<RuntimeTaskResult> {
  return runtimeTaskCall(encodeURIComponent(taskId))
}

export class AgentRunError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message)
    this.name = 'AgentRunError'
  }
}

/**
 * Run the agent, yielding AG-UI events as they arrive.
 *
 * Unknown event types are skipped rather than thrown on: AG-UI is versioned
 * additively, and a console that hard-fails on a new event type would break
 * the moment the protocol grows.
 */
export async function* runAgent(req: RunAgentRequest): AsyncGenerator<AguiEvent> {
  const res = await fetch('/api/ai/run', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    signal: req.signal,
    body: JSON.stringify({
      threadId: req.threadId,
      runId: req.runId,
      messages: req.messages,
      tools: req.tools ?? [],
      context: req.context ?? [],
      state: req.state ?? {},
      forwardedProps: req.forwardedProps ?? {},
    }),
  })

  if (!res.ok || !res.body) {
    let message = `Agent run failed (${res.status})`
    try {
      const body = (await res.json()) as { error?: string; hint?: string; issues?: string[] }
      if (body.error === 'ai_not_configured') message = 'Adhar AI is not configured on this cluster.'
      else if (body.error === 'unauthenticated') message = 'Your session expired — sign in again.'
      else if (body.issues?.length) message = `Invalid agent request: ${body.issues.join('; ')}`
      else if (body.error) message = body.error
    } catch {
      // keep the status-derived default
    }
    throw new AgentRunError(message, res.status)
  }

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buf = ''
  const KNOWN = new Set<string>(Object.values(EventType))

  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buf += value
    let nl: number
    while ((nl = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, nl)
      buf = buf.slice(nl + 2)
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data:')) continue
        let event: BaseEvent
        try {
          event = JSON.parse(line.slice(5).trim()) as BaseEvent
        } catch {
          continue
        }
        if (!event || typeof event.type !== 'string' || !KNOWN.has(event.type)) continue
        yield event as AguiEvent
      }
    }
  }
}

export { EventType }
