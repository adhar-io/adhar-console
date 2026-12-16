/**
 * Custom analytics: work items laid out along one dimension (the x-axis),
 * optionally split by a second (the segment), measured by item count or
 * estimate points. Pure aggregation — the Reports view supplies how an item
 * maps to each dimension. Tested in `custom-analytics_test.ts`.
 */

export const DIMS = ['status', 'group', 'priority', 'assignee', 'label', 'sprint', 'epic', 'created', 'due', 'completed'] as const
export type Dim = (typeof DIMS)[number]
export type Measure = 'count' | 'points'

export const DIM_LABEL: Record<Dim, string> = {
  status: 'Status',
  group: 'Status group',
  priority: 'Priority',
  assignee: 'Assignee',
  label: 'Label',
  sprint: 'Sprint',
  epic: 'Epic',
  created: 'Created month',
  due: 'Due month',
  completed: 'Completed month',
}

/** Dimensions where one item can carry several values, and so is counted once per value. */
export const MULTI: ReadonlySet<Dim> = new Set<Dim>(['assignee', 'label', 'sprint', 'epic'])
const MONTHS: ReadonlySet<Dim> = new Set<Dim>(['created', 'due', 'completed'])

/** The key of "no value" in any dimension (unassigned, no label, no due date…). */
export const NONE = ''
export const OTHER = '~other'

export const NONE_LABEL: Record<Dim, string> = {
  status: 'No status',
  group: 'No group',
  priority: 'No priority',
  assignee: 'Unassigned',
  label: 'No label',
  sprint: 'No sprint',
  epic: 'No epic',
  created: 'No created date',
  due: 'No due date',
  completed: 'Not completed',
}

/** `YYYY-MM` (UTC) of a timestamp or an ISO day; `NONE` when absent. */
export function monthKey(v: number | string | null | undefined): string {
  if (v == null || v === '') return NONE
  if (typeof v === 'string') return /^\d{4}-\d{2}/.test(v) ? v.slice(0, 7) : NONE
  return Number.isFinite(v) ? new Date(v).toISOString().slice(0, 7) : NONE
}

export function monthLabel(key: string): string {
  const [y, m] = key.split('-').map(Number)
  return new Date(Date.UTC(y, (m || 1) - 1, 1)).toLocaleDateString('en', { month: 'short', year: 'numeric', timeZone: 'UTC' })
}

/** URL form: `<measure>.<x>.<segment|none>`; anything unreadable falls back to count by status. */
export interface Choice {
  measure: Measure
  x: Dim
  segment: Dim | null
}

export const DEFAULT_CHOICE: Choice = { measure: 'count', x: 'status', segment: null }

export function parseChoice(raw: string | undefined): Choice {
  const [m, x, s] = (raw ?? '').split('.')
  const isDim = (v: string | undefined): v is Dim => !!v && (DIMS as readonly string[]).includes(v)
  const cx = isDim(x) ? x : DEFAULT_CHOICE.x
  return { measure: m === 'points' ? 'points' : 'count', x: cx, segment: isDim(s) && s !== cx ? s : null }
}

export function formatChoice(c: Choice): string | undefined {
  const s = `${c.measure}.${c.x}.${c.segment && c.segment !== c.x ? c.segment : 'none'}`
  return s === 'count.status.none' ? undefined : s
}

export interface Bucket {
  key: string
  label: string
  total: number
}

export interface Analysis {
  categories: Bucket[]
  /** One entry (key `all`) when there is no segment. */
  segments: Bucket[]
  /** `cells[segment][category]`. */
  cells: number[][]
  /** Work items that contributed (each once, however many values it carries). */
  items: number
  /** Sum of the measure over those items (each once). */
  total: number
  /** With points: items left out because they have no estimate. */
  unestimated: number
}

export interface AnalyseOptions<T> {
  x: Dim
  segment: Dim | null
  measure: Measure
  /** The item's values in a dimension; empty means "none". */
  keysOf(item: T, dim: Dim): string[]
  pointsOf(item: T): number | null | undefined
  labelOf(dim: Dim, key: string): string
  /** A natural order for a dimension's keys (workflow order, priority order…); others sort by size. */
  order?(dim: Dim): string[] | undefined
  /** Most x-axis buckets, "Other" and "none" included. Default 12. */
  maxCategories?: number
  /** Most named segments ("none" included); the rest fold into one extra "Other". Default 8 — one per series colour. */
  maxSegments?: number
}

function arrange(dim: Dim, totals: Map<string, number>, order: string[] | undefined, max: number, labelOf: (dim: Dim, key: string) => string, otherExtra = false): { kept: string[]; fold: Set<string> } {
  const keys = [...totals.keys()].filter((k) => k !== NONE)
  const bySize = (a: string, b: string) => (totals.get(b)! - totals.get(a)!) || labelOf(dim, a).localeCompare(labelOf(dim, b))
  let sorted: string[]
  if (MONTHS.has(dim)) sorted = keys.sort()
  else if (order) {
    const pos = new Map(order.map((k, i) => [k, i]))
    sorted = keys.sort((a, b) => (pos.get(a) ?? 1e9) - (pos.get(b) ?? 1e9) || bySize(a, b))
  } else sorted = keys.sort(bySize)
  const room = max - (totals.has(NONE) ? 1 : 0)
  let fold = new Set<string>()
  if (sorted.length > room) {
    // Months keep the most recent; everything else keeps the largest. Display order is unchanged.
    const n = Math.max(1, otherExtra ? room : room - 1)
    const keep = new Set(MONTHS.has(dim) ? sorted.slice(-n) : [...sorted].sort(bySize).slice(0, n))
    fold = new Set(sorted.filter((k) => !keep.has(k)))
    sorted = sorted.filter((k) => keep.has(k))
  }
  return { kept: [...sorted, ...(fold.size ? [OTHER] : []), ...(totals.has(NONE) ? [NONE] : [])], fold }
}

export function analyse<T>(items: T[], o: AnalyseOptions<T>): Analysis {
  const seg = o.segment && o.segment !== o.x ? o.segment : null
  const rows: Array<{ xs: string[]; ss: string[]; v: number }> = []
  let unestimated = 0
  let total = 0
  for (const it of items) {
    let v = 1
    if (o.measure === 'points') {
      const p = o.pointsOf(it)
      if (p == null || !Number.isFinite(p)) {
        unestimated++
        continue
      }
      v = p
    }
    const uniq = (ks: string[]) => (ks.length ? [...new Set(ks)] : [NONE])
    rows.push({ xs: uniq(o.keysOf(it, o.x)), ss: seg ? uniq(o.keysOf(it, seg)) : ['all'], v })
    total += v
  }
  const xTotals = new Map<string, number>()
  const sTotals = new Map<string, number>()
  for (const r of rows) {
    for (const x of r.xs) xTotals.set(x, (xTotals.get(x) ?? 0) + r.v * (seg ? r.ss.length : 1))
    if (seg) for (const s of r.ss) sTotals.set(s, (sTotals.get(s) ?? 0) + r.v * r.xs.length)
  }
  const xa = arrange(o.x, xTotals, o.order?.(o.x), o.maxCategories ?? 12, o.labelOf)
  const sa = seg ? arrange(seg, sTotals, o.order?.(seg), o.maxSegments ?? 8, o.labelOf, true) : { kept: ['all'], fold: new Set<string>() }
  const xi = new Map(xa.kept.map((k, i) => [k, i]))
  const si = new Map(sa.kept.map((k, i) => [k, i]))
  const cells = sa.kept.map(() => xa.kept.map(() => 0))
  for (const r of rows) {
    for (const x of r.xs) {
      for (const s of r.ss) cells[si.get(sa.fold.has(s) ? OTHER : s)!][xi.get(xa.fold.has(x) ? OTHER : x)!] += r.v
    }
  }
  const name = (dim: Dim, k: string) => (k === NONE ? NONE_LABEL[dim] : k === OTHER ? 'Other' : MONTHS.has(dim) ? monthLabel(k) : o.labelOf(dim, k))
  return {
    categories: xa.kept.map((k, i) => ({ key: k, label: name(o.x, k), total: cells.reduce((n, row) => n + row[i], 0) })),
    segments: sa.kept.map((k, i) => ({ key: k, label: seg ? name(seg, k) : 'All', total: cells[i].reduce((n, v) => n + v, 0) })),
    cells,
    items: rows.length,
    total,
    unestimated,
  }
}

/** The same numbers as rows for the table view and the CSV export. */
export function analysisRows(a: Analysis, xLabel: string, measureLabel: string): Array<Record<string, string | number>> {
  const split = a.segments.length > 1 || a.segments[0]?.key !== 'all'
  return a.categories.map((c, ci) => {
    const row: Record<string, string | number> = { [xLabel]: c.label }
    if (split) a.segments.forEach((s, si) => (row[s.label] = a.cells[si][ci]))
    row[split ? 'Total' : measureLabel] = c.total
    return row
  })
}
