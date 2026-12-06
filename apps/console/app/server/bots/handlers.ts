import { getServerAuthConfig } from '@adhar/auth/server'
import { env } from '@adhar/utils'
import { runAgent } from '../ai/agui/run.ts'
import { k8sAuthState } from '../k8s/gateway.ts'
import { getKeycloakAdmin } from '../workspace/keycloak-admin.ts'
import type { RunAgentFn } from './agent.ts'
import { botConfig, mattermostConfig, slackConfig } from './config.ts'
import { Concurrency, Deduper, RateLimiter } from './guard.ts'
import { ChatIdentityResolver, makeLlmBearer, type ClientCredentials } from './identity.ts'
import { handleMattermostCommand } from './mattermost.ts'
import { handleSlackCommand, handleSlackEvents } from './slack.ts'

/**
 * /api/bots/* — Adhar AI from chat.
 *
 *   POST /api/bots/slack/events        Slack Events API (url_verification, app_mention, message.im)
 *   POST /api/bots/slack/commands      Slack slash command `/adhar [agent] <question>`
 *   POST /api/bots/mattermost/commands Mattermost slash command `/adhar [agent] <question>`
 *
 * A provider whose secrets are not set answers 404, like any unknown API path.
 *
 * Shape: provider modules authenticate + normalise + render (slack.ts,
 * mattermost.ts); pipeline.ts decides whether and as whom to answer;
 * identity.ts maps the chat user to their platform identity, which the k8s
 * gateway impersonates; agent.ts runs the SAME AG-UI run loop the console
 * uses (agui/run.ts) with no frontend tools and folds the stream into a reply.
 * Adding Microsoft Teams / Google Chat is one more module implementing
 * `ChatAdapter` plus a route here.
 *
 * Multi-replica note: rate limits, the concurrency ceiling and retry
 * de-duplication are per process. Slack retries only when it got no 2xx
 * within 3 s, and both endpoints answer before any work starts, so a
 * duplicate answer needs a retry to land on a different replica after a slow
 * acknowledgement.
 */

// Process-wide state shared by every request.
const limiter = new RateLimiter()
const dedupe = new Deduper()
const concurrency = new Concurrency()

function botCredentials(): ClientCredentials | null {
  const clientId = (env('BOT_OIDC_CLIENT_ID') ?? '').trim()
  const clientSecret = (env('BOT_OIDC_CLIENT_SECRET') ?? '').trim()
  const auth = getServerAuthConfig()
  if (!clientId || !clientSecret || !auth) return null
  const base = auth.internalUrl ?? auth.issuer.replace(/\/realms\/[^/]+\/?$/, '')
  return { tokenUrl: `${base}/realms/${auth.realm}/protocol/openid-connect/token`, clientId, clientSecret }
}

const resolver = new ChatIdentityResolver({
  authState: k8sAuthState,
  directory: getKeycloakAdmin,
  llmBearer: makeLlmBearer({ credentials: botCredentials, staticKey: () => env('AI_API_KEY') }),
})

// No `source` is passed: the git tools refuse without the caller's organisation.
const run: RunAgentFn = (input, opts) => runAgent(input, { identity: opts.identity, signal: opts.signal })

function defer(work: Promise<void>): void {
  work.catch((e) => console.error(`[bots] background work failed: ${e instanceof Error ? e.message : e}`))
}

const notFound = () => Response.json({ error: 'not_found' }, { status: 404 })

export function handleBots(req: Request, subpath: string): Promise<Response> | Response {
  const route = subpath.replace(/\/+$/, '')
  const isSlack = route === 'slack/events' || route === 'slack/commands'
  const isMattermost = route === 'mattermost/commands'
  const slack = isSlack ? slackConfig() : null
  const mattermost = isMattermost ? mattermostConfig() : null
  if (!slack && !mattermost) return notFound()
  if (req.method.toUpperCase() !== 'POST') return Response.json({ error: 'method_not_allowed' }, { status: 405 })

  const base = {
    config: botConfig(),
    identity: resolver,
    limiter,
    concurrency,
    dedupe,
    runAgent: run,
    fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
    now: Date.now,
    defer,
  }
  if (slack) {
    return route === 'slack/events' ? handleSlackEvents(req, { ...base, slack }) : handleSlackCommand(req, { ...base, slack })
  }
  return handleMattermostCommand(req, { ...base, mattermost: mattermost! })
}
