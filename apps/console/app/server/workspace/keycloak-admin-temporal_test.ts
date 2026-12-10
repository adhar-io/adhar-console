import { assert, assertEquals } from 'jsr:@std/assert@1'
import { KeycloakAdmin, temporalContainerRoleOf } from './keycloak-admin.ts'

/**
 * Design 0029 §4.4 / T2-C6: the console maps the `temporal` client's container
 * role onto a tenancy group when it creates the group (and backfills existing
 * ones), and does nothing else in Temporal's roles — never a namespace role,
 * never a write role, never one it would have to create.
 */

const cfg = { base: 'http://kc.test', realm: 'adhar', clientId: 'adhar-console', clientSecret: 's' }

interface Realm {
  temporal: boolean
  roles: Set<string>
  groups: Map<string, string>
  mappings: Array<{ group: string; roles: Array<{ id: string; name: string }> }>
  failMapping?: boolean
  calls: string[]
}

function client(r: Realm) {
  let n = 0
  return new KeycloakAdmin(cfg, {
    fetch: async (input, init) => {
      await Promise.resolve()
      const url = new URL(String(input))
      const method = init?.method ?? 'GET'
      if (url.pathname.endsWith('/openid-connect/token')) return Response.json({ access_token: 't', expires_in: 300 })
      const p = url.pathname.replace('/admin/realms/adhar', '')
      r.calls.push(`${method} ${p}`)
      if (method === 'GET' && p === '/clients') return Response.json(r.temporal && url.searchParams.get('clientId') === 'temporal' ? [{ id: 'tcid', clientId: 'temporal' }] : [])
      let m = /^\/clients\/tcid\/roles\/(.+)$/.exec(p)
      if (method === 'GET' && m) {
        const name = decodeURIComponent(m[1])
        return r.roles.has(name) ? Response.json({ id: `rid-${name}`, name }) : Response.json({ error: 'Could not find role' }, { status: 404 })
      }
      if (method === 'GET' && p === '/groups') {
        const search = url.searchParams.get('search') ?? ''
        const exact = url.searchParams.get('exact') === 'true'
        return Response.json([...r.groups].filter(([name]) => exact ? name === search : name.includes(search)).map(([name, id]) => ({ id, name, path: `/${name}` })))
      }
      if (method === 'POST' && p === '/groups') {
        const { name } = JSON.parse(String(init?.body)) as { name: string }
        const id = `g${++n}`
        r.groups.set(name, id)
        return new Response(null, { status: 201, headers: { location: `http://kc.test/admin/realms/adhar/groups/${id}` } })
      }
      m = /^\/groups\/([^/]+)\/role-mappings\/clients\/tcid$/.exec(p)
      if (method === 'POST' && m) {
        if (r.failMapping) return Response.json({ error: 'nope' }, { status: 500 })
        const group = [...r.groups].find(([, id]) => id === m![1])?.[0] ?? '?'
        r.mappings.push({ group, roles: JSON.parse(String(init?.body)) })
        return new Response(null, { status: 204 })
      }
      return Response.json({ error: 'unexpected' }, { status: 418 })
    },
  })
}

const realm = (over: Partial<Realm> = {}): Realm => ({ temporal: true, roles: new Set(), groups: new Map(), mappings: [], calls: [], ...over })

Deno.test('tenancy groups name their container roles; nothing else has one', () => {
  assertEquals(temporalContainerRoleOf('ws-team-acme.shop'), 'team.acme.shop')
  assertEquals(temporalContainerRoleOf('org-acme-admin'), 'orgadmin.acme')
  assertEquals(temporalContainerRoleOf('org-big-co-admin'), 'orgadmin.big-co')
  for (const g of ['org-acme', 'platform-admin', 'ws-team-acme', 'ws-team-acme.shop.x', 'ws-team-Acme.shop', 'temporal-system', 'org--admin']) {
    assertEquals(temporalContainerRoleOf(g), null, g)
  }
})

Deno.test('creating a team or org-admin group maps its container role, and only that', async () => {
  const r = realm({ roles: new Set(['team.acme.shop', 'orgadmin.acme', 'shop-dev:read', 'shop-dev.adhar:write']) })
  const kc = client(r)
  await kc.ensureGroup('ws-team-acme.shop')
  await kc.ensureOrgGroups('acme')
  assertEquals(r.mappings.map((m) => [m.group, m.roles.map((x) => x.name)]), [
    ['ws-team-acme.shop', ['team.acme.shop']],
    ['org-acme-admin', ['orgadmin.acme']],
  ])
  // No colon: never a namespace role, never a write role, never temporal-system.
  for (const m of r.mappings) for (const role of m.roles) assert(!role.name.includes(':'), role.name)
  assert(!r.calls.some((c) => c.startsWith('POST /clients')), 'the console never creates a Temporal role')
})

Deno.test('without Temporal, or before the reconciler made the role, nothing is mapped and the group is still created', async () => {
  const off = realm({ temporal: false })
  await client(off).ensureGroup('ws-team-acme.shop')
  assertEquals(off.mappings, [])
  assert(off.groups.has('ws-team-acme.shop'))

  const early = realm()
  const kc = client(early)
  await kc.ensureGroup('ws-team-acme.shop')
  assertEquals(early.mappings, [])
  assertEquals(await kc.mapTemporalReadRole('ws-team-acme.shop'), 'role-missing')
  assert(!early.calls.some((c) => c.startsWith('POST /clients')), 'a missing role is the reconciler’s to create, not the console’s')
})

Deno.test('a failed mapping never fails the group creation (read access stays fail-closed)', async () => {
  const r = realm({ roles: new Set(['team.acme.shop']), failMapping: true })
  const g = await client(r).ensureGroup('ws-team-acme.shop')
  assertEquals(g.name, 'ws-team-acme.shop')
  assertEquals(r.mappings, [])
})

Deno.test('the backfill maps every existing tenancy group whose role exists', async () => {
  const r = realm({
    roles: new Set(['team.acme.shop', 'orgadmin.acme']),
    groups: new Map([['ws-team-acme.shop', 'a'], ['ws-team-acme.ops', 'b'], ['org-acme-admin', 'c'], ['org-acme', 'd'], ['platform-admin', 'e']]),
  })
  const out = await client(r).backfillTemporalReadRoles()
  assertEquals(out, { 'org-acme-admin': 'mapped', 'ws-team-acme.ops': 'role-missing', 'ws-team-acme.shop': 'mapped' })
  assertEquals(r.mappings.map((m) => m.group).sort(), ['org-acme-admin', 'ws-team-acme.shop'])
})
