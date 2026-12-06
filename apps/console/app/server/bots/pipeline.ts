import { buildRunInput, runChatAgent, type AgentOutcome, type ChatTurn, type RunAgentFn } from './agent.ts'
import type { BotConfig } from './config.ts'
import { placeAllowed, type Concurrency, type PolicyRefusal, type RateLimiter } from './guard.ts'
import type { ChatIdentityResolver, ChatPrincipal } from './identity.ts'

/**
 * The provider-neutral half of every chat bot.
 *
 * A provider (Slack, Mattermost, later Microsoft Teams / Google Chat) does
 * three provider-shaped things — authenticate the webhook, normalise the
 * message, and draw + deliver the reply — and implements `ChatAdapter` for
 * the parts this pipeline calls. Everything that decides WHETHER and AS WHOM
 * to answer lives here, once: allow-lists, rate limits, the concurrency
 * ceiling, identity, the agent run, and the audit line.
 */

export interface InboundMessage {
  provider: string
  workspace: string
  channel: string
  /** A one-to-one conversation with the bot. */
  isDirect: boolean
  /** Provider user id. */
  user: string
  /** The question, with the bot mention already removed. */
  text: string
  /** Stable per conversation; the same key continues the same agent thread. */
  threadKey: string
}

/** A reply to deliver. Adapters render each kind in their own format. */
export type BotReply =
  | { kind: 'answer'; outcome: AgentOutcome; agent: string; runAs: string; consoleUrl: string }
  | { kind: 'notice'; text: string; consoleUrl?: string }

export interface ChatAdapter {
  readonly provider: string
  /** Human name of the surface, given to the agent ("Slack"). */
  readonly surface: string
  /** The chat user's profile (email is what maps them to a platform account). */
  profile(msg: InboundMessage): Promise<ChatPrincipal>
  /** Earlier turns of this conversation, oldest first (optional). */
  history?(msg: InboundMessage): Promise<ChatTurn[]>
  /** Show that work started (optional); whatever it returns is passed to deliver. */
  started?(msg: InboundMessage, agent: string): Promise<unknown>
  deliver(msg: InboundMessage, reply: BotReply, startedHandle?: unknown): Promise<void>
}

export interface PipelineDeps {
  config: BotConfig
  identity: ChatIdentityResolver
  limiter: RateLimiter
  concurrency: Concurrency
  runAgent: RunAgentFn
  now?: () => number
  audit?: (entry: Record<string, unknown>) => void
}

const POLICY_TEXT: Record<PolicyRefusal, (m: InboundMessage) => string> = {
  team_not_allowed: (m) =>
    `Adhar AI is not enabled for this workspace. A platform admin can add team id \`${m.workspace}\` to BOT_ALLOWED_TEAMS.`,
  channel_not_allowed: () => 'Adhar AI is not enabled in this channel. Ask in an enabled channel or message the bot directly.',
  dm_not_allowed: () => 'Adhar AI does not answer direct messages on this platform. Ask in an enabled channel.',
}

/** `"security: is anything exposed?"` → agent `security`. Only allow-listed agent ids are recognised. */
export function pickAgent(text: string, cfg: BotConfig): { agent: string; question: string } {
  const m = text.trim().match(/^([a-z][\w-]*)\s*[:,]?\s+([\s\S]+)$/i)
  if (m && cfg.agents.includes(m[1].toLowerCase())) return { agent: m[1].toLowerCase(), question: m[2].trim() }
  return { agent: cfg.defaultAgent, question: text.trim() }
}

export function helpText(cfg: BotConfig, how: string): string {
  return [
    `*Adhar AI* answers platform questions with *your own* read-only permissions.`,
    `Ask: ${how}`,
    `Pick an agent by starting with its name: ${cfg.agents.map((a) => `\`${a}\``).join(', ')} (default \`${cfg.defaultAgent}\`).`,
    `Chat never changes anything — proposed fixes are reviewed and applied in Adhar Console.`,
  ].join('\n')
}

/** True when the text asks for help rather than asking a question. */
export function isHelp(text: string): boolean {
  return /^\s*(help|\?|-h|--help)?\s*$/i.test(text)
}

/**
 * Answer one inbound message end to end. Never throws: every failure becomes a
 * notice delivered back to the person, plus an audit line.
 */
export async function answerChat(msg: InboundMessage, adapter: ChatAdapter, deps: PipelineDeps): Promise<void> {
  const cfg = deps.config
  const now = deps.now ?? Date.now
  const started = now()
  const audit = deps.audit ?? defaultAudit
  const base = { provider: msg.provider, team: msg.workspace, channel: msg.channel, chatUser: msg.user }
  const notice = async (text: string, outcome: string, extra: Record<string, unknown> = {}) => {
    audit({ ...base, outcome, ...extra })
    await adapter.deliver(msg, { kind: 'notice', text, consoleUrl: cfg.consoleUrl || undefined }).catch((e) =>
      console.error(`[bots] ${msg.provider} could not deliver a notice: ${e instanceof Error ? e.message : e}`)
    )
  }

  const refused = placeAllowed(cfg, msg)
  if (refused) return notice(POLICY_TEXT[refused](msg), refused)

  if (isHelp(msg.text)) return notice(helpText(cfg, adapter.provider === 'slack' ? 'mention the bot, DM it, or use `/adhar <question>`' : '`/adhar <question>`'), 'help')

  if (!deps.limiter.take(`u:${msg.provider}:${msg.workspace}:${msg.user}`, cfg.ratePerUserPerMin)) {
    return notice('You are asking faster than Adhar AI answers from chat. Give it a minute.', 'rate_limited_user')
  }
  if (!msg.isDirect && !deps.limiter.take(`c:${msg.provider}:${msg.workspace}:${msg.channel}`, cfg.ratePerChannelPerMin)) {
    return notice('This channel is asking faster than Adhar AI answers. Give it a minute.', 'rate_limited_channel')
  }

  const release = deps.concurrency.tryAcquire(cfg.maxConcurrent)
  if (!release) return notice('Adhar AI is busy with other questions. Try again in a minute.', 'busy')

  try {
    let principal: ChatPrincipal
    try {
      principal = await adapter.profile(msg)
    } catch (e) {
      console.error(`[bots] ${msg.provider} profile lookup failed: ${e instanceof Error ? e.message : e}`)
      return await notice('Adhar AI could not look up your chat profile. Try again in a minute.', 'profile_failed')
    }
    const who = await deps.identity.resolve(principal, cfg).catch((e) => {
      console.error(`[bots] identity resolution failed: ${e instanceof Error ? e.message : e}`)
      return { ok: false as const, code: 'directory_unavailable' as const, message: 'The identity service is unavailable right now. Try again in a minute.' }
    })
    if (!who.ok) return await notice(who.message, `identity:${who.code}`)

    const { agent, question } = pickAgent(msg.text, cfg)
    const handle = await adapter.started?.(msg, agent).catch(() => undefined)
    const history = adapter.history ? await adapter.history(msg).catch(() => [] as ChatTurn[]) : []
    const input = buildRunInput({
      provider: msg.provider,
      threadKey: msg.threadKey,
      question,
      history,
      agent,
      surface: adapter.surface,
    })
    const outcome = await runChatAgent(deps.runAgent, input, who.identity, AbortSignal.timeout(cfg.runTimeoutMs))

    audit({
      ...base,
      outcome: outcome.error ? 'run_error' : outcome.needsConsole ? 'needs_console' : 'answered',
      platformUser: who.identity.user.username,
      identityMode: who.mode,
      agent,
      tools: outcome.tools,
      findings: outcome.findings.length,
      proposals: outcome.proposals.length,
      ms: now() - started,
    })
    await adapter.deliver(msg, { kind: 'answer', outcome, agent, runAs: who.label, consoleUrl: cfg.consoleUrl }, handle)
  } catch (e) {
    console.error(`[bots] ${msg.provider} answer failed: ${e instanceof Error ? e.message : e}`)
    await notice('Adhar AI hit an error answering this. Try again, or ask in the console.', 'internal_error')
  } finally {
    release()
  }
}

function defaultAudit(entry: Record<string, unknown>): void {
  try {
    console.log(JSON.stringify({ ts: new Date().toISOString(), kind: 'bot.audit', ...entry }))
  } catch {
    // never let logging break a reply
  }
}
