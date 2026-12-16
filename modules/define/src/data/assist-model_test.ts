import { assert, assertEquals } from 'jsr:@std/assert@1'
import { type AssistLookup, readableItems, resolveUpdate } from './assist-model.ts'

const L: AssistLookup = {
  items: [
    { id: 'i1', project: 'p1', key: 'CON-41', name: 'Tab icons repeat', state: 's1', priority: 'high', assignees: ['u1'], due: '2026-12-20' },
    { id: 'i2', project: 'p2', key: 'PLT-7', name: 'Rotate password', state: 's9', priority: 'none', assignees: [] },
  ],
  states: [{ id: 's1', name: 'Todo', project: 'p1' }, { id: 's2', name: 'In Progress', project: 'p1' }, { id: 's3', name: 'In Review', project: 'p1' }, { id: 's9', name: 'In Progress', project: 'p2' }],
  members: [{ id: 'u1', name: 'Ada Lovelace', email: 'ada@x.io' }, { id: 'u2', name: 'Adam Smith' }, { id: 'u3', name: 'Grace' }],
}

Deno.test('an update resolves names to ids within the item\'s own project', () => {
  const r = resolveUpdate({ key: 'con-41', state: 'in progress', priority: 'Urgent', assignee: 'grace', due_date: '2027-01-05' }, L)
  assert(!('error' in r))
  assertEquals(r.patch, { state: 's2', priority: 'urgent', assignees: ['u3'], target_date: '2027-01-05' })
  assertEquals(r.summary, 'CON-41 “Tab icons repeat”: status → In Progress, priority → urgent, assignee → Grace, due → 2027-01-05')
  const other = resolveUpdate({ key: 'PLT-7', state: 'In Progress' }, L)
  assert(!('error' in other) && other.patch.state === 's9')
})

Deno.test('ambiguous, unknown or empty requests are refused with what is known', () => {
  const e = (a: Parameters<typeof resolveUpdate>[0]) => (resolveUpdate(a, L) as { error: string }).error
  assert(e({ key: 'CON-41', state: 'In' }).startsWith('More than one status matches "In": In Progress, In Review'))
  assert(e({ key: 'CON-41', assignee: 'ada' }).includes('Ada Lovelace, Adam Smith'))
  assert(e({ key: 'CON-41', state: 'Shipped' }).startsWith('No status is called "Shipped". Known: Todo'))
  assert(e({ key: 'CON-99', state: 'Todo' }).includes('CON-99'))
  assert(e({ key: 'CON-41' }).startsWith('Nothing to change'))
  assert(e({ key: 'CON-41', priority: 'critical' }).includes('urgent, high'))
  assert(e({ key: 'CON-41', due_date: 'tomorrow' }).includes('yyyy-mm-dd'))
})

Deno.test('clearing: unassign and remove the due date; an exact email picks one person', () => {
  const r = resolveUpdate({ key: 'CON-41', assignee: 'nobody', due_date: 'none' }, L)
  assert(!('error' in r))
  assertEquals(r.patch, { assignees: [], target_date: null })
  const byMail = resolveUpdate({ key: 'CON-41', assignee: 'ada@x.io' }, L)
  assert(!('error' in byMail) && (byMail.patch.assignees as string[])[0] === 'u1')
})

Deno.test('the list told to the assistant uses names, and is capped', () => {
  assertEquals(readableItems(L, 1), [{ key: 'CON-41', title: 'Tab icons repeat', status: 'Todo', priority: 'high', assignees: ['Ada Lovelace'], due: '2026-12-20' }])
})
