import { assert, assertEquals, assertStrictEquals } from 'jsr:@std/assert@^1.0.0'
import { COL_GAP, ROW_GAP } from '../model/project.ts'
import * as S from '../model/session.ts'
import { platformCatalogue, syntheticDag } from '../model/testdata.ts'
import { alignRect, buildAlignIndex } from './align.ts'
import { indexById, moveTogether, patchPositions } from './drag.ts'
import { FlowCache, toFlow } from './flow-model.ts'
import { CARD_H, CARD_W } from './selection.ts'

/**
 * Drag smoothness (design 0029 §9 #1, budget "60 fps dragging 10 selected
 * nodes in a 300-node graph"): what one drag FRAME costs the canvas, measured
 * without a browser. A frame is: align the card under the pointer
 * (`align.ts`), move the selection by the same delta, patch the moving cards
 * onto the projection's array (`drag.ts`). React Flow then re-renders the
 * card objects that changed — so "objects made per frame" is the render
 * budget, and it must equal the number of cards moving, whatever the graph.
 * There is NO projection during a drag: the document hears about it once.
 */

const opts = { catalogue: platformCatalogue() }

function cards(layers: number, width: number) {
  const s = S.open(syntheticDag(layers, width), opts)
  return toFlow(s.graph, s.doc, null, new FlowCache()).nodes
}

/** One drag of `frames` frames moving `k` cards of `nodes`; returns the objects made and the time. */
function drag(nodes: ReturnType<typeof cards>, k: number, frames: number) {
  const index = indexById(nodes)
  const ids = nodes.slice(0, k).map((n) => n.id)
  const moving = new Set(ids)
  const origin = new Map(ids.map((id) => [id, nodes[index.get(id)!].position]))
  const align = buildAlignIndex(
    nodes.filter((n) => !moving.has(n.id)).map((n) => ({ ...n.position, w: CARD_W, h: CARD_H })),
    { colGap: COL_GAP, rowGap: ROW_GAP },
  )
  let touched = 0
  const t0 = performance.now()
  for (let f = 1; f <= frames; f++) {
    const o = origin.get(ids[0])!
    const a = alignRect(align, { x: o.x + f * 3.7, y: o.y + f * 1.3, w: CARD_W, h: CARD_H }, {
      grid: 8,
    })
    touched += patchPositions(nodes, index, moveTogether(ids, origin, a.x - o.x, a.y - o.y)).touched
  }
  return { touched, ms: performance.now() - t0 }
}

Deno.test('a frame with nothing moving hands back the same array (a pan, a hover)', () => {
  const nodes = cards(2, 5)
  const r = patchPositions(nodes, indexById(nodes), new Map())
  assertStrictEquals(r.nodes, nodes)
  assertEquals(r.touched, 0)
})

Deno.test('a frame makes new objects for the moving cards only; every other card keeps its object', () => {
  const nodes = cards(20, 15)
  const index = indexById(nodes)
  const r = patchPositions(
    nodes,
    index,
    new Map([['task-3-2', { x: 1, y: 2 }], ['task-9-9', { x: 3, y: 4 }], ['not-a-card', {
      x: 0,
      y: 0,
    }]]),
  )
  assertEquals(r.touched, 2)
  const changed = r.nodes.filter((n, i) => n !== nodes[i]).map((n) => n.id)
  assertEquals(changed, ['task-3-2', 'task-9-9'])
  assertEquals(r.nodes[index.get('task-9-9')!].position, { x: 3, y: 4 })
  // The base is never mutated.
  assert(nodes[index.get('task-9-9')!].position.x !== 3)
})

Deno.test('budget: dragging 10 of 300 cards makes at most 10 objects a frame, and so does dragging 10 of 1 000', () => {
  const small = drag(cards(30, 10), 10, 120)
  const big = drag(cards(50, 20), 10, 120)
  // A frame whose snapped position is where the cards already are makes none.
  assert(small.touched <= 10 * 120 && small.touched >= 10 * 100, String(small.touched))
  assert(big.touched <= 10 * 120 && big.touched >= 10 * 100, String(big.touched))
})

Deno.test('budget: a 300-card drag frame fits a 60 fps frame many times over, and the cost is not quadratic', () => {
  const n300 = cards(30, 10)
  const n1200 = cards(60, 20)
  // Warm up the JIT, then measure.
  drag(n300, 10, 60)
  drag(n1200, 10, 60)
  const a = drag(n300, 10, 600)
  const b = drag(n1200, 10, 600)
  const perFrame = a.ms / 600
  // The JS of a frame, not the paint: a sixteenth of the 16.7 ms frame is plenty of margin for React.
  assert(perFrame < 1, `${perFrame.toFixed(3)} ms per frame at 300 cards`)
  // 4× the cards: linear work (the array copy) is ~4×; quadratic would be ~16×.
  assert(
    b.ms < a.ms * 10 + 5,
    `300 cards ${a.ms.toFixed(1)} ms vs 1 200 cards ${b.ms.toFixed(1)} ms for 600 frames`,
  )
})
