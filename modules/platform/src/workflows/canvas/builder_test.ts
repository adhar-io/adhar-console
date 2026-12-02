import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { getIn } from '../model/doc.ts'
import { allNodes, findNode } from '../model/project.ts'
import * as S from '../model/session.ts'
import { platformCatalogue } from '../model/testdata.ts'
import { hasErrors } from '../model/validate.ts'
import {
  copyText,
  designerDiagnostics,
  type DesignerState,
  EMPTY_WORKFLOW,
  init,
  reduce,
} from './designer-state.ts'
import { fieldsFor } from '../model/kinds.ts'

/**
 * The builder gestures of design 0029 §9, end to end on the real model: each
 * is what the canvas dispatches, and each is ONE undo step however many
 * operations it takes. Drop onto a connection, beside a card, onto a
 * sub-flow; open a sub-flow and build inside it; multi-select, remove,
 * duplicate, align; re-attach a connection; connect by keyboard; nudges that
 * coalesce; undo that shows what it changed; inline field refusals.
 */

const opts = { catalogue: platformCatalogue() }
type A = Parameters<typeof reduce>[1]
const run = (s: DesignerState, ...as: A[]) => as.reduce(reduce, s)
const edges = (s: DesignerState) => s.session.graph.edges.map((e) => `${e.source}->${e.target}`)

/** run → script, laid out left to right. */
function two(): DesignerState {
  return run(
    init(EMPTY_WORKFLOW, opts),
    { type: 'drop', entry: 'container', at: { x: 140, y: 100 } },
    { type: 'drop', entry: 'script', at: { x: 900, y: 100 } },
    { type: 'connect', source: 'run', target: 'script' },
  )
}

Deno.test('a step dropped onto a connection goes between its ends, as one undo step', () => {
  const s = two()
  const d = reduce(s, {
    type: 'drop',
    entry: 'http',
    at: { x: 520, y: 100 },
    into: { source: 'run', target: 'script' },
  })
  assertEquals(edges(d).sort(), ['call->script', 'run->call'])
  assertEquals(d.selected, 'call')
  assertEquals(d.selection, ['call'])
  assert(/between "run" and "script"/.test(d.status!.text), d.status!.text)
  assertEquals(d.session.undo.length, s.session.undo.length + 1)
  assertEquals(S.text(reduce(d, { type: 'undo' }).session), S.text(s.session))
})

Deno.test("the connection's condition stays with its source when a step is dropped into it", () => {
  const s = run(init(EMPTY_WORKFLOW, opts), { type: 'drop', entry: 'container' }, {
    type: 'drop',
    entry: 'script',
  }, { type: 'connect', source: 'run', target: 'script', condition: 'Failed' })
  const d = reduce(s, { type: 'drop', entry: 'http', into: { source: 'run', target: 'script' } })
  assertEquals(
    getIn(d.session.doc, [...findNode(d.session.graph, 'call')!.path, 'depends']),
    'run.Failed',
  )
  assertEquals(
    getIn(d.session.doc, [...findNode(d.session.graph, 'script')!.path, 'depends']),
    'call',
  )
})

Deno.test('a step dropped beside a card follows it', () => {
  const s = reduce(init(EMPTY_WORKFLOW, opts), { type: 'drop', entry: 'container' })
  const d = reduce(s, { type: 'drop', entry: 'script', at: { x: 600, y: 40 }, after: 'run' })
  assertEquals(edges(d), ['run->script'])
  assertEquals(d.session.undo.length, 2)
})

Deno.test('a sub-flow: drop onto its card adds inside; open it, build and connect inside, come back', () => {
  let s = reduce(init(EMPTY_WORKFLOW, opts), { type: 'drop', entry: 'subflow' })
  assertEquals(s.selected, 'group')
  s = reduce(s, { type: 'drop', entry: 'container', dag: 'group' })
  assertEquals(findNode(s.session.graph, 'group')!.group!.nodes.map((n) => n.uid), ['group/run'])
  s = reduce(s, { type: 'open', scope: 'group' })
  assertEquals([s.scope, s.selected], ['group', null])
  // Opened: a palette Enter adds inside, and inside cards connect as on the main graph.
  s = run(s, { type: 'drop', entry: 'script' }, {
    type: 'connect',
    source: 'group/run',
    target: 'group/script',
  })
  const g = findNode(s.session.graph, 'group')!.group!
  assertEquals(g.nodes.map((n) => n.id), ['run', 'script'])
  assertEquals(g.edges.map((e) => e.id), ['group/run->group/script'])
  assert(!hasErrors(designerDiagnostics(s)), JSON.stringify(designerDiagnostics(s)))
  // Back out: the sub-flow card is selected again.
  s = reduce(s, { type: 'open', scope: null })
  assertEquals([s.scope, s.selected], [null, 'group'])
  assertEquals(reduce(s, { type: 'open', scope: 'nope' }).status?.tone, 'error')
})

Deno.test('multi-select: ⇧-click and marquee build it; Delete removes them all in one step; select-all', () => {
  let s = run(two(), { type: 'drop', entry: 'http' })
  s = run(s, { type: 'select', node: 'run' }, { type: 'select', node: 'call', additive: true })
  assertEquals(s.selection, ['run', 'call'])
  assertEquals(s.selected, 'call')
  s = reduce(s, { type: 'select', node: 'run', additive: true })
  assertEquals(s.selection, ['call'])
  s = reduce(s, { type: 'select-set', nodes: ['run', 'script', 'ghost'], primary: 'run' })
  assertEquals([s.selection, s.selected], [['script', 'run'], 'run'])
  const before = s.session.undo.length
  const gone = reduce(s, { type: 'remove' })
  assertEquals(allNodes(gone.session.graph).map((n) => n.id), ['call'])
  assertEquals(gone.session.undo.length, before + 1)
  assertEquals([gone.selected, gone.selection], [null, []])
  assertEquals(allNodes(reduce(gone, { type: 'undo' }).session.graph).length, 3)
  assertEquals(reduce(s, { type: 'select-all' }).selection.length, 3)
})

Deno.test('a selected connection is removed with Delete', () => {
  const s = reduce(two(), { type: 'select-edge', edge: 'run->script' })
  assertEquals([s.edge, s.selected], ['run->script', null])
  const d = reduce(s, { type: 'remove' })
  assertEquals(edges(d), [])
  assertEquals(d.edge, null)
})

Deno.test('copy several and paste: the connection between them comes along; duplicate is copy + paste in one step', () => {
  let s = run(two(), { type: 'select', node: 'run' }, {
    type: 'select',
    node: 'script',
    additive: true,
  })
  const clip = copyText(s)!
  const p = reduce(s, { type: 'paste', text: clip })
  assertEquals(p.selection, ['run-2', 'script-2'])
  assert(edges(p).includes('run-2->script-2'), edges(p).join())
  assertEquals(p.session.undo.length, s.session.undo.length + 1)
  s = reduce(s, { type: 'duplicate' })
  assert(edges(s).includes('run-2->script-2'))
  assertEquals(s.selection.length, 2)
  assert(!hasErrors(designerDiagnostics(s)))
})

Deno.test('arrow keys move the whole selection; a run of them is one undo step', () => {
  let s = run(two(), { type: 'select', node: 'run' }, {
    type: 'select',
    node: 'script',
    additive: true,
  })
  const at = (n: string) => findNode(s.session.graph, n)!.position
  const run0 = at('run'), script0 = at('script')
  const steps = s.session.undo.length
  s = run(s, { type: 'nudge', dx: 8, dy: 0, at: 1000 }, { type: 'nudge', dx: 8, dy: 0, at: 1200 }, {
    type: 'nudge',
    dx: 0,
    dy: 80,
    at: 1500,
  })
  assertEquals([at('run').x - run0.x, at('run').y - run0.y], [16, 80])
  assertEquals([at('script').x - script0.x, at('script').y - script0.y], [16, 80])
  assertEquals(s.session.undo.length, steps + 1)
})

Deno.test('align and distribute the selection', () => {
  let s = run(two(), { type: 'drop', entry: 'http', at: { x: 2000, y: 600 } })
  s = reduce(s, { type: 'select-all' })
  s = reduce(s, { type: 'align', how: 'top' })
  const ys = new Set(allNodes(s.session.graph).map((n) => n.position.y))
  assertEquals(ys.size, 1)
  s = reduce(s, { type: 'distribute', axis: 'x' })
  const xs = allNodes(s.session.graph).map((n) => n.position.x).sort((a, b) => a - b)
  assertEquals(xs[1] - xs[0], xs[2] - xs[1])
  assertEquals(
    reduce(reduce(s, { type: 'select', node: 'run' }), { type: 'align', how: 'top' }).status?.tone,
    'error',
  )
})

Deno.test('dragging the end of a connection to another card re-attaches it in one step; a circle is refused with the reason', () => {
  const s = run(two(), { type: 'drop', entry: 'http' })
  const r = reduce(s, {
    type: 'reconnect',
    from: { source: 'run', target: 'script' },
    source: 'run',
    target: 'call',
  })
  assertEquals(edges(r), ['run->call'])
  assertEquals(r.session.undo.length, s.session.undo.length + 1)
  const c = reduce(s, {
    type: 'reconnect',
    from: { source: 'run', target: 'script' },
    source: 'script',
    target: 'script',
  })
  assertEquals(c.session, s.session)
  assert(/itself/.test(c.status!.text))
  // Turning an edge around is not "already connected" to itself.
  const flipped = reduce(s, {
    type: 'reconnect',
    from: { source: 'run', target: 'script' },
    source: 'script',
    target: 'run',
  })
  assertEquals(edges(flipped), ['script->run'])
})

Deno.test('keyboard connect: c on a card, Tab to another, Enter; Esc cancels; a refusal says why', () => {
  let s = run(init(EMPTY_WORKFLOW, opts), { type: 'drop', entry: 'container' }, {
    type: 'drop',
    entry: 'script',
  }, { type: 'select', node: 'run' })
  s = reduce(s, { type: 'connect-start' })
  assertEquals(s.connecting, 'run')
  s = reduce(s, { type: 'step', dir: 1 })
  assertEquals(s.selected, 'script')
  s = reduce(s, { type: 'connect-finish' })
  assertEquals([edges(s), s.connecting], [['run->script'], null])
  // The other way round would make a circle: refused, and the person is told.
  const back = run(s, { type: 'connect-start' }, { type: 'go', dir: 'left' }, {
    type: 'connect-finish',
  })
  assertEquals(back.selected, 'run')
  assert(/circle/.test(back.status!.text), back.status!.text)
  assertEquals(back.session, s.session)
  assertEquals(
    reduce(reduce(s, { type: 'connect-start' }), { type: 'connect-cancel' }).connecting,
    null,
  )
})

Deno.test('undo selects what it changed and asks the canvas to show it', () => {
  const s = two()
  const moved = reduce(s, { type: 'moved', positions: { script: { x: 4000, y: 4000 } } })
  const u = reduce(reduce(moved, { type: 'select', node: null }), { type: 'undo' })
  assertEquals(u.selection, ['script'])
  assertEquals(u.reveal?.uids, ['script'])
  const r = reduce(u, { type: 'redo' })
  assertEquals(r.reveal!.nonce, u.reveal!.nonce + 1)
})

Deno.test("an inspector value the model refuses stays in the field's own error; a good value clears it", () => {
  const s = reduce(init(EMPTY_WORKFLOW, opts), { type: 'drop', entry: 'container' })
  const retries = fieldsFor('container', undefined, opts.catalogue, true).find((f) =>
    f.id === 'retries'
  )!
  const bad = reduce(s, { type: 'field', node: 'run', field: retries, raw: 'many' })
  assertEquals(bad.session, s.session)
  assertEquals(bad.fieldError?.field, 'retries')
  assert(/number/.test(bad.fieldError!.text))
  const good = reduce(bad, { type: 'field', node: 'run', field: retries, raw: '3' })
  assertEquals(good.fieldError, undefined)
  assertEquals(findNode(good.session.graph, 'run')!.badges.retry, 3)
})

Deno.test('group the selection into a sub-flow with g: one undo step, the group card selected', () => {
  let s = run(two(), { type: 'drop', entry: 'http' }, {
    type: 'connect',
    source: 'script',
    target: 'call',
  })
  s = run(s, { type: 'select', node: 'run' }, { type: 'select', node: 'script', additive: true })
  const g = reduce(s, { type: 'group' })
  assertEquals(g.selected, 'group')
  assertEquals(edges(g), ['group->call'])
  assertEquals(g.session.undo.length, s.session.undo.length + 1)
  assert(!hasErrors(designerDiagnostics(g)), JSON.stringify(designerDiagnostics(g)))
})

Deno.test('letting go of a connection keeps the cards selected (a card click deselects edges after it selects the card)', () => {
  const s = run(two(), { type: 'select-edge', edge: 'run->script' }, {
    type: 'select-set',
    nodes: ['run'],
    primary: 'run',
  }, { type: 'select-edge', edge: null })
  assertEquals([s.selected, s.selection, s.edge], ['run', ['run'], null])
})
