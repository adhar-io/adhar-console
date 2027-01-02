import { assertEquals, assertStringIncludes } from 'jsr:@std/assert@1'
import {
  composedRefs, compositionOf,
  attentionItems, changeLog, cloneManifest, cloneName, filterXrs, groupXrs, ownership, ownershipPatch,
  pausePatch, protectPatch, toCsv, toYamlBundle, validLabelValue, type XrLike, xrOrganisation, xrProject, xrState, xrTeam, xrVisible,
} from './xr-ops.ts'

const NOW = Date.parse('2026-10-11T12:00:00Z')
const cond = (type: string, status: string, at = '2026-10-11T11:00:00Z', reason?: string, message?: string) => ({ type, status, lastTransitionTime: at, reason, message })

const xr = (name: string, over: Partial<XrLike['metadata']> = {}, status?: XrLike['status'], spec: Record<string, unknown> = {}): XrLike => ({
  apiVersion: 'platform.adhar.io/v1alpha1',
  kind: 'Database',
  metadata: { name, namespace: 'shop', creationTimestamp: '2026-10-11T10:00:00Z', ...over },
  spec,
  status,
})

const ready = xr('orders', { labels: { 'adhar.io/team': 'payments' } }, { conditions: [cond('Ready', 'True'), cond('Synced', 'True')] }, { compositionRef: { name: 'pg-small' } })
const stuck = xr('carts', { labels: { team: 'web' } }, { conditions: [cond('Ready', 'False', '2026-10-11T11:00:00Z', 'Creating', 'waiting for instance')] })
const failing = xr('users', {}, { conditions: [cond('Synced', 'False', '2026-10-11T11:50:00Z', 'ReconcileError', 'cannot compose: quota')] })
const fresh = xr('logs', { creationTimestamp: '2026-10-11T11:58:00Z' }, { conditions: [] })
const paused = xr('legacy', { annotations: { 'crossplane.io/paused': 'true' } })
const deleting = xr('old', { deletionTimestamp: '2026-10-11T11:59:00Z' })

Deno.test('xrState names the most urgent state', () => {
  assertEquals([ready, stuck, failing, fresh, paused, deleting].map((r) => xrState(r, NOW)), ['ready', 'stuck', 'failing', 'progressing', 'paused', 'deleting'])
})

Deno.test('attention lists failing and stuck resources with the controller\'s reason, oldest first', () => {
  const items = attentionItems([ready, failing, stuck, fresh], NOW)
  assertEquals(items.map((i) => `${i.xr.metadata.name}:${i.state}`), ['carts:stuck', 'users:failing'])
  assertEquals(items[1].reason, 'ReconcileError: cannot compose: quota')
})

Deno.test('ownership reads common label keys', () => {
  assertEquals(ownership(ready).team, 'payments')
  assertEquals(ownership(stuck).team, 'web')
  assertEquals(ownership(failing).team, undefined)
})

Deno.test('filters combine and search covers team and composition', () => {
  const rows = [ready, stuck, failing]
  assertEquals(filterXrs(rows, { search: 'pg-small' }, NOW).map((r) => r.metadata.name), ['orders'])
  assertEquals(filterXrs(rows, { search: 'payments' }, NOW).map((r) => r.metadata.name), ['orders'])
  assertEquals(filterXrs(rows, { team: 'web' }, NOW).map((r) => r.metadata.name), ['carts'])
  assertEquals(filterXrs(rows, { states: new Set(['stuck', 'failing'] as const) }, NOW).map((r) => r.metadata.name), ['carts', 'users'])
})

Deno.test('grouping by team puts untagged resources under "no team"', () => {
  const g = groupXrs([ready, stuck, failing], 'team', NOW)
  assertEquals(g.map((x) => `${x.key}:${x.rows.length}`), ['no team:1', 'payments:1', 'web:1'])
})

Deno.test('patches set and remove annotations and labels', () => {
  assertEquals(pausePatch(true), { metadata: { annotations: { 'crossplane.io/paused': 'true' } } })
  assertEquals(pausePatch(false), { metadata: { annotations: { 'crossplane.io/paused': null } } })
  assertEquals(protectPatch(true).metadata.annotations['adhar.io/deletion-protection'], 'true')
  assertEquals(ownershipPatch({ team: 'payments', owner: '' }), { metadata: { labels: { 'adhar.io/team': 'payments', 'adhar.io/owner': null } } })
})

Deno.test('label values are validated the Kubernetes way', () => {
  assertEquals(validLabelValue('payments-team'), true)
  assertEquals(validLabelValue(''), true)
  assertEquals(validLabelValue('Payments Team'), false)
  assertEquals(validLabelValue('-x'), false)
})

Deno.test('clone drops server state, bindings, pause and protection, and gets its own secret', () => {
  const src = xr('orders', {
    uid: 'u1', resourceVersion: '9', annotations: { 'adhar.io/deletion-protection': 'true', note: 'keep' }, labels: { 'adhar.io/team': 'payments' },
  }, { conditions: [cond('Ready', 'True')] }, { size: 'small', resourceRef: { name: 'x' }, writeConnectionSecretToRef: { name: 'orders-conn', namespace: 'shop' } })
  const c = cloneManifest(src, 'orders-copy')
  assertEquals(c.metadata.name, 'orders-copy')
  assertEquals(c.metadata.uid, undefined)
  assertEquals(c.metadata.annotations, { note: 'keep' })
  assertEquals(c.metadata.labels, { 'adhar.io/team': 'payments' })
  assertEquals(c.spec, { size: 'small', writeConnectionSecretToRef: { name: 'orders-copy-conn', namespace: 'shop' } })
  assertEquals((c as { status?: unknown }).status, undefined)
  assertEquals(cloneName('orders', new Set(['orders-copy'])), 'orders-copy-2')
})

Deno.test('exports: YAML bundle has no status, CSV quotes awkward cells', () => {
  const yaml = toYamlBundle([ready, stuck])
  assertStringIncludes(yaml, 'name: orders')
  assertStringIncludes(yaml, '---\n')
  assertEquals(yaml.includes('status:'), false)
  const csv = toCsv([xr('a,b', { labels: { owner: 'x"y' } })], NOW)
  assertStringIncludes(csv, '"a,b"')
  assertStringIncludes(csv, '"x""y"')
})

Deno.test('change log lists writers newest first and classifies them', () => {
  const log = changeLog(xr('o', { managedFields: [
    { manager: 'argocd-controller', operation: 'Apply', time: '2026-10-10T00:00:00Z' },
    { manager: 'adhar-console', operation: 'Apply', time: '2026-10-11T00:00:00Z' },
    { manager: 'crossplane', operation: 'Update', time: '2026-10-11T01:00:00Z', subresource: 'status' },
  ] }))
  assertEquals(log.map((l) => `${l.manager}:${l.kindOfWriter}`), ['crossplane:controller', 'adhar-console:console', 'argocd-controller:gitops'])
})

Deno.test('composedRefs reads the Crossplane v2 location first', () => {
  const xr = {
    metadata: { name: 'console-db', namespace: 'adhar-system' },
    spec: {
      crossplane: {
        resourceRefs: [
          { apiVersion: 'postgresql.cnpg.io/v1', kind: 'Cluster', name: 'console-db' },
          { apiVersion: 'postgresql.cnpg.io/v1', kind: 'ScheduledBackup', name: 'console-db-daily' },
        ],
      },
    },
    status: { conditions: [] },
  }
  assertEquals(composedRefs(xr).map((r) => r.kind), ['Cluster', 'ScheduledBackup'])
})

Deno.test('composedRefs still honours the v1 status location and is empty when nothing was composed', () => {
  const v1 = {
    metadata: { name: 'old' },
    status: { resourceRefs: [{ apiVersion: 'v1', kind: 'ConfigMap', name: 'cm' }] },
  }
  assertEquals(composedRefs(v1).map((r) => r.name), ['cm'])
  assertEquals(composedRefs({ metadata: { name: 'bare' } }), [])
})

Deno.test('compositionOf reads the Crossplane v2 location first, then v1', () => {
  // A live Model on the v2 control plane: the ref is under spec.crossplane.
  const v2 = xr('qwen4', {}, undefined, { crossplane: { compositionRef: { name: 'model-serving' } } })
  assertEquals(compositionOf(v2), 'model-serving')
  const v2sel = xr('s', {}, undefined, { crossplane: { compositionSelector: { matchLabels: { provider: 'local' } } } })
  assertEquals(compositionOf(v2sel), 'provider=local')
  assertEquals(compositionOf(xr('v1', {}, undefined, { compositionRef: { name: 'pg-small' } })), 'pg-small')
  assertEquals(compositionOf(xr('none')), '')
})

Deno.test('xrVisible: a selected team sees its projects\' resources, nobody else\'s and not the platform\'s', () => {
  const xr = (name: string, namespace: string, labels: Record<string, string> = {}, project?: string) => ({ metadata: { name, namespace, labels }, spec: project ? { parameters: { project } } : {} })
  const team = { filtering: true, projectNames: new Set(['pariksha']), namespaces: new Set(['pariksha', 'pariksha-dev']), orgProjectNames: new Set(['adhar', 'pariksha']) }
  const rows = [
    xr('p-bucket', 'adhar-system', { 'adhar.io/project': 'pariksha' }),
    xr('p-db', 'pariksha-dev'),
    xr('p-cache', 'adhar-system', {}, 'pariksha'),
    xr('a-bucket', 'adhar-system', { 'adhar.io/project': 'adhar' }),
    xr('platform-db', 'adhar-system'),
    xr('acme-db', 'adhar-system', { 'adhar.io/project': 'acme-web' }),
  ]
  assertEquals(rows.filter((r) => xrVisible(r, team)).map((r) => r.metadata.name), ['p-bucket', 'p-db', 'p-cache'])
  // No team: the organisation's and the platform's, never another organisation's.
  assertEquals(rows.filter((r) => xrVisible(r, { ...team, filtering: false })).map((r) => r.metadata.name), ['p-bucket', 'p-db', 'p-cache', 'a-bucket', 'platform-db'])
  // Not known yet: nothing is hidden for belonging elsewhere.
  assertEquals(rows.filter((r) => xrVisible(r, { ...team, filtering: false, orgProjectNames: null })).length, 6)
  assertEquals(xrProject(rows[0]), 'pariksha')
  assertEquals(xrProject(rows[4]), undefined)
})

// The tenancy objects and platform resources as the live control plane holds
// them (2027-01-02): Organisation, Team and Project XRs belong to no project,
// so a selected team saw none of them, and with no team every organisation's showed.
const live = (kind: string, name: string, labels: Record<string, string>, parameters: Record<string, unknown> = {}) =>
  ({ kind, metadata: { name, namespace: 'adhar-system', labels }, spec: { parameters } })
const LIVE = [
  live('Organisation', 'adhar', { 'adhar.io/organisation': 'adhar' }, { name: 'adhar' }),
  live('Organisation', 'acme', {}, { name: 'acme' }),
  live('Team', 'platform', { 'adhar.io/organisation': 'adhar', 'adhar.io/team': 'platform' }, { name: 'platform', organisation: 'adhar' }),
  live('Team', 'adhar-pariksha', { 'adhar.io/organisation': 'adhar', 'adhar.io/team': 'pariksha' }, { name: 'pariksha', organisation: 'adhar' }),
  live('Team', 'acme-platform', { 'adhar.io/organisation': 'acme', 'adhar.io/team': 'platform' }, { name: 'platform', organisation: 'acme' }),
  live('Project', 'adhar', { 'adhar.io/organisation': 'adhar', 'adhar.io/team': 'platform' }, { name: 'adhar', organisation: 'adhar', team: 'platform' }),
  live('Project', 'pariksha', { 'adhar.io/organisation': 'adhar', 'adhar.io/project': 'pariksha', 'adhar.io/team': 'pariksha' }, { name: 'pariksha', organisation: 'adhar', team: 'pariksha' }),
  live('Environment', 'adhar-dev', { 'adhar.io/organisation': 'adhar', 'adhar.io/project': 'adhar', 'adhar.io/team': 'platform' }, { project: 'adhar' }),
  live('Database', 'console-db', {}, { organisation: 'adhar' }),
  live('PlatformConfig', 'platform', {}),
]
const names = (lens: Parameters<typeof xrVisible>[1]) => LIVE.filter((r) => xrVisible(r, lens)).map((r) => `${r.kind}/${r.metadata.name}`)
const adharOrg = { orgProjectNames: new Set(['adhar', 'pariksha']), org: 'adhar', projectNames: new Set<string>(), namespaces: new Set<string>() }

Deno.test('xrVisible: the Platform Team sees its organisation, its team, its projects and the platform\'s own', () => {
  const lens = { ...adharOrg, filtering: true, team: 'platform', platformTeam: true, projectNames: new Set(['adhar']), namespaces: new Set(['adhar', 'adhar-dev']) }
  assertEquals(names(lens), ['Organisation/adhar', 'Team/platform', 'Project/adhar', 'Environment/adhar-dev', 'Database/console-db', 'PlatformConfig/platform'])
})

Deno.test('xrVisible: another team of the organisation sees the organisation and its own team and project only', () => {
  const lens = { ...adharOrg, filtering: true, team: 'pariksha', platformTeam: false, projectNames: new Set(['pariksha']), namespaces: new Set(['pariksha']) }
  assertEquals(names(lens), ['Organisation/adhar', 'Team/adhar-pariksha', 'Project/pariksha'])
})

Deno.test('xrVisible: no team shows the whole organisation, never another organisation\'s', () => {
  assertEquals(names({ ...adharOrg, filtering: false }), ['Organisation/adhar', 'Team/platform', 'Team/adhar-pariksha', 'Project/adhar', 'Project/pariksha', 'Environment/adhar-dev', 'Database/console-db', 'PlatformConfig/platform'])
  // A tenant organisation: its own, and not the platform's resources or config.
  assertEquals(names({ filtering: false, orgProjectNames: new Set<string>(), org: 'acme', projectNames: new Set<string>(), namespaces: new Set<string>() }), ['Organisation/acme', 'Team/acme-platform'])
  // acme's Platform Team is not the platform's: no platform resources, no adhar team.
  assertEquals(names({ filtering: true, orgProjectNames: new Set<string>(), org: 'acme', team: 'platform', platformTeam: false, projectNames: new Set<string>(), namespaces: new Set<string>() }), ['Organisation/acme', 'Team/acme-platform'])
})

Deno.test('xrOrganisation / xrTeam / xrProject read labels, then parameters, then the object itself', () => {
  assertEquals([xrOrganisation(LIVE[1]), xrTeam(LIVE[3]), xrProject(LIVE[5]), xrOrganisation(LIVE[8]), xrOrganisation(LIVE[9])], ['acme', 'pariksha', 'adhar', 'adhar', undefined])
  // A Team applied without labels (by hand, or before the composition stamped them) is still its own.
  assertEquals(xrTeam(live('Team', 'adhar-web', {}, { name: 'web', organisation: 'adhar' })), 'web')
})

Deno.test('the resource list tells xrVisible what kind it lists', async () => {
  const src = await Deno.readTextFile(new URL('../views/xr-list.tsx', import.meta.url))
  if (!/xrVisible\(\{ \.\.\.r, kind: r\.kind \?\? listKind \}, lens\)/.test(src)) throw new Error('xr-list no longer passes the list kind to xrVisible')
  const scope = await Deno.readTextFile(new URL('../../../../packages/shell-ui/src/team-scope.tsx', import.meta.url))
  if (!/^\s+org,$/m.test(scope)) throw new Error('useTeamProjects no longer hands out the organisation')
})
