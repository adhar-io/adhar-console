/**
 * Time-logged report over the console's worklog documents (one per work
 * item, `define.worklog`). Plane's public API has no time tracking, so this is
 * console-side data only. Pure.
 */

export interface LogDoc {
  projectId: string
  issueId: string
  originalMinutes?: number | null
  remainingMinutes?: number | null
  entries: Array<{ id: string; minutes: number; note?: string; date: string; by: string; byName?: string }>
}

export interface WorklogReport {
  total: number
  entries: number
  byPerson: Array<{ by: string; name: string; minutes: number; items: number; days: number }>
  byItem: Array<{ issueId: string; minutes: number; original: number | null; remaining: number | null; people: number; last: string }>
  /** Every day in the range, oldest first (days without work are 0). */
  byDay: Array<{ day: string; minutes: number }>
  /** Flat rows for export, newest first. */
  rows: Array<{ date: string; issueId: string; by: string; name: string; minutes: number; note: string }>
}

const dayAfter = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)

/**
 * Sum the entries of one project dated `from`…`to` (inclusive `yyyy-mm-dd`).
 * `only`, when given, keeps the items in that set (the page's filters).
 */
export function worklogReport(docs: LogDoc[], opts: { projectId: string; from: string; to: string; only?: Set<string> }): WorklogReport {
  const people = new Map<string, { name: string; minutes: number; items: Set<string>; days: Set<string> }>()
  const days = new Map<string, number>()
  const byItem: WorklogReport['byItem'] = []
  const rows: WorklogReport['rows'] = []
  let total = 0
  for (const d of docs) {
    if (d.projectId !== opts.projectId || (opts.only && !opts.only.has(d.issueId))) continue
    let minutes = 0
    let last = ''
    const who = new Set<string>()
    for (const e of d.entries ?? []) {
      if (!(e.minutes > 0) || e.date < opts.from || e.date > opts.to) continue
      minutes += e.minutes
      if (e.date > last) last = e.date
      who.add(e.by)
      days.set(e.date, (days.get(e.date) ?? 0) + e.minutes)
      const p = people.get(e.by) ?? people.set(e.by, { name: e.byName || e.by, minutes: 0, items: new Set(), days: new Set() }).get(e.by)!
      // The newest entry's display name wins (people rename themselves).
      if (e.byName) p.name = e.byName
      p.minutes += e.minutes
      p.items.add(d.issueId)
      p.days.add(e.date)
      rows.push({ date: e.date, issueId: d.issueId, by: e.by, name: e.byName || e.by, minutes: e.minutes, note: e.note ?? '' })
    }
    if (!minutes) continue
    total += minutes
    byItem.push({ issueId: d.issueId, minutes, original: d.originalMinutes ?? null, remaining: d.remainingMinutes ?? null, people: who.size, last })
  }
  const byDay: WorklogReport['byDay'] = []
  for (let day = opts.from, n = 0; day <= opts.to && n < 400; day = dayAfter(day), n++) byDay.push({ day, minutes: days.get(day) ?? 0 })
  return {
    total,
    entries: rows.length,
    byPerson: [...people].map(([by, p]) => ({ by, name: p.name, minutes: p.minutes, items: p.items.size, days: p.days.size })).sort((a, b) => b.minutes - a.minutes || a.name.localeCompare(b.name)),
    byItem: byItem.sort((a, b) => b.minutes - a.minutes || a.issueId.localeCompare(b.issueId)),
    byDay,
    rows: rows.sort((a, b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name)),
  }
}

/** Logged against the original estimate: over, under, or no estimate to compare with. */
export function estimateVariance(logged: number, original: number | null): { minutes: number; over: boolean } | null {
  if (!original || original <= 0) return null
  return { minutes: Math.abs(logged - original), over: logged > original }
}
