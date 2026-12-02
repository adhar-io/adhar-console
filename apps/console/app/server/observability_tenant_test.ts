/**
 * Server-side Loki / Mimir / Tempo readers run as the right tenant: a member
 * as their organisation's, platform staff as the federated list the proxy
 * builds (tool-scope.ts observabilityTenant, reused, not re-implemented), an
 * organisation's own record as that organisation, and nobody without one.
 */
import { assert, assertEquals, assertRejects } from 'jsr:@std/assert@1'
import { legacyTenant, organisationCaller, tenantFor, withTenant } from './observability-tenant.ts'
import { clusterBackends, type ToolGet } from './support/backends.ts'
import { metricsTenantOf } from './resilience-reports.ts'

const orgs = () => Promise.resolve(['beta', 'acme', 'acme'])

Deno.test('a member reads their organisation\'s tenant; staff read the federated list; nobody else reads anything', async () => {
  assertEquals(await tenantFor('loki', { staff: false, org: 'acme' }, orgs), 'acme')
  assertEquals(await tenantFor('loki', { staff: true, org: 'acme' }, orgs), `adhar|${legacyTenant('loki')}|acme|beta`)
  assertEquals(await tenantFor('loki', { staff: false, org: null }, orgs), null)
  assertEquals(await tenantFor('loki', { staff: false, org: 'Not A|Slug' }, orgs), null)
})

Deno.test('the tenant header replaces the static one, whatever its case', () => {
  assertEquals(withTenant({ accept: 'x', 'x-scope-orgid': 'adhar' }, 'acme'), { accept: 'x', 'X-Scope-OrgID': 'acme' })
})

Deno.test('support evidence is read as the ticket\'s organisation; the platform\'s federates; none reads nothing', async () => {
  const seen: Array<[string, string]> = []
  const get: ToolGet = (name, _p, _q, _t, tenant) => {
    seen.push([name, tenant])
    return Promise.resolve(name === 'tempo' ? { traces: [] } : { data: { result: [] } })
  }
  const tenant = (s: Parameters<typeof tenantFor>[0], c: Parameters<typeof tenantFor>[1]) => tenantFor(s, c, orgs)
  const acme = clusterBackends(1000, 'acme', { get, tenant })
  await acme.loki('{a="b"}', 0, 1, 10)
  await acme.prom('up')
  await acme.tempo('{}', 0, 1, 10)
  assertEquals(seen, [['loki', 'acme'], ['prometheus', 'acme'], ['tempo', 'acme']])
  seen.length = 0
  await clusterBackends(1000, 'adhar', { get, tenant }).loki('{a="b"}', 0, 1, 10)
  assert(seen[0][1].startsWith('adhar|') && seen[0][1].includes('acme'), seen[0][1])
  seen.length = 0
  await assertRejects(() => clusterBackends(1000, null, { get, tenant }).loki('{a="b"}', 0, 1, 10))
  assertEquals(seen, [], 'nothing was read without an organisation')
  assertEquals(organisationCaller('acme'), { staff: false, org: 'acme' })
})

Deno.test('resilience report metrics are read as the namespace\'s organisation', async () => {
  const owners = () => Promise.resolve(new Map([['shop-dev', 'acme']]) as ReadonlyMap<string, string>)
  assertEquals(await metricsTenantOf('shop-dev', owners), 'acme')
  assertEquals(await metricsTenantOf('monitoring', owners), 'adhar', 'an unlabelled namespace is the platform\'s')
})

/**
 * The real network calls behind those seams send the tenant they were given.
 * They read the tool registry and the network, so they are pinned at the
 * source: every server-side Loki / Mimir / Tempo fetch sets its headers with
 * `withTenant(…, tenant)`, never the registry's static header alone.
 */
Deno.test('every server-side LGTM fetch sends the tenant it was given', async () => {
  const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  const src = async (f: string) => strip(await Deno.readTextFile(new URL(f, import.meta.url)))
  const wf = await src('./workflows/handler.ts')
  assert(/\/loki\/api\/v1\/query_range\?\$\{q\}`, \{ headers: withTenant\(t\.headers, tenant\)/.test(wf), 'workflow Loki')
  assert(/\/api\/v1\/query\$\{qs\(\{ query: expr \}\)\}`, \{ headers: withTenant\(t\.headers, tenant\)/.test(wf), 'workflow Mimir')
  assert(/headers: withTenant\(toolHeaders\(t\), tenant\)/.test(await src('./support/backends.ts')), 'support evidence')
  assert(/headers: withTenant\(\{[\s\S]*?\}, tenant\)/.test(await src('./resilience-reports.ts')), 'resilience metrics')
})
