import { assertEquals } from 'jsr:@std/assert@1'
import { importDay, importRequests, matchColumns, parseCsv, planImport } from './work-import.ts'
import { toCsv } from './work-text.ts'

const CTX = {
  states: [{ id: 's1', name: 'Todo', group: 'unstarted' }, { id: 's2', name: 'In Progress', group: 'started' }],
  labels: [{ id: 'l1', name: 'bug' }, { id: 'l2', name: 'UI' }],
  members: [{ id: 'u1', name: 'Ada Lovelace', email: 'ada@acme.io' }, { id: 'u2', name: 'Bob', email: 'bob@acme.io' }],
  cycles: [{ id: 'c1', name: 'Sprint 7', status: 'current' }, { id: 'c0', name: 'Sprint 6', status: 'completed' }],
  modules: [{ id: 'm1', name: 'Checkout' }],
}

Deno.test('parseCsv: quotes, embedded newlines, BOM, CRLF and other separators', () => {
  assertEquals(parseCsv('﻿a,b\r\n"x, ""y""","line1\nline2"\r\n\r\n,\r\nlast,'), [['a', 'b'], ['x, "y"', 'line1\nline2'], ['last', '']])
  assertEquals(parseCsv('Title;Due\nFix;2026-12-20\n'), [['Title', 'Due'], ['Fix', '2026-12-20']])
  assertEquals(parseCsv('Title\tLabels\nFix\tbug, UI'), [['Title', 'Labels'], ['Fix', 'bug, UI']])
  // What the console exports reads back cell for cell.
  const rows = [['Key', 'Title'], ['CON-1', 'He said "no", twice\nreally']]
  assertEquals(parseCsv(toCsv(rows)), rows)
})

Deno.test('columns are matched by the usual header names', () => {
  assertEquals(matchColumns(['Key', 'Summary', 'Story Points', 'Assignee', 'Due date', 'Status', 'Epic Link', 'Created']), { title: 1, estimate: 2, assignees: 3, due: 4, status: 5, epic: 6 })
  assertEquals(matchColumns(['Issue', 'Name']), { title: 1 })
  assertEquals(matchColumns(['foo']), {})
})

Deno.test('dates in the common shapes', () => {
  assertEquals(['2026-12-16', '2026-1-5T10:00:00Z', '16/12/2026', '12/16/2026', '5.1.2026', '16 Dec 2026', 'soon', ''].map(importDay), ['2026-12-16', '2026-01-05', '2026-12-16', '2026-12-16', '2026-01-05', '2026-12-16', undefined, undefined])
})

Deno.test('rows resolve names to ids and say what matched nothing', () => {
  const table = parseCsv([
    'Title,Description,Status,Priority,Assignees,Labels,Estimate,Start,Due,Sprint,Epic,Colour',
    'Fix login,"<b>crash</b>\n\nsecond",in progress,High,ada@acme.io; bob,bug; ui,3,2026-12-01,2026-12-10,Sprint 7,Checkout,red',
    ',no title,,,,,,,,,,',
    'Tidy up,,QA,whenever,Carol,bug;perf,lots,2026-12-20,2026-12-10,Sprint 6,Search,',
    'Plain,,started,,,,,,,,,',
  ].join('\n'), )
  const plan = planImport(table, CTX)
  assertEquals(plan.ignored, ['Colour'])
  assertEquals(plan.skipped, [{ row: 2, reason: 'no title' }])
  assertEquals(plan.rows[0], {
    row: 1,
    body: { name: 'Fix login', description_html: '<p>&lt;b&gt;crash&lt;/b&gt;</p><p>second</p>', state: 's2', priority: 'high', assignees: ['u1', 'u2'], labels: ['l1', 'l2'], estimate_point: 3, start_date: '2026-12-01', target_date: '2026-12-10' },
    cycle: 'c1',
    module: 'm1',
  })
  assertEquals(plan.rows[1], { row: 3, body: { name: 'Tidy up', labels: ['l1'], target_date: '2026-12-10' } })
  // A state group name picks that group's first state.
  assertEquals(plan.rows[2].body, { name: 'Plain', state: 's2' })
  assertEquals(plan.notes, [
    'status “QA” (1 row)', 'priority “whenever” (1 row)', 'assignee “Carol” (1 row)', 'label “perf” (1 row)', 'estimate “lots” (1 row)',
    'start date “after the due date” (1 row)', 'sprint (already completed) “Sprint 6” (1 row)', 'epic “Search” (1 row)',
  ])
  assertEquals(importRequests(plan), 3 + 1 + 1)
})

Deno.test('a file without a title column imports nothing', () => {
  const plan = planImport(parseCsv('Status,Priority\nTodo,high'), CTX)
  assertEquals([plan.rows, plan.columns.title], [[], undefined])
})
