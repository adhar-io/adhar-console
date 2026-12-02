import { CARD_H, CARD_W, type View } from './selection.ts'

/**
 * What a palette drop is aimed at (design 0029 §9 #2), asked on every
 * drag-over frame while a step is carried across the canvas, so the canvas
 * can preview it — a ghost card where it will land and the connection or card
 * it will join — before the person lets go:
 *
 * - onto a SUB-FLOW card: the step goes inside that sub-flow;
 * - onto a CONNECTION (within `EDGE_HIT` of its drawn path): the step is
 *   inserted between its two ends, as one undo step;
 * - BESIDE a card (the ghost's input within `PROXIMITY` of the card's output):
 *   the step is connected after it.
 *
 * One pass over the view's cards and edges per frame (O(cards + edges)), with
 * no allocation per card. Pure: `drop_test.ts`.
 */

export const EDGE_HIT = 14
export const PROXIMITY = 40

export interface DropAim {
  /** The sub-flow template the step lands in. */
  dag?: string
  /** The sub-flow card's uid (for the highlight). */
  card?: string
  into?: { source: string; target: string; edge: string }
  after?: string
}

type P = { x: number; y: number }

/** Distance from `p` to the segment a→b. */
export function segmentDistance(p: P, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay
  const len = dx * dx + dy * dy
  let t = len ? ((p.x - ax) * dx + (p.y - ay) * dy) / len : 0
  t = Math.max(0, Math.min(1, t))
  const x = ax + t * dx, y = ay + t * dy
  return Math.hypot(p.x - x, p.y - y)
}

/**
 * Distance from `p` to a connection as React Flow's smooth-step draws it from
 * an output (right side) to an input (left side): across, down the middle,
 * across. A connection that runs backwards is measured as the straight line.
 */
export function edgeDistance(p: P, sx: number, sy: number, tx: number, ty: number): number {
  if (tx <= sx) return segmentDistance(p, sx, sy, tx, ty)
  const mx = (sx + tx) / 2
  return Math.min(
    segmentDistance(p, sx, sy, mx, sy),
    segmentDistance(p, mx, sy, mx, ty),
    segmentDistance(p, mx, ty, tx, ty),
  )
}

/**
 * What a drop with the pointer at `pointer` and the ghost's top-left at
 * `corner` would join. `positions` overrides the projection's (cards being
 * animated); `scale` is the zoom, so the hit distances stay the same on screen.
 */
export function dropAim(
  v: View,
  pointer: P,
  corner: P,
  opts: { scale?: number; positions?: ReadonlyMap<string, P> } = {},
): DropAim {
  if (!v.editable) return {}
  const scale = opts.scale && opts.scale > 0 ? opts.scale : 1
  const pos = (uid: string, fallback: P) => opts.positions?.get(uid) ?? fallback
  const byUid = new Map<string, P>()
  for (const n of v.nodes) {
    const p = pos(n.uid, n.position)
    byUid.set(n.uid, p)
    if (
      n.group && !n.group.recursive && pointer.x >= p.x && pointer.x <= p.x + CARD_W &&
      pointer.y >= p.y && pointer.y <= p.y + CARD_H
    ) {
      return { dag: n.group.template, card: n.uid }
    }
  }
  let best: DropAim['into']
  let bestD = EDGE_HIT / scale
  for (const e of v.edges) {
    if (e.condition === 'Expression') continue
    const s = byUid.get(e.source), t = byUid.get(e.target)
    if (!s || !t) continue
    const d = edgeDistance(pointer, s.x + CARD_W, s.y + CARD_H / 2, t.x, t.y + CARD_H / 2)
    if (d <= bestD) {
      bestD = d
      best = { source: e.source, target: e.target, edge: e.id }
    }
  }
  if (best) return { into: best }
  // The ghost's input handle (left middle) near a card's output handle (right middle).
  const ix = corner.x, iy = corner.y + CARD_H / 2
  let after: string | undefined
  let afterD = PROXIMITY / scale
  for (const n of v.nodes) {
    // The exit lane runs on its own: a new main step is never wired to it.
    if (n.lane !== 'main') continue
    const p = byUid.get(n.uid)!
    const d = Math.hypot(p.x + CARD_W - ix, p.y + CARD_H / 2 - iy)
    if (d <= afterD) {
      afterD = d
      after = n.uid
    }
  }
  return after ? { after } : {}
}
