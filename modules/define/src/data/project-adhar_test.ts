import { assertEquals } from 'jsr:@std/assert@1'
import { appRows, appsSummary, healthTone, repoRows } from './project-adhar.ts'

const app = (name: string, project: string, sync: string, health: string, namespace = 'shop') => ({ metadata: { name }, spec: { project, destination: { namespace } }, status: { sync: { status: sync }, health: { status: health } } })

Deno.test('applications: only the linked Argo project, trouble first', () => {
  const rows = appRows([app('web', 'shop', 'Synced', 'Healthy'), app('cart', 'shop', 'Synced', 'Degraded'), app('api', 'shop', 'OutOfSync', 'Healthy'), app('other', 'bank', 'Synced', 'Healthy'), app('job', 'shop', 'Synced', 'Progressing')], 'shop')
  assertEquals(rows.map((r) => [r.name, r.attention]), [['api', true], ['cart', true], ['job', false], ['web', false]])
  assertEquals(appsSummary(rows), '4 applications · 2 need attention')
  assertEquals(appsSummary(rows.filter((r) => !r.attention)), '2 applications · all healthy and in sync')
  assertEquals(appsSummary([]), '0 applications')
  assertEquals(appsSummary(rows.slice(0, 1)), '1 application · 1 needs attention')
})

Deno.test('health maps to a badge tone', () => {
  assertEquals(['Healthy', 'Degraded', 'Missing', 'Progressing', 'Suspended', 'Unknown'].map(healthTone), ['healthy', 'failed', 'failed', 'info', 'paused', 'unknown'])
})

Deno.test('repositories: newest first, archived left out, the rest counted', () => {
  const r = repoRows([{ name: 'a', updated_at: '2026-12-01', open_pr_counter: 2 }, { name: 'b', updated_at: '2026-12-10', language: 'Go' }, { name: 'old', updated_at: '2026-12-15', archived: true }, { name: 'c', updated_at: '2026-11-01' }], 2)
  assertEquals(r, { rows: [{ name: 'b', openPrs: 0, language: 'Go', updated: '2026-12-10' }, { name: 'a', openPrs: 2, language: undefined, updated: '2026-12-01' }], more: 1 })
})
