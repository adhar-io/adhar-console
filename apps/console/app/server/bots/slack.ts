import type { ChatTurn } from './agent.ts'
import type { BotConfig, SlackConfig } from './config.ts'
import { timingSafeEqual, type Deduper } from './guard.ts'
import type { ChatPrincipal } from './identity.ts'
import { answerChat, helpText, isHelp, type BotReply, type ChatAdapter, type InboundMessage, type PipelineDeps } from './pipeline.ts'
import { renderReply, type SlackMessage } from './slack-render.ts'

/**
 * Slack: Events API (app_mention, message.im) and the `/adhar` slash command.
 *
 * Every request is authenticated by Slack's v0 request signature — an
 * HMAC-SHA256 of `v0:{timestamp}:{raw body}` with the app's signing secret —
 * and refused when the timestamp is more than five minutes from now (replay).
 * Slack expects an HTTP answer within three seconds and retries otherwise, so
 * both endpoints acknowledge at once and do the work in the background; an
 * event Slack retries anyway is recognised by its `event_id` and not answered
 * twice.
 */

export const MAX_SKEW_S = 300
const MAX_BODY_BYTES = 1_000_000

/* ───────────────────────── signature ───────────────────────── */

const enc = new TextEncoder()

async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data)))
  return Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** The `X-Slack-Signature` value Slack would send for this body (exported for tests). */
export async function slackSignature(secret: string, timestamp: string, rawBody: string): Promise<string> {
  return `v0=${await hmacHex(secret, `v0:${timestamp}:${rawBody}`)}`
}

export type VerifyResult = { ok: true } | { ok: false; reason: 'missing' | 'stale' | 'bad_signature' }

export async function verifySlackRequest(
  secret: string,
  headers: Headers,
  rawBody: string,
  nowMs: number,
): Promise<VerifyResult> {
  const ts = headers.get('x-slack-request-timestamp') ?? ''
  const sig = headers.get('x-slack-signature') ?? ''
  if (!/^\d{1,12}$/.test(ts) || !sig.startsWith('v0=')) return { ok: false, reason: 'missing' }
  if (Math.abs(Math.floor(nowMs / 1000) - Number(ts)) > MAX_SKEW_S) return { ok: false, reason: 'stale' }
  const expected = await slackSignature(secret, ts, rawBody)
  return timingSafeEqual(sig, expected) ? { ok: true } : { ok: false, reason: 'bad_signature' }
}

/* ───────────────────────── Web API client ───────────────────────── */

/** Only Slack's own hosts may receive a reply (response_url comes from the request body). */
export function isSlackResponseUrl(raw: string): boolean {
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' && (u.hostname === 'hooks.slack.com' || u.hostname.endsWith('.slack.com'))
  } catch {
    return false
  }
}

export class SlackApi {
  constructor(
    private readonly cfg: SlackConfig,
    private readonly f: typeof fetch,
  ) {}

  async #call<T>(method: string, body: object, http: 'GET' | 'POST' = 'POST'): Promise<T> {
    const url = new URL(`${this.cfg.apiBase}/${method}`)
    let init: RequestInit
    if (http === 'GET') {
      for (const [k, v] of Object.entries(body)) if (v !== undefined) url.searchParams.set(k, String(v))
      init = { method: 'GET', headers: { authorization: `Bearer ${this.cfg.botToken}` } }
    } else {
      init = {
        method: 'POST',
        headers: { authorization: `Bearer ${this.cfg.botToken}`, 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(body),
      }
    }
    const res = await this.f(url.toString(), { ...init, signal: AbortSignal.timeout(10_000) })
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string } & T
    if (!res.ok || !data.ok) throw new Error(`Slack ${method} failed: ${data.error ?? `HTTP ${res.status}`}`)
    return data
  }

  usersInfo(user: string) {
    return this.#call<{ user: SlackUser }>('users.info', { user }, 'GET')
  }

  replies(channel: string, ts: string) {
    return this.#call<{ messages?: SlackMsg[] }>('conversations.replies', { channel, ts, limit: 30 }, 'GET')
  }

  postMessage(m: { channel: string; thread_ts?: string } & SlackMessage) {
    return this.#call<{ ts: string; channel: string }>('chat.postMessage', { ...m, unfurl_links: false, unfurl_media: false })
  }

  update(m: { channel: string; ts: string } & SlackMessage) {
    return this.#call<{ ts: string }>('chat.update', m)
  }

  postEphemeral(m: { channel: string; user: string; thread_ts?: string } & SlackMessage) {
    return this.#call<{ message_ts: string }>('chat.postEphemeral', m)
  }

  /** Reply through a slash command's response_url (no bot token involved). */
  async respond(responseUrl: string, payload: Record<string, unknown>): Promise<void> {
    if (!isSlackResponseUrl(responseUrl)) throw new Error('refusing a response_url that is not Slack')
    const res = await this.f(responseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    })
    await res.body?.cancel().catch(() => {})
    if (!res.ok) throw new Error(`Slack response_url failed: HTTP ${res.status}`)
  }
}

interface SlackUser {
  id: string
  team_id?: string
  deleted?: boolean
  is_bot?: boolean
  is_app_user?: boolean
  is_restricted?: boolean
  is_ultra_restricted?: boolean
  real_name?: string
  profile?: { email?: string; real_name?: string; display_name?: string }
}

interface SlackMsg {
  ts?: string
  user?: string
  bot_id?: string
  subtype?: string
  text?: string
}

/** Slack-encoded text → plain: drop mentions of the bot, decode the three entities. */
export function cleanText(text: string, botUserId?: string): string {
  let t = text
  if (botUserId) t = t.replace(new RegExp(`<@${botUserId}(\\|[^>]*)?>`, 'g'), '')
  else t = t.replace(/^\s*<@[A-Z0-9]+(\|[^>]*)?>/, '')
  return t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim()
}

/* ───────────────────────── the adapter ───────────────────────── */

/** Where a Slack answer goes. */
type SlackTarget =
  | {
    via: 'thread'
    channel: string
    threadTs: string
    /** The message being answered (left out of the history). */
    currentTs: string
    /** The message is a reply inside an existing thread, so there is history to read. */
    inThread: boolean
    ephemeral: boolean
    botUserId?: string
  }
  | { via: 'response_url'; url: string; inChannel: boolean }

export class SlackAdapter implements ChatAdapter {
  readonly provider = 'slack'
  readonly surface = 'Slack'
  constructor(
    private readonly api: SlackApi,
    private readonly target: SlackTarget,
  ) {}

  async profile(msg: InboundMessage): Promise<ChatPrincipal> {
    const { user } = await this.api.usersInfo(msg.user)
    return {
      provider: 'slack',
      workspace: msg.workspace,
      userId: msg.user,
      homeTeam: user.team_id,
      email: user.profile?.email,
      displayName: user.profile?.real_name || user.real_name,
      isBot: Boolean(user.is_bot || user.is_app_user),
      isGuest: Boolean(user.is_restricted || user.is_ultra_restricted),
      deleted: Boolean(user.deleted),
    }
  }

  /**
   * The thread so far: the asker's own messages and the bot's replies only.
   * Other people in the thread are left out — their text would otherwise
   * steer an agent that runs with the asker's permissions.
   */
  async history(msg: InboundMessage): Promise<ChatTurn[]> {
    const t = this.target
    if (t.via !== 'thread' || t.ephemeral || !t.inThread) return []
    const { messages = [] } = await this.api.replies(t.channel, t.threadTs)
    const turns: ChatTurn[] = []
    for (const m of messages) {
      if (!m.text || m.ts === t.currentTs) continue
      if (m.bot_id && t.botUserId && m.user === t.botUserId) turns.push({ role: 'assistant', content: m.text })
      else if (!m.bot_id && !m.subtype && m.user === msg.user) turns.push({ role: 'user', content: cleanText(m.text, t.botUserId) })
    }
    return turns.slice(-10)
  }

  async started(_msg: InboundMessage, agent: string): Promise<unknown> {
    const t = this.target
    if (t.via !== 'thread' || t.ephemeral) return undefined
    const working: SlackMessage = {
      text: `Looking into it (${agent})…`,
      blocks: [{ type: 'context', elements: [{ type: 'mrkdwn', text: `:hourglass_flowing_sand: Looking into it with the *${agent}* agent…` }] }],
    }
    const posted = await this.api.postMessage({ channel: t.channel, thread_ts: t.threadTs, ...working })
    return posted.ts
  }

  async deliver(msg: InboundMessage, reply: BotReply, handle?: unknown): Promise<void> {
    const body = renderReply(reply)
    const t = this.target
    if (t.via === 'response_url') {
      await this.api.respond(t.url, { response_type: t.inChannel && reply.kind === 'answer' ? 'in_channel' : 'ephemeral', ...body })
      return
    }
    if (t.ephemeral) {
      await this.api.postEphemeral({ channel: t.channel, user: msg.user, thread_ts: t.threadTs, ...body })
      return
    }
    if (typeof handle === 'string' && handle) {
      await this.api.update({ channel: t.channel, ts: handle, ...body })
      return
    }
    await this.api.postMessage({ channel: t.channel, thread_ts: t.threadTs, ...body })
  }
}

/* ───────────────────────── endpoints ───────────────────────── */

export interface SlackDeps extends PipelineDeps {
  slack: SlackConfig
  fetch: typeof fetch
  dedupe: Deduper
  now: () => number
  /** Run work after the HTTP answer (tests capture it; the server lets it float). */
  defer(work: Promise<void>): void
}

async function readRaw(req: Request): Promise<string | null> {
  const declared = Number(req.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null
  const buf = await req.arrayBuffer().catch(() => null)
  if (!buf || buf.byteLength > MAX_BODY_BYTES) return null
  return new TextDecoder().decode(buf)
}

async function authenticate(req: Request, deps: SlackDeps): Promise<{ raw: string } | Response> {
  const raw = await readRaw(req)
  if (raw === null) return Response.json({ error: 'request_entity_too_large' }, { status: 413 })
  const v = await verifySlackRequest(deps.slack.signingSecret, req.headers, raw, deps.now())
  if (!v.ok) {
    console.warn(`[bots] slack request refused: ${v.reason}`)
    return Response.json({ error: 'invalid_signature' }, { status: 401 })
  }
  return { raw }
}

const ok = () => new Response(null, { status: 200, headers: { 'x-slack-no-retry': '1' } })

interface SlackEventEnvelope {
  type?: string
  challenge?: string
  team_id?: string
  event_id?: string
  authorizations?: Array<{ user_id?: string; is_bot?: boolean }>
  event?: {
    type?: string
    subtype?: string
    bot_id?: string
    user?: string
    text?: string
    channel?: string
    channel_type?: string
    ts?: string
    thread_ts?: string
    team?: string
  }
}

export function channelIsPublicReply(cfg: BotConfig, channel: string, isDirect: boolean): boolean {
  return isDirect || cfg.publicChannels.has(channel)
}

/** POST /api/bots/slack/events */
export async function handleSlackEvents(req: Request, deps: SlackDeps): Promise<Response> {
  const auth = await authenticate(req, deps)
  if (auth instanceof Response) return auth
  let env: SlackEventEnvelope
  try {
    env = JSON.parse(auth.raw)
  } catch {
    return Response.json({ error: 'invalid_json' }, { status: 400 })
  }

  if (env.type === 'url_verification') return Response.json({ challenge: String(env.challenge ?? '') })
  if (env.type !== 'event_callback' || !env.event) return ok()

  // A retry of an event this process already took is acknowledged and dropped.
  if (env.event_id && deps.dedupe.seen(`slack:${env.event_id}`)) return ok()

  const ev = env.event
  const botUserId = env.authorizations?.find((a) => a.is_bot)?.user_id ?? env.authorizations?.[0]?.user_id
  // Never answer a bot (including ourselves) or an edit/join/etc. subtype.
  if (ev.bot_id || ev.subtype || !ev.user || !ev.channel || !ev.ts || (botUserId && ev.user === botUserId)) return ok()
  const isDirect = ev.channel_type === 'im'
  const wanted = ev.type === 'app_mention' || (ev.type === 'message' && isDirect)
  if (!wanted) return ok()

  const workspace = env.team_id ?? ev.team ?? ''
  const threadTs = ev.thread_ts ?? ev.ts
  const msg: InboundMessage = {
    provider: 'slack',
    workspace,
    channel: ev.channel,
    isDirect,
    user: ev.user,
    text: cleanText(ev.text ?? '', botUserId),
    // One agent thread per Slack thread: a follow-up continues the conversation.
    threadKey: `${workspace}:${ev.channel}:${threadTs}`,
  }
  const adapter = new SlackAdapter(new SlackApi(deps.slack, deps.fetch), {
    via: 'thread',
    channel: ev.channel,
    threadTs,
    currentTs: ev.ts,
    inThread: Boolean(ev.thread_ts && ev.thread_ts !== ev.ts),
    ephemeral: !channelIsPublicReply(deps.config, ev.channel, isDirect),
    botUserId,
  })
  deps.defer(answerChat(msg, adapter, deps))
  return ok()
}

/** POST /api/bots/slack/commands — `/adhar [agent] <question>` */
export async function handleSlackCommand(req: Request, deps: SlackDeps): Promise<Response> {
  const auth = await authenticate(req, deps)
  if (auth instanceof Response) return auth
  const p = new URLSearchParams(auth.raw)
  const team = p.get('team_id') ?? ''
  const channel = p.get('channel_id') ?? ''
  const user = p.get('user_id') ?? ''
  const text = (p.get('text') ?? '').trim()
  const responseUrl = p.get('response_url') ?? ''
  const trigger = p.get('trigger_id') ?? crypto.randomUUID()
  if (!team || !channel || !user) return Response.json({ error: 'invalid_command' }, { status: 400 })

  if (isHelp(text)) {
    return Response.json({ response_type: 'ephemeral', text: helpText(deps.config, '`/adhar <question>`, mention the bot, or DM it') })
  }
  if (!isSlackResponseUrl(responseUrl)) return Response.json({ error: 'invalid_response_url' }, { status: 400 })
  if (deps.dedupe.seen(`slack-cmd:${trigger}`)) return ok()

  const isDirect = channel.startsWith('D') || p.get('channel_name') === 'directmessage'
  const msg: InboundMessage = {
    provider: 'slack',
    workspace: team,
    channel,
    isDirect,
    user,
    text,
    threadKey: `${team}:${channel}:cmd:${trigger}`,
  }
  const adapter = new SlackAdapter(new SlackApi(deps.slack, deps.fetch), {
    via: 'response_url',
    url: responseUrl,
    inChannel: !isDirect && deps.config.publicChannels.has(channel),
  })
  deps.defer(answerChat(msg, adapter, deps))
  return Response.json({ response_type: 'ephemeral', text: ':hourglass_flowing_sand: Asking Adhar AI…' })
}
