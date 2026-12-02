import { assert } from 'jsr:@std/assert@^1.0.0'
import { platformCatalogue, syntheticDag } from '../model/testdata.ts'
import { init, reduce } from './designer-state.ts'
import { FlowCache, toFlow } from './flow-model.ts'

/**
 * The commit budget of design 0029 §9 ("commit of an op: applyOp + project +
 * validate + toFlow ≤ 50 ms at 200 cards, ≤ 120 ms at 500"), held as a test on
 * the median of several commits. `builder_bench.ts` measures the rest.
 */

const opts = { catalogue: platformCatalogue() }

function medianCommit(layers: number, width: number, runs: number): number {
  const s0 = init(syntheticDag(layers, width), opts)
  const cache = new FlowCache()
  toFlow(s0.session.graph, s0.session.doc, null, cache)
  const times: number[] = []
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now()
    const s = reduce(s0, { type: 'moved', positions: { 'task-1-1': { x: 8 * (i + 1), y: 0 } } })
    toFlow(s.session.graph, s.session.doc, null, cache)
    times.push(performance.now() - t0)
  }
  return times.sort((a, b) => a - b)[Math.floor(runs / 2)]
}

Deno.test('budget: committing an edit costs ≤ 50 ms at 200 cards and ≤ 120 ms at 500', () => {
  medianCommit(20, 10, 3)
  const m200 = medianCommit(20, 10, 9)
  const m500 = medianCommit(25, 20, 7)
  assert(m200 <= 50, `200 cards: ${m200.toFixed(1)} ms`)
  assert(m500 <= 120, `500 cards: ${m500.toFixed(1)} ms`)
})
