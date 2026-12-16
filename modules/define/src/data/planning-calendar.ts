/**
 * Calendar layout — work items on the day they are due (pure; tested in
 * `planning-calendar_test.ts`). Days are UTC `yyyy-mm-dd` keys, the same form
 * Plane stores dates in, so nothing shifts with the viewer's time zone.
 */

const DAY = 86_400_000
const key = (ms: number) => new Date(ms).toISOString().slice(0, 10)

export interface MonthGrid {
  /** `yyyy-mm` */
  month: string
  label: string
  /** Whole weeks, Monday first, covering the month. */
  weeks: string[][]
}

export function monthOf(day: string): string {
  return day.slice(0, 7)
}

export function shiftMonth(month: string, by: number): string {
  const [y, m] = month.split('-').map(Number)
  const d = new Date(Date.UTC(y, m - 1 + by, 1))
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

export function monthGrid(month: string): MonthGrid {
  const [y, m] = month.split('-').map(Number)
  const first = Date.UTC(y, m - 1, 1)
  const last = Date.UTC(y, m, 0)
  // Monday = 0 … Sunday = 6
  const lead = (new Date(first).getUTCDay() + 6) % 7
  const start = first - lead * DAY
  const weeks: string[][] = []
  for (let t = start; t <= last; t += 7 * DAY) weeks.push(Array.from({ length: 7 }, (_, i) => key(t + i * DAY)))
  return { month, label: new Date(first).toLocaleDateString('en', { month: 'long', year: 'numeric', timeZone: 'UTC' }), weeks }
}

export interface CalItem {
  id: string
  start_date?: string | null
  target_date?: string | null
}

/** Items keyed by the day they are due (falling back to the start date when there is no due date). */
export function byDueDay<T extends CalItem>(items: T[]): { days: Map<string, T[]>; undated: number } {
  const days = new Map<string, T[]>()
  let undated = 0
  for (const i of items) {
    const d = (i.target_date ?? i.start_date ?? '').slice(0, 10)
    if (!d) {
      undated++
      continue
    }
    days.set(d, [...(days.get(d) ?? []), i])
  }
  return { days, undated }
}

/**
 * Dates after dropping an item on `day`: the due date lands there and the
 * start date moves by the same number of days, so the item keeps its length.
 */
export function moveToDay(item: CalItem, day: string): { start_date: string | null; target_date: string | null } | null {
  const from = (item.target_date ?? item.start_date ?? '').slice(0, 10)
  if (from === day) return null
  if (!item.target_date) return { start_date: item.start_date ? day : null, target_date: item.start_date ? null : day }
  const delta = Date.parse(`${day}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)
  const start = item.start_date ? key(Date.parse(`${item.start_date.slice(0, 10)}T00:00:00Z`) + delta) : null
  return { start_date: start, target_date: day }
}
