import { assertEquals } from 'jsr:@std/assert@1'
import { analyse, analysisRows, type Dim, formatChoice, monthKey, NONE, OTHER, parseChoice } from './custom-analytics.ts'

interface It {
  status: string
  priority: string
  assignees: string[]
  points: number | null
  created: string
}
const it = (status: string, priority: string, assignees: string[], points: number | null = null, created = '2026-10-03'): It => ({ status, priority, assignees, points, created })
const base = {
  keysOf: (i: It, d: Dim) => (d === 'status' ? [i.status] : d === 'priority' ? [i.priority] : d === 'assignee' ? i.assignees : d === 'created' ? [monthKey(i.created)] : []),
  pointsOf: (i: It) => i.points,
  labelOf: (_d: Dim, k: string) => k.toUpperCase(),
  order: (d: Dim) => (d === 'status' ? ['todo', 'doing', 'done'] : undefined),
}

Deno.test('counts along the x-axis in workflow order', () => {
  const a = analyse([it('done', 'high', []), it('todo', 'low', []), it('done', 'low', [])], { ...base, x: 'status', segment: null, measure: 'count' })
  assertEquals(a.categories.map((c) => [c.key, c.label, c.total]), [['todo', 'TODO', 1], ['done', 'DONE', 2]])
  assertEquals([a.segments.length, a.cells, a.items, a.total], [1, [[1, 2]], 3, 3])
  assertEquals(analysisRows(a, 'Status', 'Work items'), [{ Status: 'TODO', 'Work items': 1 }, { Status: 'DONE', 'Work items': 2 }])
})

Deno.test('a segment splits each category and the table carries a total', () => {
  const a = analyse([it('todo', 'high', []), it('todo', 'low', []), it('done', 'high', [])], { ...base, x: 'status', segment: 'priority', measure: 'count' })
  assertEquals(a.segments.map((s) => [s.key, s.total]), [['high', 2], ['low', 1]])
  assertEquals(a.cells, [[1, 1], [1, 0]])
  assertEquals(analysisRows(a, 'Status', 'Work items')[0], { Status: 'TODO', HIGH: 1, LOW: 1, Total: 2 })
})

Deno.test('multi-valued dimensions count once per value; none goes last; totals count the item once', () => {
  const a = analyse([it('todo', 'high', ['ada', 'bob']), it('todo', 'high', []), it('todo', 'high', ['ada'])], { ...base, x: 'assignee', segment: null, measure: 'count' })
  assertEquals(a.categories.map((c) => [c.key, c.label, c.total]), [['ada', 'ADA', 2], ['bob', 'BOB', 1], [NONE, 'Unassigned', 1]])
  assertEquals([a.items, a.total], [3, 3])
})

Deno.test('points leave out unestimated items and say how many', () => {
  const a = analyse([it('todo', 'high', [], 3), it('todo', 'high', [], null), it('done', 'high', [], 5)], { ...base, x: 'status', segment: null, measure: 'points' })
  assertEquals([a.categories.map((c) => c.total), a.total, a.items, a.unestimated], [[3, 5], 8, 2, 1])
})

Deno.test('more than eight segments fold the smallest into Other', () => {
  const items = Array.from({ length: 11 }, (_, i) => Array.from({ length: i + 1 }, () => it('todo', `p${String(i).padStart(2, '0')}`, []))).flat()
  const a = analyse(items, { ...base, x: 'status', segment: 'priority', measure: 'count' })
  assertEquals(a.segments.length, 9)
  assertEquals(a.segments.at(-1), { key: OTHER, label: 'Other', total: 1 + 2 + 3 })
  assertEquals(a.segments[0].key, 'p10')
  assertEquals(a.cells.flat().reduce((n, v) => n + v, 0), items.length)
})

Deno.test('months run in time order and keep the most recent when there are too many', () => {
  const items = ['2026-01-05', '2026-03-09', '2026-02-01', '2026-04-01'].map((d) => it('todo', 'high', [], null, d))
  const a = analyse(items, { ...base, x: 'created', segment: null, measure: 'count', maxCategories: 3 })
  assertEquals(a.categories.map((c) => [c.key, c.label]), [['2026-03', 'Mar 2026'], ['2026-04', 'Apr 2026'], [OTHER, 'Other']])
  assertEquals([monthKey(Date.UTC(2026, 11, 16)), monthKey(undefined), monthKey('nope')], ['2026-12', NONE, NONE])
})

Deno.test('the choice round-trips through the URL and rejects nonsense', () => {
  assertEquals(parseChoice(formatChoice({ measure: 'points', x: 'assignee', segment: 'priority' })), { measure: 'points', x: 'assignee', segment: 'priority' })
  assertEquals(formatChoice({ measure: 'count', x: 'status', segment: null }), undefined)
  assertEquals(parseChoice('edit'), { measure: 'count', x: 'status', segment: null })
  assertEquals(parseChoice('count.label.label').segment, null)
})
