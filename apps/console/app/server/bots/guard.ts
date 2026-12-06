import type { BotConfig } from './config.ts'

/**
 * Chat-side safety rails that do not depend on the provider: workspace and
 * channel allow-lists, per-user and per-channel rate limits, a process-wide
 * concurrency ceiling, and retry de-duplication.
 *
 * All in-process. With more than one console replica each one limits on its
 * own (so the effective ceiling is N × the configured one) and de-duplicates
 * only the retries that land on it; the provider's own idempotency (Slack's
 * event_id) is what makes that acceptable — see the note in handlers.ts.
 */

/** Constant-time string compare (secrets, tokens). */
export function timingSafeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

export type PolicyRefusal = 'team_not_allowed' | 'channel_not_allowed' | 'dm_not_allowed'

/** Whether this workspace/channel may use the bot at all. */
export function placeAllowed(
  cfg: BotConfig,
  where: { workspace: string; channel: string; isDirect: boolean },
): PolicyRefusal | null {
  if (cfg.allowedTeams !== '*' && !cfg.allowedTeams.has(where.workspace)) return 'team_not_allowed'
  if (where.isDirect) return cfg.allowDms ? null : 'dm_not_allowed'
  if (cfg.allowedChannels && !cfg.allowedChannels.has(where.channel)) return 'channel_not_allowed'
  return null
}

/**
 * Token bucket per key. `take` spends one token and reports whether one was
 * there; buckets refill continuously at `perMinute / 60s`.
 */
export class RateLimiter {
  #buckets = new Map<string, { tokens: number; at: number }>()
  constructor(private readonly now: () => number = Date.now, private readonly maxKeys = 10_000) {}

  take(key: string, perMinute: number): boolean {
    const t = this.now()
    const b = this.#buckets.get(key) ?? { tokens: perMinute, at: t }
    b.tokens = Math.min(perMinute, b.tokens + ((t - b.at) * perMinute) / 60_000)
    b.at = t
    if (this.#buckets.size >= this.maxKeys && !this.#buckets.has(key)) {
      // Drop the oldest key rather than grow without bound.
      const oldest = this.#buckets.keys().next().value
      if (oldest !== undefined) this.#buckets.delete(oldest)
    }
    this.#buckets.delete(key)
    if (b.tokens < 1) {
      this.#buckets.set(key, b)
      return false
    }
    b.tokens -= 1
    this.#buckets.set(key, b)
    return true
  }
}

/** Remembers ids for a while; `seen` marks one and reports whether it was already there. */
export class Deduper {
  #ids = new Map<string, number>()
  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = 60 * 60_000,
    private readonly maxIds = 20_000,
  ) {}

  seen(id: string): boolean {
    const t = this.now()
    const until = this.#ids.get(id)
    if (until !== undefined && until > t) return true
    if (this.#ids.size >= this.maxIds) {
      for (const [k, v] of this.#ids) {
        if (v <= t) this.#ids.delete(k)
      }
      if (this.#ids.size >= this.maxIds) {
        const oldest = this.#ids.keys().next().value
        if (oldest !== undefined) this.#ids.delete(oldest)
      }
    }
    this.#ids.set(id, t + this.ttlMs)
    return false
  }
}

/** Process-wide ceiling on concurrent agent runs started from chat. */
export class Concurrency {
  #active = 0
  tryAcquire(max: number): (() => void) | null {
    if (this.#active >= max) return null
    this.#active++
    let released = false
    return () => {
      if (released) return
      released = true
      this.#active--
    }
  }
  get active(): number {
    return this.#active
  }
}
