import { assertEquals } from 'jsr:@std/assert@1'
import { appRows, appsSummary, healthTone, linkedAdharProject, repoRows } from './project-adhar.ts'

Deno.test('a Plane project the platform created is linked to its own project without anybody linking it', () => {
  const web = { slug: 'web', name: 'Web', teams: ['payments'], argoProject: 'acme-web', giteaOrg: 'acme', xrName: 'acme-web' }
  const known = { items: [web, { slug: 'old', name: 'Old', argoProject: 'acme-old' }], owners: [{ project: 'acme-web', teams: ['payments'] }, { project: 'acme-cli', teams: ['ops'] }] }
  const plane = (external_id: string | null, external_source: string | null = 'adhar') => ({ name: 'Our plan', external_id, external_source })
  const link = (chosen: string | null | undefined, p: ReturnType<typeof plane> | undefined, k: typeof known | undefined = known) => linkedAdharProject(chosen, p, k, 'acme')

  assertEquals(link(undefined, plane('acme-web')), { slug: 'web', project: web })
  // A record from before the console declared Project objects names only its Argo CD project.
  assertEquals(link(undefined, plane('acme-old'))?.slug, 'old')
  // Made by the CLI or from Git: the console has no record, the control plane does.
  assertEquals(link(undefined, plane('acme-cli')), { slug: 'acme-cli', project: { slug: 'acme-cli', name: 'Our plan', teams: ['ops'], argoProject: 'acme-cli', giteaOrg: 'acme' } })
  // A person's choice wins, and so does their choice of none.
  assertEquals(link('old', plane('acme-web'))?.slug, 'old')
  assertEquals(link('acme-cli', plane('acme-web'))?.project, { slug: 'acme-cli', name: 'acme-cli', teams: ['ops'], argoProject: 'acme-cli', giteaOrg: 'acme' })
  assertEquals(link(null, plane('acme-web')), null)
  // Imported from elsewhere, or made in Plane: nothing to say.
  assertEquals([link(undefined, plane('7', 'jira')), link(undefined, plane(null, null)), link(undefined, undefined)], [null, null, null])
  // Gone, or the list is not here yet.
  assertEquals([link(undefined, plane('acme-gone')), linkedAdharProject('web', undefined, undefined, 'acme')], [{ slug: 'acme-gone', project: undefined }, { slug: 'web', project: undefined }])
})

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
