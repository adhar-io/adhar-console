import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { BATCH_WORKFLOWS_PAGES, batchSectionOfView, batchViewOf } from './batch-workflows-sections.ts'

/**
 * Batch lives in Platform → Batch & Workflows, not in Develop. The tree is JSX
 * and this runner imports no React for it, so the rows are read from the
 * source: Develop has no Batch row any more, and every batch tab is a section
 * the Develop module's Batch entry serves.
 */
const nav = await Deno.readTextFile(new URL('./nav-tree.tsx', import.meta.url))

Deno.test('Develop has no Batch row, and its home no batch section', async () => {
  assert(!/id: 'develop\.batch'/.test(nav))
  const home = await Deno.readTextFile(new URL('../../../modules/develop/src/home.tsx', import.meta.url))
  assert(!/'batch'/.test(home))
})

Deno.test('every batch tab maps to a Batch view and back', () => {
  const batch = BATCH_WORKFLOWS_PAGES.filter((p) => p.owner === 'batch').map((p) => p.id)
  assertEquals(batch, ['batch', 'batch-runs', 'batch-tonight', 'batch-history', 'batch-queues'])
  for (const id of batch) assertEquals(batchSectionOfView(batchViewOf(id)), id)
})

Deno.test('Develop federates the Batch entry the frame loads', async () => {
  const vite = await Deno.readTextFile(new URL('../../../modules/develop/vite.config.ts', import.meta.url))
  assert(/'\.\/Batch': '\.\/src\/batch-entry\.tsx'/.test(vite))
})
