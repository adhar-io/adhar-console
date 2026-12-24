import { alertSubject, cleanAnnotation, subjectType } from './alert-subject.ts'

/**
 * How the inbox shows alerts — pure, no I/O (`notifications.ts` list()).
 *
 * Alertmanager posts two edges per occurrence, and both are stored: the
 * firing entry, and a `success` "Resolved: …" entry the support pipeline
 * closes its ticket on. Listed as they are, every alert was two rows a screen
 * apart, and nothing on the firing row said it was over — sixty pods going
 * not-ready and recovering was a hundred and twenty rows. Here the resolution
 * is folded INTO the firing entry it ends (`resolvedAt`), and only a
 * resolution whose firing entry is not on the list stands on its own.
 */

export interface FeedEntry {
  id: string
  key?: string
  kind: string
  title: string
  description?: string
  at: string
  alert?: { name?: string; labels?: Record<string, string>; status?: string; startsAt?: string; runbook?: string; fingerprint?: string }
  target?: { type: string; id: string; label: string }
  [k: string]: unknown
}

export type FoldedEntry<T extends FeedEntry> = T & { resolvedAt?: string; resolvedId?: string }

interface AlertKey {
  fingerprint: string
  /** The occurrence's start (epoch seconds), on keys written since occurrences were keyed. */
  occurrence?: string
  state: 'firing' | 'resolved'
}

/** `alertmanager:<fp>[:<start>]:<state>` → its parts, or null for any other key. */
export function parseAlertKey(key: string | undefined): AlertKey | null {
  const m = key?.match(/^alertmanager:([^:]+):(?:(\d+):)?(firing|resolved)$/)
  return m ? { fingerprint: m[1], occurrence: m[2], state: m[3] as AlertKey['state'] } : null
}

const time = (iso: string) => {
  const t = Date.parse(iso)
  return Number.isFinite(t) ? t : 0
}

/**
 * Fold each resolution into the firing entry it ends.
 *
 * `items` is the page window, newest first; `resolutions` are resolved alert
 * entries read separately — under a kind filter ("Warnings") they are not in
 * the window, yet the firing rows still need to know they are over. An entry
 * in both is used once.
 *
 * Pairing: an occurrence-keyed firing entry takes the resolution with the
 * same fingerprint AND start — exact. A legacy entry (fingerprint only, so
 * every occurrence of the alert shares the key) takes the earliest unclaimed
 * resolution of its fingerprint at or after it, oldest firing first, so two
 * occurrences of one alert each end at their own resolution.
 *
 * A resolution folded into a firing row is dropped from the list; the rest
 * keep their place. Order is otherwise unchanged.
 */
export function foldAlertResolutions<T extends FeedEntry>(items: T[], resolutions: T[] = []): Array<FoldedEntry<T>> {
  const resolvedByExact = new Map<string, T>()
  const resolvedByFp = new Map<string, T[]>()
  const seen = new Set<string>()
  for (const r of [...items, ...resolutions]) {
    if (seen.has(r.id)) continue
    const k = parseAlertKey(r.key)
    if (!k || k.state !== 'resolved') continue
    seen.add(r.id)
    if (k.occurrence) resolvedByExact.set(`${k.fingerprint}:${k.occurrence}`, r)
    else resolvedByFp.set(k.fingerprint, [...(resolvedByFp.get(k.fingerprint) ?? []), r])
  }
  for (const list of resolvedByFp.values()) list.sort((a, b) => time(a.at) - time(b.at))

  const claimed = new Map<string, T>() // firing id → its resolution
  const used = new Set<string>()
  const firing = items
    .map((n) => ({ n, k: parseAlertKey(n.key) }))
    .filter((x): x is { n: T; k: AlertKey } => x.k?.state === 'firing')
    .sort((a, b) => time(a.n.at) - time(b.n.at))
  for (const { n, k } of firing) {
    let r: T | undefined
    if (k.occurrence) r = resolvedByExact.get(`${k.fingerprint}:${k.occurrence}`)
    else r = (resolvedByFp.get(k.fingerprint) ?? []).find((c) => !used.has(c.id) && time(c.at) >= time(n.at))
    if (!r || used.has(r.id)) continue
    used.add(r.id)
    claimed.set(n.id, r)
  }

  const out: Array<FoldedEntry<T>> = []
  for (const n of items) {
    if (used.has(n.id)) continue
    const r = claimed.get(n.id)
    out.push(r ? { ...n, resolvedAt: r.at, resolvedId: r.id } : n)
  }
  return out
}

/** Is this an alert that is still firing (a firing entry nothing has resolved)? */
export function isFiringAlert(n: FeedEntry & { resolvedAt?: string }): boolean {
  return parseAlertKey(n.key)?.state === 'firing' && !n.resolvedAt
}

/**
 * An alert entry as the inbox shows it. Entries written before alerts named
 * their object carry the rule's generic summary as the title ("Pod has been
 * in a non-ready state…", sixty times) and "on cluster ." in the body; the
 * labels stored with them are enough to say which pod. Re-derived at read
 * time so the existing feed reads like a new one; any other entry, and an
 * alert that already names its object, is returned as it is.
 */
export function presentAlertEntry<T extends FeedEntry>(n: T): T {
  if (!n.alert || !parseAlertKey(n.key)) return n
  const description = cleanAnnotation(n.description)
  const subject = alertSubject(n.alert.labels)
  const resolved = n.title.startsWith('Resolved: ')
  const headline = resolved ? n.title.slice('Resolved: '.length) : n.title
  if (!subject || headline.includes(subject.name)) {
    return description === n.description ? n : { ...n, description }
  }
  const name = n.alert.name ?? n.alert.labels?.alertname ?? 'Alert'
  return {
    ...n,
    title: `${resolved ? 'Resolved: ' : ''}${name} · ${subject.kind} ${subject.label}`.slice(0, 200),
    description: [cleanAnnotation(headline), description].filter(Boolean).join('\n').slice(0, 2000),
    target: { type: subjectType(subject), id: subject.label, label: subject.label },
  }
}

/**
 * The page the inbox lists, from the caller's window (with their read and
 * dismissed state) and any resolutions read apart. Folded BEFORE dismissed
 * entries go: a dismissed resolution still ends its alert, and a dismissed
 * alert takes its resolution with it. `unread` and `firing` count the whole
 * visible list, whatever the filters.
 */
export function feedView<T extends FeedEntry & { read: boolean; dismissed: boolean }>(
  window: T[],
  resolutions: T[],
  filter: { unreadOnly?: boolean; firingOnly?: boolean },
): { list: Array<FoldedEntry<T>>; unread: number; firing: number } {
  const visible = foldAlertResolutions(window, resolutions).filter((n) => !n.dismissed)
  return {
    list: visible.filter((n) => (!filter.unreadOnly || !n.read) && (!filter.firingOnly || isFiringAlert(n))),
    unread: visible.filter((n) => !n.read).length,
    firing: visible.filter((n) => isFiringAlert(n)).length,
  }
}
