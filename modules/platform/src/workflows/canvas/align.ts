/**
 * Alignment guides and snapping while a card is dragged (design 0029 §9 #3).
 *
 * At drag START the other cards are folded into an index: their left, centre
 * and right x and their top, middle and bottom y, as SORTED arrays of distinct
 * values, each carrying how far the cards that share it reach on the other
 * axis (so a guide can be drawn from the moving card to the furthest card on
 * that line). Building it is O(n log n), once per gesture.
 *
 * Every drag FRAME then asks one question per anchor of the moving card —
 * "which indexed value is nearest?" — by binary search: O(log n), never a scan
 * of the other cards. `probes` counts the comparisons so `align_test.ts` can
 * hold a frame to that, deterministically.
 *
 * With nothing within `threshold` on an axis, the position snaps to the grid
 * instead; spacing stops (a column or row gap from a card) count as lines too,
 * so a card dropped beside another lands at the layout's own distance.
 *
 * Pure: no React, no DOM, no @xyflow.
 */

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

/** A line to draw: `axis: 'x'` is a vertical line at x = `at`, spanning `from`..`to` in y. */
export interface Guide {
  axis: 'x' | 'y'
  at: number
  from: number
  to: number
  /** `edge`: two cards share an edge or a centre line; `gap`: the layout's column/row distance. */
  kind: 'edge' | 'gap'
}

interface Line {
  /** Distinct anchor values, ascending. */
  values: number[]
  /** For each value, the extent of the cards on it along the other axis. */
  lo: number[]
  hi: number[]
}

export interface AlignIndex {
  x: Line
  y: Line
  /** Spacing stops: a card's left ± column gap (matched against the moving card's left). */
  gx: Line
  /** A card's top ± row gap (matched against the moving card's top). */
  gy: Line
  size: number
}

export interface AlignOptions {
  /** How close (flow px) an anchor must be to a line to snap to it. */
  threshold?: number
  /** Grid the position snaps to when no line is close. */
  grid?: number
  colGap?: number
  rowGap?: number
}

export interface AlignResult {
  x: number
  y: number
  guides: Guide[]
  /** Comparisons this query made (the per-frame work measure). */
  probes: number
}

export const ALIGN_THRESHOLD = 6

function lineOf(entries: Array<[value: number, lo: number, hi: number]>): Line {
  entries.sort((a, b) => a[0] - b[0])
  const out: Line = { values: [], lo: [], hi: [] }
  for (const [v, lo, hi] of entries) {
    const last = out.values.length - 1
    if (last >= 0 && out.values[last] === v) {
      out.lo[last] = Math.min(out.lo[last], lo)
      out.hi[last] = Math.max(out.hi[last], hi)
    } else {
      out.values.push(v)
      out.lo.push(lo)
      out.hi.push(hi)
    }
  }
  return out
}

/** The index of every card except the ones being dragged. */
export function buildAlignIndex(
  rects: Iterable<Rect>,
  opts: Pick<AlignOptions, 'colGap' | 'rowGap'> = {},
): AlignIndex {
  const xs: Array<[number, number, number]> = []
  const ys: Array<[number, number, number]> = []
  const gxs: Array<[number, number, number]> = []
  const gys: Array<[number, number, number]> = []
  let size = 0
  for (const r of rects) {
    size++
    const top = r.y, bottom = r.y + r.h, left = r.x, right = r.x + r.w
    xs.push([left, top, bottom], [left + r.w / 2, top, bottom], [right, top, bottom])
    ys.push([top, left, right], [top + r.h / 2, left, right], [bottom, left, right])
    if (opts.colGap) gxs.push([left + opts.colGap, top, bottom], [left - opts.colGap, top, bottom])
    if (opts.rowGap) gys.push([top + opts.rowGap, left, right], [top - opts.rowGap, left, right])
  }
  return { x: lineOf(xs), y: lineOf(ys), gx: lineOf(gxs), gy: lineOf(gys), size }
}

/** Index of the value nearest `v` (binary search), counting comparisons into `count`. */
export function nearest(values: readonly number[], v: number, count: { n: number }): number {
  if (!values.length) return -1
  let lo = 0, hi = values.length - 1
  while (lo < hi) {
    count.n++
    const mid = (lo + hi) >> 1
    if (values[mid] < v) lo = mid + 1
    else hi = mid
  }
  count.n++
  if (lo > 0 && Math.abs(values[lo - 1] - v) <= Math.abs(values[lo] - v)) return lo - 1
  return lo
}

interface Hit {
  delta: number
  at: number
  lo: number
  hi: number
  kind: Guide['kind']
}

function best(
  line: Line,
  anchors: readonly number[],
  threshold: number,
  kind: Guide['kind'],
  count: { n: number },
): Hit | undefined {
  let hit: Hit | undefined
  for (const a of anchors) {
    const i = nearest(line.values, a, count)
    if (i < 0) continue
    const delta = line.values[i] - a
    if (Math.abs(delta) > threshold) continue
    if (!hit || Math.abs(delta) < Math.abs(hit.delta)) {
      hit = { delta, at: line.values[i], lo: line.lo[i], hi: line.hi[i], kind }
    }
  }
  return hit
}

const snapTo = (v: number, grid: number) => (grid > 0 ? Math.round(v / grid) * grid : v)

/**
 * Where a card at `r` lands: aligned with the nearest line within the
 * threshold on each axis, else on the grid. Guides span the moving card and
 * the cards on the line.
 */
export function alignRect(index: AlignIndex, r: Rect, opts: AlignOptions = {}): AlignResult {
  const threshold = opts.threshold ?? ALIGN_THRESHOLD
  const grid = opts.grid ?? 0
  const count = { n: 0 }
  const xAnchors = [r.x, r.x + r.w / 2, r.x + r.w]
  const yAnchors = [r.y, r.y + r.h / 2, r.y + r.h]
  const hx = best(index.x, xAnchors, threshold, 'edge', count) ??
    best(index.gx, [r.x], threshold, 'gap', count)
  const hy = best(index.y, yAnchors, threshold, 'edge', count) ??
    best(index.gy, [r.y], threshold, 'gap', count)
  const x = hx ? r.x + hx.delta : snapTo(r.x, grid)
  const y = hy ? r.y + hy.delta : snapTo(r.y, grid)
  const guides: Guide[] = []
  if (hx) {
    guides.push({
      axis: 'x',
      at: hx.at,
      from: Math.min(hx.lo, y),
      to: Math.max(hx.hi, y + r.h),
      kind: hx.kind,
    })
  }
  if (hy) {
    guides.push({
      axis: 'y',
      at: hy.at,
      from: Math.min(hy.lo, x),
      to: Math.max(hy.hi, x + r.w),
      kind: hy.kind,
    })
  }
  return { x, y, guides, probes: count.n }
}

/* ─────────────────────────── align and distribute a selection ─────────────────────────── */

export type AlignHow = 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom'

/** New top-left corners that line a selection up on one edge or centre line (the first card's). */
export function alignSelection(
  rects: ReadonlyArray<Rect & { id: string }>,
  how: AlignHow,
): Record<string, { x: number; y: number }> {
  const out: Record<string, { x: number; y: number }> = {}
  if (rects.length < 2) return out
  const minX = Math.min(...rects.map((r) => r.x))
  const maxR = Math.max(...rects.map((r) => r.x + r.w))
  const minY = Math.min(...rects.map((r) => r.y))
  const maxB = Math.max(...rects.map((r) => r.y + r.h))
  for (const r of rects) {
    let { x, y } = r
    if (how === 'left') x = minX
    else if (how === 'right') x = maxR - r.w
    else if (how === 'center') x = (minX + maxR) / 2 - r.w / 2
    else if (how === 'top') y = minY
    else if (how === 'bottom') y = maxB - r.h
    else y = (minY + maxB) / 2 - r.h / 2
    out[r.id] = { x: Math.round(x), y: Math.round(y) }
  }
  return out
}

/** Even spacing between the first and last card along an axis (by position, then id). */
export function distributeSelection(
  rects: ReadonlyArray<Rect & { id: string }>,
  axis: 'x' | 'y',
): Record<string, { x: number; y: number }> {
  const out: Record<string, { x: number; y: number }> = {}
  if (rects.length < 3) return out
  const sorted = [...rects].sort((a, b) => a[axis] - b[axis] || (a.id < b.id ? -1 : 1))
  const first = sorted[0][axis]
  const step = (sorted[sorted.length - 1][axis] - first) / (sorted.length - 1)
  sorted.forEach((r, i) => {
    out[r.id] = axis === 'x'
      ? { x: Math.round(first + i * step), y: r.y }
      : { x: r.x, y: Math.round(first + i * step) }
  })
  return out
}
