import { assertEquals } from 'jsr:@std/assert@1'
import { byDueDay, monthGrid, monthOf, moveToDay, shiftMonth } from './planning-calendar.ts'

Deno.test('a month is whole Monday-first weeks covering it', () => {
  const g = monthGrid('2026-12')
  assertEquals([g.label, g.weeks.length, g.weeks[0][0], g.weeks[0][1], g.weeks.at(-1)!.at(-1)], ['December 2026', 5, '2026-11-30', '2026-12-01', '2027-01-03'])
  // February 2027 starts on a Monday: no leading days, exactly four weeks.
  const f = monthGrid('2027-02')
  assertEquals([f.weeks.length, f.weeks[0][0], f.weeks[3][6]], [4, '2027-02-01', '2027-02-28'])
  assertEquals(monthGrid('2026-11').weeks.at(-1)![0], '2026-11-30')
})

Deno.test('month arithmetic crosses years', () => {
  assertEquals([shiftMonth('2026-12', 1), shiftMonth('2027-01', -1), shiftMonth('2026-06', 18), monthOf('2026-12-16')], ['2027-01', '2026-12', '2027-12', '2026-12'])
})

Deno.test('items sit on their due day, else their start day; the rest are counted', () => {
  const r = byDueDay([{ id: 'a', target_date: '2026-12-16' }, { id: 'b', start_date: '2026-12-16', target_date: null }, { id: 'c', start_date: '2026-12-01', target_date: '2026-12-20' }, { id: 'd' }])
  assertEquals([r.days.get('2026-12-16')!.map((i) => i.id), r.days.get('2026-12-20')!.map((i) => i.id), r.undated], [['a', 'b'], ['c'], 1])
})

Deno.test('dropping on a day moves the due date and keeps the length', () => {
  assertEquals(moveToDay({ id: 'a', start_date: '2026-12-10', target_date: '2026-12-14' }, '2026-12-17'), { start_date: '2026-12-13', target_date: '2026-12-17' })
  assertEquals(moveToDay({ id: 'a', target_date: '2026-12-14' }, '2026-12-12'), { start_date: null, target_date: '2026-12-12' })
  assertEquals(moveToDay({ id: 'a', start_date: '2026-12-14' }, '2026-12-20'), { start_date: '2026-12-20', target_date: null })
  assertEquals(moveToDay({ id: 'a', target_date: '2026-12-14' }, '2026-12-14'), null)
})
