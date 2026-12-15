import { useSyncExternalStore } from 'react'
import {
  AgentRunError,
  EventType,
  addKnowledgeNote,
  getAiConfig,
  getKnowledgeStats,
  getOperatorFindings,
  getRuntimeInfo,
  runAgent,
  searchKnowledge,
  sendGroundingFeedback,
  clearServerThreads,
  deleteServerThread,
  getServerThread,
  listServerThreads,
  postApprovalAudit,
  putServerThread,
  type AgentInfo,
  type KnowledgeHit,
  type KnowledgeStats,
  type OperatorFinding,
  type RuntimeInfo,
  type AguiEvent,
  type AguiMessage,
  type FrontendTool,
} from './client.ts'
import { resolveInitialAgent, type RouteHint } from './agent-routing.ts'
import { findPageAction, pageActionTools, pageContext, type ActionRisk } from './page-actions.ts'
import { addTombstones, applySync, clearTombstones, loadSyncMeta, markSynced, saveSyncMeta, syncHistory } from './history-sync.ts'
import { asMcpApproval, type McpApprovalDecision, type McpApprovalPause } from './mcp.ts'
import { canvasStore } from '../canvas/store.ts'

/**
 * Adhar AI — the AG-UI conversation store.
 *
 * One module-level store shared by every surface that talks to the agents (the
 * ⌘K overlay, inline "Ask AI" affordances in remotes). Module Federation shares
 * shell-ui as a singleton, so this store is a singleton too and React context
 * is not involved — context does not cross remote boundaries.
 *
 * It owns four things:
 *   1. **Event reduction** — AG-UI events → the messages, tool calls and
 *      generative-UI blocks the transcript renders.
 *   2. **Shared agent state** — STATE_SNAPSHOT / STATE_DELTA (JSON Patch) into
 *      a live plan + findings object the UI renders next to the thread.
 *   3. **Frontend tools** — tools the browser executes for the agent
 *      (navigate, open a resource, ask the operator). When the server pauses a
 *      run on one, we execute it and resume the same thread.
 *   4. **Persistence** — recent threads in localStorage.
 */

/* ─────────────────────────── model ─────────────────────────── */

export interface AiContext {
  group?: string
  version: string
  resource: string
  namespace?: string
  name?: string
  kind?: string
}

export interface ToolCallView {
  id: string
  name: string
  args: string
  status: 'running' | 'done' | 'error'
  result?: string
}

/** A component the agent asked the console to render. */
export interface UiBlock {
  id: string
  component: string
  title?: string
  props: Record<string, unknown>
  toolCallId?: string
}

/**
 * What an answer was grounded on, and the operator's verdict on it.
 *
 * `chunkIds` are the runtime's knowledge chunks; a vote here is posted back as
 * feedback on exactly those chunks, which is how the store learns which
 * documents are worth ranking. The verdict is kept on the message so the UI
 * can show it was given and not ask twice.
 */
export interface Grounding {
  sources: string[]
  chunkIds: number[]
  vote?: 'up' | 'down'
}

export interface ChatEntry {
  id: string
  role: 'user' | 'assistant'
  content: string
  streaming?: boolean
  error?: string
  toolCalls: ToolCallView[]
  ui: UiBlock[]
  grounding?: Grounding
  /** Questions the agent thinks are worth asking next — one click each. */
  followups?: string[]
  /** This turn's Langfuse trace, when tracing is on and its URL is known. */
  trace?: { id: string; url: string }
  at: string
}

export interface Thread {
  id: string
  title: string
  agentId: string
  messages: ChatEntry[]
  createdAt: string
  updatedAt: string
}

export interface PlanStep {
  id: string
  label: string
  status: 'pending' | 'active' | 'done' | 'failed'
}

export interface Finding {
  id: string
  severity: 'critical' | 'warning' | 'info' | 'ok'
  title: string
  detail?: string
  resource?: { kind?: string; name?: string; namespace?: string }
}

/**
 * What a run did, when the run was a governed adhar-ai run.
 *
 * This is the audit trail, not decoration. `autonomy` is what the runtime
 * actually GRANTED, which may be lower than what was asked for — showing it
 * back is how an operator learns they were pinned to read-only rather than
 * wondering why nothing was applied. `auditId` is the handle support needs to
 * find the run server-side.
 */
export interface AdharAiRunInfo {
  kind?: 'answer' | 'proposed' | 'budget_exhausted' | 'error' | 'awaiting_approval'
  /** The task holding a plan for approval, when `kind` is `awaiting_approval`. */
  taskId?: string
  /** The model the operator picked for this run, when they picked one. */
  model?: string
  steps?: number
  auditId?: string
  autonomy?: string
  /** Autonomy the operator asked for, when the grant came back lower. */
  requested?: string
  writeAllowed?: boolean
  authenticated?: boolean
  pullRequests?: number
  /** How many knowledge documents the answer was grounded on. */
  grounded?: number
}

/** The agent's shared state, mirrored from STATE_SNAPSHOT / STATE_DELTA. */
export interface RunState {
  agent?: { id: string; name: string; accent: string; icon: string }
  // `thinking` and `answering` are the delegated runtime's phases: it has no
  // plan to tick through, so 'planning'/'working' would misdescribe it.
  phase?: 'planning' | 'working' | 'thinking' | 'answering' | 'awaiting-input' | 'done' | 'error'
  plan: PlanStep[]
  findings: Finding[]
  tools?: { called: number; last?: string; failed?: number }
  adharAi?: AdharAiRunInfo
}

/** A question the agent put to the operator, awaiting an answer. */
export interface PendingAsk {
  toolCallId: string
  question: string
  options: string[]
  allowFreeText: boolean
}

/**
 * A page action the agent wants to run, held until the operator approves it.
 * `summary` is the page's own one-line description of exactly what will happen.
 */
export interface PendingApproval {
  toolCallId: string
  action: string
  title: string
  summary: string
  risk: ActionRisk
  args: Record<string, unknown>
  /**
   * Set when the call is an MCP tool the SERVER will run once approved. The
   * decision goes back on the resumed run with the server's signed token, and
   * the server audits it — so the browser posts no audit of its own.
   */
  mcp?: { server: { id: string; name: string }; tool: string; expiresAt: string }
}

export interface AskOptions {
  mode?: 'chat' | 'diagnose' | 'explain' | 'generate'
  prompt?: string
  context?: AiContext
  title?: string
  agentId?: string
}

interface State {
  configured: boolean
  /** The server's reason AI is off (`/api/ai/config` `reason`), shown beside "not configured". */
  notConfiguredReason?: string
  configLoaded: boolean
  /** The platform's default model. */
  model?: string
  /** Models the platform offers (`/api/ai/config`). One entry means there is nothing to pick. */
  models: string[]
  /** The model the operator picked, or '' for the platform default. Sent as `forwardedProps.model`. */
  modelChoice: string
  agents: AgentInfo[]
  agentId: string
  thread: Thread
  history: Thread[]
  busy: boolean
  run: RunState | null
  context?: AiContext
  canApply: boolean
  pendingAsk: PendingAsk | null
  /** A page action waiting for the operator's go-ahead. */
  pendingApproval: PendingApproval | null
  /** Autonomy to request for delegated (adhar-ai) runs. */
  autonomy: Autonomy
  /** What the runtime's operators noticed on their own. Empty when unavailable. */
  operatorFindings: OperatorFinding[]
  /** The agentic runtime's live shape — MCP servers, tools, RAG mode. Null until loaded. */
  runtime: RuntimeInfo | null
  /** Knowledge-base search, driven from the inspector. */
  knowledge: {
    stats: KnowledgeStats | null
    query: string
    hits: KnowledgeHit[]
    mode?: string
    searching: boolean
    error?: string
  }
}

/**
 * The autonomy ladder, exactly as adhar-ai spells it. Authority only ever
 * narrows: this is a CEILING REQUEST, and the runtime may grant less based on
 * who is asking. Sending a value outside this set is an error there, not a
 * silent downgrade — hence the exact spelling, hyphens included.
 *
 * The runtime's fourth rung, `scoped`, is deliberately not offered here. Every
 * other rung ends at a pull request a human merges, which is the property that
 * makes handing the agent a production cluster reasonable; putting a
 * one-click escape from it in a ⌘K palette is not.
 */
export const AUTONOMY_LEVELS = [
  { id: 'read-only', label: 'Read only', hint: 'Investigate and answer. No changes of any kind.' },
  { id: 'suggest', label: 'Suggest', hint: 'Investigate, then describe the change it would make.' },
  { id: 'approve-to-apply', label: 'Propose PR', hint: 'Open a pull request for you to review and merge.' },
] as const
export type Autonomy = (typeof AUTONOMY_LEVELS)[number]['id']

/* ─────────────────────── frontend tools ─────────────────────── */

/**
 * Tools the BROWSER executes. They are declared to the agent on every run; the
 * server pauses the run when the model calls one, we run it here and resume.
 * This is what lets the agent drive the console rather than only describe it.
 */
export const FRONTEND_TOOLS: FrontendTool[] = [
  {
    name: 'navigate_to',
    description:
      "Open a page in this console for the operator. Use it when the answer is 'go look at X' — the operator lands there instead of hunting for it. Paths are console routes like /platform?section=workloads, /deliver?section=apps, /develop?section=repos, /discover?section=logs.",
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Console route, e.g. /platform?section=pods' },
        reason: { type: 'string', description: 'One line: why this page answers the question.' },
      },
      required: ['path', 'reason'],
    },
  },
  {
    name: 'open_resource',
    description:
      'Open the live detail drawer for one Kubernetes object (YAML, events, logs, related objects). Use it when the operator should inspect a specific object you found.',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', description: 'e.g. Pod, Deployment, Service' },
        name: { type: 'string' },
        namespace: { type: 'string' },
      },
      required: ['kind', 'name'],
    },
  },
  {
    name: 'ask_operator',
    description:
      'Ask the operator a question and WAIT for the answer before continuing. Use it when you need a decision only a human can make (which environment, whether to widen a search, which of several candidates to dig into). Do not use it for information you can look up.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        options: {
          type: 'array',
          description: 'Suggested answers as buttons. Omit for a free-text answer.',
          items: { type: 'string' },
        },
      },
      required: ['question'],
    },
  },
]

type FrontendHandler = (args: Record<string, unknown>) => Promise<string> | string
type ApplyHandler = (manifest: unknown) => Promise<{ ok: boolean; message: string }>

const HISTORY_KEY = 'adhar.assist.threads.v2'
const AGENT_KEY = 'adhar.assist.agent.v1'
const AUTONOMY_KEY = 'adhar.assist.autonomy.v1'
const HISTORY_MAX = 20
/** The BFF's per-run ceilings (server/ai/agui/run.ts); beyond them it answers 413. */
const MAX_RUN_TOOLS = 64
const MAX_RUN_CONTEXT = 32

let applyHandler: ApplyHandler | null = null
const frontendHandlers = new Map<string, FrontendHandler>()
let abort: AbortController | null = null
/** In-flight knowledge search, so a fast typist's earlier queries are dropped. */
let knowledgeAbort: AbortController | null = null
/** Resolver for the in-flight `ask_operator`. */
let askResolver: ((answer: string) => void) | null = null
/** Resolver for the page action awaiting approval. */
let approvalResolver: ((approved: boolean) => void) | null = null
const listeners = new Set<() => void>()

function uid(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function newThread(agentId: string): Thread {
  const now = new Date().toISOString()
  return { id: uid('thread'), title: 'New conversation', agentId, messages: [], createdAt: now, updatedAt: now }
}

function loadHistory(): Thread[] {
  try {
    const raw = globalThis.localStorage?.getItem(HISTORY_KEY)
    return raw ? (JSON.parse(raw) as Thread[]) : []
  } catch {
    return []
  }
}

function saveHistory(list: Thread[]) {
  try {
    globalThis.localStorage?.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, HISTORY_MAX)))
  } catch {
    // quota / private mode
  }
}

/**
 * The agent the user picked, or null if they never have.
 *
 * The distinction matters: null is what lets the route choose a sensible
 * agent for the page, and a stored value is what stops it doing so ever
 * again. Returning a default here instead of null would make "never chose"
 * indistinguishable from "chose Reliability" and the routing would be dead.
 */
function storedAgent(): string | null {
  try {
    return globalThis.localStorage?.getItem(AGENT_KEY) || null
  } catch {
    return null
  }
}

/** Where the browser is now, for route-based agent selection. */
function currentRoute(): RouteHint {
  if (typeof globalThis.location === 'undefined') return { path: '/' }
  const { pathname, search } = globalThis.location
  return { path: pathname, section: new URLSearchParams(search).get('section') ?? undefined }
}

/** Remembered autonomy, floored at read-only if the stored value is stale. */
function storedAutonomy(): Autonomy {
  try {
    const raw = globalThis.localStorage?.getItem(AUTONOMY_KEY)
    const hit = AUTONOMY_LEVELS.find((l) => l.id === raw)
    return hit ? hit.id : 'read-only'
  } catch {
    return 'read-only'
  }
}

const MODEL_KEY = 'adhar.assist.model.v1'

/**
 * The remembered model, or '' (the platform default). Not validated here — the
 * list arrives with `/api/ai/config` and `loadConfig` drops a stale choice; the
 * server also ignores anything outside its allowlist.
 */
function storedModel(): string {
  try {
    return globalThis.localStorage?.getItem(MODEL_KEY) || ''
  } catch {
    return ''
  }
}

let configInFlight: Promise<void> | null = null
/** When the settings were last asked for, so a "not configured" is not re-asked by every mount. */
let configAskedAt = 0
const CONFIG_REASK_MS = 10_000
/** Server history is synced once per page, but only counts once AI could actually be read. */
let historySynced = false

let state: State = {
  configured: false,
  configLoaded: false,
  models: [],
  modelChoice: storedModel(),
  agents: [],
  // Before `/api/ai/config` lands the roster is unknown, so the route cannot
  // be honoured yet (it could name an agent this install does not offer).
  // `loadConfig` re-resolves with the real roster; this is only what the first
  // paint shows.
  agentId: storedAgent() ?? 'sre',
  thread: newThread(storedAgent() ?? 'sre'),
  history: loadHistory(),
  busy: false,
  run: null,
  canApply: false,
  pendingAsk: null,
  pendingApproval: null,
  autonomy: storedAutonomy(),
  operatorFindings: [],
  runtime: null,
  knowledge: { stats: null, query: '', hits: [], searching: false },
}

function set(patch: Partial<State> | ((s: State) => Partial<State>)) {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) }
  listeners.forEach((l) => l())
}

function patchThread(fn: (t: Thread) => Thread) {
  set((s) => ({ thread: { ...fn(s.thread), updatedAt: new Date().toISOString() } }))
}

function patchEntry(id: string, fn: (e: ChatEntry) => ChatEntry) {
  patchThread((t) => ({ ...t, messages: t.messages.map((m) => (m.id === id ? fn(m) : m)) }))
}

/** Ensure an assistant entry exists to attach streamed content / tools / UI to. */
function ensureAssistant(id: string): string {
  const existing = state.thread.messages.find((m) => m.id === id)
  if (existing) return id
  const entry: ChatEntry = { id, role: 'assistant', content: '', toolCalls: [], ui: [], streaming: true, at: new Date().toISOString() }
  patchThread((t) => ({ ...t, messages: [...t.messages, entry] }))
  return id
}

/** The assistant entry currently being built — tools/UI attach to it. */
function currentAssistantId(): string {
  const last = [...state.thread.messages].reverse().find((m) => m.role === 'assistant')
  if (last) return last.id
  return ensureAssistant(uid('msg'))
}

/* ─────────────────────── JSON Patch (RFC 6902) ─────────────────────── */

function applyPatch(root: Record<string, unknown>, ops: Array<{ op: string; path: string; value?: unknown }>) {
  for (const op of ops) {
    const parts = op.path.split('/').slice(1).map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'))
    if (!parts.length) continue
    let node: unknown = root
    for (const key of parts.slice(0, -1)) {
      if (Array.isArray(node)) node = node[Number(key)]
      else if (node && typeof node === 'object') node = (node as Record<string, unknown>)[key]
      else {
        node = undefined
        break
      }
    }
    if (!node || typeof node !== 'object') continue
    const last = parts[parts.length - 1]
    if (Array.isArray(node)) {
      const i = last === '-' ? node.length : Number(last)
      if (op.op === 'remove') node.splice(i, 1)
      else if (op.op === 'add') node.splice(i, 0, op.value)
      else node[i] = op.value
      continue
    }
    const obj = node as Record<string, unknown>
    if (op.op === 'remove') delete obj[last]
    else obj[last] = op.value
  }
}

/* ─────────────────────── event reduction ─────────────────────── */

/** Set while a run is paused on a frontend tool the browser must execute. */
let awaitingTool: { toolCallId: string; toolName: string; approval?: McpApprovalPause } | null = null

function reduce(e: AguiEvent) {
  switch (e.type) {
    case EventType.STATE_SNAPSHOT: {
      const snap = (e as { snapshot: unknown }).snapshot
      set({ run: { plan: [], findings: [], ...(snap as object) } as RunState })
      break
    }
    case EventType.STATE_DELTA: {
      const ops = (e as { delta: Array<{ op: string; path: string; value?: unknown }> }).delta
      const next: RunState = JSON.parse(JSON.stringify(state.run ?? { plan: [], findings: [] }))
      applyPatch(next as unknown as Record<string, unknown>, ops)
      set({ run: next })
      break
    }
    case EventType.TEXT_MESSAGE_START: {
      ensureAssistant((e as { messageId: string }).messageId)
      break
    }
    case EventType.TEXT_MESSAGE_CONTENT: {
      const { messageId, delta } = e as { messageId: string; delta: string }
      ensureAssistant(messageId)
      patchEntry(messageId, (m) => ({ ...m, content: m.content + delta, streaming: true }))
      break
    }
    case EventType.TEXT_MESSAGE_END: {
      patchEntry((e as { messageId: string }).messageId, (m) => ({ ...m, streaming: false }))
      break
    }
    case EventType.TOOL_CALL_START: {
      const { toolCallId, toolCallName, parentMessageId } = e as { toolCallId: string; toolCallName: string; parentMessageId?: string }
      const target = parentMessageId ? ensureAssistant(parentMessageId) : currentAssistantId()
      patchEntry(target, (m) => ({
        ...m,
        toolCalls: [...m.toolCalls, { id: toolCallId, name: toolCallName, args: '', status: 'running' }],
      }))
      break
    }
    case EventType.TOOL_CALL_ARGS: {
      const { toolCallId, delta } = e as { toolCallId: string; delta: string }
      patchThread((t) => ({
        ...t,
        messages: t.messages.map((m) => ({
          ...m,
          toolCalls: m.toolCalls.map((c) => (c.id === toolCallId ? { ...c, args: c.args + delta } : c)),
        })),
      }))
      break
    }
    case EventType.TOOL_CALL_RESULT: {
      const { toolCallId, content } = e as { toolCallId: string; content: string }
      patchThread((t) => ({
        ...t,
        messages: t.messages.map((m) => ({
          ...m,
          toolCalls: m.toolCalls.map((c) =>
            c.id === toolCallId ? { ...c, status: isErrorResult(content) ? 'error' : 'done', result: content } : c,
          ),
        })),
      }))
      break
    }
    case EventType.CUSTOM: {
      const { name, value } = e as { name: string; value: unknown }
      if (!value || typeof value !== 'object') break
      if (name === 'adhar.ui') {
        const block = value as UiBlock
        patchEntry(currentAssistantId(), (m) => ({ ...m, ui: [...m.ui, block] }))
        break
      }
      if (name === 'adhar.grounding') {
        // Footnotes for one message. Attach to the named message when it
        // exists, else to whatever assistant turn is current — a run with no
        // text still had a basis worth showing.
        const g = value as { messageId?: string; sources?: unknown; chunkIds?: unknown }
        const sources = Array.isArray(g.sources) ? g.sources.filter((s): s is string => typeof s === 'string') : []
        const chunkIds = Array.isArray(g.chunkIds) ? g.chunkIds.filter((n): n is number => typeof n === 'number') : []
        const target = g.messageId && state.thread.messages.some((m) => m.id === g.messageId) ? g.messageId : currentAssistantId()
        patchEntry(target, (m) => ({ ...m, grounding: { sources, chunkIds } }))
        break
      }
      if (name === 'adhar.trace') {
        // Sent right after RUN_STARTED, before any assistant message exists;
        // attached to the turn when the run ends (RUN_FINISHED / RUN_ERROR).
        const t = value as { traceId?: unknown; url?: unknown }
        runTrace = typeof t.traceId === 'string' && typeof t.url === 'string' && /^https?:\/\//.test(t.url)
          ? { id: t.traceId, url: t.url }
          : null
        break
      }
      if (name === 'adhar.followups') {
        const f = value as { messageId?: string; items?: unknown }
        const items = Array.isArray(f.items) ? f.items.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(0, 4) : []
        if (!items.length) break
        const target = f.messageId && state.thread.messages.some((m) => m.id === f.messageId) ? f.messageId : currentAssistantId()
        patchEntry(target, (m) => ({ ...m, followups: items }))
        break
      }
      break
    }
    case EventType.RUN_FINISHED: {
      const result = (e as { result?: { status?: string; toolCallId?: string; toolName?: string; approval?: unknown } }).result
      awaitingTool =
        result?.status === 'awaiting_tool_result' && result.toolCallId && result.toolName
          ? { toolCallId: result.toolCallId, toolName: result.toolName, approval: asMcpApproval(result.approval) }
          : null
      attachTrace()
      break
    }
    case EventType.RUN_ERROR: {
      const message = (e as { message: string }).message
      patchEntry(currentAssistantId(), (m) => ({ ...m, error: message, streaming: false }))
      attachTrace()
      break
    }
    default:
      // STEP_STARTED / STEP_FINISHED / RUN_STARTED and anything the protocol
      // adds later: nothing to render, the state object carries progress.
      break
  }
}

/** The current run's trace, from `adhar.trace`; moved onto the turn when the run ends. */
let runTrace: { id: string; url: string } | null = null

function attachTrace() {
  const t = runTrace
  runTrace = null
  if (t) patchEntry(currentAssistantId(), (m) => ({ ...m, trace: t }))
}

function isErrorResult(content: string): boolean {
  try {
    const v = JSON.parse(content) as { error?: unknown }
    return typeof v?.error === 'string'
  } catch {
    return false
  }
}

/** Rebuild the protocol message list the server needs to continue a thread. */
function protocolMessages(thread: Thread): AguiMessage[] {
  const out: AguiMessage[] = []
  for (const m of thread.messages) {
    if (m.role === 'user') {
      out.push({ id: m.id, role: 'user', content: m.content })
      continue
    }
    if (!m.content && !m.toolCalls.length) continue
    out.push({
      id: m.id,
      role: 'assistant',
      content: m.content || undefined,
      ...(m.toolCalls.length
        ? {
            toolCalls: m.toolCalls.map((c) => ({
              id: c.id,
              type: 'function' as const,
              function: { name: c.name, arguments: c.args || '{}' },
            })),
          }
        : {}),
    })
    for (const c of m.toolCalls) {
      if (c.result === undefined) continue
      out.push({ id: `${c.id}_result`, role: 'tool', toolCallId: c.id, name: c.name, content: c.result })
    }
  }
  return out
}

/** Execute a frontend tool and return the string result the agent sees. */
async function executeFrontendTool(name: string, argsJson: string, toolCallId: string): Promise<string> {
  let args: Record<string, unknown> = {}
  try {
    args = JSON.parse(argsJson || '{}') as Record<string, unknown>
  } catch {
    return JSON.stringify({ error: 'invalid arguments' })
  }

  if (name === 'ask_operator') {
    const question = String(args.question ?? 'Which option?')
    const options = Array.isArray(args.options) ? (args.options as unknown[]).map(String).slice(0, 6) : []
    const answer = await new Promise<string>((resolve) => {
      askResolver = resolve
      set({ pendingAsk: { toolCallId, question, options, allowFreeText: options.length === 0 } })
    })
    set({ pendingAsk: null })
    return JSON.stringify({ answer })
  }

  // An action the page on screen registered (agui/page-actions.ts).
  const action = findPageAction(name)
  if (action && !frontendHandlers.has(name)) {
    let risk = action.risk
    try {
      risk = action.riskFor?.(args) ?? action.risk
    } catch {
      // Keep the declared risk.
    }
    if (risk !== 'read') {
      let summary = ''
      try {
        summary = action.summarize?.(args) ?? ''
      } catch {
        // A summary that throws still asks; it just says less.
      }
      const approved = await new Promise<boolean>((resolve) => {
        approvalResolver = resolve
        set({
          pendingApproval: {
            toolCallId,
            action: name,
            title: action.title ?? name.replace(/_/g, ' '),
            summary: summary || action.description,
            risk,
            args,
          },
        })
      })
      approvalResolver = null
      set({ pendingApproval: null })
      if (!approved) {
        return JSON.stringify({ declined: true, message: 'The operator declined this action. Do not retry it unless they ask.' })
      }
    }
    try {
      const out = await action.handler(args)
      return JSON.stringify(out === undefined ? { ok: true } : out)
    } catch (err) {
      return JSON.stringify({ error: err instanceof Error ? err.message : String(err) })
    }
  }

  const handler = frontendHandlers.get(name)
  if (!handler) {
    return JSON.stringify({ error: `the console cannot run "${name}" in this context` })
  }
  try {
    return await handler(args)
  } catch (err) {
    return JSON.stringify({ error: err instanceof Error ? err.message : String(err) })
  }
}

/**
 * Hold a paused MCP call for the operator. Nothing runs here: the decision is
 * returned with the server's token and sent on the next hop, where the server
 * verifies it against the call it proposed and runs it (once) as the caller.
 */
async function awaitMcpApproval(p: { toolCallId: string; toolName: string; approval: McpApprovalPause }): Promise<McpApprovalDecision> {
  const a = p.approval
  const approved = await new Promise<boolean>((resolve) => {
    approvalResolver = resolve
    set({
      pendingApproval: {
        toolCallId: p.toolCallId,
        action: p.toolName,
        title: a.tool.title || a.tool.name.replace(/[_.]/g, ' '),
        summary: a.tool.description || `Run ${a.tool.name} on ${a.server.name}.`,
        risk: a.risk,
        args: a.args,
        mcp: { server: a.server, tool: a.tool.name, expiresAt: a.expiresAt },
      },
    })
  })
  approvalResolver = null
  set({ pendingApproval: null })
  return { toolCallId: p.toolCallId, token: a.token, approved }
}

function titleFor(t: Thread): string {
  const first = t.messages.find((m) => m.role === 'user')?.content.trim() ?? 'Conversation'
  return first.length > 60 ? `${first.slice(0, 57)}…` : first
}

function persist() {
  const cur = state.thread
  if (!cur.messages.some((m) => m.role === 'user')) return
  const snapshot: Thread = {
    ...cur,
    messages: cur.messages.map((m) => ({ ...m, streaming: false })),
    title: cur.title === 'New conversation' ? titleFor(cur) : cur.title,
  }
  const history = [snapshot, ...state.history.filter((t) => t.id !== cur.id)].slice(0, HISTORY_MAX)
  saveHistory(history)
  set({ history, thread: { ...cur, title: snapshot.title } })
  void pushThread(snapshot)
}

/* ───────────── server-side history (agui/history-sync.ts) ───────────── */

/** Last `updatedAt` stored server-side per thread, so an unchanged thread is not re-sent. */
const pushedAt = new Map<string, string>()
let syncing: Promise<void> | null = null

/**
 * Store one thread server-side. Best effort: when it fails the thread is still
 * in localStorage, unsynced, and the next sync pushes it.
 */
async function pushThread(t: Thread) {
  if (pushedAt.get(t.id) === t.updatedAt) return
  if (await putServerThread(t)) {
    pushedAt.set(t.id, t.updatedAt)
    saveSyncMeta(markSynced(loadSyncMeta(), [t.id]))
  }
}

/** Reconcile the local cache with the server's copy of this user's history. */
function syncServerHistory(): Promise<void> {
  syncing ??= (async () => {
    try {
      const out = await syncHistory<Thread>(state.history, loadSyncMeta(), {
        list: listServerThreads,
        get: (id) => getServerThread<Thread>(id),
        put: putServerThread,
        del: deleteServerThread,
      }, HISTORY_MAX)
      if (!out) return
      saveSyncMeta(out.meta)
      for (const f of out.fetched) pushedAt.set(f.id, f.updatedAt)
      const history = applySync(state.history, out.fetched, out.dropLocal, HISTORY_MAX)
      saveHistory(history)
      set({ history })
    } finally {
      syncing = null
    }
  })()
  return syncing
}

/* ─────────────────────────── store ─────────────────────────── */

export const assistStore = {
  subscribe(l: () => void) {
    listeners.add(l)
    return () => listeners.delete(l)
  },
  getSnapshot(): State {
    return state
  },

  /**
   * Replace part of the state wholesale. For harnesses and tests that need a
   * populated surface without a server behind it; nothing in the app calls
   * this.
   */
  hydrate(patch: Partial<State>) {
    set(patch)
  },

  loadConfig(): Promise<void> {
    // Settled only once AI is configured: a "not configured" (or an unreadable
    // answer) is asked again on a later open instead of sticking for the life
    // of the page — see getAiConfig. Not on every mount, though: several
    // components ask at once and each page mounts a few, so a negative answer
    // stands for a few seconds.
    if (state.configLoaded && state.configured) return Promise.resolve()
    if (configInFlight) return configInFlight
    if (state.configLoaded && Date.now() - configAskedAt < CONFIG_REASK_MS) return Promise.resolve()
    configAskedAt = Date.now()
    configInFlight = this.loadConfigOnce().finally(() => {
      configInFlight = null
    })
    return configInFlight
  },

  async loadConfigOnce() {
    const first = !state.configLoaded
    const c = await getAiConfig()
    const agents = c.agents ?? []
    // Now that the real roster is known, resolve properly: an explicit choice
    // wins, otherwise the page decides, otherwise the roster's default.
    const agentId = resolveInitialAgent(
      storedAgent(),
      currentRoute(),
      agents.map((a) => a.id),
      c.defaultAgent ?? agents[0]?.id ?? 'sre',
    )
    // A remembered model the platform no longer offers falls back to the
    // default instead of following the browser around.
    const models = Array.isArray(c.models) ? c.models.filter((m): m is string => typeof m === 'string' && !!m) : []
    // A read that failed lists no models at all: that says nothing about the
    // remembered choice, so it is kept (from storage if an earlier failed read
    // already cleared it) until a real list arrives.
    const remembered = state.modelChoice || storedModel()
    const modelChoice = models.length ? (models.includes(remembered) && remembered !== c.model ? remembered : '') : remembered
    set({
      configured: c.configured,
      notConfiguredReason: c.configured ? undefined : (typeof c.reason === 'string' ? c.reason : undefined),
      model: c.model,
      models,
      modelChoice,
      agents,
      agentId,
      configLoaded: true,
    })
    // A thread nobody has typed into yet should follow the resolved agent —
    // otherwise the first message goes to whoever the first paint guessed.
    if (!state.thread.messages.length && state.thread.agentId !== agentId) {
      set((s) => ({ thread: { ...s.thread, agentId } }))
    }
    // History from the server (per user); the local copy shows meanwhile and
    // stays when the server cannot keep history.
    // Tried on the first answer whatever it says, and once more on the first
    // configured answer if that came later (a session mid-refresh fails both).
    if (first || (c.configured && !historySynced)) {
      if (c.configured) historySynced = true
      void syncServerHistory().catch(() => {})
    }
    // Not awaited: what the operators noticed is worth showing, but nobody
    // should wait on the runtime to start typing a question.
    if (agents.some((a) => a.delegated)) {
      void getOperatorFindings().then((operatorFindings) => set({ operatorFindings }))
      void assistStore.loadRuntime()
    }
  },

  /** The runtime's live shape and the knowledge base's size, for the inspector. */
  async loadRuntime() {
    const [runtime, stats] = await Promise.all([getRuntimeInfo(), getKnowledgeStats()])
    set((s) => ({ runtime, knowledge: { ...s.knowledge, stats } }))
  },

  /** Retrieve grounding without running an agent. Latest query wins. */
  async searchKnowledge(query: string) {
    const q = query.trim()
    knowledgeAbort?.abort()
    if (!q) {
      set((s) => ({ knowledge: { ...s.knowledge, query: '', hits: [], searching: false, error: undefined } }))
      return
    }
    const ac = new AbortController()
    knowledgeAbort = ac
    set((s) => ({ knowledge: { ...s.knowledge, query: q, searching: true, error: undefined } }))
    try {
      const res = await searchKnowledge(q, { signal: ac.signal })
      if (ac.signal.aborted) return
      set((s) => ({ knowledge: { ...s.knowledge, hits: res.hits, mode: res.mode, searching: false } }))
    } catch (err) {
      if (ac.signal.aborted) return
      set((s) => ({ knowledge: { ...s.knowledge, hits: [], searching: false, error: err instanceof Error ? err.message : String(err) } }))
    }
  },

  /**
   * Vote on an answer's grounding. Recorded on the message first so the UI
   * reflects it instantly; the runtime call is best-effort and the vote is
   * withdrawn if it fails, so the UI never claims a verdict that was not kept.
   */
  async feedback(entryId: string, vote: 'up' | 'down') {
    const entry = state.thread.messages.find((m) => m.id === entryId)
    const chunkIds = entry?.grounding?.chunkIds ?? []
    if (!entry?.grounding) return false
    const previous = entry.grounding.vote
    patchEntry(entryId, (m) => ({ ...m, grounding: m.grounding ? { ...m.grounding, vote } : m.grounding }))
    if (!chunkIds.length) return true
    const ok = await sendGroundingFeedback(chunkIds, vote === 'up')
    if (!ok) patchEntry(entryId, (m) => ({ ...m, grounding: m.grounding ? { ...m.grounding, vote: previous } : m.grounding }))
    else persist()
    return ok
  },

  /** Remember something for the platform — a note, a runbook, an incident write-up. */
  saveNote(note: { title: string; body: string; kind?: 'note' | 'runbook' | 'incident'; tags?: string[] }) {
    return addKnowledgeNote(note)
  },

  setApplyHandler(fn: ApplyHandler | null) {
    applyHandler = fn
    set({ canApply: !!fn })
  },

  /** Register the host's implementation of a frontend tool (navigate, open…). */
  setFrontendHandler(name: string, fn: FrontendHandler | null) {
    if (fn) frontendHandlers.set(name, fn)
    else frontendHandlers.delete(name)
  },

  async applyProposal(manifest: unknown): Promise<{ ok: boolean; message: string }> {
    if (!applyHandler) return { ok: false, message: 'Applying changes is not available in this context.' }
    return applyHandler(manifest)
  },

  setContext(ctx?: AiContext) {
    set({ context: ctx })
  },

  setAgent(agentId: string) {
    try {
      globalThis.localStorage?.setItem(AGENT_KEY, agentId)
    } catch {
      // ignore
    }
    set((s) => ({ agentId, thread: s.thread.messages.length ? s.thread : { ...s.thread, agentId } }))
  },

  /** Request a different autonomy ceiling for delegated runs. */
  setAutonomy(autonomy: Autonomy) {
    try {
      globalThis.localStorage?.setItem(AUTONOMY_KEY, autonomy)
    } catch {
      // ignore
    }
    set({ autonomy })
  },

  /** Pick the model for the next runs; '' (or the default itself) means the platform default. */
  setModel(model: string) {
    const modelChoice = model && model !== state.model && state.models.includes(model) ? model : ''
    try {
      if (modelChoice) globalThis.localStorage?.setItem(MODEL_KEY, modelChoice)
      else globalThis.localStorage?.removeItem(MODEL_KEY)
    } catch {
      // ignore
    }
    set({ modelChoice })
  },

  /** Approve or decline the page action the agent is waiting to run. */
  decideApproval(approved: boolean) {
    // Audit the decision (who and when are attached server-side). Only a
    // decision on a card that is actually pending is reported.
    const pending = state.pendingApproval
    // MCP decisions are audited by the server when the resumed run redeems them.
    if (pending && approvalResolver && !pending.mcp) {
      void postApprovalAudit({
        threadId: state.thread.id,
        toolCallId: pending.toolCallId,
        action: pending.action,
        title: pending.title,
        risk: pending.risk,
        args: pending.args,
        approved,
      })
    }
    approvalResolver?.(approved)
    approvalResolver = null
  },

  /** Answer the agent's pending `ask_operator` question. */
  answerAsk(answer: string) {
    askResolver?.(answer)
    askResolver = null
  },

  /**
   * Send a turn. Drives the run to completion, resuming across frontend-tool
   * pauses until the agent stops asking for browser work.
   */
  send(text: string, opts: { context?: AiContext; title?: string } = {}) {
    const prompt = text.trim()
    if (!prompt || state.busy) return
    if (opts.context) set({ context: opts.context })

    const entry: ChatEntry = { id: uid('msg'), role: 'user', content: prompt, toolCalls: [], ui: [], at: new Date().toISOString() }
    patchThread((t) => ({
      ...t,
      title: t.title === 'New conversation' && opts.title ? opts.title : t.title,
      messages: [...t.messages, entry],
    }))
    void assistStore.drive()
  },

  /** Run (or resume) the agent against the current thread. */
  async drive() {
    abort?.abort()
    const ac = new AbortController()
    abort = ac
    set({ busy: true, run: null })

    const ctx = state.context
    const route = currentRoute()
    const context = [
      ...(ctx
        ? [
            {
              description: 'The operator is currently looking at this object',
              value: `${ctx.kind ?? ctx.resource} "${ctx.name ?? ''}"${ctx.namespace ? ` in namespace ${ctx.namespace}` : ''} (group="${ctx.group ?? ''}" version="${ctx.version}" resource="${ctx.resource}")`,
            },
          ]
        : []),
      { description: 'The console page the operator has open', value: route.section ? `${route.path}?section=${route.section}` : route.path },
    ]

    try {
      // Resume loop: each pass is one server run; a pass that ends on a
      // frontend tool executes it here and runs again on the same thread.
      // The operator's decision on a paused MCP call, sent once on the next hop.
      let mcpDecision: McpApprovalDecision | null = null
      // 12, not 6: page actions, canvas edits and MCP approvals all resume here.
      for (let hop = 0; hop < 12; hop++) {
        awaitingTool = null
        const decision = mcpDecision
        mcpDecision = null
        for await (const event of runAgent({
          threadId: state.thread.id,
          runId: uid('run'),
          messages: protocolMessages(state.thread),
          // Re-read every hop: the agent may have navigated, and the new page
          // brings its own facts and actions.
          tools: [...FRONTEND_TOOLS, ...pageActionTools(MAX_RUN_TOOLS - FRONTEND_TOOLS.length)],
          context: [...context, ...pageContext(MAX_RUN_CONTEXT - context.length)],
          forwardedProps: {
            agent: state.agentId,
            autonomy: state.autonomy,
            ...(state.modelChoice ? { model: state.modelChoice } : {}),
            ...(decision ? { mcpApproval: decision } : {}),
          },
          signal: ac.signal,
        })) {
          reduce(event)
        }

        // Re-read through a cast: `awaitingTool` is set by `reduce` inside the
        // loop above, which TypeScript's narrowing can't see (it keeps the
        // `= null` from before the loop and types `pending` as never).
        const pending = awaitingTool as { toolCallId: string; toolName: string; approval?: McpApprovalPause } | null
        if (!pending) break
        // An MCP call the server will run once approved: ask, then resume
        // with the decision (the server streams the result back).
        if (pending.approval) {
          mcpDecision = await awaitMcpApproval({ ...pending, approval: pending.approval })
          if (ac.signal.aborted) break
          continue
        }
        const call = state.thread.messages.flatMap((m) => m.toolCalls).find((c) => c.id === pending.toolCallId)
        const result = await executeFrontendTool(pending.toolName, call?.args ?? '{}', pending.toolCallId)
        patchThread((t) => ({
          ...t,
          messages: t.messages.map((m) => ({
            ...m,
            toolCalls: m.toolCalls.map((c) =>
              c.id === pending.toolCallId ? { ...c, status: isErrorResult(result) ? 'error' : 'done', result } : c,
            ),
          })),
        }))
        if (ac.signal.aborted) break
      }
    } catch (err) {
      if (!ac.signal.aborted) {
        const message = err instanceof AgentRunError ? err.message : err instanceof Error ? err.message : String(err)
        patchEntry(currentAssistantId(), (m) => ({ ...m, error: message, streaming: false }))
      }
    } finally {
      if (abort === ac) abort = null
      patchThread((t) => ({ ...t, messages: t.messages.map((m) => ({ ...m, streaming: false })) }))
      set({ busy: false, pendingAsk: null, pendingApproval: null })
      askResolver = null
      approvalResolver = null
      persist()
    }
  },

  stop() {
    abort?.abort()
    abort = null
    askResolver = null
    // Stopping is a decline: an approval card must never outlive its run.
    // Through decideApproval so the decline is audited like a clicked one.
    assistStore.decideApproval(false)
    approvalResolver = null
    patchThread((t) => ({ ...t, messages: t.messages.map((m) => ({ ...m, streaming: false })) }))
    set({ busy: false, pendingAsk: null, pendingApproval: null })
  },

  newThread() {
    abort?.abort()
    abort = null
    assistStore.decideApproval(false)
    approvalResolver = null
    persist()
    set((s) => ({ thread: newThread(s.agentId), busy: false, run: null, pendingAsk: null }))
  },

  openThread(id: string) {
    const t = state.history.find((x) => x.id === id)
    if (!t) return
    assistStore.decideApproval(false)
    approvalResolver = null
    persist()
    set({ pendingApproval: null, thread: { ...t, messages: t.messages.map((m) => ({ ...m })) }, busy: false, run: null, agentId: t.agentId || state.agentId })
  },

  deleteThread(id: string) {
    const history = state.history.filter((t) => t.id !== id)
    saveHistory(history)
    set((s) => ({ history, thread: s.thread.id === id ? newThread(s.agentId) : s.thread }))
    // Tombstone first: if the server cannot be told now, the next sync replays it.
    saveSyncMeta(addTombstones(loadSyncMeta(), [id]))
    pushedAt.delete(id)
    // A deleted conversation takes its canvas with it.
    void canvasStore.forget(id)
    void deleteServerThread(id).then((ok) => ok && saveSyncMeta(clearTombstones(loadSyncMeta(), [id])))
  },

  clearHistory() {
    const ids = state.history.map((t) => t.id)
    saveHistory([])
    set({ history: [] })
    saveSyncMeta(addTombstones(loadSyncMeta(), ids))
    pushedAt.clear()
    void clearServerThreads().then((ok) => ok && saveSyncMeta(clearTombstones(loadSyncMeta(), ids)))
  },

  /** Re-read this user's history from the server (e.g. after signing in again). */
  syncHistory(): Promise<void> {
    return syncServerHistory().catch(() => {})
  },

  /** Drop the last assistant turn and re-run the last user message. */
  regenerate() {
    if (state.busy) return
    const messages = state.thread.messages
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')
    if (!lastUser) return
    const idx = messages.lastIndexOf(lastUser)
    patchThread((t) => ({ ...t, messages: t.messages.slice(0, idx + 1) }))
    void assistStore.drive()
  },
}

export function useAssist(): State {
  return useSyncExternalStore(assistStore.subscribe, assistStore.getSnapshot, assistStore.getSnapshot)
}

export type { AgentInfo }
