/**
 * Test helpers for the chat bots: a config, a recording fetch, and a fake
 * runAgent that replays canned AG-UI events. Imported by *_test.ts only.
 */
import type { RunAgentFn } from './agent.ts'
import { botConfig, type BotConfig } from './config.ts'
import { Concurrency, Deduper, RateLimiter } from './guard.ts'
import { ChatIdentityResolver, type AuthStateLike, type DirectoryLike } from './identity.ts'

export const NOW = 1_760_000_000_000

export function testConfig(over: Record<string, string> = {}): BotConfig {
  const envs: Record<string, string> = {
    BOT_ALLOWED_TEAMS: 'T1',
    CONSOLE_PUBLIC_URL: 'https://console.example.com',
    ...over,
  }
  return botConfig((k) => envs[k])
}

export const IMPERSONATING: AuthStateLike = { mode: 'impersonate', effective: 'impersonate', impersonationDenied: false, serviceAccount: true }

export function fakeDirectory(users: Record<string, { id: string; username: string; enabled?: boolean; emailVerified?: boolean; groups?: string[] }>): DirectoryLike & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    findUserByEmail(email: string) {
      calls.push(`find:${email}`)
      const u = users[email]
      return Promise.resolve(u ? { id: u.id, username: u.username, email, enabled: u.enabled ?? true, emailVerified: u.emailVerified ?? true } : null)
    },
    getUserGroups(id: string) {
      calls.push(`groups:${id}`)
      const u = Object.values(users).find((x) => x.id === id)
      return Promise.resolve(u?.groups ?? [])
    },
  }
}

export function resolverWith(directory: DirectoryLike | null, state: AuthStateLike = IMPERSONATING, bearer = 'bot-jwt'): ChatIdentityResolver {
  return new ChatIdentityResolver({ authState: () => state, directory: () => directory, llmBearer: () => Promise.resolve(bearer), now: () => NOW })
}

/** AG-UI events → an SSE Response, as runAgent returns it. */
export function sse(events: Array<Record<string, unknown>>): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

export function cannedRun(events: Array<Record<string, unknown>>): RunAgentFn & { inputs: unknown[]; identities: unknown[] } {
  const inputs: unknown[] = []
  const identities: unknown[] = []
  const fn = ((input: unknown, opts: { identity: unknown }) => {
    inputs.push(input)
    identities.push(opts.identity)
    return sse(events)
  }) as RunAgentFn & { inputs: unknown[]; identities: unknown[] }
  fn.inputs = inputs
  fn.identities = identities
  return fn
}

export const ANSWER_EVENTS: Array<Record<string, unknown>> = [
  { type: 'RUN_STARTED', threadId: 't', runId: 'r' },
  { type: 'STATE_SNAPSHOT', snapshot: { agent: { id: 'sre', name: 'SRE' }, findings: [] } },
  { type: 'TOOL_CALL_START', toolCallId: 'c1', toolCallName: 'k8s_events_scan' },
  { type: 'TOOL_CALL_START', toolCallId: 'c2', toolCallName: 'update_plan' },
  { type: 'STATE_DELTA', delta: [{ op: 'add', path: '/findings/-', value: { id: 'f0', severity: 'critical', title: 'checkout is CrashLooping', detail: 'OOMKilled 14 times' } }] },
  { type: 'TEXT_MESSAGE_START', messageId: 'm1', role: 'assistant' },
  { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', delta: '**checkout** is out of memory.' },
  { type: 'TEXT_MESSAGE_END', messageId: 'm1' },
  { type: 'RUN_FINISHED', threadId: 't', runId: 'r', result: { status: 'complete' } },
]

export interface Recorded {
  url: string
  method: string
  headers: Record<string, string>
  body: string
}

/** A fetch that records every call and answers from `route(url)`. */
export function recordingFetch(route: (url: string, body: string) => unknown): typeof fetch & { calls: Recorded[] } {
  const calls: Recorded[] = []
  const f = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const body = typeof init?.body === 'string' ? init.body : init?.body ? String(init.body) : ''
    const headers: Record<string, string> = {}
    new Headers(init?.headers as HeadersInit | undefined).forEach((v, k) => (headers[k] = v))
    calls.push({ url, method: init?.method ?? 'GET', headers, body })
    const out = route(url, body)
    return Promise.resolve(out instanceof Response ? out : Response.json(out ?? { ok: true }))
  }) as typeof fetch & { calls: Recorded[] }
  f.calls = calls
  return f
}

export function guards() {
  return { limiter: new RateLimiter(() => NOW), concurrency: new Concurrency(), dedupe: new Deduper(() => NOW) }
}
