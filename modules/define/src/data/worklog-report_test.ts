import { assertEquals } from 'jsr:@std/assert@1'
import { estimateVariance, type LogDoc, worklogReport } from './worklog-report.ts'

const e = (id: string, minutes: number, date: string, by: string, byName?: string, note?: string) => ({ id, minutes, date, by, byName, note })
const DOCS: LogDoc[] = [
  { projectId: 'p1', issueId: 'a', originalMinutes: 120, remainingMinutes: 30, entries: [e('1', 60, '2026-12-10', 'ada@x', 'Ada'), e('2', 90, '2026-12-12', 'bob@x', 'Bob', 'review'), e('3', 45, '2026-11-01', 'ada@x', 'Ada')] },
  { projectId: 'p1', issueId: 'b', entries: [e('4', 30, '2026-12-12', 'ada@x', 'Ada L.'), e('5', 0, '2026-12-12', 'ada@x'), e('6', 15, '2026-12-13', 'ada@x')] },
  { projectId: 'p1', issueId: 'c', entries: [e('7', 20, '2026-10-01', 'bob@x')] },
  { projectId: 'p2', issueId: 'z', entries: [e('8', 500, '2026-12-12', 'ada@x')] },
]

Deno.test('worklog report sums one project inside the range, by person, item and day', () => {
  const r = worklogReport(DOCS, { projectId: 'p1', from: '2026-12-10', to: '2026-12-13' })
  assertEquals([r.total, r.entries], [195, 4])
  assertEquals(r.byPerson, [
    { by: 'ada@x', name: 'Ada L.', minutes: 105, items: 2, days: 3 },
    { by: 'bob@x', name: 'Bob', minutes: 90, items: 1, days: 1 },
  ])
  assertEquals(r.byItem, [
    { issueId: 'a', minutes: 150, original: 120, remaining: 30, people: 2, last: '2026-12-12' },
    { issueId: 'b', minutes: 45, original: null, remaining: null, people: 1, last: '2026-12-13' },
  ])
  assertEquals(r.byDay, [{ day: '2026-12-10', minutes: 60 }, { day: '2026-12-11', minutes: 0 }, { day: '2026-12-12', minutes: 120 }, { day: '2026-12-13', minutes: 15 }])
  assertEquals(r.rows[0], { date: '2026-12-13', issueId: 'b', by: 'ada@x', name: 'ada@x', minutes: 15, note: '' })
})

Deno.test('the page filter narrows the items; nothing logged is an empty report', () => {
  const r = worklogReport(DOCS, { projectId: 'p1', from: '2026-12-01', to: '2026-12-31', only: new Set(['b']) })
  assertEquals([r.total, r.byItem.map((i) => i.issueId), r.byPerson.length], [45, ['b'], 1])
  const none = worklogReport(DOCS, { projectId: 'p3', from: '2026-12-01', to: '2026-12-02' })
  assertEquals([none.total, none.byPerson, none.byItem, none.byDay.length], [0, [], [], 2])
})

Deno.test('variance against the original estimate', () => {
  assertEquals(estimateVariance(150, 120), { minutes: 30, over: true })
  assertEquals(estimateVariance(90, 120), { minutes: 30, over: false })
  assertEquals(estimateVariance(90, null), null)
  assertEquals(estimateVariance(90, 0), null)
})
