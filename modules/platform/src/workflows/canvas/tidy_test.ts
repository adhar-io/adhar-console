import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { allNodes } from '../model/project.ts'
import * as S from '../model/session.ts'
import { corpusText, platformCatalogue, syntheticDag } from '../model/testdata.ts'
import { elkInput, TIDY_CARD } from '../model/tidy.ts'
import { init, reduce } from './designer-state.ts'
import { viewOf } from './selection.ts'
import { tidy } from './tidy.ts'

/**
 * "Tidy (ELK layered)" (design 0029 §9 #5), with the real ELK: the picture
 * has no two cards on top of each other, every connection runs left to right
 * (the run order reads left to right), the exit lane sits below, the same
 * graph tidies the same way, and when ELK fails the in-house layout steps in.
 * Applying it is one undo step.
 */

const opts = { catalogue: platformCatalogue() }

function input(text: string) {
  const v = viewOf(S.open(text, opts).graph)
  return { nodes: v.nodes.map((n) => ({ id: n.uid, lane: n.lane })), edges: v.edges }
}

function overlaps(p: Record<string, { x: number; y: number }>): string[] {
  const ids = Object.keys(p)
  const out: string[] = []
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const a = p[ids[i]], b = p[ids[j]]
      if (
        a.x < b.x + TIDY_CARD.width && b.x < a.x + TIDY_CARD.width &&
        a.y < b.y + TIDY_CARD.height && b.y < a.y + TIDY_CARD.height
      ) out.push(`${ids[i]} × ${ids[j]}`)
    }
  }
  return out
}

for (
  const [name, text] of [[
    'release-check (corpus, with an exit lane)',
    corpusText('handwritten/release-check.yaml'),
  ], ['200-card synthetic DAG', syntheticDag(20, 10)]] as const
) {
  Deno.test(`ELK tidy of the ${name}: no overlaps, every connection left to right, exit lane below`, async () => {
    const { nodes, edges } = input(text)
    const r = await tidy(nodes, edges, { worker: false })
    assertEquals(r.engine, 'elk', r.reason)
    assertEquals(Object.keys(r.positions).sort(), nodes.map((n) => n.id).sort())
    assertEquals(overlaps(r.positions), [])
    for (const e of edges) {
      if (nodes.find((n) => n.id === e.source)?.lane === 'exit') continue
      assert(
        r.positions[e.source].x + TIDY_CARD.width <= r.positions[e.target].x,
        `${e.source} → ${e.target} does not run left to right`,
      )
    }
    const mainBottom = Math.max(
      ...nodes.filter((n) => n.lane !== 'exit').map((n) => r.positions[n.id].y + TIDY_CARD.height),
    )
    for (const n of nodes.filter((x) => x.lane === 'exit')) {
      assert(r.positions[n.id].y > mainBottom, `${n.id} sits below the main graph`)
    }
  })
}

Deno.test('the same graph tidies the same way (seeded, sorted input)', async () => {
  const { nodes, edges } = input(corpusText('handwritten/release-check.yaml'))
  const a = await tidy(nodes, edges, { worker: false })
  const b = await tidy([...nodes].reverse(), [...edges].reverse(), { worker: false })
  assertEquals(a.positions, b.positions)
  assertEquals(elkInput(nodes, edges), elkInput([...nodes].reverse(), [...edges].reverse()))
})

Deno.test('when ELK fails or hangs, tidy falls back to the built-in layout and says why', async () => {
  const { nodes, edges } = input(corpusText('handwritten/release-check.yaml'))
  const broken = await tidy(nodes, edges, {
    layout: () => Promise.reject(new Error('no ELK here')),
  })
  assertEquals([broken.engine, broken.reason], ['fallback', 'no ELK here'])
  assertEquals(overlaps(broken.positions), [])
  const slow = await tidy(nodes, edges, { layout: () => new Promise(() => {}), timeoutMs: 20 })
  assertEquals(slow.engine, 'fallback')
  assert(/longer than/.test(slow.reason!))
})

Deno.test('applying a tidy is one undo step and moves only cards still on the canvas', async () => {
  const s0 = init(corpusText('handwritten/release-check.yaml'), opts)
  const v = viewOf(s0.session.graph)
  const r = await tidy(v.nodes.map((n) => ({ id: n.uid, lane: n.lane })), v.edges, {
    worker: false,
  })
  const s1 = reduce(s0, {
    type: 'tidy',
    positions: { ...r.positions, gone: { x: 1, y: 1 } },
    engine: r.engine,
  })
  assertEquals(s1.session.undo.length, 1)
  assert(!S.text(s1.session).includes('"gone"'), 'a card that is gone gets no position')
  assert(/ELK layered/.test(s1.status!.text))
  for (const n of allNodes(s1.session.graph)) {
    assertEquals({ x: n.position.x, y: n.position.y }, r.positions[n.uid])
  }
  assertEquals(S.text(reduce(s1, { type: 'undo' }).session), S.text(s0.session))
  assert(
    /built-in layout: ELK was not available \(x\)/.test(
      reduce(s0, { type: 'tidy', positions: r.positions, engine: 'fallback', reason: 'x' }).status!
        .text,
    ),
  )
})
