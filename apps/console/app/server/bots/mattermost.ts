import type { BotConfig, MattermostConfig } from './config.ts'
import { timingSafeEqual, type Deduper } from './guard.ts'
import type { ChatPrincipal } from './identity.ts'
import { answerChat, helpText, isHelp, type BotReply, type ChatAdapter, type InboundMessage, type PipelineDeps } from './pipeline.ts'

/**
 * Mattermost: a custom slash command (`/adhar <question>`) — the common
 * on-prem setup. An outgoing webhook's payload (same form plus
 * `trigger_word`) is accepted and authenticated too, but it carries no
 * response_url and an agent run cannot finish inside its timeout, so it is
 * answered with a pointer to the slash command.
 *
 * Authentication is the command's token (Mattermost has no request
 * signature), compared in constant time. There is no timestamp to bound
 * replays; the token travels over TLS between Mattermost and the console and
 * the answer goes only to Mattermost's own response_url on MATTERMOST_URL's
 * host, so a replayed request can at most re-ask the same question into the
 * same place.
 *
 * Markdown is native to Mattermost, so the agent's text goes through
 * unchanged apart from neutralising channel-wide mentions.
 */

const MAX_BODY_BYTES = 256_000

export interface MattermostDeps extends PipelineDeps {
  mattermost: MattermostConfig
  fetch: typeof fetch
  dedupe: Deduper
  defer(work: Promise<void>): void
}

/** `@channel`, `@all`, `@here` in model output must not page a whole channel. */
export function defang(md: string): string {
  return md.replace(/@(channel|all|here|everyone)\b/gi, '@​$1')
}

/** Mattermost may reply only on its own host (response_url arrives in the request body). */
export function sameHost(raw: string, base: string): boolean {
  try {
    const u = new URL(raw)
    const b = new URL(base)
    return u.host === b.host && (u.protocol === 'https:' || b.protocol === 'http:')
  } catch {
    return false
  }
}

export function renderMattermost(r: BotReply): string {
  if (r.kind === 'notice') return r.consoleUrl ? `${r.text}\n\n[Open Adhar Console](${r.consoleUrl})` : r.text
  const o = r.outcome
  const out: string[] = []
  if (o.text.trim()) out.push(defang(o.text.trim()).slice(0, 12_000))
  if (o.error) out.push(`:warning: Adhar AI could not finish: ${defang(o.error).slice(0, 400)}`)
  if (o.findings.length) {
    out.push('**Findings**\n' + o.findings.slice(0, 8).map((f) => `- **${f.severity}** ${defang(f.title).slice(0, 160)}${f.detail ? ` — ${defang(f.detail).replace(/\s+/g, ' ').slice(0, 220)}` : ''}`).join('\n'))
  }
  for (const p of o.proposals.slice(0, 3)) {
    out.push(`:memo: **Proposed change** — ${defang(p.summary)}\n_Chat never applies changes. Review and apply it in Adhar Console._`)
  }
  if (o.needsConsole) out.push(`The next step needs the console (the agent asked for \`${o.needsConsole.tool}\`).`)
  if (o.followups.length) out.push(`_Try next:_ ${o.followups.map((f) => `“${defang(f)}”`).join(' · ')}`)
  const meta = [`Answered by **${o.agentName ?? r.agent}**`, `read-only as ${r.runAs}`, o.tools.length ? `tools: ${o.tools.map((t) => `\`${t}\``).join(', ')}` : 'no cluster tools used']
  out.push(`_${meta.join(' · ')}_`)
  if (r.consoleUrl) out.push(`[Continue in Adhar Console](${r.consoleUrl})`)
  return out.join('\n\n')
}

class MattermostAdapter implements ChatAdapter {
  readonly provider = 'mattermost'
  readonly surface = 'Mattermost'
  constructor(
    private readonly cfg: MattermostConfig,
    private readonly f: typeof fetch,
    private readonly responseUrl: string,
    private readonly inChannel: boolean,
  ) {}

  async profile(msg: InboundMessage): Promise<ChatPrincipal> {
    const res = await this.f(`${this.cfg.url}/api/v4/users/${encodeURIComponent(msg.user)}`, {
      headers: { authorization: `Bearer ${this.cfg.botToken}` },
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      throw new Error(`Mattermost users lookup failed: HTTP ${res.status}`)
    }
    const u = (await res.json()) as { id: string; email?: string; delete_at?: number; is_bot?: boolean; roles?: string; first_name?: string; last_name?: string }
    return {
      provider: 'mattermost',
      workspace: msg.workspace,
      userId: msg.user,
      email: u.email,
      displayName: [u.first_name, u.last_name].filter(Boolean).join(' ') || undefined,
      isBot: Boolean(u.is_bot),
      isGuest: /\bsystem_guest\b/.test(u.roles ?? ''),
      deleted: Boolean(u.delete_at),
    }
  }

  async deliver(_msg: InboundMessage, reply: BotReply): Promise<void> {
    if (!sameHost(this.responseUrl, this.cfg.url)) throw new Error('refusing a response_url that is not this Mattermost')
    const res = await this.f(this.responseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        response_type: this.inChannel && reply.kind === 'answer' ? 'in_channel' : 'ephemeral',
        text: renderMattermost(reply),
      }),
      signal: AbortSignal.timeout(10_000),
    })
    await res.body?.cancel().catch(() => {})
    if (!res.ok) throw new Error(`Mattermost response_url failed: HTTP ${res.status}`)
  }
}

async function readForm(req: Request): Promise<URLSearchParams | null> {
  const declared = Number(req.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null
  const buf = await req.arrayBuffer().catch(() => null)
  if (!buf || buf.byteLength > MAX_BODY_BYTES) return null
  const raw = new TextDecoder().decode(buf)
  const type = req.headers.get('content-type') ?? ''
  if (type.includes('application/json')) {
    try {
      const o = JSON.parse(raw) as Record<string, unknown>
      return new URLSearchParams(Object.entries(o).map(([k, v]) => [k, String(v ?? '')]))
    } catch {
      return null
    }
  }
  return new URLSearchParams(raw)
}

export function channelPublic(cfg: BotConfig, channel: string, isDirect: boolean): boolean {
  return !isDirect && cfg.publicChannels.has(channel)
}

/** POST /api/bots/mattermost/commands */
export async function handleMattermostCommand(req: Request, deps: MattermostDeps): Promise<Response> {
  const p = await readForm(req)
  if (!p) return Response.json({ error: 'invalid_request' }, { status: 400 })
  const token = p.get('token') ?? ''
  if (!deps.mattermost.commandTokens.some((t) => timingSafeEqual(token, t))) {
    console.warn('[bots] mattermost request refused: bad token')
    return Response.json({ error: 'invalid_token' }, { status: 401 })
  }
  const team = p.get('team_id') ?? ''
  const channel = p.get('channel_id') ?? ''
  const user = p.get('user_id') ?? ''
  const trigger = p.get('trigger_word') ?? ''
  let text = (p.get('text') ?? '').trim()
  if (trigger && text.toLowerCase().startsWith(trigger.toLowerCase())) text = text.slice(trigger.length).trim()
  if (!team || !channel || !user) return Response.json({ error: 'invalid_command' }, { status: 400 })

  if (isHelp(text)) return Response.json({ response_type: 'ephemeral', text: helpText(deps.config, '`/adhar <question>`').replace(/(?<!\*)\*(?!\*)([^*]+)\*/g, '**$1**') })

  const responseUrl = p.get('response_url') ?? ''
  if (!responseUrl || !sameHost(responseUrl, deps.mattermost.url)) {
    // Outgoing webhooks carry no response_url: there is nowhere to answer later.
    return Response.json({ response_type: 'ephemeral', text: 'Use the `/adhar` slash command to ask Adhar AI.' })
  }
  const dedupeKey = p.get('trigger_id') || p.get('post_id') || ''
  if (dedupeKey && deps.dedupe.seen(`mm:${dedupeKey}`)) return Response.json({ response_type: 'ephemeral', text: '' })

  const isDirect = (p.get('channel_name') ?? '').includes('__')
  const msg: InboundMessage = {
    provider: 'mattermost',
    workspace: team,
    channel,
    isDirect,
    user,
    text,
    threadKey: `${team}:${channel}:${dedupeKey || crypto.randomUUID()}`,
  }
  const adapter = new MattermostAdapter(deps.mattermost, deps.fetch, responseUrl, channelPublic(deps.config, channel, isDirect))
  deps.defer(answerChat(msg, adapter, deps))
  return Response.json({ response_type: 'ephemeral', text: ':hourglass_flowing_sand: Asking Adhar AI…' })
}
