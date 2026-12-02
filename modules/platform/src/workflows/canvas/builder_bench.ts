/**
 * The builder's performance budgets (design 0029 §9), measured with
 * `deno bench -A modules/platform/src/workflows/canvas/builder_bench.ts` at
 * 200, 500 and 1 000 cards:
 *
 * - commit of an op (`applyOp` + `project` + `validate` + `toFlow`): ≤ 50 ms
 *   at 200, ≤ 120 ms at 500 (held as a test in `perf_test.ts`);
 * - `toFlow` with nothing changed: no card built;
 * - one drag frame (align + move + patch) of 10 cards: well under a frame;
 * - an auto-layout (the op that moves every card at once);
 * - "Tidy (ELK layered)", ELK in the page (the worker runs the same code off the main thread).
 */

import { COL_GAP, ROW_GAP } from '../model/project.ts'
import * as S from '../model/session.ts'
import { platformCatalogue, syntheticDag } from '../model/testdata.ts'
import { alignRect, buildAlignIndex } from './align.ts'
import { init, reduce } from './designer-state.ts'
import { indexById, moveTogether, patchPositions } from './drag.ts'
import { FlowCache, toFlow } from './flow-model.ts'
import { CARD_H, CARD_W, viewOf } from './selection.ts'
import { tidy } from './tidy.ts'

const opts = { catalogue: platformCatalogue() }
const SIZES: Array<[number, number]> = [[20, 10], [25, 20], [40, 25]]

for (const [layers, width] of SIZES) {
  const n = layers * width
  const text = syntheticDag(layers, width)
  const s0 = init(text, opts)
  const cache = new FlowCache()
  toFlow(s0.session.graph, s0.session.doc, null, cache)
  let x = 0

  Deno.bench(`commit a move (apply + project + validate + toFlow), ${n} cards`, {
    group: `commit-${n}`,
  }, () => {
    const s = reduce(s0, { type: 'moved', positions: { 'task-1-1': { x: x += 8, y: 0 } } })
    toFlow(s.session.graph, s.session.doc, null, cache)
  })

  // A re-projection of the same text (a pan re-render, a status tick): new graph objects, no card built.
  const again = S.open(text, opts)
  const still = new FlowCache()
  toFlow(s0.session.graph, s0.session.doc, null, still)
  Deno.bench(
    `toFlow with nothing changed (0 cards built), ${n} cards`,
    { group: `noop-${n}` },
    () => {
      toFlow(again.graph, again.doc, null, still)
      if (still.built !== 0) throw new Error(`built ${still.built}`)
    },
  )

  const nodes = toFlow(s0.session.graph, s0.session.doc, null, new FlowCache()).nodes
  const index = indexById(nodes)
  const ids = nodes.slice(0, 10).map((x) => x.id)
  const moving = new Set(ids)
  const origin = new Map(ids.map((id) => [id, nodes[index.get(id)!].position]))
  const align = buildAlignIndex(
    nodes.filter((x) => !moving.has(x.id)).map((x) => ({ ...x.position, w: CARD_W, h: CARD_H })),
    { colGap: COL_GAP, rowGap: ROW_GAP },
  )
  let f = 0
  Deno.bench(`drag frame, 10 of ${n} cards (align + move + patch)`, { group: `frame-${n}` }, () => {
    f++
    const o = origin.get(ids[0])!
    const a = alignRect(align, { x: o.x + f * 3.7, y: o.y + f * 1.3, w: CARD_W, h: CARD_H }, {
      grid: 8,
    })
    patchPositions(nodes, index, moveTogether(ids, origin, a.x - o.x, a.y - o.y))
  })

  Deno.bench(`auto-layout, ${n} cards`, { group: `layout-${n}` }, () => {
    reduce(s0, { type: 'layout' })
  })

  const v = viewOf(s0.session.graph)
  const tn = v.nodes.map((x) => ({ id: x.uid, lane: x.lane }))
  Deno.bench(`tidy with ELK (layered), ${n} cards`, { group: `tidy-${n}` }, async () => {
    const r = await tidy(tn, v.edges, { worker: false, timeoutMs: 120_000 })
    if (r.engine !== 'elk') throw new Error(r.reason)
  })
}
