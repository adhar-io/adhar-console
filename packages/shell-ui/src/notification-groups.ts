import type { Notification } from './notifications.ts'

/**
 * How the inbox presents alerts — pure, so it is tested without a browser.
 *
 * The feed is mostly Alertmanager: the same rule firing on many objects, each
 * occurrence firing and (usually) resolving. A card says which of the two it
 * is and for how long (`alertState`), its labels are the facts a person needs
 * to act (`alertLabelChips`), and three or more occurrences of one rule on a
 * day collapse into one row (`groupRepeats`) instead of filling the page.
 */

export type AlertState =
  | { state: 'firing'; forMs: number }
  | { state: 'resolved'; afterMs: number | null }

const t = (iso: string | undefined) => {
  const v = iso ? Date.parse(iso) : NaN
  return Number.isFinite(v) ? v : null
}

/** Firing (and for how long) or resolved (and after how long); null for anything that is not an alert. */
export function alertState(n: Pick<Notification, 'alert' | 'resolvedAt' | 'kind' | 'at'>, now: number): AlertState | null {
  if (!n.alert) return null
  const started = t(n.alert.startsAt) ?? t(n.at)
  // A resolution whose firing entry is not on the list stands on its own.
  if (n.kind === 'success' || n.alert.status === 'resolved') {
    const ended = t(n.at)
    return { state: 'resolved', afterMs: started !== null && ended !== null && ended >= started && n.alert.startsAt ? ended - started : null }
  }
  if (n.resolvedAt) {
    const ended = t(n.resolvedAt)
    return { state: 'resolved', afterMs: started !== null && ended !== null && ended >= started ? ended - started : null }
  }
  return { state: 'firing', forMs: started !== null ? Math.max(0, now - started) : 0 }
}

/** 45s · 12m · 3h 5m · 2d 4h — two units at most, the larger first. */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`
  const d = Math.floor(h / 24)
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`
}

/** Labels that are on every alert, or already in the title and badges. */
const NOISE = new Set(['alertname', 'severity', 'prometheus', 'adhar_ruler_tenant', 'receive', 'uid'])
/** What a person looks for first. */
const FIRST = ['namespace', 'pod', 'container', 'deployment', 'statefulset', 'daemonset', 'job_name', 'node', 'service', 'persistentvolumeclaim', 'reason']

/** The alert's labels worth showing, most useful first, the rest by name. */
export function alertLabelChips(labels: Record<string, string> | undefined): Array<[string, string]> {
  const rank = (k: string) => {
    const i = FIRST.indexOf(k)
    return i === -1 ? FIRST.length : i
  }
  return Object.entries(labels ?? {})
    .filter(([k, v]) => v !== '' && !NOISE.has(k) && !k.startsWith('__'))
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
}

export type FeedRow =
  | { type: 'one'; n: Notification }
  | { type: 'group'; name: string; items: Notification[]; firing: number; resolved: number }

/**
 * Collapse repeats: entries of the same alert rule, `min` or more of them,
 * become one group placed where its newest entry was; everything else keeps
 * its place. `list` is one day's entries, newest first.
 */
export function groupRepeats(list: Notification[], now: number, min = 3): FeedRow[] {
  const byName = new Map<string, Notification[]>()
  for (const n of list) {
    const name = n.alert?.name
    if (name) byName.set(name, [...(byName.get(name) ?? []), n])
  }
  const grouped = new Set([...byName].filter(([, items]) => items.length >= min).map(([name]) => name))
  const placed = new Set<string>()
  const rows: FeedRow[] = []
  for (const n of list) {
    const name = n.alert?.name
    if (!name || !grouped.has(name)) {
      rows.push({ type: 'one', n })
      continue
    }
    if (placed.has(name)) continue
    placed.add(name)
    const items = byName.get(name) ?? []
    const states = items.map((i) => alertState(i, now)?.state)
    rows.push({ type: 'group', name, items, firing: states.filter((s) => s === 'firing').length, resolved: states.filter((s) => s === 'resolved').length })
  }
  return rows
}
