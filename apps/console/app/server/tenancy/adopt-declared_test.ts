/**
 * Tenancy declared on the cluster by something other than the console. A
 * platform admin must see it in the switcher, nobody must be put in it, and
 * nothing deleted in the console may come back because its XR was kept.
 */
import { assert, assertEquals, assertFalse } from 'jsr:@std/assert@1'
import { adoptDeclaredTenancy, type AdoptDeps, declaredTenantId } from './adopt-declared.ts'
import { type DeclaredXr, declaredXr } from '../control-plane.ts'
import { ACME, call, setup } from '../organizations_harness_test_util.ts'
import { KIND, type ProjectDoc, type TeamDoc } from '../workspace/store.ts'

const xr = (name: string, parameters: Record<string, unknown>, over: Partial<DeclaredXr> = {}): DeclaredXr => ({
  name,
  uid: `uid-${name}`,
  createdAt: '2026-06-01T00:00:00Z',
  byConsole: false,
  deleting: false,
  synced: true,
  parameters: { name, ...parameters },
  ...over,
})

async function world() {
  const h = await setup()
  const xrs: Record<'Organisation' | 'Team' | 'Project', DeclaredXr[] | null> = {
    Organisation: [
      xr('adhar', { displayName: 'Adhar' }),
      xr('gamma', { displayName: 'Gamma Systems', description: 'Declared with kubectl.' }),
    ],
    Team: [
      xr('platform', { organisation: 'adhar', displayName: 'Platform Team' }),
      xr('payments-gamma', { name: 'payments', organisation: 'gamma', displayName: 'Payments' }),
    ],
    Project: [xr('shop', { organisation: 'gamma', team: 'payments', environments: [{ name: 'dev' }, { name: 'prod' }] })],
  }
  const logs: string[] = []
  const make = (): AdoptDeps => ({
    kc: h.kc.client(),
    directory: h.directory,
    openStore: (t) => Promise.resolve(h.db.store(t)),
    listXrs: (k) => Promise.resolve(xrs[k]),
    log: (l) => logs.push(l),
    settled: new Set(),
    reported: new Set(),
  })
  const tenant = await declaredTenantId('gamma', 'uid-gamma')
  const slugs = async (userId: string) =>
    (await call(h, { userId, tenant: 'default' }, 'GET', '')).body.organizations.map((o: { slug: string }) => o.slug)
  return { h, xrs, logs, make, tenant, slugs }
}

Deno.test('an organisation declared on the cluster reaches a platform admin\'s switcher, with its team and project', async () => {
  const w = await world()
  assertEquals(await w.slugs(w.h.ids.pat), ['adhar', 'acme', 'beta'], 'the reported bug: gamma is missing')

  const r = await adoptDeclaredTenancy(w.make())
  assertEquals(r, { organisations: ['gamma'], teams: ['gamma/payments'], projects: ['gamma/shop'], failed: 0 })
  assertEquals(await w.slugs(w.h.ids.pat), ['adhar', 'acme', 'beta', 'gamma'])

  const entry = await w.h.directory.bySlug('gamma')
  assertEquals([entry?.tenantId, entry?.name, entry?.description], [w.tenant, 'Gamma Systems', 'Declared with kubectl.'])
  const teams = w.h.db.all<TeamDoc>(w.tenant, KIND.team)
  assertEquals(teams.map((t) => `${t.data.slug}:${t.data.name}`), ['payments:Payments'])
  const [project] = w.h.db.all<ProjectDoc>(w.tenant, KIND.project)
  assertEquals([project.data.xrName, project.data.teams, project.data.environments, project.data.giteaOrg], ['shop', ['payments'], ['dev', 'prod'], 'gamma'])
  assertEquals(w.h.db.all<{ action: string }>(w.tenant, KIND.audit).map((a) => a.data.action).sort(), ['org.adopt', 'project.adopt', 'team.adopt'])

  // It opens, too.
  w.h.state.refreshedGroups = ['platform-admin']
  const open = await call(w.h, { userId: w.h.ids.pat, tenant: 'default' }, 'POST', `${w.tenant}/activate`)
  assertEquals(open.status, 200, JSON.stringify(open.body))
})

Deno.test('adoption makes the groups and puts nobody in them: other people still do not see it', async () => {
  const w = await world()
  const before = w.h.kc.groupsOf(w.h.ids.pat)
  await adoptDeclaredTenancy(w.make())
  for (const g of ['org-gamma', 'org-gamma-admin', 'ws-team-gamma.payments']) assert(w.h.kc.hasGroup(g), g)
  assertEquals(w.h.kc.groupsOf(w.h.ids.pat), before)
  assertEquals(await w.slugs(w.h.ids.bob), ['acme'])
  w.h.kc.join(w.h.ids.dave, 'org-gamma')
  assertEquals(await w.slugs(w.h.ids.dave), ['gamma'], 'a member added in Keycloak does')
})

Deno.test('a second sweep, and a second replica, change nothing', async () => {
  const w = await world()
  const deps = w.make()
  await adoptDeclaredTenancy(deps)
  const snapshot = () => JSON.stringify([w.h.db.all('_directory', 'workspace.org-directory'), w.h.db.all(w.tenant, KIND.team), w.h.db.all(w.tenant, KIND.project)])
  const first = snapshot()
  const none = { organisations: [], teams: [], projects: [], failed: 0 }
  assertEquals(await adoptDeclaredTenancy(deps), none)
  assertEquals(await adoptDeclaredTenancy(w.make()), none)
  assertEquals(snapshot(), first)
})

Deno.test('what was deleted in the console stays deleted while its XR is kept, and returns only when declared anew', async () => {
  const w = await world()
  await adoptDeclaredTenancy(w.make())
  const store = w.h.db.store(w.tenant)
  await store.remove(KIND.team, 'uid-payments-gamma')
  await store.remove(KIND.project, 'uid-shop')
  await adoptDeclaredTenancy(w.make())
  assertEquals([w.h.db.all(w.tenant, KIND.team).length, w.h.db.all(w.tenant, KIND.project).length], [0, 0])

  await w.h.directory.remove((await w.h.directory.bySlug('gamma'))!, 'pat')
  await w.h.kc.client().deleteGroup('org-gamma')
  await adoptDeclaredTenancy(w.make())
  assertEquals(await w.h.directory.bySlug('gamma'), null)
  assertFalse(w.h.kc.hasGroup('org-gamma'), 'its groups are not made again either')

  // Deleted from the cluster and declared again, later than the delete: a new organisation.
  w.xrs.Organisation = [xr('gamma', {}, { uid: 'uid-gamma-2', createdAt: '2099-01-01T00:00:00Z' })]
  await adoptDeclaredTenancy(w.make())
  const again = await w.h.directory.bySlug('gamma')
  assert(again && again.tenantId !== w.tenant, 'and not the deleted one\'s data')
})

Deno.test('teams and projects declared into an organisation the console already has are adopted there', async () => {
  const w = await world()
  w.h.db.put(ACME, KIND.team, 't-pay', { slug: 'payments', name: 'Payments', createdAt: '' })
  w.xrs.Organisation = [xr('acme', {}, { byConsole: true })]
  w.xrs.Team = [xr('acme-payments', { name: 'payments', organisation: 'acme' }), xr('ops', { organisation: 'acme' })]
  w.xrs.Project = []
  const r = await adoptDeclaredTenancy(w.make())
  assertEquals([r.organisations, r.teams], [[], ['acme/ops']], 'the team it already lists is not added twice')
  assertEquals((await w.h.directory.bySlug('acme'))?.tenantId, ACME)
})

Deno.test('not adopted: the console\'s own XRs, ones not accepted or being deleted, and names that cannot be', async () => {
  const w = await world()
  w.h.db.put('_directory', 'workspace.org-directory', 'omega-admin', { slug: 'omega-admin', tenantId: 'omega-admin-d4e5f', name: 'Omega Admin', createdAt: '2026-01-03T00:00:00Z' })
  w.h.directory.invalidate()
  w.xrs.Organisation = [
    xr('mine', {}, { byConsole: true }),
    xr('refused', {}, { synced: false }),
    xr('leaving', {}, { deleting: true }),
    xr('default', {}),
    xr('ops-admin', {}),
    xr('omega', {}), // omega-admin's member group is omega's admin group
  ]
  const writes = w.h.kc.writes().length
  const r = await adoptDeclaredTenancy(w.make())
  assertEquals(r, { organisations: [], teams: [], projects: [], failed: 0 })
  assertEquals(w.h.kc.writes().length, writes, 'and no group was made for them')
  assert(await w.h.directory.bySlug('omega-admin'), 'the organisation in use keeps its place')
})

Deno.test('the platform\'s own team is left to the stack', async () => {
  const w = await world()
  await adoptDeclaredTenancy(w.make())
  assertEquals(w.h.db.all('default', KIND.team), [])
})

Deno.test('Keycloak down: nothing is listed half-made, and the next sweep finishes', async () => {
  const w = await world()
  w.h.kc.down = true
  const r = await adoptDeclaredTenancy(w.make())
  assert(r.failed > 0)
  assertEquals(await w.h.directory.bySlug('gamma'), null)
  w.h.kc.down = false
  assertEquals((await adoptDeclaredTenancy(w.make())).organisations, ['gamma'])
})

Deno.test('no cluster, or no database: nothing happens', async () => {
  const w = await world()
  const writes = w.h.kc.writes().length
  await adoptDeclaredTenancy({ ...w.make(), openStore: () => Promise.resolve(null) })
  w.xrs.Organisation = null
  await adoptDeclaredTenancy(w.make())
  assertEquals(w.h.kc.writes().length, writes)
  assertEquals(await w.h.directory.bySlug('gamma'), null)
})

Deno.test('declaredXr reads a real Organisation, and refuses one without an identity', () => {
  const o = declaredXr({
    metadata: { name: 'gamma', uid: 'u', creationTimestamp: '2026-12-18T09:06:09Z', labels: { 'adhar.io/managed-by': 'adhar-cli' } },
    spec: { parameters: { name: 'gamma' } },
    status: { conditions: [{ type: 'Synced', status: 'True' }, { type: 'Ready', status: 'False' }] },
  })
  assertEquals([o?.byConsole, o?.synced, o?.deleting, o?.parameters.name], [false, true, false, 'gamma'])
  assertEquals(declaredXr({ metadata: { labels: { 'adhar.io/managed-by': 'adhar-console' }, name: 'x', uid: 'u', creationTimestamp: 't' } })?.byConsole, true)
  assertEquals(declaredXr({ metadata: { name: 'gamma' } }), null)
})
