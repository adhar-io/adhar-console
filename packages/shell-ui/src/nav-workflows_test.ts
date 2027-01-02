import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { BATCH_WORKFLOWS_GROUPS, BATCH_WORKFLOWS_PAGES, batchWorkflowsModuleOf, isBatchWorkflowsSection } from './batch-workflows-sections.ts'

/**
 * Platform → Batch & Workflows (designs 0026 §6.1 and 0025 §7). The tree is
 * JSX and this runner imports no React for it, so the row is read from the
 * source: a level-1 group between Kubernetes and Adhar Resources, for everyone
 * who builds software, with one row for Workflows and one for Batch — no row
 * per tab; the tabs are each page's, from the registry the frame also reads.
 */

const nav = await Deno.readTextFile(new URL('./nav-tree.tsx', import.meta.url))
const gvr = await Deno.readTextFile(new URL('../../../modules/platform/src/workflows/data/gvr.ts', import.meta.url))
const home = await Deno.readTextFile(new URL('../../../modules/platform/src/home.tsx', import.meta.url))

const row = nav.slice(nav.indexOf("id: 'platform-workflows'"), nav.indexOf("id: 'platform-resources'"))

Deno.test('the Batch & Workflows group sits between Kubernetes and Adhar Resources, with a Workflows, a Batch and an Automation row', () => {
  const level1 = [...nav.matchAll(/\n {6}\{\n(?: {8}\/\/.*\n)* {8}id: '([a-z-]+)'/g)].map((m) => m[1])
  const at = level1.indexOf('platform-workflows')
  assert(at > 0, 'no platform-workflows row')
  assertEquals([level1[at - 1], level1[at + 1]], ['platform-root', 'platform-resources'])
  assert(/label: 'Batch & Workflows'/.test(row))
  assert(/icon: <IconWorkflow \/>/.test(row))
  assert(/roles: LIFECYCLE_ROLES/.test(row))
  assert(/children: BATCH_WORKFLOWS_GROUPS\.map/.test(row), 'one row per group')
  assert(/alsoActiveFor: \[\.\.\.g\.pages\.slice\(1\)/.test(row), 'a row stays lit on every tab of its page')
  assertEquals(BATCH_WORKFLOWS_GROUPS.map((g) => g.label), ['Workflows', 'Batch', 'Automation'])
  for (const g of BATCH_WORKFLOWS_GROUPS) assert(g.pages.every((p) => p.owner === g.id), g.id)
})

Deno.test('every workflow section the Workflows area serves is a tab, and the frame routes them all', () => {
  const sections: string[] = JSON.parse(/export const SECTIONS = (\[[^\]]+\])/.exec(gvr)![1].replace(/'/g, '"'))
  // The Workflows module's own tabs; Workers sits in the row but is the Develop module's view.
  const workflowTabs = BATCH_WORKFLOWS_PAGES.filter((p) => batchWorkflowsModuleOf(p) === 'workflows').map((p) => p.id)
  assertEquals([...workflowTabs].sort(), [...sections].sort())
  for (const s of [...sections, 'workflow-schedules', 'batch-runs']) assert(isBatchWorkflowsSection(s), s)
  assert(!isBatchWorkflowsSection('pods'))
  assert(BATCH_WORKFLOWS_PAGES.find((p) => p.id === 'workflow-engine')?.ops, 'Engine is for platform staff')
  assert(/section === 'workflows' \|\| Boolean\(section\?\.startsWith\('workflow-'\)\)/.test(home))
  assert(!/WorkflowsView/.test(home), 'the dead Temporal XR page is gone')
})

Deno.test('Durable workers are the Workers tab of Workflows — one engine surface, no row of their own — and old links follow them', async () => {
  const page = BATCH_WORKFLOWS_PAGES.find((p) => p.id === 'temporal-workers')
  assert(page && page.owner === 'workflows', 'temporal-workers is a tab of the Workflows row')
  assertEquals(batchWorkflowsModuleOf(page), 'durable', 'its body is the Develop module\'s worker view')
  assertEquals(page.label, 'Workers')
  assertEquals(page.capability, 'temporal', 'shown only where Temporal is installed')
  const tabs = BATCH_WORKFLOWS_GROUPS.find((g) => g.id === 'workflows')!.pages.map((p) => p.id)
  assertEquals(tabs.indexOf('temporal-workers'), tabs.indexOf('workflow-runs') + 1, 'beside Runs')
  assert(!BATCH_WORKFLOWS_GROUPS.some((g) => /durable/i.test(g.label)), 'no Durable workers row')
  assert(isBatchWorkflowsSection('temporal-workers'))
  assert(!/develop\.workers/.test(nav), 'no Durable workers row left under Develop')
  assert(!/'durable'/.test(row), 'no durable row gate left in the tree')
  const frame = await Deno.readTextFile(new URL('../../../apps/console/app/components/batch-workflows-page.tsx', import.meta.url))
  assert(/batchWorkflowsModuleOf\(page\)/.test(frame), 'the frame picks the body by module, not by row')
  assert(/module === 'durable'[\s\S]*loadDurableWorkers/.test(frame), 'the frame renders the workers tab')
  assert(/import\('develop\/DurableWorkers'\)/.test(frame))
  const vite = await Deno.readTextFile(new URL('../../../modules/develop/vite.config.ts', import.meta.url))
  assert(/'\.\/DurableWorkers': '\.\/src\/durable-workers-entry\.tsx'/.test(vite), 'develop exposes the entry')
  const redirects = await Deno.readTextFile(new URL('../../../apps/console/app/data/legacy-redirects.ts', import.meta.url))
  assert(/section === 'workers'\) return \{ to: '\/platform', search: \{ \.\.\.search, section: 'temporal-workers' \} \}/.test(redirects), 'old /develop?section=workers links redirect')
})

Deno.test('Automation lives in Platform → Batch & Workflows, not in Define, and old links follow it', async () => {
  const page = BATCH_WORKFLOWS_PAGES.find((p) => p.id === 'automation')
  assert(page && page.owner === 'automation', 'automation is a Batch & Workflows page')
  assert(isBatchWorkflowsSection('automation'))
  assertEquals(BATCH_WORKFLOWS_GROUPS.map((g) => g.id), ['workflows', 'batch', 'automation'])
  assert(!/define\.automation/.test(nav), 'no Automation row left under Define')
  const frame = await Deno.readTextFile(new URL('../../../apps/console/app/components/batch-workflows-page.tsx', import.meta.url))
  assert(/module === 'automation'[\s\S]*loadAutomation/.test(frame), 'the frame renders the automation page')
  assert(/import\('define\/Automation'\)/.test(frame))
  const vite = await Deno.readTextFile(new URL('../../../modules/define/vite.config.ts', import.meta.url))
  assert(/'\.\/Automation': '\.\/src\/automation-entry\.tsx'/.test(vite), 'define exposes the entry')
  const defineHome = await Deno.readTextFile(new URL('../../../modules/define/src/home.tsx', import.meta.url))
  assert(!/'automation'/.test(defineHome), 'Define no longer serves the section')
  const redirects = await Deno.readTextFile(new URL('../../../apps/console/app/data/legacy-redirects.ts', import.meta.url))
  assert(/phase === 'define' && section === 'automation'\) return \{ to: '\/platform'/.test(redirects), 'old /define?section=automation links redirect')
})
