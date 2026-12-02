import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import {
  alignRect,
  alignSelection,
  buildAlignIndex,
  distributeSelection,
  nearest,
  type Rect,
} from './align.ts'

/**
 * Alignment guides (design 0029 §9 #3): a card dragged near another's edge or
 * centre line snaps to it and draws a guide; otherwise it snaps to the grid.
 * The per-frame budget is held by COUNTING: a query is a handful of binary
 * searches, so its comparisons grow with log n — a scan of every card per
 * frame (the O(n²)-over-a-drag regression) fails `probes` at once.
 */

const CARD = { w: 248, h: 72 }
const card = (x: number, y: number): Rect => ({ x, y, ...CARD })

/** A layout-like grid of cards: `cols` columns 312 apart, `rows` rows 116 apart. */
function gridOf(n: number): Rect[] {
  const out: Rect[] = []
  const cols = Math.ceil(Math.sqrt(n))
  for (let i = 0; i < n; i++) out.push(card((i % cols) * 312, Math.floor(i / cols) * 116))
  return out
}

Deno.test('nearest finds the closest indexed value by binary search', () => {
  const c = { n: 0 }
  const values = [0, 10, 20, 30, 40]
  assertEquals(nearest(values, 12, c), 1)
  assertEquals(nearest(values, 16, c), 2)
  assertEquals(nearest(values, -5, c), 0)
  assertEquals(nearest(values, 99, c), 4)
  assertEquals(nearest([], 3, c), -1)
})

Deno.test("a card within 6 px of another card's left edge snaps to it and shows a vertical guide", () => {
  const index = buildAlignIndex([card(100, 0)])
  const r = alignRect(index, card(104, 304), { grid: 8 })
  assertEquals(r.x, 100)
  const g = r.guides.find((x) => x.axis === 'x')!
  assertEquals(g.at, 100)
  // The guide spans both cards: from the top of the still one to the bottom of the moving one.
  assertEquals([g.from, g.to], [0, 376])
  assertEquals(g.kind, 'edge')
})

Deno.test('centres and opposite edges align too; nothing close means the grid', () => {
  const index = buildAlignIndex([card(0, 0)])
  // Middle of the moving card on the middle of the other (y: 36).
  assertEquals(alignRect(index, card(600, 3), { grid: 8 }).y, 0)
  // Its left edge on the other's right edge (x: 248).
  assertEquals(alignRect(index, card(251, 500), { grid: 8 }).x, 248)
  // Far from everything: the grid, and no guide.
  const free = alignRect(index, card(1003, 1203), { grid: 8 })
  assertEquals([free.x, free.y], [1000, 1200])
  assertEquals(free.guides, [])
})

Deno.test("the layout's column gap is a snap stop: a card dropped beside another lands one column over", () => {
  const index = buildAlignIndex([card(0, 0)], { colGap: 312, rowGap: 116 })
  const r = alignRect(index, card(316, 900), { grid: 8 })
  assertEquals(r.x, 312)
  assertEquals(r.guides[0].kind, 'gap')
})

Deno.test('per frame: comparisons grow with log n, not n (500 and 50 000 cards)', () => {
  const small = buildAlignIndex(gridOf(500), { colGap: 312, rowGap: 116 })
  const big = buildAlignIndex(gridOf(50_000), { colGap: 312, rowGap: 116 })
  const q = card(1234, 567)
  const a = alignRect(small, q, { grid: 8 }).probes
  const b = alignRect(big, q, { grid: 8 }).probes
  // Six anchors (plus two spacing stops) × ⌈log2 values⌉ + a constant each.
  assert(a <= 8 * (Math.ceil(Math.log2(500 * 3)) + 2), `500 cards: ${a} probes`)
  assert(b <= 8 * (Math.ceil(Math.log2(50_000 * 3)) + 2), `50 000 cards: ${b} probes`)
  // 100× the cards costs less than 2× the comparisons.
  assert(b < a * 2, `${a} → ${b}`)
})

Deno.test('per frame: under 1 ms at 500 cards (a whole drag of 600 frames under 300 ms)', () => {
  const index = buildAlignIndex(gridOf(500), { colGap: 312, rowGap: 116 })
  const t0 = performance.now()
  for (let i = 0; i < 600; i++) alignRect(index, card(i * 7.3, i * 3.1), { grid: 8 })
  const ms = performance.now() - t0
  assert(ms / 600 < 1, `${(ms / 600).toFixed(3)} ms per frame`)
})

Deno.test('align a selection on an edge or centre line; distribute three or more evenly', () => {
  const rects = [{ id: 'a', ...card(0, 0) }, { id: 'b', ...card(400, 50) }, {
    id: 'c',
    ...card(900, 20),
  }]
  assertEquals(alignSelection(rects, 'top'), {
    a: { x: 0, y: 0 },
    b: { x: 400, y: 0 },
    c: { x: 900, y: 0 },
  })
  assertEquals(alignSelection(rects, 'left').c, { x: 0, y: 20 })
  assertEquals(alignSelection(rects, 'right').a, { x: 900, y: 0 })
  assertEquals(alignSelection(rects, 'middle').b.y, 25)
  assertEquals(distributeSelection(rects, 'x'), {
    a: { x: 0, y: 0 },
    b: { x: 450, y: 50 },
    c: { x: 900, y: 20 },
  })
  assertEquals(alignSelection(rects.slice(0, 1), 'top'), {})
  assertEquals(distributeSelection(rects.slice(0, 2), 'x'), {})
})
