import { CONSOLE_PERMISSIONS, type ConsolePermission } from '@adhar/auth/server'

/**
 * The platform safety lever and chaos settings — ConfigMap
 * `adhar-system/adhar-chaos-settings` (design 0026 §8.5).
 *
 * Writes go through `PUT /api/gamedays/safety`: the caller needs the console
 * permission, then the console's ServiceAccount — which holds `update` on that
 * ONE ConfigMap by `resourceNames` — patches it. `by` and `at` are set here
 * from the session, never typed. Engaging the lever needs a reason; every
 * guard aborts its run within 5 s, the manager sweeper stops what is left
 * within 60 s, Kyverno denies new engines, and the console disables Start.
 *
 * Pure apart from the permission constants.
 */

export const SETTINGS_NAMESPACE = 'adhar-system'
export const SETTINGS_CONFIGMAP = 'adhar-chaos-settings'

/** `chaosSafetyLever` (design §8.5) — engage or release the lever. */
export const CHAOS_SAFETY_LEVER: ConsolePermission = CONSOLE_PERMISSIONS.chaosSafetyLever

/** Production opt-in, limits and blackouts: a platform decision, not an on-call one. */
export const CHAOS_SETTINGS_UPDATE: ConsolePermission = CONSOLE_PERMISSIONS.chaosSettingsUpdate

/** Approving a production game-day plan (D-14). */
export const GAMEDAYS_APPROVE_PLAN: ConsolePermission = CONSOLE_PERMISSIONS.gamedaysApprovePlan

/** Starting a production game day (D-14), on top of `create workflows` in the namespace. */
export const GAMEDAYS_RUN_PRODUCTION: ConsolePermission = CONSOLE_PERMISSIONS.gamedaysRunProduction

export interface Blackout {
  from: string
  to: string
  reason?: string
}

export interface SafetyPatch {
  safetyLever?: 'engaged' | 'released'
  reason?: string
  allowProductionGameDays?: boolean
  maxRunMinutes?: number
  maxConcurrentGameDays?: number
  blackouts?: Blackout[]
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; detail: string }
const bad = (detail: string): Parsed<never> => ({ ok: false, detail })

const MAX_REASON = 500
const MAX_BLACKOUTS = 50

export function parseSafety(body: unknown): Parsed<SafetyPatch> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return bad('Expected a JSON object.')
  const b = body as Record<string, unknown>
  const known = new Set(['safetyLever', 'reason', 'allowProductionGameDays', 'maxRunMinutes', 'maxConcurrentGameDays', 'blackouts'])
  for (const k of Object.keys(b)) if (!known.has(k)) return bad(`Unknown field ${k}. (by and at are set by the console.)`)
  const out: SafetyPatch = {}
  if (b.safetyLever !== undefined) {
    if (b.safetyLever !== 'engaged' && b.safetyLever !== 'released') return bad('safetyLever must be "engaged" or "released".')
    out.safetyLever = b.safetyLever
  }
  if (b.reason !== undefined) {
    if (typeof b.reason !== 'string') return bad('reason must be a string.')
    if (b.reason.length > MAX_REASON) return bad(`reason is longer than ${MAX_REASON} characters.`)
    out.reason = b.reason.trim()
  }
  if (out.safetyLever === 'engaged' && !out.reason) return bad('Engaging the safety lever needs a reason: every running game day is aborted and everyone sees it.')
  if (b.allowProductionGameDays !== undefined) {
    if (typeof b.allowProductionGameDays !== 'boolean') return bad('allowProductionGameDays must be true or false.')
    out.allowProductionGameDays = b.allowProductionGameDays
  }
  for (const k of ['maxRunMinutes', 'maxConcurrentGameDays'] as const) {
    if (b[k] !== undefined) {
      const n = b[k]
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > (k === 'maxRunMinutes' ? 1440 : 50)) return bad(`${k} must be a whole number in range.`)
      out[k] = n
    }
  }
  if (b.blackouts !== undefined) {
    if (!Array.isArray(b.blackouts) || b.blackouts.length > MAX_BLACKOUTS) return bad(`blackouts must be a list of at most ${MAX_BLACKOUTS}.`)
    const list: Blackout[] = []
    for (const [i, x] of b.blackouts.entries()) {
      const o = x as Record<string, unknown>
      if (!o || typeof o.from !== 'string' || typeof o.to !== 'string') return bad(`blackouts[${i}] needs from and to.`)
      const f = Date.parse(o.from)
      const t = Date.parse(o.to)
      if (Number.isNaN(f) || Number.isNaN(t) || f >= t) return bad(`blackouts[${i}]: from must be a time before to.`)
      if (o.reason !== undefined && (typeof o.reason !== 'string' || o.reason.length > 200)) return bad(`blackouts[${i}]: reason must be a short string.`)
      list.push({ from: o.from, to: o.to, ...(o.reason ? { reason: o.reason as string } : {}) })
    }
    out.blackouts = list
  }
  if (!Object.keys(out).length) return bad('Nothing to change.')
  return { ok: true, value: out }
}

/** The lever alone may be moved by on-call; anything else is a settings change. */
export function permissionFor(p: SafetyPatch): ConsolePermission[] {
  const settings = p.allowProductionGameDays !== undefined || p.maxRunMinutes !== undefined || p.maxConcurrentGameDays !== undefined || p.blackouts !== undefined
  return [...(p.safetyLever !== undefined || p.reason !== undefined ? [CHAOS_SAFETY_LEVER] : []), ...(settings ? [CHAOS_SETTINGS_UPDATE] : [])]
}

/** The merge patch for the ConfigMap. `by`/`at` come from the session and the clock. */
export function settingsPatch(p: SafetyPatch, by: string, at: string): { data: Record<string, string> } {
  const data: Record<string, string> = {}
  if (p.safetyLever !== undefined) {
    data.safetyLever = p.safetyLever
    data.reason = p.reason ?? ''
    data.by = by
    data.at = at
  } else if (p.reason !== undefined) {
    data.reason = p.reason
  }
  if (p.allowProductionGameDays !== undefined) data.allowProductionGameDays = String(p.allowProductionGameDays)
  if (p.maxRunMinutes !== undefined) data.maxRunMinutes = String(p.maxRunMinutes)
  if (p.maxConcurrentGameDays !== undefined) data.maxConcurrentGameDays = String(p.maxConcurrentGameDays)
  if (p.blackouts !== undefined) data.blackouts = JSON.stringify(p.blackouts)
  return { data }
}

export interface SettingsView {
  present: boolean
  lever: 'engaged' | 'released'
  reason?: string
  by?: string
  at?: string
  allowProductionGameDays: boolean
  maxRunMinutes: number
  maxConcurrentGameDays: number
  blackouts: Blackout[]
}

export function readSettings(data: Record<string, string> | undefined): SettingsView {
  const d = data ?? {}
  let blackouts: Blackout[] = []
  try {
    const raw = JSON.parse(d.blackouts || '[]')
    if (Array.isArray(raw)) blackouts = raw.filter((b) => b && typeof b.from === 'string' && typeof b.to === 'string')
  } catch { /* none */ }
  const n = (v: string | undefined, dflt: number) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : dflt)
  return {
    present: data !== undefined,
    lever: d.safetyLever === 'engaged' ? 'engaged' : 'released',
    ...(d.reason ? { reason: d.reason } : {}),
    ...(d.by ? { by: d.by } : {}),
    ...(d.at ? { at: d.at } : {}),
    allowProductionGameDays: d.allowProductionGameDays === 'true',
    maxRunMinutes: n(d.maxRunMinutes, 240),
    maxConcurrentGameDays: n(d.maxConcurrentGameDays, 3),
    blackouts,
  }
}

/** Why a run may not start now, or null. The step library refuses too; this is the console saying it first. */
export function startRefusal(s: SettingsView, nowMs: number): string | null {
  if (s.lever === 'engaged') return `The platform safety lever is engaged${s.reason ? `: ${s.reason}` : ''}${s.by ? ` (by ${s.by})` : ''}. No game day may start until it is released.`
  const b = s.blackouts.find((x) => Date.parse(x.from) <= nowMs && nowMs < Date.parse(x.to))
  if (b) return `A chaos blackout is in effect until ${b.to}${b.reason ? ` (${b.reason})` : ''}.`
  return null
}
