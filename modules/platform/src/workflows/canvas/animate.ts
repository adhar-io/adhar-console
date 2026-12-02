/**
 * Motion for the canvas (design 0029 §9 #4, #16): cards glide to where an
 * auto-layout, an undo or a YAML edit put them, instead of jumping, so a
 * person can follow what moved. Fast (`MOTION_MS`, under 200 ms) and eased
 * out; under `prefers-reduced-motion` there is no tween at all — the final
 * positions are delivered in one frame.
 *
 * Driven through the same transient-position map as a drag (`drag.ts`), so
 * edges follow the cards and only the moving cards re-render. Pure apart from
 * the clock and `requestAnimationFrame`, both injectable: `animate_test.ts`.
 */

export type Point = { x: number; y: number }
export type PointMap = ReadonlyMap<string, Point>

export const MOTION_MS = 180
/** Below this distance a card is not "moved" (rounding, a re-projection). */
export const MOVE_EPSILON = 0.5

export const easeOut = (t: number): number => 1 - Math.pow(1 - Math.min(1, Math.max(0, t)), 3)

/** Positions at progress `t` (0..1, already eased) between `from` and `to`, for ids in both. */
export function interpolate(from: PointMap, to: PointMap, t: number): Map<string, Point> {
  const out = new Map<string, Point>()
  for (const [id, b] of to) {
    const a = from.get(id)
    if (!a) continue
    out.set(id, { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t })
  }
  return out
}

/** The cards whose position changed between two drawings, as from/to maps. New and removed cards are not "moved". */
export function movedBetween(
  prev: PointMap,
  next: ReadonlyArray<{ id: string; position: Point }>,
): { from: Map<string, Point>; to: Map<string, Point> } {
  const from = new Map<string, Point>()
  const to = new Map<string, Point>()
  for (const n of next) {
    const p = prev.get(n.id)
    if (!p) continue
    if (
      Math.abs(p.x - n.position.x) < MOVE_EPSILON && Math.abs(p.y - n.position.y) < MOVE_EPSILON
    ) continue
    from.set(n.id, p)
    to.set(n.id, { x: n.position.x, y: n.position.y })
  }
  return { from, to }
}

export function prefersReducedMotion(): boolean {
  try {
    return Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  } catch {
    return false
  }
}

export interface AnimateOptions {
  duration?: number
  reduced?: boolean
  raf?: (cb: (t: number) => void) => number
  cancelRaf?: (id: number) => void
  now?: () => number
}

/**
 * Tween `from` → `to`, calling `onFrame(positions, done)` each frame; the last
 * call has `done: true` and exactly `to`. Returns a cancel function (a
 * cancelled tween never calls `onFrame` again).
 */
export function animate(
  from: PointMap,
  to: PointMap,
  onFrame: (p: Map<string, Point>, done: boolean) => void,
  opts: AnimateOptions = {},
): () => void {
  const duration = opts.duration ?? MOTION_MS
  if (opts.reduced || duration <= 0 || !to.size) {
    onFrame(new Map(to), true)
    return () => {}
  }
  const raf = opts.raf ?? ((cb: (t: number) => void) => globalThis.requestAnimationFrame(cb))
  const cancelRaf = opts.cancelRaf ?? ((id: number) => globalThis.cancelAnimationFrame(id))
  const now = opts.now ?? (() => performance.now())
  const start = now()
  let handle = 0
  let stopped = false
  const tick = () => {
    if (stopped) return
    const t = (now() - start) / duration
    if (t >= 1) {
      onFrame(new Map(to), true)
      return
    }
    onFrame(interpolate(from, to, easeOut(t)), false)
    handle = raf(tick)
  }
  handle = raf(tick)
  return () => {
    stopped = true
    cancelRaf(handle)
  }
}
