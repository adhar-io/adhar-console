/**
 * Transient positions: what the canvas draws while cards are being dragged or
 * animated, before the document hears about it (design 0029 §9 #1, #4).
 *
 * The projection's node array is the base. A drag frame patches ONLY the
 * cards that moved, by index: every other card keeps its object, so React
 * Flow re-renders the moving cards and nothing else, and the per-frame cost is
 * one array copy plus O(moved) — never a walk of every card per moved card.
 * When no card is transient the base array itself is handed back.
 *
 * Pure: `drag_test.ts`.
 */

export interface Positioned {
  id: string
  position: { x: number; y: number }
}

export type Transient = ReadonlyMap<string, { x: number; y: number }>

/** id → index into the base array (built once per base, not per frame). */
export function indexById(nodes: readonly Positioned[]): Map<string, number> {
  const m = new Map<string, number>()
  for (let i = 0; i < nodes.length; i++) m.set(nodes[i].id, i)
  return m
}

/**
 * The base with the transient positions applied. `touched` is how many card
 * objects were made (the frame's render work); ids that are not in the base
 * are ignored.
 */
export function patchPositions<T extends Positioned>(
  base: readonly T[],
  index: ReadonlyMap<string, number>,
  moving: Transient,
): { nodes: readonly T[]; touched: number } {
  if (!moving.size) return { nodes: base, touched: 0 }
  let out: T[] | undefined
  let touched = 0
  for (const [id, p] of moving) {
    const i = index.get(id)
    if (i === undefined) continue
    const n = base[i]
    if (n.position.x === p.x && n.position.y === p.y) continue
    out ??= base.slice()
    out[i] = { ...n, position: { x: p.x, y: p.y } }
    touched++
  }
  return { nodes: out ?? base, touched }
}

/** Moves every id in `ids` by the same delta that took `primary` from `from` to `to`. */
export function moveTogether(
  ids: Iterable<string>,
  origin: ReadonlyMap<string, { x: number; y: number }>,
  dx: number,
  dy: number,
): Map<string, { x: number; y: number }> {
  const out = new Map<string, { x: number; y: number }>()
  for (const id of ids) {
    const o = origin.get(id)
    if (o) out.set(id, { x: o.x + dx, y: o.y + dy })
  }
  return out
}
