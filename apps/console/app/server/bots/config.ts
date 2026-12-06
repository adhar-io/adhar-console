import { env } from '@adhar/utils'

/**
 * Chat bots — configuration, from the environment only.
 *
 * Every provider is OFF until its secrets are set, and an unset provider
 * answers 404 exactly like an unknown API path: a console without a Slack app
 * does not advertise that it could have one.
 *
 * Workspaces fail CLOSED. `BOT_ALLOWED_TEAMS` must name the Slack/Mattermost
 * team ids the bot may answer in (`*` = any team the app is installed in); an
 * install that forgot it gets a one-line refusal in chat naming the team id to
 * add, never a silent answer to whoever installed the app somewhere else.
 */

/** Console agents chat may run. Narrowed (never widened) by `BOT_AGENTS`. */
export const CHAT_AGENTS = ['sre', 'delivery', 'security', 'finops', 'platform'] as const
/*
 * Not here, on purpose:
 *   - `adhar-ai`  — the delegated runtime receives the run's bearer, which for
 *                   chat is the bot's own service token, not the person's; and
 *                   it has a real write path (pull requests).
 *   - `review`/`design` — their source tools need the caller's organisation
 *                   (git-tools.ts) which chat does not establish; they would
 *                   answer half-blind.
 */

export interface BotConfig {
  /** Public console URL for "Continue in Adhar Console"; '' when unknown. */
  consoleUrl: string
  /** Team ids the bot may answer in; `'*'` = any. Empty = none (fail closed). */
  allowedTeams: Set<string> | '*'
  /** Channel ids the bot may answer in; null = every channel of an allowed team. */
  allowedChannels: Set<string> | null
  /** Direct messages to the bot are answered. */
  allowDms: boolean
  /**
   * Channels where answers are posted publicly in the thread. Everywhere else
   * a channel answer is EPHEMERAL (only the asker sees it): the answer was
   * read with the asker's RBAC, and other channel members may have less.
   */
  publicChannels: Set<string>
  agents: string[]
  defaultAgent: string
  /** Optional email-domain allow-list for the chat user's address. */
  emailDomains: Set<string> | null
  allowGuests: boolean
  requireVerifiedEmail: boolean
  /** Read-only service principal for chat users with no platform account; off unless set. */
  fallback: { user: string; groups: string[] } | null
  ratePerUserPerMin: number
  ratePerChannelPerMin: number
  maxConcurrent: number
  runTimeoutMs: number
}

export interface SlackConfig {
  signingSecret: string
  botToken: string
  apiBase: string
}

export interface MattermostConfig {
  /** Server base URL, e.g. https://chat.acme.dev — used for /api/v4/users lookups. */
  url: string
  /** Slash-command token(s) Mattermost sends with every request. */
  commandTokens: string[]
  /** Bot access token for user lookups (email). */
  botToken: string
}

type EnvFn = (key: string) => string | undefined

function list(raw: string | undefined): string[] {
  return (raw ?? '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
}

function num(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw)
  if (!raw || !Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.floor(n)))
}

function bool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw === '') return fallback
  return /^(1|true|yes|on)$/i.test(raw.trim())
}

/** The console's public URL: CONSOLE_PUBLIC_URL, else the session's public URL. */
function consoleUrlFrom(e: EnvFn): string {
  const raw = e('CONSOLE_PUBLIC_URL') ?? e('AUTH_PUBLIC_URL') ?? e('ADHAR_CONSOLE_URL') ?? ''
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString().replace(/\/$/, '') : ''
  } catch {
    return ''
  }
}

export function botConfig(e: EnvFn = env): BotConfig {
  const teams = list(e('BOT_ALLOWED_TEAMS'))
  const channels = list(e('BOT_ALLOWED_CHANNELS'))
  const narrowed = list(e('BOT_AGENTS')).map((a) => a.toLowerCase()).filter((a) => (CHAT_AGENTS as readonly string[]).includes(a))
  const agents = narrowed.length ? narrowed : [...CHAT_AGENTS]
  const wantDefault = (e('BOT_DEFAULT_AGENT') ?? '').toLowerCase()
  const domains = list(e('BOT_ALLOWED_EMAIL_DOMAINS')).map((d) => d.toLowerCase().replace(/^@/, ''))
  const fbUser = (e('BOT_FALLBACK_K8S_USER') ?? '').trim()
  return {
    consoleUrl: consoleUrlFrom(e),
    allowedTeams: teams.includes('*') ? '*' : new Set(teams),
    allowedChannels: channels.length ? new Set(channels) : null,
    allowDms: bool(e('BOT_ALLOW_DMS'), true),
    publicChannels: new Set(list(e('BOT_PUBLIC_CHANNELS'))),
    agents,
    defaultAgent: agents.includes(wantDefault) ? wantDefault : agents[0],
    emailDomains: domains.length ? new Set(domains) : null,
    allowGuests: bool(e('BOT_ALLOW_GUESTS'), false),
    requireVerifiedEmail: bool(e('BOT_REQUIRE_VERIFIED_EMAIL'), true),
    fallback: fbUser ? { user: fbUser, groups: list(e('BOT_FALLBACK_K8S_GROUPS')) } : null,
    ratePerUserPerMin: num(e('BOT_RATE_USER_PER_MIN'), 6, 1, 120),
    ratePerChannelPerMin: num(e('BOT_RATE_CHANNEL_PER_MIN'), 30, 1, 600),
    maxConcurrent: num(e('BOT_MAX_CONCURRENT'), 4, 1, 64),
    runTimeoutMs: num(e('BOT_RUN_TIMEOUT_MS'), 120_000, 10_000, 600_000),
  }
}

/** Slack is on only when BOTH the signing secret and the bot token are set. */
export function slackConfig(e: EnvFn = env): SlackConfig | null {
  const signingSecret = (e('SLACK_SIGNING_SECRET') ?? '').trim()
  const botToken = (e('SLACK_BOT_TOKEN') ?? '').trim()
  if (!signingSecret || !botToken) return null
  return { signingSecret, botToken, apiBase: 'https://slack.com/api' }
}

/** Mattermost is on only when a command token, the server URL and a bot token are set. */
export function mattermostConfig(e: EnvFn = env): MattermostConfig | null {
  const commandTokens = list(e('MATTERMOST_COMMAND_TOKEN'))
  const botToken = (e('MATTERMOST_BOT_TOKEN') ?? '').trim()
  let url = ''
  try {
    const u = new URL(e('MATTERMOST_URL') ?? '')
    if (u.protocol === 'https:' || u.protocol === 'http:') url = u.toString().replace(/\/$/, '')
  } catch {
    url = ''
  }
  if (!commandTokens.length || !botToken || !url) return null
  return { url, commandTokens, botToken }
}
