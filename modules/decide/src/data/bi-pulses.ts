import type { metabase } from '@adhar/api-clients'
import { fromChannel, nextRun, type Schedule } from './bi-schedule.ts'

/**
 * Pure helpers for the Subscriptions & alerts page: list filtering and
 * ordering, recipient parsing, and the upcoming send times of a schedule
 * (tested in `bi-pulses_test.ts`).
 */

/** What the list filters look at — a subscription or an alert, flattened. */
export interface NotificationRow {
  id: number
  /** Subscription name, or the alert's question name. */
  name: string
  /** Dashboard or question name, searched too. */
  target?: string
  channels: metabase.MbChannel[]
  creatorId?: number | null
  creatorName?: string | null
}

export type ChannelFilter = 'all' | 'email' | 'slack'
export type OwnerFilter = 'all' | 'mine' | 'to-me'
export type NotificationSort = 'next' | 'name' | 'recipients'

export interface Me {
  id?: number
  email?: string
}

const active = (channels: metabase.MbChannel[]) => channels.filter((c) => c.enabled !== false)

/** The channel whose schedule the row shows: the first active one. */
export function primaryChannel(channels: metabase.MbChannel[]): metabase.MbChannel | undefined {
  return active(channels)[0] ?? channels[0]
}

/** Every person an active email channel sends to, once each. */
export function emailRecipients(channels: metabase.MbChannel[]): metabase.MbRecipient[] {
  const seen = new Set<string>()
  const out: metabase.MbRecipient[] = []
  for (const c of active(channels)) {
    if (c.channel_type !== 'email') continue
    for (const r of c.recipients ?? []) {
      const k = r.email?.toLowerCase()
      if (!k || seen.has(k)) continue
      seen.add(k)
      out.push(r)
    }
  }
  return out
}

/** Does it send to this user? Matched on Metabase user id, then email. */
export function sendsTo(channels: metabase.MbChannel[], me: Me | undefined): boolean {
  if (!me) return false
  const mail = me.email?.toLowerCase()
  return emailRecipients(channels).some((r) => (me.id != null && r.id === me.id) || (!!mail && r.email?.toLowerCase() === mail))
}

export function filterNotifications<T extends NotificationRow>(
  rows: T[],
  f: { q?: string; channel?: ChannelFilter; owner?: OwnerFilter; me?: Me },
): T[] {
  const terms = (f.q ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean)
  return rows.filter((r) => {
    if (f.channel && f.channel !== 'all' && !active(r.channels).some((c) => c.channel_type === f.channel)) return false
    if (f.owner === 'mine' && !(f.me?.id != null && r.creatorId === f.me.id)) return false
    if (f.owner === 'to-me' && !sendsTo(r.channels, f.me)) return false
    if (!terms.length) return true
    const hay = [
      r.name,
      r.target ?? '',
      r.creatorName ?? '',
      ...emailRecipients(r.channels).flatMap((x) => [x.email, x.common_name ?? '']),
      ...active(r.channels).map((c) => c.details?.channel ?? ''),
    ].join('\n').toLowerCase()
    return terms.every((t) => hay.includes(t))
  })
}

/** When the row next sends; `Infinity` when it has no active channel. */
export function nextSend(r: Pick<NotificationRow, 'channels'>, now: number, tz?: string): number {
  const ch = active(r.channels)[0]
  if (!ch) return Infinity
  const t = nextRun(fromChannel(ch), now, tz)
  return Number.isFinite(t) ? t : Infinity
}

export function sortNotifications<T extends NotificationRow>(rows: T[], sort: NotificationSort, now: number, tz?: string): T[] {
  const byName = (a: T, b: T) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id - b.id
  if (sort === 'name') return [...rows].sort(byName)
  if (sort === 'recipients') return [...rows].sort((a, b) => emailRecipients(b.channels).length - emailRecipients(a.channels).length || byName(a, b))
  const at = new Map(rows.map((r) => [r.id, nextSend(r, now, tz)]))
  return [...rows].sort((a, b) => {
    const x = at.get(a.id)!
    const y = at.get(b.id)!
    return x === y ? byName(a, b) : x - y
  })
}

/** The next `n` send times (epoch ms) of a schedule, soonest first. */
export function upcomingRuns(s: Schedule, n: number, now: number, tz?: string): number[] {
  const out: number[] = []
  let from = now
  for (let i = 0; i < n; i++) {
    const t = nextRun(s, from, tz)
    if (!Number.isFinite(t) || t <= from) break
    out.push(t)
    from = t
  }
  return out
}

const EMAIL = /^[^@\s<>,;]+@[^@\s<>,;]+\.[^@\s<>,;]+$/

/**
 * Addresses out of whatever was typed or pasted: separated by commas,
 * semicolons, spaces or new lines, `Name <a@b.c>` accepted. Duplicates
 * (case-insensitive) are dropped; what isn't an address is returned as
 * `invalid` so it can be named to the user.
 */
export function parseRecipients(raw: string): { emails: string[]; invalid: string[] } {
  const emails: string[] = []
  const invalid: string[] = []
  const seen = new Set<string>()
  const angled = [...raw.matchAll(/<([^<>]+)>/g)].map((m) => m[1])
  const rest = raw.replace(/[^,;\n]*<[^<>]+>/g, ' ')
  for (const part of [...angled, ...rest.split(/[\s,;]+/)]) {
    const v = part.trim().replace(/^mailto:/i, '')
    if (!v) continue
    if (!EMAIL.test(v)) {
      invalid.push(v)
      continue
    }
    const k = v.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    emails.push(v)
  }
  return { emails, invalid }
}

/** The channels without this user as an email recipient — used to take yourself off when the API offers no unsubscribe. */
export function withoutRecipient(channels: metabase.MbChannel[], me: Me): metabase.MbChannel[] {
  const mail = me.email?.toLowerCase()
  return channels.map((c) =>
    c.channel_type === 'email'
      ? { ...c, recipients: (c.recipients ?? []).filter((r) => !((me.id != null && r.id === me.id) || (!!mail && r.email?.toLowerCase() === mail))) }
      : c
  )
}

/** Which file attachments a subscription's cards carry. */
export function attachments(cards: Array<{ include_csv?: boolean; include_xls?: boolean }>): Array<'CSV' | 'XLSX'> {
  const out: Array<'CSV' | 'XLSX'> = []
  if (cards.some((c) => c.include_csv)) out.push('CSV')
  if (cards.some((c) => c.include_xls)) out.push('XLSX')
  return out
}
