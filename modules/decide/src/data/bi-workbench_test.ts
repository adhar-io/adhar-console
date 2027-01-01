import { assert, assertEquals } from 'jsr:@std/assert@1'
import type { metabase } from '@adhar/api-clients'
import { canAddTab, closeTab, countSql, filterRows, groupBySchema, leaveHandoff, loadTabs, makeTab, nextTabName, qualifiedName, quoteIdent, relationships, saveTabs, selectSql, TABS_KEY, takeHandoff } from './bi-workbench.ts'

function mem(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init))
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m }
}

Deno.test('tabs: nothing stored starts one tab on the fallback text', () => {
  const { tabs, active } = loadTabs(mem(), 'SELECT 1')
  assertEquals(tabs.length, 1)
  assertEquals([tabs[0].name, tabs[0].sql, active], ['Query 1', 'SELECT 1', tabs[0].id])
  assertEquals(loadTabs(undefined, 'x').tabs[0].sql, 'x')
})

Deno.test('tabs: a round trip keeps order, names, the active tab and the question link', () => {
  const s = mem()
  const a = { id: 'a', name: 'Revenue', sql: 'select 1', questionId: 7 }
  const b = { id: 'b', name: 'Query 2', sql: 'select 2' }
  saveTabs(s, [a, b], 'b')
  assertEquals(loadTabs(s, ''), { tabs: [a, b], active: 'b' })
})

Deno.test('tabs: junk in storage is dropped, and an unknown active tab falls back to the first', () => {
  const s = mem({ [TABS_KEY]: JSON.stringify({ tabs: [{ id: 'a', name: 'A', sql: 's' }, { id: 1 }, null, 'x'], active: 'gone' }) })
  assertEquals(loadTabs(s, ''), { tabs: [{ id: 'a', name: 'A', sql: 's' }], active: 'a' })
  assertEquals(loadTabs(mem({ [TABS_KEY]: '{not json' }), 'f').tabs[0].sql, 'f')
})

Deno.test('tabs: new names take the lowest free number; a given name wins', () => {
  const tabs = [{ id: 'a', name: 'Query 1', sql: '' }, { id: 'b', name: 'Query 3', sql: '' }, { id: 'c', name: 'Orders', sql: '' }]
  assertEquals(nextTabName(tabs), 'Query 2')
  assertEquals(makeTab(tabs, 'x').name, 'Query 2')
  assertEquals(makeTab(tabs, 'x', ' orders preview ').name, 'orders preview')
})

Deno.test('tabs: closing moves to a neighbour, and the last tab is emptied rather than removed', () => {
  const tabs = [{ id: 'a', name: 'A', sql: '1' }, { id: 'b', name: 'B', sql: '2' }, { id: 'c', name: 'C', sql: '3' }]
  assertEquals(closeTab(tabs, 'b', 'b').active, 'c')
  assertEquals(closeTab(tabs, 'c', 'c').active, 'b')
  assertEquals(closeTab(tabs, 'a', 'c').active, 'c')
  assertEquals(closeTab(tabs, 'zzz', 'a').tabs.length, 3)
  const last = closeTab([tabs[0]], 'a', 'a')
  assertEquals(last, { tabs: [{ id: 'a', name: 'Query 1', sql: '' }], active: 'a' })
  assert(canAddTab(tabs))
  assert(!canAddTab(Array.from({ length: 12 }, (_, i) => ({ id: String(i), name: 'x', sql: '' }))))
})

Deno.test('handoff: read once, then gone; empty or broken ones are ignored', () => {
  const s = mem()
  leaveHandoff(s, 'SELECT * FROM t', 'orders')
  assertEquals(takeHandoff(s), { sql: 'SELECT * FROM t', name: 'orders' })
  assertEquals(takeHandoff(s), null)
  leaveHandoff(s, '   ')
  assertEquals(takeHandoff(s), null)
})

Deno.test('filterRows: every word must match; col:word is limited to that column', () => {
  const cols = [{ name: 'id' }, { name: 'customer', display_name: 'Customer' }, { name: 'status' }]
  const rows: metabase.MbCell[][] = [[1, 'Acme Ltd', 'paid'], [2, 'Globex', 'open'], [3, 'Acme Paid Media', 'open'], [4, null, 'paid']]
  assertEquals(filterRows(cols, rows, ''), rows)
  assertEquals(filterRows(cols, rows, 'ACME').map((r) => r[0]), [1, 3])
  assertEquals(filterRows(cols, rows, 'acme paid').map((r) => r[0]), [1, 3])
  assertEquals(filterRows(cols, rows, 'status:paid').map((r) => r[0]), [1, 4])
  assertEquals(filterRows(cols, rows, 'cust:acme status:open').map((r) => r[0]), [3])
  // An unknown column prefix is just a word to look for.
  assertEquals(filterRows(cols, rows, 'nope:paid'), [])
})

Deno.test('identifiers: bare when safe, otherwise quoted the way the engine expects', () => {
  assertEquals(quoteIdent('postgres', 'orders'), 'orders')
  assertEquals(quoteIdent('postgres', 'Order Items'), '"Order Items"')
  assertEquals(quoteIdent('postgres', 'we"ird'), '"we""ird"')
  assertEquals(quoteIdent('mysql', 'Order Items'), '`Order Items`')
  assertEquals(quoteIdent('sqlserver', 'Order Items'), '[Order Items]')
  assertEquals(qualifiedName({ name: 'Orders', schema: 'public' }, 'postgres'), 'public."Orders"')
  assertEquals(qualifiedName({ name: 'orders' }, 'postgres'), 'orders')
})

Deno.test('generated SQL: star or named columns, a row cap per dialect, and a count', () => {
  const t: metabase.MbTable = { id: 1, name: 'orders', schema: 'public', fields: [{ id: 2, name: 'Total', position: 1 }, { id: 1, name: 'id', position: 0 }, { id: 3, name: 'card_no', position: 2, visibility_type: 'sensitive' }] }
  assertEquals(selectSql(t, 'postgres'), 'SELECT *\nFROM public.orders\nLIMIT 100')
  assertEquals(selectSql(t, 'postgres', { columns: true, limit: 50 }), 'SELECT \n  id,\n  "Total"\nFROM public.orders\nLIMIT 50')
  assertEquals(selectSql(t, 'sqlserver', { limit: 10 }), 'SELECT TOP 10 *\nFROM public.orders')
  assertEquals(selectSql(t, 'oracle', { limit: 10 }), 'SELECT *\nFROM public.orders\nFETCH FIRST 10 ROWS ONLY')
  assertEquals(countSql(t, 'postgres'), 'SELECT COUNT(*) AS row_count\nFROM public.orders')
})

Deno.test('relationships: foreign keys out of a table and into it', () => {
  const customers: metabase.MbTable = { id: 1, name: 'customers', fields: [{ id: 10, name: 'id' }, { id: 11, name: 'name' }] }
  const orders: metabase.MbTable = { id: 2, name: 'orders', fields: [{ id: 20, name: 'id' }, { id: 21, name: 'customer_id', fk_target_field_id: 10 }, { id: 22, name: 'ghost_id', fk_target_field_id: 999 }] }
  const items: metabase.MbTable = { id: 3, name: 'order_items', fields: [{ id: 30, name: 'order_id', fk_target_field_id: 20 }] }
  const all = [customers, orders, items]
  assertEquals(relationships(all, orders), {
    references: [{ field: 'customer_id', table: { id: 1, name: 'customers', schema: undefined }, otherField: 'id' }],
    referencedBy: [{ field: 'id', table: { id: 3, name: 'order_items', schema: undefined }, otherField: 'order_id' }],
  })
  assertEquals(relationships(all, customers).referencedBy.map((r) => `${r.table.name}.${r.otherField}`), ['orders.customer_id'])
  assertEquals(relationships(all, items).referencedBy, [])
})

Deno.test('groupBySchema: schemas and their tables in name order', () => {
  const g = groupBySchema([{ name: 'b', schema: 'sales' }, { name: 'a', schema: 'sales' }, { name: 'z', schema: null }, { name: 'c', schema: 'ops' }])
  assertEquals(g.map((x) => [x.schema, x.tables.map((t) => t.name)]), [['', ['z']], ['ops', ['c']], ['sales', ['a', 'b']]])
})
