import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import type { Finding, UiBlock } from '../agui/store.ts'
import { arrangeLayout, collectIncident, incidentLayout, parseWhen, placeNew } from './layout.ts'
import { applyOp, type CanvasDoc, type CanvasNode, emptyCanvas, sizeOf } from './model.ts'

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0)
const doc = (...nodes: CanvasNode[]): CanvasDoc => ({ ...emptyCanvas('t'), nodes })
const note = (id: string, x: number, y: number, by?: 'agent'): CanvasNode => ({ id, kind: 'note', text: id, color: 'yellow', x, y, ...(by ? { by } : {}) })

function overlapping(nodes: CanvasNode[]): Array<[string, string]> {
  const out: Array<[string, string]> = []
  const solid = nodes.filter((n) => n.kind !== 'frame')
  for (let i = 0; i < solid.length; i++) {
    for (let j = i + 1; j < solid.length; j++) {
      const a = { ...sizeOf(solid[i]), x: solid[i].x, y: solid[i].y }
      const b = { ...sizeOf(solid[j]), x: solid[j].x, y: solid[j].y }
      if (a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y) out.push([solid[i].id, solid[j].id])
    }
  }
  return out
}

Deno.test('parseWhen reads ISO, relative and clock times, and refuses guesses', () => {
  assertEquals(parseWhen('2026-12-06T11:00:00Z', NOW), Date.UTC(2026, 11, 6, 11))
  assertEquals(parseWhen('5m ago', NOW), NOW - 5 * 60_000)
  assertEquals(parseWhen('-2h', NOW), NOW - 2 * 3_600_000)
  assertEquals(parseWhen('09:30 UTC', NOW), Date.UTC(2026, 11, 6, 9, 30))
  assertEquals(parseWhen('1', NOW), undefined)
  assertEquals(parseWhen('soon', NOW), undefined)
  assertEquals(parseWhen(undefined, NOW), undefined)
})

Deno.test('placeNew never lands on an existing node, and sits beside `near`', () => {
  let d = doc()
  assertEquals(placeNew(d, { w: 220, h: 100 }), { x: 0, y: 0 })
  for (let i = 0; i < 12; i++) {
    const at = placeNew(d, { w: 220, h: 120 })
    d = applyOp(d, { op: 'add', nodes: [{ ...note(`n${i}`, at.x, at.y) }] })
  }
  assertEquals(overlapping(d.nodes), [])
  const beside = placeNew(d, { w: 220, h: 120 }, 'n0')
  assert(beside.x >= d.nodes[0].x + 220, 'placed to the right of its anchor')
  assertEquals(overlapping([...d.nodes, note('new', beside.x, beside.y)]), [])
})

const findings: Finding[] = [
  { id: 'f1', severity: 'critical', title: 'checkout OOMKilled', detail: 'limit 256Mi', resource: { kind: 'Pod', name: 'checkout-7d9', namespace: 'shop' } },
  { id: 'f2', severity: 'warning', title: 'payments p99 up 4x', resource: { kind: 'Service', name: 'payments' } },
]
const blocks: UiBlock[] = [
  { id: 'tl', component: 'timeline', props: { items: [{ label: 'Deploy v42', at: '2026-12-06T11:40:00Z', tone: 'info' }, { label: 'Alert fired', at: '2026-12-06T11:45:00Z', tone: 'bad' }, { label: 'Rollback started', at: '2026-12-06T11:10:00Z' }] } },
  { id: 'topo', component: 'topology', props: { nodes: [{ id: 'gateway' }, { id: 'payments', kind: 'Service', status: 'Degraded' }, { id: 'db' }], edges: [{ from: 'gateway', to: 'payments' }, { from: 'payments', to: 'db', label: 'sql' }] } },
  { id: 'ev', component: 'events-scan', props: { groups: [{ reason: 'BackOff', count: 7, object: 'pod/checkout-7d9', message: 'Back-off restarting' }] } },
]

Deno.test('collectIncident orders timed events, merges finding resources into the topology', () => {
  const c = collectIncident({ findings, blocks }, NOW)
  assertEquals(c.events.slice(0, 3).map((e) => e.label), ['Rollback started', 'Deploy v42', 'Alert fired'])
  assertEquals(c.events.map((e) => e.source).slice(3), ['events', 'finding', 'finding'])
  const names = c.entities.map((e) => e.label)
  assert(names.includes('payments') && names.includes('checkout-7d9'))
  assertEquals(names.filter((n) => n === 'payments').length, 1, 'finding resource merged into the topology node of the same name')
  assertEquals(c.affects.length, 2)
})

Deno.test('incidentLayout builds lanes above existing content, is idempotent, keeps operator nodes', () => {
  const mine = note('mine', 0, 0)
  const d0 = doc(mine)
  const r1 = incidentLayout(d0, { findings, blocks }, NOW)
  assertEquals(r1.events, 6)
  assertEquals(r1.entities, 4)
  const d1 = applyOp(d0, { op: 'replace', nodes: r1.nodes, edges: r1.edges })
  assertEquals(d1.nodes.find((n) => n.id === 'mine'), mine, 'operator note untouched')
  assertEquals(overlapping(d1.nodes), [])
  assert(d1.nodes.filter((n) => n.gen === 'incident').every((n) => n.y + sizeOf(n).h <= mine.y), 'map sits above existing content')
  assert(d1.edges.some((e) => e.label === 'affects' && e.to.startsWith('inc-en-payments')))
  assert(d1.edges.some((e) => e.label === 'sql'))

  // An operator arrow to a generated node survives a re-run.
  const target = d1.nodes.find((n) => n.kind === 'event')!.id
  const d2 = applyOp(d1, { op: 'connect', edge: { id: 'op-edge', from: 'mine', to: target } })
  const r2 = incidentLayout(d2, { findings, blocks }, NOW)
  assertEquals(r2.nodes.length, d2.nodes.length, 're-running replaces, never piles up')
  assert(r2.edges.some((e) => e.id === 'op-edge'))
})

Deno.test('incidentLayout with nothing to map leaves the canvas alone', () => {
  const r = incidentLayout(doc(note('a', 0, 0)), { findings: [], blocks: [{ id: 'm', component: 'metrics', props: {} }] }, NOW)
  assertEquals(r.events + r.entities, 0)
  assertEquals(r.nodes.map((n) => n.id), ['a'])
})

Deno.test('arrangeLayout puts visuals before notes in non-overlapping rows', () => {
  const d = doc(
    note('n1', 900, 900),
    { id: 'b1', kind: 'block', block: { id: 'b1', component: 'table', props: {} }, x: 50, y: 400 },
    { id: 'b2', kind: 'block', block: { id: 'b2', component: 'metrics', props: {} }, x: 3000, y: -50 },
    note('n2', 0, 0),
  )
  const moves = arrangeLayout(d)
  assertEquals(moves.map((m) => m.id), ['b2', 'b1', 'n2', 'n1'])
  const after = applyOp(d, { op: 'move', moves })
  assertEquals(overlapping(after.nodes), [])
})
