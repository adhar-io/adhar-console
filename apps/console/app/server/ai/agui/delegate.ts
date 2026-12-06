import type { AguiStream, PatchOp } from './protocol.ts'
import {
  adharAiChat,
  adharAiStream,
  type AdharAiEvent,
  type AdharAiResult,
  type AdharAiToolCall,
  type Autonomy,
} from '../adhar-ai.ts'

/**
 * Run a turn on **adhar-ai** and narrate it as AG-UI.
 *
 * Two transports, one narration:
 *
 *   • **Streamed** (`POST /agui` on the runtime). The runtime speaks AG-UI
 *     itself, so its steps, tool calls and tokens are forwarded as they happen
 *     — re-emitted through `AguiStream`, which validates every event, with the
 *     runtime's ids remapped into this run's id space so they can never
 *     collide with the console's own. Only the vocabulary the browser renders
 *     crosses: lifecycle events stay the console's (this run owns them), and
 *     the runtime's shared state contributes progress fields only.
 *   • **Replayed** (`POST /chat`, for a runtime without `/agui`). One JSON
 *     document at the end of the run, translated into the same events in the
 *     order they would have arrived had the run been streamed.
 *
 * Either way the run then ends the same: grounding attached to the answer,
 * follow-ups derived from what the run did, a card per pull request it opened,
 * and the audit facts (granted autonomy, audit id) in shared state. A run that
 * paused for approval ends with a `runtime-approval` card instead.
 */

/**
 * Roughly a sentence per chunk when REPLAYING — enough to read as prose
 * arriving, not a stutter. There is deliberately no delay between chunks: the
 * run is over, and pacing would only withhold text the user could be reading.
 */
const CHUNK = 180

function chunks(text: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < text.length) {
    let end = Math.min(i + CHUNK, text.length)
    if (end < text.length) {
      const para = text.lastIndexOf('\n', end)
      const stop = text.lastIndexOf('. ', end)
      const at = Math.max(para, stop)
      if (at > i + CHUNK / 3) end = at + 1
    }
    out.push(text.slice(i, end))
    i = end
  }
  return out
}

/**
 * A tool call's display name. adhar-ai emits `{tool, args, decision}`, not the
 * OpenAI-shaped `{name, arguments}`; `name` is still accepted in case the
 * runtime ever normalises toward it.
 */
function toolName(call: AdharAiToolCall, index: number): string {
  const raw = call.tool ?? (call.name as string | undefined)
  return typeof raw === 'string' && raw ? raw : `tool_${index + 1}`
}

function toolArguments(call: AdharAiToolCall): unknown {
  if (call.args && typeof call.args === 'object') return call.args
  if (call.arguments && typeof call.arguments === 'object') return call.arguments
  return {}
}

/**
 * What the transcript shows for a replayed call: the DECISION ("ok", "error",
 * a policy refusal) — the runtime does not return tool output. Saying "ok"
 * regardless would hide failures.
 */
function resultText(call: AdharAiToolCall): string {
  const decision = typeof call.decision === 'string' ? call.decision : ''
  if (!decision) return 'called'
  return decision === 'error' ? 'error — the tool call failed' : decision
}

function failedDecision(decision: unknown): boolean {
  const d = typeof decision === 'string' ? decision.toLowerCase() : ''
  return d === 'error' || d.includes('refus') || d.includes('denied')
}

export interface DelegateOptions {
  prompt: string
  /** Signed-in user's access token — adhar-ai derives its Principal from it. */
  bearer?: string
  autonomy?: Autonomy
  /** A model from the platform's allowlist (server/ai/models.ts), already validated. */
  model?: string
  signal?: AbortSignal
  user?: string
  session?: string
  /** This console run's id; the runtime's run is named after it for correlation. */
  runId?: string
}

export interface DelegateResult {
  text: string
  result?: AdharAiResult
  error?: string
  /** Set when the runtime paused on a plan awaiting approval. */
  approval?: { taskId: string }
  /** Which transport answered — `/agui` streamed, `/chat` replayed. */
  via?: 'stream' | 'replay'
}

/**
 * Emit a whole adhar-ai run onto `stream`.
 *
 * Returns the assistant's final text so the caller can reuse it for the
 * notification/telemetry hook. Never throws: a failure is returned as
 * `error`, so the caller decides how to end the run (run.ts falls back to the
 * console's own SRE agent).
 */
export async function delegateToAdharAi(stream: AguiStream, opts: DelegateOptions): Promise<DelegateResult> {
  stream.stepStarted('adhar-ai')
  stream.patchState([{ op: 'replace', path: '/phase', value: 'thinking' }])

  const live = await streamRun(stream, opts)
  if (live) {
    stream.stepFinished('adhar-ai')
    return { ...live, via: 'stream' }
  }

  const res = await adharAiChat(
    { prompt: opts.prompt, autonomy: opts.autonomy, model: opts.model, user: opts.user, session: opts.session },
    { bearer: opts.bearer, signal: opts.signal },
  )
  if (!res.ok) {
    stream.stepFinished('adhar-ai')
    return { text: '', error: res.error, via: 'replay' }
  }
  const run = res.data

  // The tools it actually called, replayed as real tool events so the UI's
  // existing tool timeline works unchanged.
  let toolFailures = 0
  let lastTool = ''
  run.tool_calls?.forEach((call, i) => {
    const id = stream.id('tool')
    const name = toolName(call, i)
    lastTool = name
    stream.toolStart(id, name)
    stream.toolArgs(id, JSON.stringify(toolArguments(call)))
    stream.toolEnd(id)
    stream.toolResult(id, resultText(call))
    if (failedDecision(call.decision)) toolFailures++
  })

  // Patch the fields, not the object: replacing `/tools` wholesale drops
  // `last`, which is what the "running …" line in the UI reads.
  stream.patchState([
    { op: 'replace', path: '/phase', value: 'answering' },
    { op: 'add', path: '/tools/called', value: run.tool_calls?.length ?? 0 },
    { op: 'add', path: '/tools/failed', value: toolFailures },
    ...(lastTool ? [{ op: 'add' as const, path: '/tools/last', value: lastTool }] : []),
  ])

  const text = run.text?.trim() ?? ''
  const messageId = stream.id('msg')
  if (text) {
    stream.textStart(messageId)
    for (const piece of chunks(text)) stream.textDelta(messageId, piece)
    stream.textEnd(messageId)
  }

  const out = finishRun(stream, run, opts, { messageId, toolFailures, lastTool })
  stream.stepFinished('adhar-ai')
  return { ...out, via: 'replay' }
}

/* ─────────────────────────── streamed transport ─────────────────────────── */

/** Runtime state paths whose values the console's own state shares. */
const FORWARDED_STATE = /^\/(phase|tools\/(called|failed|last))$/

/** The runtime's phase vocabulary → the console's (`RunState['phase']`). */
function consolePhase(value: unknown): string | null {
  switch (value) {
    case 'thinking':
    case 'answering':
    case 'working':
    case 'done':
    case 'error':
      return value
    case 'awaiting-approval':
      return 'awaiting-input'
    default:
      return null
  }
}

/**
 * Forward a streamed run. Returns `null` when the runtime has no `/agui` (the
 * caller then replays `/chat`), otherwise the run's outcome.
 */
async function streamRun(stream: AguiStream, opts: DelegateOptions): Promise<DelegateResult | null> {
  const open = await adharAiStream(
    {
      threadId: opts.session || stream.threadId,
      runId: opts.runId || stream.runId,
      messages: [{ id: `${opts.runId || stream.runId}_prompt`, role: 'user', content: opts.prompt }],
      forwardedProps: {
        ...(opts.autonomy ? { autonomy: opts.autonomy } : {}),
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.user ? { user: opts.user } : {}),
      },
    },
    { bearer: opts.bearer, signal: opts.signal },
  )
  if (!open.ok) return open.unsupported ? null : { text: '', error: open.error }

  // Runtime id → this run's id. Message and tool-call ids from another run
  // must never collide with the console's own, or a TOOL_CALL_RESULT could
  // land on the wrong call.
  const ids = new Map<string, string>()
  const mapped = (id: unknown, prefix: string): string => {
    const key = `${prefix}:${String(id)}`
    let out = ids.get(key)
    if (!out) {
      out = stream.id(prefix)
      ids.set(key, out)
    }
    return out
  }
  const openText = new Set<string>()
  const openTools = new Set<string>()
  const steps: string[] = []
  let lastMessageId = ''
  let lastTool = ''
  let toolFailures = 0
  let finished: AdharAiEvent | null = null
  let failure = ''

  try {
    for await (const ev of open.events) {
      switch (ev.type) {
        case 'STEP_STARTED': {
          const name = `adhar-ai:${String(ev.stepName ?? 'step')}`
          steps.push(name)
          stream.stepStarted(name)
          break
        }
        case 'STEP_FINISHED': {
          const name = `adhar-ai:${String(ev.stepName ?? 'step')}`
          const at = steps.lastIndexOf(name)
          if (at >= 0) steps.splice(at, 1)
          stream.stepFinished(name)
          break
        }
        case 'TEXT_MESSAGE_START': {
          const id = mapped(ev.messageId, 'msg')
          openText.add(id)
          lastMessageId = id
          stream.textStart(id)
          break
        }
        case 'TEXT_MESSAGE_CONTENT':
          if (typeof ev.delta === 'string') stream.textDelta(mapped(ev.messageId, 'msg'), ev.delta)
          break
        case 'TEXT_MESSAGE_END': {
          const id = mapped(ev.messageId, 'msg')
          openText.delete(id)
          stream.textEnd(id)
          break
        }
        case 'TOOL_CALL_START': {
          const id = mapped(ev.toolCallId, 'tool')
          lastTool = String(ev.toolCallName ?? 'tool')
          openTools.add(id)
          stream.toolStart(id, lastTool)
          break
        }
        case 'TOOL_CALL_ARGS':
          if (typeof ev.delta === 'string') stream.toolArgs(mapped(ev.toolCallId, 'tool'), ev.delta)
          break
        case 'TOOL_CALL_END': {
          const id = mapped(ev.toolCallId, 'tool')
          openTools.delete(id)
          stream.toolEnd(id)
          break
        }
        case 'TOOL_CALL_RESULT': {
          const content = typeof ev.content === 'string' ? ev.content : JSON.stringify(ev.content ?? '')
          try {
            if (failedDecision((JSON.parse(content) as { decision?: unknown }).decision)) toolFailures++
          } catch { /* a plain-text result is not a failure by itself */ }
          stream.toolResult(mapped(ev.toolCallId, 'tool'), content)
          break
        }
        case 'REASONING_START':
          stream.patchState([{ op: 'replace', path: '/phase', value: 'thinking' }])
          break
        case 'STATE_DELTA': {
          const ops = Array.isArray(ev.delta) ? (ev.delta as PatchOp[]) : []
          const forwarded: PatchOp[] = []
          for (const op of ops) {
            if (!op || typeof op.path !== 'string' || !FORWARDED_STATE.test(op.path)) continue
            if (op.op !== 'add' && op.op !== 'replace') continue
            if (op.path === '/phase') {
              const phase = consolePhase(op.value)
              if (phase) forwarded.push({ op: 'replace', path: '/phase', value: phase })
              continue
            }
            forwarded.push({ op: 'add', path: op.path, value: op.value })
          }
          stream.patchState(forwarded)
          break
        }
        case 'RUN_FINISHED':
          finished = ev
          break
        case 'RUN_ERROR':
          failure = typeof ev.message === 'string' && ev.message ? ev.message : 'adhar-ai reported an error'
          break
        default:
          // RUN_STARTED (this run owns its lifecycle), STATE_SNAPSHOT (the
          // runtime's own state shape), CUSTOM and anything AG-UI adds later.
          break
      }
    }
  } catch (e) {
    failure = (e as Error)?.message || String(e)
  }

  // Never leave the browser with a half-open message or tool call: a stream
  // that died mid-sentence still has to read as ended.
  for (const id of openText) stream.textEnd(id)
  for (const id of openTools) stream.toolEnd(id)
  for (const name of steps.reverse()) stream.stepFinished(name)

  if (failure) return { text: '', error: failure }
  if (!finished) return { text: '', error: 'the adhar-ai stream ended before the run finished' }

  const outcome = finished.outcome as { type?: string; interrupts?: Array<Record<string, unknown>> } | undefined
  if (outcome?.type === 'interrupt') return approvalPause(stream, outcome.interrupts ?? [], finished.result)

  const run = finished.result as AdharAiResult | undefined
  if (!run || typeof run !== 'object') return { text: '', error: 'adhar-ai finished without a result' }
  return finishRun(stream, run, opts, { messageId: lastMessageId || stream.id('msg'), toolFailures, lastTool })
}

/**
 * The runtime wrote a plan and is holding the task for a human. Rendered as a
 * card with the plan and Approve/Decline — the decision goes back through the
 * console's BFF with the CLICKER's bearer (`/api/ai/tasks/:id/approve`).
 */
function approvalPause(stream: AguiStream, interrupts: Array<Record<string, unknown>>, result: unknown): DelegateResult {
  const approval = interrupts.find((i) => i.reason === 'approval' && typeof i.id === 'string')
  if (!approval) return { text: '', error: 'adhar-ai paused the run for a reason the console does not handle' }
  const meta = (approval.metadata ?? {}) as Record<string, unknown>
  const taskId = String(approval.id)
  const plan = Array.isArray(meta.plan) ? meta.plan.filter((s): s is string => typeof s === 'string').slice(0, 20) : []
  const writeAllowed = Boolean((result as { principal?: { write_allowed?: boolean } } | undefined)?.principal?.write_allowed)

  const text = `I wrote a ${plan.length > 1 ? `${plan.length}-step ` : ''}plan for this and stopped before acting. Nothing changes until you approve it.`
  const messageId = stream.id('msg')
  stream.textStart(messageId)
  stream.textDelta(messageId, text)
  stream.textEnd(messageId)

  stream.ui({
    id: stream.id('ui'),
    component: 'runtime-approval',
    title: 'Approval needed',
    props: {
      taskId,
      message: typeof approval.message === 'string' ? approval.message : undefined,
      plan,
      agent: typeof meta.agent === 'string' ? meta.agent : undefined,
      autonomy: typeof meta.autonomy === 'string' ? meta.autonomy : undefined,
      prompt: typeof meta.prompt === 'string' ? meta.prompt.slice(0, 400) : undefined,
      writeAllowed,
    },
  })
  stream.patchState([
    { op: 'replace', path: '/phase', value: 'awaiting-input' },
    {
      op: 'replace',
      path: '/adharAi',
      value: { kind: 'awaiting_approval', taskId, autonomy: meta.autonomy, writeAllowed },
    },
  ])
  return { text, approval: { taskId } }
}

/* ─────────────────────────── the run's ending ─────────────────────────── */

/**
 * Grounding, follow-ups, pull-request cards and audit facts — identical for a
 * streamed and a replayed run, because both end with the same `/chat` payload.
 */
function finishRun(
  stream: AguiStream,
  run: AdharAiResult,
  opts: DelegateOptions,
  seen: { messageId: string; toolFailures: number; lastTool: string },
): DelegateResult {
  const { messageId, toolFailures, lastTool } = seen
  const text = run.text?.trim() ?? ''

  // What the answer was grounded on — attached to the message as footnotes;
  // the chunk ids close the feedback loop. Silent when retrieval found nothing.
  const grounded = (run.grounded_on ?? []).filter(Boolean)
  const chunkIds = (run.grounding_chunk_ids ?? []).filter((n) => Number.isInteger(n))
  if (grounded.length > 0 || chunkIds.length > 0) {
    stream.custom('adhar.grounding', { messageId, sources: grounded, chunkIds })
  }

  // Next questions, derived from what the run actually did — never boilerplate.
  const followups: string[] = []
  for (const pr of (run.pull_requests ?? []).slice(0, 1)) {
    if (pr.title) followups.push(`Walk me through the changes in "${pr.title.slice(0, 60)}"`)
  }
  if (toolFailures > 0) followups.push(`Why did ${toolFailures === 1 ? 'that tool call' : `${toolFailures} tool calls`} fail, and does it change the answer?`)
  if (run.kind === 'budget_exhausted') followups.push('Continue from where you stopped')
  if (lastTool && !toolFailures) followups.push(`What else did ${lastTool.replace(/_/g, ' ')} return that you did not mention?`)
  if (grounded.length) followups.push(`Which of the ${grounded.length} sources mattered most here, and why?`)
  if (followups.length) stream.custom('adhar.followups', { messageId, items: followups.slice(0, 3) })

  // A card per proposed pull request — the outcome nobody should have to read
  // carefully to notice.
  for (const pr of run.pull_requests ?? []) {
    stream.ui({
      id: stream.id('ui'),
      component: 'proposal',
      title: pr.title ?? 'Proposed change',
      props: {
        title: pr.title ?? 'Proposed change',
        summary: pr.repo ? `${pr.repo}${pr.branch ? ` · ${pr.branch}` : ''}` : undefined,
        href: pr.url,
        cta: pr.url ? 'Review pull request' : undefined,
        tone: 'info',
      },
    })
  }

  // The audit trail. `autonomy` is what the runtime GRANTED, which may be
  // lower than what was asked for.
  stream.patchState([
    {
      op: 'replace',
      path: '/adharAi',
      value: {
        kind: run.kind,
        steps: run.steps,
        auditId: run.audit_id,
        autonomy: run.autonomy,
        requested: opts.autonomy && opts.autonomy !== run.autonomy ? opts.autonomy : undefined,
        writeAllowed: run.principal?.write_allowed ?? false,
        authenticated: run.principal?.authenticated ?? false,
        pullRequests: run.pull_requests?.length ?? 0,
        grounded: grounded.length,
        ...(opts.model ? { model: opts.model } : {}),
      },
    },
  ])

  // `budget_exhausted` and `error` are real outcomes, not silence.
  if (!text && run.kind === 'budget_exhausted') {
    return { text: '', result: run, error: 'The run hit its step or tool budget before reaching an answer.' }
  }
  if (!text && run.kind === 'error') {
    return { text: '', result: run, error: run.error || 'adhar-ai reported an error with no detail.' }
  }
  return { text, result: run }
}
