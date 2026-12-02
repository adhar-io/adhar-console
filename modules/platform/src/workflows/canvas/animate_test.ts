import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { animate, easeOut, interpolate, MOTION_MS, movedBetween } from './animate.ts'
import { detailFor, showMinimap, virtualise } from './lod.ts'

/**
 * Motion (design 0029 §9 #4, #16): an auto-layout, an undo or a YAML edit
 * glides the cards to where they belong — in under 200 ms, eased out, and
 * ending EXACTLY on the layout's positions — and under reduced motion there
 * is no tween at all. A fake clock and frame scheduler drive it.
 */

function fakeFrames() {
  let t = 0
  const queue: Array<(t: number) => void> = []
  return {
    now: () => t,
    raf: (cb: (t: number) => void) => queue.push(cb),
    cancelRaf: () => void queue.splice(0),
    step(ms: number) {
      t += ms
      const cbs = queue.splice(0)
      cbs.forEach((cb) => cb(t))
    },
    pending: () => queue.length,
  }
}

const from = new Map([['a', { x: 0, y: 0 }], ['b', { x: 100, y: 100 }]])
const to = new Map([['a', { x: 300, y: 0 }], ['b', { x: 100, y: 400 }]])

Deno.test('motion is fast and eased out: under 200 ms, monotonic, ending on the final positions', () => {
  assert(MOTION_MS <= 200)
  assertEquals(easeOut(0), 0)
  assertEquals(easeOut(1), 1)
  assert(easeOut(0.5) > 0.5, 'ease-out moves most of the way early')
  const f = fakeFrames()
  const frames: Array<{ a: number; done: boolean }> = []
  animate(from, to, (p, done) => frames.push({ a: p.get('a')!.x, done }), f)
  for (let i = 0; i < 20 && f.pending(); i++) f.step(16)
  const last = frames[frames.length - 1]
  assert(last.done)
  assertEquals(last.a, 300)
  assert(
    frames.length >= 5 && frames.length <= Math.ceil(MOTION_MS / 16) + 1,
    `${frames.length} frames`,
  )
  for (let i = 1; i < frames.length; i++) {
    assert(frames[i].a >= frames[i - 1].a, 'never moves backwards')
  }
})

Deno.test('reduced motion: the final positions in one frame, nothing scheduled', () => {
  const f = fakeFrames()
  const seen: Array<{ p: Map<string, { x: number; y: number }>; done: boolean }> = []
  animate(from, to, (p, done) => seen.push({ p, done }), { ...f, reduced: true })
  assertEquals(seen.length, 1)
  assert(seen[0].done)
  assertEquals(seen[0].p.get('b'), { x: 100, y: 400 })
  assertEquals(f.pending(), 0)
})

Deno.test('a cancelled tween never calls back again (a drag or a new layout takes over)', () => {
  const f = fakeFrames()
  let calls = 0
  const cancel = animate(from, to, () => void calls++, f)
  f.step(16)
  const before = calls
  cancel()
  f.step(16)
  f.step(500)
  assertEquals(calls, before)
})

Deno.test('only cards that exist before and after and actually moved are animated', () => {
  const prev = new Map([['a', { x: 0, y: 0 }], ['b', { x: 5, y: 5 }], ['gone', { x: 0, y: 0 }]])
  const next = [{ id: 'a', position: { x: 0, y: 0.2 } }, { id: 'b', position: { x: 50, y: 5 } }, {
    id: 'new',
    position: { x: 9, y: 9 },
  }]
  const m = movedBetween(prev, next)
  assertEquals([...m.from.keys()], ['b'])
  assertEquals(m.to.get('b'), { x: 50, y: 5 })
  assertEquals(interpolate(m.from, m.to, 0.5).get('b'), { x: 27.5, y: 5 })
})

Deno.test('level of detail: compact cards below half zoom, virtualised above 150, minimap from 8 cards when wanted', () => {
  assertEquals(detailFor(0.49), 'compact')
  assertEquals(detailFor(0.5), 'full')
  assert(!virtualise(150) && virtualise(151))
  assert(!showMinimap(7, true) && showMinimap(8, true) && !showMinimap(200, false))
})
