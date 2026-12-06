import type { K8sIdentity } from '../k8s/gateway.ts'

/**
 * Chat ⇄ the AG-UI run loop.
 *
 * Chat does not get its own agent. It builds the same `RunAgentInput` the
 * browser POSTs to /api/ai/agui, hands it to `runAgent` (agui/run.ts), reads
 * the AG-UI SSE stream back, and folds it into one answer a chat message can
 * carry. Three things are different from a browser run, all on purpose:
 *
 *   1. `tools: []` — chat declares NO frontend tools. Page actions, navigation
 *      and approvals belong to a browser; a chat run that wants one ends with
 *      `awaiting_tool_result` and the reply says "continue in the console".
 *   2. The surface is named in `context`, so the agent writes for a chat
 *      message (short, no components) and knows a proposed change is reviewed
 *      and applied in the console, never from chat.
 *   3. A proposal (`adhar.ui` component `proposal`) is reported as a summary
 *      plus a console link — the manifest and any apply control stay in the
 *      console.
 */

export interface ChatTurn {
  role: 'user' | 'assistant'
  content: string
}

export interface Finding {
  id?: string
  severity: string
  title: string
  detail?: string
}

/** Everything a chat reply needs from one run. */
export interface AgentOutcome {
  text: string
  agentName?: string
  findings: Finding[]
  /** Distinct cluster/graph tools the agent called (UI/bookkeeping tools left out). */
  tools: string[]
  proposals: Array<{ summary: string }>
  /** Generative-UI views the console would have drawn (titles only). */
  visuals: string[]
  followups: string[]
  /** The run paused for a tool only the browser can run. */
  needsConsole?: { tool: string }
  error?: string
}

/** Tools whose effect is UI/bookkeeping — not worth naming as "tools used". */
const AGENTIC = new Set(['update_plan', 'record_finding', 'render_ui', 'suggest_followups'])

const MAX_HISTORY_TURNS = 10
const MAX_TURN_CHARS = 1_500
const MAX_QUESTION_CHARS = 4_000

export function chatContext(surface: string): string {
  return [
    `You are answering inside ${surface}, not the console. Your reply is posted as one chat message.`,
    `- Keep it short: lead with the answer, then the evidence. Plain Markdown; no tables wider than 3 columns.`,
    `- render_ui output is NOT shown in chat — prefer record_finding for anything the person must see.`,
    `- You cannot navigate, open pages or run page actions here. If the next step needs the console, say so.`,
    `- Changes are never applied from chat. propose_change records a proposal the person reviews and applies in Adhar Console; say exactly that.`,
  ].join('\n')
}

/** Build the RunAgentInput for one chat turn. `threadKey` makes a chat thread one conversation. */
export function buildRunInput(opts: {
  provider: string
  threadKey: string
  question: string
  history: ChatTurn[]
  agent: string
  surface: string
  runId?: string
}): Record<string, unknown> {
  const turns = opts.history.slice(-MAX_HISTORY_TURNS).filter((t) => t.content.trim())
  const messages = [
    ...turns.map((t, i) => ({ id: `h${i}`, role: t.role, content: t.content.slice(0, MAX_TURN_CHARS) })),
    { id: 'q', role: 'user', content: opts.question.slice(0, MAX_QUESTION_CHARS) },
  ]
  return {
    threadId: `chat:${opts.provider}:${opts.threadKey}`.slice(0, 200),
    runId: opts.runId ?? crypto.randomUUID(),
    state: {},
    messages,
    // NEVER declare frontend tools from chat — see the header.
    tools: [],
    context: [{ description: 'Where you are answering', value: chatContext(opts.surface) }],
    forwardedProps: { agent: opts.agent, surface: 'chat' },
  }
}

type Ev = Record<string, unknown> & { type?: string }

/** Read an AG-UI SSE body to the end and fold it into an AgentOutcome. */
export async function consumeAgui(body: ReadableStream<Uint8Array>): Promise<AgentOutcome> {
  const out: AgentOutcome = { text: '', findings: [], tools: [], proposals: [], visuals: [], followups: [] }
  const msgs = new Map<string, string>()
  let lastText = ''
  const tools = new Set<string>()
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buf = ''

  const handle = (ev: Ev) => {
    switch (ev.type) {
      case 'STATE_SNAPSHOT': {
        const s = (ev.snapshot ?? {}) as { agent?: { name?: string }; findings?: Finding[] }
        if (s.agent?.name) out.agentName = s.agent.name
        if (Array.isArray(s.findings)) out.findings = s.findings.slice()
        break
      }
      case 'STATE_DELTA': {
        for (const op of (ev.delta ?? []) as Array<{ op: string; path: string; value?: unknown }>) {
          if (op.op === 'add' && op.path === '/findings/-' && op.value) out.findings.push(op.value as Finding)
          else if (op.op === 'replace' && op.path === '/agent') {
            const name = (op.value as { name?: string } | undefined)?.name
            if (name) out.agentName = name
          }
        }
        break
      }
      case 'TEXT_MESSAGE_START':
        msgs.set(String(ev.messageId), '')
        break
      case 'TEXT_MESSAGE_CONTENT': {
        const id = String(ev.messageId)
        msgs.set(id, (msgs.get(id) ?? '') + String(ev.delta ?? ''))
        break
      }
      case 'TEXT_MESSAGE_END': {
        const t = (msgs.get(String(ev.messageId)) ?? '').trim()
        // The answer is the last message the agent finished with something in it.
        if (t) lastText = t
        break
      }
      case 'TOOL_CALL_START': {
        const name = String(ev.toolCallName ?? '')
        if (name && !AGENTIC.has(name)) tools.add(name)
        break
      }
      case 'CUSTOM': {
        const v = (ev.value ?? {}) as Record<string, unknown>
        if (ev.name === 'adhar.ui') {
          if (v.component === 'proposal') {
            const props = (v.props ?? {}) as { summary?: unknown }
            out.proposals.push({ summary: String(props.summary ?? 'A change was proposed').slice(0, 500) })
          } else {
            out.visuals.push(String(v.title ?? v.component ?? 'view'))
          }
        } else if (ev.name === 'adhar.followups' && Array.isArray(v.items)) {
          out.followups = (v.items as unknown[]).map((s) => String(s)).slice(0, 4)
        }
        break
      }
      case 'RUN_FINISHED': {
        const r = (ev.result ?? {}) as { status?: string; toolName?: string }
        if (r.status === 'awaiting_tool_result') out.needsConsole = { tool: String(r.toolName ?? 'a console action') }
        break
      }
      case 'RUN_ERROR':
        out.error = String(ev.message ?? 'the run failed')
        break
    }
  }

  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let sep: number
    while ((sep = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, sep)
      buf = buf.slice(sep + 2)
      const data = frame.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n')
      if (!data) continue
      try {
        handle(JSON.parse(data) as Ev)
      } catch {
        // a malformed frame is skipped, not fatal
      }
    }
  }
  out.text = lastText
  out.tools = [...tools]
  return out
}

export type RunAgentFn = (
  rawInput: unknown,
  opts: { identity: K8sIdentity; signal?: AbortSignal },
) => Response | Promise<Response>

/** Run one chat turn through runAgent and return the folded outcome. Never throws. */
export async function runChatAgent(
  runAgent: RunAgentFn,
  input: Record<string, unknown>,
  identity: K8sIdentity,
  signal?: AbortSignal,
): Promise<AgentOutcome> {
  const empty = (error: string): AgentOutcome => ({ text: '', findings: [], tools: [], proposals: [], visuals: [], followups: [], error })
  let res: Response
  try {
    // No `source`: the git tools refuse without the caller's organisation.
    res = await runAgent(input, { identity, signal })
  } catch (e) {
    return empty(e instanceof Error ? e.message : String(e))
  }
  const type = res.headers.get('content-type') ?? ''
  if (!res.ok || !res.body || !type.includes('text/event-stream')) {
    const body = (await res.json().catch(() => ({}))) as { error?: string }
    if (body.error === 'ai_not_configured') return empty('Adhar AI is not configured on this console.')
    return empty(`the agent refused the request (${body.error ?? `HTTP ${res.status}`})`)
  }
  try {
    return await consumeAgui(res.body)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return empty(/abort|timed? ?out/i.test(msg) ? 'the agent took too long and was stopped' : msg)
  }
}
