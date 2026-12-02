import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import * as S from '../model/session.ts'
import { platformCatalogue } from '../model/testdata.ts'
import { connectionRefusal, validSources, validTargets } from './connect-rules.ts'
import {
  lineage,
  lineageEdges,
  neighbour,
  stepFrom,
  toggleIn,
  topoOrder,
  viewOf,
} from './selection.ts'

/**
 * Moving around the canvas without a mouse (design 0029 §9 #10) and what a
 * connection may join (§9 #11, #12): Tab walks the cards in the order the
 * workflow runs, ⌥+arrows follow the connections, a drawn connection lights
 * exactly the cards the model would accept and names the reason for the
 * rest — the same reasons `ops.ts` gives when it refuses.
 */

const opts = { catalogue: platformCatalogue() }

/** build → (test, lint) → ship, an exit lane with notify, and a sub-flow "checks" holding a → b. */
const DOC = `apiVersion: argoproj.io/v1alpha1
kind: WorkflowTemplate
metadata:
  name: release
spec:
  entrypoint: main
  onExit: bye
  templates:
    - name: main
      dag:
        tasks:
          - name: build
            template: step
          - name: test
            depends: build
            template: step
          - name: lint
            depends: build
            template: step
          - name: ship
            depends: test && lint
            template: step
          - name: checks
            depends: ship
            template: checks
    - name: checks
      dag:
        tasks:
          - name: a
            template: step
          - name: b
            depends: a
            template: step
    - name: bye
      dag:
        tasks:
          - name: notify
            template: step
    - name: step
      container:
        image: docker.io/library/busybox:1.37
`

const g = S.open(DOC, opts).graph

Deno.test('the main view holds the entry DAG and the exit lane; a sub-flow opens as a view of its own', () => {
  const main = viewOf(g)
  assertEquals(main.nodes.map((n) => n.uid), [
    'build',
    'test',
    'lint',
    'ship',
    'checks',
    'bye/notify',
  ])
  assertEquals(main.dag, 'main')
  const inner = viewOf(g, 'checks')
  assertEquals(inner.scope, 'checks')
  assertEquals(inner.nodes.map((n) => n.uid), ['checks/a', 'checks/b'])
  assertEquals(inner.edges.map((e) => e.id), ['checks/a->checks/b'])
  assertEquals(inner.trail.map((t) => t.id), ['checks'])
  // A sub-flow that is not there is the main view.
  assertEquals(viewOf(g, 'nope').scope, null)
  // Memoised per graph: the same object for the same question.
  assert(viewOf(g, 'checks') === inner)
})

Deno.test('Tab walks the cards in the order the workflow runs, then leaves the canvas', () => {
  const v = viewOf(g)
  const order = topoOrder(v)
  assertEquals(order[0], 'build')
  assert(
    order.indexOf('ship') > order.indexOf('test') && order.indexOf('ship') > order.indexOf('lint'),
  )
  assertEquals(order[order.length - 1], 'bye/notify', 'the exit lane comes last')
  assertEquals(stepFrom(v, null, 1), 'build')
  assertEquals(stepFrom(v, 'build', 1), order[1])
  assertEquals(stepFrom(v, 'bye/notify', 1), null, 'past the end: focus leaves')
  assertEquals(stepFrom(v, 'build', -1), null)
})

Deno.test('⌥+arrows follow connections left and right, and move between rows up and down', () => {
  const v = viewOf(g)
  assertEquals(
    neighbour(v, 'ship', 'left') !== null &&
      ['test', 'lint'].includes(neighbour(v, 'ship', 'left')!),
    true,
  )
  assertEquals(
    neighbour(v, 'build', 'right') !== null &&
      ['test', 'lint'].includes(neighbour(v, 'build', 'right')!),
    true,
  )
  const t = v.nodes.find((n) => n.uid === 'test')!, l = v.nodes.find((n) => n.uid === 'lint')!
  const [upper, lower] = t.position.y < l.position.y ? ['test', 'lint'] : ['lint', 'test']
  assertEquals(neighbour(v, lower, 'up'), upper)
  assertEquals(neighbour(v, upper, 'down'), lower)
  assertEquals(neighbour(v, 'nope', 'up'), null)
})

Deno.test('lineage: what a card waits for and what waits for it, with the connections between them', () => {
  const v = viewOf(g)
  const l = lineage(v, 'test')
  assertEquals([...l.up], ['build'])
  assertEquals([...l.down].sort(), ['checks', 'ship'])
  assertEquals([...lineageEdges(v, 'test')].sort(), ['build->test', 'ship->checks', 'test->ship'])
})

Deno.test('a connection lights exactly the cards it may land on, and words every refusal', () => {
  const v = viewOf(g)
  // From ship: not itself, not what it already waits for (a circle), not the exit lane, not what already follows it.
  assertEquals([...validTargets(v, 'ship')].sort(), [])
  // test → checks says nothing new (it already follows through ship) but is not a circle: allowed, as the model allows it.
  assertEquals([...validTargets(v, 'test')].sort(), ['checks', 'lint'])
  assertEquals([...validSources(v, 'lint')].sort(), ['test'])
  assertEquals(connectionRefusal(v, 'test', 'lint'), null)
  assert(/itself/.test(connectionRefusal(v, 'test', 'test')!))
  assert(/circle/.test(connectionRefusal(v, 'ship', 'build')!))
  assert(/already runs after/.test(connectionRefusal(v, 'build', 'test')!))
  assert(/different graphs/.test(connectionRefusal(v, 'build', 'bye/notify')!))
  assert(/YAML/.test(connectionRefusal(v, 'test', 'lint', { frozen: true })!))
  assertEquals(validTargets(v, 'test', { frozen: true }).size, 0)
  // Inside the sub-flow, its own rules.
  const inner = viewOf(g, 'checks')
  assert(/circle/.test(connectionRefusal(inner, 'checks/b', 'checks/a')!))
})

Deno.test('the canvas refuses what the model refuses, and accepts what it accepts', async () => {
  const { applyOp, OpError } = await import('../model/ops.ts')
  const s = S.open(DOC, opts)
  const v = viewOf(s.graph)
  for (const a of v.nodes) {
    for (const b of v.nodes) {
      const why = connectionRefusal(v, a.uid, b.uid)
      let modelSays: 'ok' | 'refused' | 'noop' = 'ok'
      try {
        const r = applyOp(s.doc, { op: 'connect', source: a.uid, target: b.uid })
        if (r.doc === s.doc) modelSays = 'noop'
      } catch (e) {
        if (!(e instanceof OpError)) throw e
        modelSays = 'refused'
      }
      // An accepted connection is one the model makes; a refused one the model refuses or already has.
      if (why === null) assertEquals(modelSays, 'ok', `${a.uid} → ${b.uid}`)
      else {assert(
          modelSays !== 'ok',
          `${a.uid} → ${b.uid}: canvas says "${why}" but the model would connect`,
        )}
    }
  }
})

Deno.test('click and ⇧-click build a selection; the primary is the last one added', () => {
  assertEquals(toggleIn([], 'a', false), ['a'])
  assertEquals(toggleIn(['a'], 'b', true), ['a', 'b'])
  assertEquals(toggleIn(['a', 'b'], 'a', true), ['b'])
  assertEquals(toggleIn(['a', 'b'], 'c', false), ['c'])
})
