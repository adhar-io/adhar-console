import { assertEquals } from 'jsr:@std/assert@1'
import { tabGlyphsFor, tabIconFor, tabIconsFor } from './tab-icons.tsx'

/** Tab rows that exist in the console; each must come out complete and distinct. */
const ROWS: Record<string, string[]> = {
  cluster: ['Clusters', 'Nodes', 'Namespaces', 'Quota & Limits'],
  workloads: ['Deployments', 'StatefulSets', 'DaemonSets', 'ReplicaSets', 'Jobs', 'CronJobs', 'Pods', 'Autoscaling', 'Helm Releases'],
  access: ['ServiceAccounts', 'Roles', 'RoleBindings', 'ClusterRoles', 'ClusterRoleBindings', 'Policies', 'Violations', 'Exceptions'],
  networking: ['Services', 'Ingresses', 'Routes', 'Gateways', 'Gateway Classes', 'Endpoints', 'Network Policies'],
  storage: ['PersistentVolumes', 'PersistentVolumeClaims', 'StorageClasses'],
  config: ['ConfigMaps', 'Secrets', 'External secrets'],
  builds: ['PipelineRuns', 'Pipelines', 'Tasks', 'Triggers'],
  scans: ['Overview', 'Findings', 'Images', 'Licenses', 'Review', 'Waivers', 'Policy'],
  workflows: ['Overview', 'Catalog', 'Designer', 'Runs', 'Schedules', 'Triggers', 'History', 'Engine'],
  performance: ['Overview', 'Tests', 'Runs', 'Results', 'Schedules', 'Readiness'],
  organization: ['General', 'Branding & locale', 'Members', 'Invitations', 'Teams', 'Roles & permissions'],
  podDrawer: ['Overview', 'Logs', 'Events', 'YAML', 'Shell', 'Metrics'],
  shell: ['Launch', 'Snippets', 'Recent'],
  unknown: ['Alice', 'Bob', 'Tonight', 'Solid', 'Combo'],
}

for (const [name, labels] of Object.entries(ROWS)) {
  Deno.test(`${name}: every tab has an icon and none repeats`, () => {
    const glyphs = tabGlyphsFor(labels)
    assertEquals(glyphs.includes(null), false, `missing: ${JSON.stringify(glyphs)}`)
    assertEquals(new Set(glyphs).size, labels.length, `duplicate: ${JSON.stringify(glyphs)}`)
  })
}

Deno.test('the obvious labels get the obvious glyph', () => {
  const g = (l: string) => tabGlyphsFor([l])[0]
  assertEquals([g('Logs'), g('YAML'), g('Members'), g('Clusters'), g('Nodes'), g('Secrets'), g('Shell')], ['lines', 'code', 'users', 'cluster', 'server', 'key', 'terminal'])
})

Deno.test('the same label picks the same icon every time', () => {
  assertEquals(tabGlyphsFor(['Tonight', 'Alice']), tabGlyphsFor(['Tonight', 'Alice']))
})

Deno.test('a row of ranges stays plain', () => {
  assertEquals(tabGlyphsFor(['7 days', '30 days', '90 days']), [null, null, null])
  assertEquals(tabGlyphsFor(['Last 24 hours', 'Last 7 days']), [null, null])
  assertEquals(tabGlyphsFor(['1h', '6h', '24h']), [null, null, null])
  assertEquals(tabIconFor(42), null)
})

Deno.test("a tab's own icon is kept, and the others still get theirs", () => {
  const got = tabIconsFor([{ id: 'a', label: 'Logs', icon: 'x' }, { id: 'b', label: 'Events' }])
  assertEquals(got.get('a'), 'x')
  assertEquals(got.has('b'), true)
})
