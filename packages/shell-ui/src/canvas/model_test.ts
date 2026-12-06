import { assert, assertEquals, assertStrictEquals } from 'jsr:@std/assert@^1.0.0'
import {
  applyOp,
  blockSummaryLines,
  type CanvasDoc,
  type CanvasNode,
  describeCanvas,
  emptyCanvas,
  LIMITS,
  parseCanvas,
  pinId,
  serializeCanvas,
} from './model.ts'

const NOW = '2026-12-06T10:00:00.000Z'
const note = (id: string, x = 0, y = 0): CanvasNode => ({ id, kind: 'note', text: id, color: 'yellow', x, y })
const block = (id: string, component = 'metrics') => ({ id, component, title: `T ${id}`, props: { items: [{ label: 'p99', value: '420ms' }] } })

function docWith(...nodes: CanvasNode[]): CanvasDoc {
  return { ...emptyCanvas('t1', NOW), nodes }
}

Deno.test('add is idempotent on id: the same node twice lands once, replaced in place', () => {
  let d = applyOp(emptyCanvas('t1', NOW), { op: 'add', nodes: [note('a')] }, NOW)
  d = applyOp(d, { op: 'add', nodes: [{ ...note('a'), text: 'changed' } as CanvasNode] }, NOW)
  assertEquals(d.nodes.length, 1)
  assertEquals((d.nodes[0] as { text: string }).text, 'changed')
})

Deno.test('removing a node takes its arrows with it', () => {
  let d = docWith(note('a'), note('b'), note('c'))
  d = applyOp(d, { op: 'connect', edge: { id: 'e1', from: 'a', to: 'b' } })
  d = applyOp(d, { op: 'connect', edge: { id: 'e2', from: 'b', to: 'c' } })
  d = applyOp(d, { op: 'remove', ids: ['b'] })
  assertEquals(d.nodes.map((n) => n.id), ['a', 'c'])
  assertEquals(d.edges, [])
})

Deno.test('connect refuses self-loops and dangling ends, and relabels an existing pair', () => {
  const d0 = docWith(note('a'), note('b'))
  assertStrictEquals(applyOp(d0, { op: 'connect', edge: { id: 'x', from: 'a', to: 'a' } }), d0)
  assertStrictEquals(applyOp(d0, { op: 'connect', edge: { id: 'x', from: 'a', to: 'zz' } }), d0)
  let d = applyOp(d0, { op: 'connect', edge: { id: 'e1', from: 'a', to: 'b' } })
  d = applyOp(d, { op: 'connect', edge: { id: 'e2', from: 'a', to: 'b', label: 'caused' } })
  assertEquals(d.edges, [{ id: 'e1', from: 'a', to: 'b', label: 'caused' }])
})

Deno.test('update cannot change identity; a no-op move returns the same document', () => {
  const d0 = docWith(note('a', 10, 20))
  const d = applyOp(d0, { op: 'update', id: 'a', patch: { id: 'hijack', kind: 'block', text: 'hi' } })
  assertEquals(d.nodes[0].id, 'a')
  assertEquals(d.nodes[0].kind, 'note')
  assertEquals((d.nodes[0] as { text: string }).text, 'hi')
  assertStrictEquals(applyOp(d0, { op: 'move', moves: [{ id: 'a', x: 10, y: 20 }] }), d0)
  assertEquals(applyOp(d0, { op: 'move', moves: [{ id: 'a', x: 15.6, y: Number.NaN }] }).nodes[0], { ...d0.nodes[0], x: 16, y: 20 })
})

Deno.test('serialize → parse round-trips a canvas', () => {
  let d = docWith(
    note('n1', 5, 6),
    { id: pinId('b1'), kind: 'block', block: block('b1', 'table'), x: 100, y: 0, w: 640, by: 'agent' },
    { id: 'ev', kind: 'event', label: 'OOMKilled', at: '10:02', severity: 'critical', source: 'finding', x: 0, y: 300, gen: 'incident' },
    { id: 'en', kind: 'entity', label: 'checkout', sub: 'Deployment', status: 'Degraded', severity: 'critical', x: 0, y: 500 },
    { id: 'fr', kind: 'frame', label: 'Timeline', x: -10, y: -10, w: 900, h: 200 },
  )
  d = applyOp(d, { op: 'connect', edge: { id: 'e', from: 'ev', to: 'en', label: 'affects', dashed: true, by: 'agent' } }, NOW)
  assertEquals(parseCanvas(serializeCanvas(d)), d)
})

Deno.test('parse drops what it cannot trust and rebinds the thread', () => {
  const raw = {
    format: 'adhar.canvas',
    threadId: 'other',
    nodes: [
      note('ok'),
      { id: 'ok', kind: 'note', text: 'duplicate', x: 0, y: 0 },
      { kind: 'note', text: 'no id' },
      { id: 'weird', kind: 'iframe', src: 'https://evil' },
      { id: 'b', kind: 'block', block: { component: 'table' } },
      { id: 'long', kind: 'note', text: 'x'.repeat(LIMITS.text + 50), color: 'chartreuse', x: 'NaN', y: 3 },
    ],
    edges: [{ id: 'e', from: 'ok', to: 'missing' }, { id: 'e2', from: 'ok', to: 'long' }, 'junk'],
  }
  const d = parseCanvas(JSON.stringify(raw), 'mine')!
  assertEquals(d.threadId, 'mine')
  assertEquals(d.nodes.map((n) => n.id), ['ok', 'long'])
  const long = d.nodes[1] as { text: string; color: string; x: number }
  assertEquals(long.text.length, LIMITS.text)
  assertEquals(long.color, 'yellow')
  assertEquals(long.x, 0)
  assertEquals(d.edges.map((e) => e.id), ['e2'])
  assertEquals(parseCanvas('{not json'), null)
  assertEquals(parseCanvas({ format: 'something-else', nodes: [] }, 't'), null)
})

Deno.test('describeCanvas lists nodes with ids and only the visuals not yet pinned', () => {
  const d = docWith({ id: pinId('b1'), kind: 'block', block: block('b1'), x: 0, y: 0 }, { ...note('n'), by: 'agent' } as CanvasNode, { id: 'fr', kind: 'frame', label: 'L', x: 0, y: 0, w: 1, h: 1 })
  const out = describeCanvas(d, [block('b1'), block('b2', 'table')])
  assertEquals(out.nodes, [
    { id: 'pin-b1', kind: 'block', by: 'operator', text: 'metrics: T b1' },
    { id: 'n', kind: 'note', by: 'agent', text: 'n' },
  ])
  assertEquals(out.unpinnedVisuals, [{ block_id: 'b2', component: 'table', title: 'T b2' }])
})

Deno.test('blockSummaryLines turns common components into honest plain text', () => {
  assertEquals(blockSummaryLines(block('m')), ['p99: 420ms'])
  assertEquals(
    blockSummaryLines({ id: 't', component: 'table', props: { columns: [{ key: 'pod', label: 'Pod' }, { key: 'r', label: 'Restarts' }], rows: [{ pod: 'a', r: 3 }, { pod: 'b' }] } }),
    ['Pod · Restarts', 'a · 3', 'b · —'],
  )
  const many = blockSummaryLines({ id: 'tl', component: 'timeline', props: { items: Array.from({ length: 20 }, (_, i) => ({ label: `e${i}` })) } }, 5)
  assertEquals(many.length, 5)
  assert(many[4].startsWith('+16'))
  assertEquals(blockSummaryLines({ id: 'u', component: 'mystery', props: { a: 1, nested: { x: 1 } } }), ['a: 1'])
})

Deno.test('a time series summarises as last/min/max instead of its unit', () => {
  assertEquals(
    blockSummaryLines({ id: 'ts', component: 'time-series', props: { unit: 'ms', series: [{ label: 'p99', points: [200, 1800, 1600] }] } }),
    ['p99: last 1600 ms · min 200 · max 1800 ms (3 pts)'],
  )
})
