import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import * as S from '../model/session.ts'
import { platformCatalogue } from '../model/testdata.ts'
import { dropAim, edgeDistance } from './drop.ts'
import { gestureRules, SCOPE, staticRules } from './canvas-css.ts'
import { CARD_H, CARD_W, viewOf } from './selection.ts'

/**
 * Drop preview (design 0029 §9 #2): while a palette step is carried over the
 * canvas, the canvas knows what letting go would do — land inside a sub-flow,
 * go between the two ends of a connection, or follow the card beside it — and
 * marks it, through rules addressed at React Flow's `data-id`s (no card
 * re-renders for a highlight).
 */

const opts = { catalogue: platformCatalogue() }
const DOC = `apiVersion: argoproj.io/v1alpha1
kind: WorkflowTemplate
metadata:
  name: d
  annotations:
    adhar.io/designer-positions: '{"a":[0,0],"b":[600,0],"group":[0,400]}'
spec:
  entrypoint: main
  templates:
    - name: main
      dag:
        tasks:
          - name: a
            template: step
          - name: b
            depends: a
            template: step
          - name: group
            template: group
    - name: group
      dag:
        tasks: []
    - name: step
      container:
        image: docker.io/library/busybox:1.37
`
const v = viewOf(S.open(DOC, opts).graph)

Deno.test('the distance to a connection follows the smooth-step route it is drawn on', () => {
  // a's output (248, 36) to b's input (600, 36): a straight run at y 36.
  assertEquals(edgeDistance({ x: 400, y: 40 }, 248, 36, 600, 36), 4)
  // With a step: across, down the middle (x 424), across.
  assertEquals(edgeDistance({ x: 430, y: 100 }, 248, 36, 600, 200), 6)
})

Deno.test('a drop on a connection goes between its ends; beside a card, after it; on a sub-flow, inside it', () => {
  const onEdge = dropAim(v, { x: 420, y: 40 }, { x: 296, y: 0 })
  assertEquals(onEdge.into, { source: 'a', target: 'b', edge: 'a->b' })
  // The ghost's input right next to a's output, away from the connection's line.
  const beside = dropAim(v, { x: 0, y: 0 }, { x: CARD_W + 10, y: 20 })
  assertEquals(beside.after ?? beside.into?.source, 'a')
  const inside = dropAim(v, { x: 100, y: 430 }, { x: 0, y: 400 })
  assertEquals(inside, { dag: 'group', card: 'group' })
  // Open canvas: a plain drop.
  assertEquals(dropAim(v, { x: 2000, y: 2000 }, { x: 1876, y: 1964 }), {})
  // Zoomed out, the same screen distance is more of the canvas.
  assert(dropAim(v, { x: 420, y: 60 }, { x: 0, y: 0 }, { scale: 0.5 }).into)
  assert(!dropAim(v, { x: 420, y: 60 }, { x: 0, y: 0 }, { scale: 1 }).into)
})

Deno.test('a read-only view takes no drops', () => {
  assertEquals(dropAim({ ...v, editable: false }, { x: 420, y: 40 }, { x: 0, y: 0 }), {})
})

Deno.test('gesture rules light the valid cards, follow a lineage, and mark a drop target — by data-id', () => {
  assertEquals(gestureRules({}), '')
  const connecting = gestureRules({ validTargets: new Set(['b', 'x/y']), connectFrom: 'a' })
  assert(connecting.includes(`.${SCOPE} .react-flow__node{opacity:.4}`))
  assert(
    connecting.includes('[data-id="b"]') && connecting.includes('[data-id="x/y"]') &&
      connecting.includes('[data-id="a"]'),
  )
  const hover = gestureRules({
    lineage: { uid: 'b', nodes: new Set(['a']), edges: new Set(['a->b']) },
  })
  assert(hover.includes('.react-flow__edge[data-id="a->b"]'))
  const drop = gestureRules({ dropEdge: 'a->b', dropCard: 'group' })
  assert(
    drop.includes('.react-flow__edge[data-id="a->b"] path') &&
      drop.includes('[data-id="group"] .wf-card'),
  )
  // An id cannot break out of its string.
  assert(gestureRules({ dropCard: 'x"]{}*{color:red' }).includes('[data-id="x\\"]{}*{color:red"]'))
})

Deno.test('every transition is 200 ms or less, and reduced motion turns all of it off', () => {
  const css = staticRules()
  for (const m of css.matchAll(/(\d+)ms/g)) {
    assert(
      Number(m[1]) <= 200 || /wf-pulse/.test(css.slice(Math.max(0, m.index! - 80), m.index!)),
      `${m[0]} is slower than 200 ms`,
    )
  }
  assert(
    /@media \(prefers-reduced-motion: reduce\)\{[^}]*\*\{transition:none !important;animation:none !important\}/
      .test(css),
  )
  // Motion is transform and opacity (and colour): nothing animates a layout property.
  for (const t of css.matchAll(/transition:([^;}]+)/g)) {
    assert(!/\b(width|height|top|left|margin|padding)\b/.test(t[1]), t[1])
  }
  assert(CARD_H === 72 && CARD_W === 248)
})
