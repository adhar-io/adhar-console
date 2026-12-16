import { assertEquals } from 'jsr:@std/assert@1'
import { tabIconFor, tabIconsFor } from './tab-icons.tsx'

const row = (...labels: string[]) => labels.map((label) => ({ id: label, label }))

Deno.test('familiar tab labels get an icon', () => {
  for (const label of ['PipelineRuns', 'Pipelines', 'Tasks', 'Triggers', 'Logs', 'Events', 'YAML', 'Members', 'Overview', 'ClusterRoleBindings']) {
    assertEquals(tabIconFor(label) !== null, true, label)
  }
})

Deno.test('a label that names nothing recognisable gets none', () => {
  assertEquals(tabIconFor('7 days'), null)
  assertEquals(tabIconFor('Alice'), null)
  assertEquals(tabIconFor(42), null)
})

Deno.test('a row is all-or-nothing, so icons never appear on only some tabs', () => {
  assertEquals(tabIconsFor(row('Logs', 'Events', 'YAML')).size, 3)
  assertEquals(tabIconsFor(row('Logs', 'Events', 'Alice')).size, 0)
  assertEquals(tabIconsFor(row('7 days', '30 days')).size, 0)
})

Deno.test("a tab's own icon is kept even when the row stays plain", () => {
  const got = tabIconsFor([{ id: 'a', label: 'Alice', icon: 'x' }, { id: 'b', label: 'Bob' }])
  assertEquals([...got.keys()], ['a'])
})
