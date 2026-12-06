import type { GitCaller } from '../git-tools.ts'
import { RunAgentInputSchema } from '@ag-ui/core/schemas'
import { aiNotConfiguredReason, getAiConfig, streamChatWithFailover, type ChatMessage, type StreamDelta } from '../provider.ts'
import { executeTool } from '../tools.ts'
import type { K8sIdentity } from '../../k8s/gateway.ts'
import { AguiStream, type PatchOp } from './protocol.ts'
import { getAgent, isServerTool, toolsForAgent, uiForToolResult, type AgentDef } from './agents.ts'
import { delegateToAdharAi } from './delegate.ts'
import { AUTONOMY_LADDER } from '../adhar-ai.ts'
import { resolveModel, secondaryModel } from '../models.ts'
import { startRunTrace, toolResultError } from '../telemetry/langfuse.ts'
import { closeDanglingToolCalls, prepareMcpRun } from '../mcp/runtime.ts'

/** Generative-UI components only the server may emit (see `render_ui`). */
export const SERVER_ONLY_COMPONENTS = new Set(['runtime-approval'])

/**
 * The AG-UI run loop.
 *
 * One HTTP POST carrying a `RunAgentInput` produces one SSE stream of AG-UI
 * events. The loop is a standard tool-calling agent with three additions that
 * make it an agent *platform* rather than a chat box:
 *
 *   1. **Shared state** — a plan + findings object published as STATE_SNAPSHOT
 *      and kept current with STATE_DELTA (JSON Patch). The UI renders it live,
 *      so the operator watches the agent think instead of waiting on a spinner.
 *   2. **Generative UI** — every tool result is mapped to a component payload
 *      (CUSTOM `adhar.ui`), and the model can also call `render_ui` directly.
 *      The transcript shows a diagnosis rather than describing one.
 *   3. **Frontend tools** — tools the BROWSER owns (navigate, open a resource,
 *      ask the operator to approve). The server emits the TOOL_CALL_* events
 *      and finishes the run; the client executes, appends a tool message and
 *      POSTs again on the same thread. This is the AG-UI handshake for
 *      human-in-the-loop and client-side actions.
 *
 * Safety is unchanged from the previous assistant: reads use the signed-in
 * user's identity and nothing here can mutate the cluster.
 */

/** Hard ceiling on tool rounds per run, so a confused model can't loop forever. */
const MAX_STEPS = 8

/**
 * The agent that answers when a delegated adhar-ai run cannot.
 *
 * The runtime fails for reasons that have nothing to do with the question — a
 * gateway refusing its identity, an open circuit breaker, an exhausted budget —
 * and until 2026-10-09 every one of those ended the turn with a bare RUN_ERROR
 * and no answer. The console's own SRE agent reads the same cluster with the
 * caller's own RBAC and streams, so the person still gets a grounded answer
 * and a one-line note saying who gave it.
 */
const FALLBACK_AGENT = 'sre'

/** Earlier turns a delegated run is given, and how much of each. */
const PRIOR_TURNS = 6
const PRIOR_TURN_CHARS = 400

export interface RunState extends Record<string, unknown> {
  agent: { id: string; name: string; accent: string; icon: string }
  // `thinking`/`answering` belong to the delegated runtime, which has no plan
  // to tick through and so cannot honestly report 'planning' or 'working'.
  phase: 'planning' | 'working' | 'thinking' | 'answering' | 'awaiting-input' | 'done' | 'error'
  plan: Array<{ id: string; label: string; status: 'pending' | 'active' | 'done' | 'failed' }>
  findings: Array<{ id: string; severity: string; title: string; detail?: string; resource?: Record<string, unknown> }>
  tools: { called: number; last?: string }
}

interface AguiMessage {
  id?: string
  role: string
  content?: string | null
  name?: string
  toolCallId?: string
  toolCalls?: Array<{ id: string; type?: string; function: { name: string; arguments: string } }>
}

/**
 * Earlier turns of the thread, as context for a delegated run.
 *
 * The runtime keeps its own per-session history, in memory: a restart or a
 * second replica forgets it, and the follow-up "and the other one?" then
 * starts from nothing. The console holds the whole thread, so the recent
 * turns ride along. Bounded, or a long thread would crowd out the question;
 * answers only, never tool transcripts. Empty for the first message.
 */
export function priorTurns(messages: AguiMessage[]): string {
  const fromEnd = [...messages].reverse().findIndex((m) => m.role === 'user')
  const before = fromEnd < 0 ? messages : messages.slice(0, messages.length - 1 - fromEnd)
  const turns = before
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .slice(-PRIOR_TURNS)
    .map((m) => `${m.role}: ${(m.content as string).replace(/\s+/g, ' ').trim().slice(0, PRIOR_TURN_CHARS)}`)
  return turns.length ? `Earlier in this conversation (oldest first):\n${turns.join('\n')}` : ''
}

/** AG-UI message list → the OpenAI-compatible shape our provider speaks. */
function toChatMessages(messages: AguiMessage[]): ChatMessage[] {
  const out: ChatMessage[] = []
  for (const m of messages) {
    if (m.role === 'tool') {
      out.push({ role: 'tool', content: m.content ?? '', tool_call_id: m.toolCallId ?? '', name: m.name })
      continue
    }
    if (m.role === 'assistant') {
      out.push({
        role: 'assistant',
        content: m.content ?? null,
        ...(m.toolCalls?.length
          ? { tool_calls: m.toolCalls.map((t) => ({ id: t.id, type: 'function' as const, function: t.function })) }
          : {}),
      })
      continue
    }
    if (m.role === 'user' || m.role === 'system' || m.role === 'developer') {
      out.push({ role: m.role === 'developer' ? 'system' : (m.role as 'user' | 'system'), content: m.content ?? '' })
    }
  }
  return out
}

function safeParse(s: string): Record<string, unknown> {
  try {
    const v = JSON.parse(s || '{}')
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/**
 * Execute one of the agentic (UI-driving) tools. These never touch the cluster:
 * their entire effect is the AG-UI event they emit.
 */
function runAgenticTool(
  name: string,
  args: Record<string, unknown>,
  stream: AguiStream,
  state: RunState,
  toolCallId: string,
): string | null {
  switch (name) {
    case 'update_plan': {
      const steps = Array.isArray(args.steps) ? (args.steps as Array<Record<string, unknown>>) : []
      state.plan = steps.slice(0, 12).map((s, i) => ({
        id: `p${i}`,
        label: String(s.label ?? '').slice(0, 120),
        status: (['pending', 'active', 'done', 'failed'].includes(String(s.status)) ? String(s.status) : 'pending') as RunState['plan'][number]['status'],
      }))
      stream.patchState([{ op: 'replace', path: '/plan', value: state.plan }])
      return JSON.stringify({ ok: true, steps: state.plan.length })
    }
    case 'record_finding': {
      const finding = {
        id: `f${state.findings.length}`,
        severity: ['critical', 'warning', 'info', 'ok'].includes(String(args.severity)) ? String(args.severity) : 'info',
        title: String(args.title ?? '').slice(0, 200),
        detail: args.detail ? String(args.detail).slice(0, 2000) : undefined,
        resource: (args.resource as Record<string, unknown> | undefined) ?? undefined,
      }
      state.findings.push(finding)
      stream.patchState([{ op: 'add', path: '/findings/-', value: finding }])
      return JSON.stringify({ ok: true, recorded: finding.title })
    }
    case 'render_ui': {
      const component = String(args.component ?? '')
      if (!component) return JSON.stringify({ error: 'component is required' })
      // Cards that carry a decision are drawn only from what the RUNTIME said
      // (delegate.ts), never from model-authored props: a model must not be
      // able to put an Approve button on a task id of its choosing.
      if (SERVER_ONLY_COMPONENTS.has(component)) return JSON.stringify({ error: `${component} cannot be rendered by the model` })
      stream.ui({
        id: stream.id('ui'),
        component,
        title: args.title ? String(args.title) : undefined,
        props: (args.props as Record<string, unknown>) ?? {},
        toolCallId,
      })
      return JSON.stringify({ ok: true, rendered: component })
    }
    case 'suggest_followups': {
      // One-click next questions under the answer. Bounded and de-duplicated
      // here so a model that repeats itself or pads to twelve does not get to
      // decide how much of the screen the suggestions take.
      const items = Array.isArray(args.items) ? (args.items as unknown[]) : []
      const clean = [...new Set(items.map((s) => String(s ?? '').trim().slice(0, 120)).filter(Boolean))].slice(0, 4)
      if (!clean.length) return JSON.stringify({ error: 'items must contain at least one question' })
      stream.custom('adhar.followups', { items: clean })
      return JSON.stringify({ ok: true, offered: clean.length })
    }
    default:
      return null
  }
}

/** Per-run input ceilings (generous for a long chat; refuse anything beyond). */
const MAX_RUN_MESSAGES = 400
const MAX_CLIENT_TOOLS = 64
const MAX_CONTEXT_ITEMS = 32

export interface RunOptions {
  identity: K8sIdentity | string
  /** The caller's organisation for the source tools (git-tools.ts); absent → they refuse. */
  source?: GitCaller
  /** Who MCP calls and approval decisions are audited as (handlers.ts runAuditMeta). */
  auditCaller?: { id: string; email: string; name: string; tenant: string; org: string | null }
  signal?: AbortSignal
  /** Called once with the assistant's final text, for notifications/telemetry. */
  onComplete?(summary: { text: string; findings: RunState['findings']; agent: AgentDef }): void
}

/**
 * Validate a RunAgentInput and stream the run as AG-UI SSE.
 * Throws only on invalid input; everything else surfaces as RUN_ERROR.
 */
export function runAgent(rawInput: unknown, opts: RunOptions): Response {
  const parsed = RunAgentInputSchema.safeParse(rawInput)
  if (!parsed.success) {
    return Response.json(
      { error: 'invalid_run_input', issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) },
      { status: 400 },
    )
  }
  const input = parsed.data as unknown as {
    threadId: string
    runId: string
    messages: AguiMessage[]
    tools?: Array<{ name: string; description?: string; parameters?: Record<string, unknown> }>
    context?: Array<{ description: string; value: string }>
    state?: unknown
    forwardedProps?: Record<string, unknown>
  }

  // Bounds on what one run may carry. The schema validates shape, not size,
  // and every byte here is re-sent to the model on each tool round.
  if (
    input.messages.length > MAX_RUN_MESSAGES ||
    (input.tools?.length ?? 0) > MAX_CLIENT_TOOLS ||
    (input.context?.length ?? 0) > MAX_CONTEXT_ITEMS
  ) {
    return Response.json({ error: 'run_input_too_large' }, { status: 413 })
  }

  // Forward the caller's bearer to the LLM endpoint. On an Adhar platform that
  // endpoint is agentgateway, whose jwtAuthentication is Strict: without a token the
  // browser gets
  //     AI provider error 401: authentication failure: no bearer token found
  // and the console's whole assistant is dead while every other surface works. The
  // same token already authorizes this run's cluster reads (opts.identity, used for
  // tool execution below), so the LLM call is metered and authorized as the person
  // who asked — which is what ADR-0025 specifies.
  const baseCfg = getAiConfig(typeof opts.identity === 'string' ? opts.identity : opts.identity.token)
  // The model the operator picked, checked against the platform's allowlist
  // (AI_MODELS). Unknown → the default, never a 400: see models.ts. Only an
  // explicit, allowed choice is forwarded to the delegated runtime, which
  // otherwise keeps its own default. No default at all → not configured: never
  // an invented model name (models.ts defaultModel).
  const modelChoice = baseCfg ? resolveModel(input.forwardedProps?.model) : null
  if (!baseCfg || !modelChoice) {
    return Response.json({ error: 'ai_not_configured', hint: aiNotConfiguredReason() ?? 'set AI_BASE_URL / AI_MODEL' }, { status: 503 })
  }
  const pickedModel = typeof input.forwardedProps?.model === 'string' && !modelChoice.ignored ? modelChoice.model : undefined
  // `let`: a completion that fails over to the secondary model keeps the rest
  // of this run on it, rather than paying the primary's timeout every step.
  let cfg = { ...baseCfg, model: modelChoice.model }

  const agent = getAgent(input.forwardedProps?.agent as string | undefined)
  // The agent actually answering. Starts as the one asked for and changes only
  // when a delegated run fails and the console's own agent takes the turn.
  let active: AgentDef = agent
  // Frontend tools the browser declared it can run this turn.
  // A browser tool may not borrow a server tool's name: the loop below decides
  // where a call runs BY NAME, so declaring `git_file` would get it executed
  // server-side for an agent that was never given it.
  const clientTools = (input.tools ?? []).filter((t) => !isServerTool(t.name)).map((t) => ({
    type: 'function' as const,
    function: { name: t.name, description: t.description ?? '', parameters: t.parameters ?? { type: 'object', properties: {} } },
  }))
  let tools = [...toolsForAgent(agent), ...clientTools]

  const state: RunState = {
    agent: { id: agent.id, name: agent.name, accent: agent.accent, icon: agent.icon },
    phase: 'planning',
    plan: [],
    findings: [],
    tools: { called: 0 },
  }

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const stream = new AguiStream(controller, input.threadId, input.runId)
      stream.runStarted()
      stream.setState({ ...state })

      // One Langfuse trace per run, the thread as its session. A no-op unless
      // LANGFUSE_* / OTEL_EXPORTER_OTLP_TRACES_ENDPOINT is set; never throws.
      const lastMsg = input.messages[input.messages.length - 1]
      const question = [...input.messages].reverse().find((m) => m.role === 'user')
      const trace = startRunTrace({
        threadId: input.threadId,
        runId: input.runId,
        agentId: agent.id,
        agentName: agent.name,
        user: typeof opts.identity === 'string' ? undefined : opts.identity.user.email,
        input: typeof question?.content === 'string' ? question.content : undefined,
        resumedFrom: lastMsg?.role === 'tool'
          ? { toolName: lastMsg.name, content: typeof lastMsg.content === 'string' ? lastMsg.content : undefined }
          : undefined,
      })
      // Announced up front so the browser can link a run that later errors.
      if (trace.traceId) stream.custom('adhar.trace', { traceId: trace.traceId, ...(trace.url ? { url: trace.url } : {}) })
      const traced = trace.traceId ? { traceId: trace.traceId } : {}
      let traceError: string | undefined
      let traceAborted = false
      let traceResult: Record<string, unknown> | undefined

      // System prompt + any UI-supplied context, then the conversation.
      const convo: ChatMessage[] = [{ role: 'system', content: agent.systemPrompt }]
      for (const c of input.context ?? []) {
        convo.push({ role: 'system', content: `${c.description}: ${c.value}` })
      }
      convo.push(...toChatMessages(input.messages))

      let finalText = ''
      try {
        /*
         * Delegated agents skip this loop entirely.
         *
         * `adhar-ai` is a whole agentic runtime with its own governed tool
         * contract and its own write path; re-running it inside the console's
         * loop would mean two agents arguing about one turn. The runtime gets
         * the user's last message and its answer is narrated as AG-UI, so the
         * browser sees the same events either way.
         */
        if (agent.delegateTo === 'adhar-ai') {
          const last = [...input.messages].reverse().find((m) => m.role === 'user')
          const prompt = typeof last?.content === 'string' ? last.content.trim() : ''
          if (!prompt) {
            stream.runError('No user message to send to adhar-ai.', 'empty_prompt')
            traceError = 'empty_prompt'
            stream.close()
            return
          }
          // Context the UI attached (the page you were on, the resource you had
          // open) is prepended, because the runtime has no view of the console —
          // and so are the thread's earlier turns, because the runtime's own
          // memory of them is best-effort (see priorTurns).
          const earlier = priorTurns(input.messages)
          const context = [
            ...(input.context ?? []).map((c) => `${c.description}: ${c.value}`),
            ...(earlier ? [earlier] : []),
          ].join('\n\n')
          // Autonomy the operator picked. Validated against the ladder rather
          // than forwarded blind: adhar-ai rejects an unknown value outright,
          // so a typo would fail the whole run instead of falling back to the
          // runtime's own default.
          const asked = typeof input.forwardedProps?.autonomy === 'string' ? input.forwardedProps.autonomy : ''
          const autonomy = AUTONOMY_LADDER.find((a) => a === asked)
          const delegatedSpan = trace.agent('adhar-ai', {
            input: context ? `${context}\n\n${prompt}` : prompt,
            attributes: autonomy ? { 'langfuse.observation.metadata.autonomy': autonomy } : undefined,
          })
          const delegated = await delegateToAdharAi(stream, {
            prompt: context ? `${context}\n\n${prompt}` : prompt,
            autonomy,
            bearer: typeof opts.identity === 'string' ? opts.identity : opts.identity.token,
            user: typeof opts.identity === 'string' ? undefined : opts.identity.user.email,
            session: input.threadId,
            signal: opts.signal,
            model: pickedModel,
            runId: input.runId,
          })
          const answered = !delegated.error && delegated.result?.kind !== 'error' && delegated.text.trim() !== ''
          delegatedSpan.end({
            output: delegated.text,
            error: answered ? undefined : (delegated.error || delegated.result?.error || 'no answer'),
          })
          if (answered) {
            finalText = delegated.text
            stream.patchState([{ op: 'replace', path: '/phase', value: 'done' }])
            traceResult = { status: 'complete', delegated: true }
            stream.runFinished({ text: finalText, ...traced })
            stream.close()
            opts.onComplete?.({ text: finalText, findings: state.findings, agent })
            return
          }

          // The runtime could not answer. Say so in one line — naming the
          // reason only when the runtime did not already put it in its text —
          // and let the console's own cluster-grounded agent take the turn
          // below, with the caller's RBAC and the whole thread.
          const reason = delegated.text.trim()
            ? ''
            : ` (${(delegated.error || delegated.result?.error || 'it returned no answer').replace(/\s+/g, ' ').slice(0, 300)})`
          active = getAgent(FALLBACK_AGENT)
          trace.event('fallback', { input: { from: agent.id, to: active.id }, output: reason.trim() || undefined, level: 'WARNING' })
          tools = [...toolsForAgent(active), ...clientTools]
          convo[0] = { role: 'system', content: active.systemPrompt }
          state.agent = { id: active.id, name: active.name, accent: active.accent, icon: active.icon }
          state.phase = 'planning'
          const noteId = stream.id('msg')
          stream.textStart(noteId)
          stream.textDelta(
            noteId,
            `_Adhar AI could not answer this one${reason}. Answering from the console's own cluster tools as ${active.name} instead._\n\n`,
          )
          stream.textEnd(noteId)
          stream.patchState([
            { op: 'replace', path: '/agent', value: state.agent },
            { op: 'replace', path: '/phase', value: 'planning' },
          ])
        }

        // MCP tools for the agent now answering (ai/mcp/runtime.ts): listed
        // as the caller, filtered by admin policy, capped per run. A resumed
        // run may carry the operator's decision on a paused MCP call; it is
        // verified against its signed token and the call as it stands here,
        // and applied before the model sees the conversation again.
        const mcp = await prepareMcpRun({ agentId: active.id, identity: opts.identity, threadId: input.threadId, auditCaller: opts.auditCaller, signal: opts.signal, trace })
        tools = [...tools, ...mcp.tools]
        const decided = await mcp.resume(convo, input.forwardedProps?.mcpApproval)
        if (decided) stream.toolResult(decided.toolCallId, decided.content)
        closeDanglingToolCalls(convo)

        for (let step = 0; step < MAX_STEPS; step++) {
          const stepName = `step-${step + 1}`
          stream.stepStarted(stepName)
          if (state.phase === 'planning' && step > 0) {
            state.phase = 'working'
            stream.patchState([{ op: 'replace', path: '/phase', value: 'working' }])
          }

          const messageId = stream.id('msg')
          let opened = false
          let content = ''
          let toolCalls: NonNullable<ChatMessage['tool_calls']> = []
          let last: StreamDelta = {}

          const gen = trace.generation(stepName, {
            model: cfg.model,
            messages: convo,
            temperature: 0.2,
            tools: tools.map((t) => t.function.name),
          })
          // Usage is requested only while traced: see includeUsage in provider.ts.
          // A primary that fails before streaming anything is retried once on
          // the platform's secondary model (provider.ts streamChatWithFailover).
          const completion = streamChatWithFailover(cfg, convo, {
            tools,
            signal: opts.signal,
            includeUsage: !!trace.traceId,
            secondary: secondaryModel(cfg.model),
            onFailover: (note) => {
              cfg = { ...cfg, model: note.to }
              trace.event('model.failover', { input: { from: note.from, to: note.to }, output: note.reason, level: 'WARNING' })
              stream.custom('adhar.model', { requested: note.from, answered: note.to, failover: true, reason: note.reason })
              const noteId = stream.id('msg')
              stream.textStart(noteId)
              stream.textDelta(noteId, `_The model ${note.from} did not answer (${note.reason}). Answering with ${note.to} instead._\n\n`)
              stream.textEnd(noteId)
            },
          })
          for await (const delta of completion) {
            if (delta.content) {
              if (!opened) {
                gen.firstToken()
                stream.textStart(messageId)
                opened = true
              }
              content += delta.content
              stream.textDelta(messageId, delta.content)
            }
            if (delta.toolCalls) toolCalls = delta.toolCalls
            if (delta.finishReason || delta.usage || delta.model) last = delta
          }
          gen.end({ output: content, toolCalls, usage: last.usage, finishReason: last.finishReason, responseModel: last.model })
          if (opened) stream.textEnd(messageId)
          if (content.trim()) finalText = content

          if (!toolCalls.length) {
            stream.stepFinished(stepName)
            break
          }

          convo.push({ role: 'assistant', content: content || null, tool_calls: toolCalls })

          let awaitingClient: { toolCallId: string; toolName: string; approval?: unknown } | null = null
          for (const tc of toolCalls) {
            const toolName = tc.function.name
            const args = safeParse(tc.function.arguments)

            stream.toolStart(tc.id, toolName, messageId)
            if (tc.function.arguments) stream.toolArgs(tc.id, tc.function.arguments)
            stream.toolEnd(tc.id)

            // A tool the server doesn't own belongs to the browser: pause the
            // run here and let the client execute it and come back.
            if (!isServerTool(toolName)) {
              awaitingClient = { toolCallId: tc.id, toolName }
              trace.event('browser-tool.pause', { input: { tool: toolName, toolCallId: tc.id, arguments: tc.function.arguments } })
              break
            }

            // Only the tools THIS agent was offered. The model can name any
            // tool it has heard of; an agent without source access must not
            // reach the git tools (Gitea, read as the caller) by asking for them.
            if (!tools.some((t) => t.function.name === toolName)) {
              const refused = JSON.stringify({ error: `tool ${toolName} is not available to this agent` })
              trace.event('tool.refused', { input: { tool: toolName, toolCallId: tc.id }, level: 'WARNING' })
              stream.toolResult(tc.id, refused)
              convo.push({ role: 'tool', tool_call_id: tc.id, name: toolName, content: refused })
              continue
            }

            state.tools = { called: state.tools.called + 1, last: toolName }
            const patch: PatchOp[] = [{ op: 'replace', path: '/tools', value: state.tools }]
            if (state.phase === 'planning') {
              state.phase = 'working'
              patch.push({ op: 'replace', path: '/phase', value: 'working' })
            }
            stream.patchState(patch)

            // MCP: `auto` runs now, as the caller; `approval` pauses the run
            // with a signed approval the operator must return (mcp/runtime.ts).
            if (mcp.has(toolName)) {
              const out = await mcp.call(tc.id, toolName, tc.function.arguments)
              if (out.kind === 'approval') {
                awaitingClient = { toolCallId: tc.id, toolName, approval: out.approval }
                break
              }
              stream.toolResult(tc.id, out.content)
              convo.push({ role: 'tool', tool_call_id: tc.id, name: toolName, content: out.content })
              continue
            }

            // Agentic tools first (they render UI / mutate state), then cluster tools.
            const agentic = runAgenticTool(toolName, args, stream, state, tc.id)
            if (agentic !== null) {
              trace.tool(toolName, { toolCallId: tc.id, args: tc.function.arguments, location: 'agentic' }).end({ output: agentic })
              stream.toolResult(tc.id, agentic)
              convo.push({ role: 'tool', tool_call_id: tc.id, name: toolName, content: agentic })
              continue
            }

            const toolSpan = trace.tool(toolName, { toolCallId: tc.id, args: tc.function.arguments, location: 'server' })
            const result = await executeTool(toolName, tc.function.arguments, opts.identity, opts.source)
            toolSpan.end({ output: result.content, error: toolResultError(result.content) })
            stream.toolResult(tc.id, result.content)

            if (result.proposal) {
              trace.event('approval.proposed', { input: { tool: toolName, toolCallId: tc.id }, output: result.proposal.summary })
              // Human-in-the-loop: a change the operator reviews and applies.
              stream.ui({
                id: stream.id('ui'),
                component: 'proposal',
                title: 'Proposed change',
                props: { summary: result.proposal.summary, manifest: result.proposal.manifest },
                toolCallId: tc.id,
              })
            } else {
              const ui = uiForToolResult(toolName, args, safeParse(result.content))
              if (ui) stream.ui({ id: stream.id('ui'), ...ui, toolCallId: tc.id })
            }

            convo.push({ role: 'tool', tool_call_id: tc.id, name: toolName, content: result.content })
          }

          stream.stepFinished(stepName)

          if (awaitingClient) {
            state.phase = 'awaiting-input'
            stream.patchState([{ op: 'replace', path: '/phase', value: 'awaiting-input' }])
            traceResult = { status: 'awaiting_tool_result', awaiting_tool: awaitingClient.toolName }
            stream.runFinished({ status: 'awaiting_tool_result', ...awaitingClient, ...traced })
            opts.onComplete?.({ text: finalText, findings: state.findings, agent: active })
            stream.close()
            return
          }
        }

        state.phase = 'done'
        stream.patchState([{ op: 'replace', path: '/phase', value: 'done' }])
        traceResult = { status: 'complete', findings: state.findings.length, tool_calls: state.tools.called }
        stream.runFinished({ status: 'complete', findings: state.findings.length, toolCalls: state.tools.called, ...traced })
        opts.onComplete?.({ text: finalText, findings: state.findings, agent: active })
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        // An aborted request is the user closing the panel, not a failure.
        if (!/abort/i.test(message)) {
          state.phase = 'error'
          stream.patchState([{ op: 'replace', path: '/phase', value: 'error' }])
          stream.runError(message)
          traceError = message
        } else {
          traceAborted = true
        }
      } finally {
        stream.close()
        trace.end({ output: finalText, error: traceError, aborted: traceAborted, result: { ...traceResult, answered_by: active.id } })
      }
    },
  })

  return new Response(body, {
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      // Streamed SSE through nginx/ingress buffers without this.
      'x-accel-buffering': 'no',
    },
  })
}
