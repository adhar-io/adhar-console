import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { BATCH_WORKFLOWS_GROUPS, BATCH_WORKFLOWS_PAGES, visibleBatchWorkflowsPages } from './batch-workflows-sections.ts'

/**
 * Design 0029 §8.8 (T2): the Approvals tab lists durable runs only, so it is a
 * Workflows tab only where Temporal is installed — the frame asks the same
 * capability route the Workflows module asks. Unknown (loading, an older
 * server, a failed probe) hides it; a link straight to it still shows it.
 */

const workflows = BATCH_WORKFLOWS_GROUPS.find((g) => g.id === 'workflows')!.pages
const ids = (o: Parameters<typeof visibleBatchWorkflowsPages>[1]) => visibleBatchWorkflowsPages(workflows, o).map((p) => p.id)

Deno.test('the Approvals tab is a Temporal capability tab, reachable as ?section=workflow-approvals', () => {
  const page = BATCH_WORKFLOWS_PAGES.find((p) => p.id === 'workflow-approvals')
  assert(page, 'workflow-approvals is a registered tab')
  assertEquals(page.owner, 'workflows')
  assertEquals(page.capability, 'temporal')
  assertEquals(BATCH_WORKFLOWS_PAGES.filter((p) => p.capability).map((p) => p.id), ['temporal-workers', 'workflow-approvals'], 'only Temporal\'s own tabs (Workers, Approvals) depend on the engine probe')
})

Deno.test('Approvals shows where Temporal is installed and hides where it is off or unknown', () => {
  assert(ids({ active: 'workflows', staff: false, capabilities: { temporal: true } }).includes('workflow-approvals'))
  assert(!ids({ active: 'workflows', staff: false, capabilities: { temporal: false } }).includes('workflow-approvals'))
  assert(!ids({ active: 'workflows', staff: false, capabilities: {} }).includes('workflow-approvals'), 'unknown hides')
  assert(ids({ active: 'workflow-approvals', staff: false, capabilities: { temporal: false } }).includes('workflow-approvals'), 'the active tab always shows')
  // Every other workflow tab is untouched by the probe.
  const others = workflows.filter((p) => !p.capability && !p.ops).map((p) => p.id)
  assertEquals(ids({ active: 'workflows', staff: false, capabilities: {} }), others)
})

Deno.test('the Workers tab shows where Temporal is installed, like Approvals', () => {
  assert(ids({ active: 'workflows', staff: false, capabilities: { temporal: true } }).includes('temporal-workers'))
  assert(!ids({ active: 'workflows', staff: false, capabilities: {} }).includes('temporal-workers'), 'unknown hides')
  assert(ids({ active: 'temporal-workers', staff: false, capabilities: { temporal: false } }).includes('temporal-workers'), 'a link straight to it still shows it')
})

Deno.test('ops tabs stay for platform staff', () => {
  assert(!ids({ active: 'workflows', staff: false, capabilities: { temporal: true } }).includes('workflow-engine'))
  assert(ids({ active: 'workflows', staff: true, capabilities: { temporal: true } }).includes('workflow-engine'))
})

Deno.test('the page frame filters its tabs through the registry with the Temporal probe', async () => {
  const frame = await Deno.readTextFile(new URL('../../../apps/console/app/components/batch-workflows-page.tsx', import.meta.url))
  assert(/visibleBatchWorkflowsPages\(group\.pages, \{ active, staff, capabilities: \{ temporal \} \}\)/.test(frame), 'the frame uses the registry filter')
  assert(/fetch\('\/api\/workflows\/temporal\/capabilities'/.test(frame), 'the frame asks the BFF capability route')
  assert(/return body\?\.installed === true/.test(frame), 'only an installed answer shows the tab')
})
