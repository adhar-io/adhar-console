import { assertEquals, assertMatch } from 'jsr:@std/assert@1'
import { foreignScope } from './foreign-scope.ts'
import { gateOf } from '../scan-waivers-model.ts'

// Namespace labels as the cluster carries them: the platform org's projects,
// a tenant `acme`, the legacy `default` stamp, and unlabelled platform namespaces (absent).
const NS = new Map([
  ['adhar', 'adhar'], ['dev', 'adhar'], ['pariksha', 'adhar'], ['pariksha-dev', 'adhar'],
  ['acme', 'acme'], ['acme-shop-dev', 'acme'], ['adhar-ci-sandbox-acme', 'acme'],
  ['default', 'default'],
])

Deno.test('the Adhar organisation is told which namespaces and Harbor projects are tenants\'', () => {
  assertEquals(foreignScope('adhar', NS), { namespaces: ['acme', 'acme-shop-dev', 'adhar-ci-sandbox-acme'], harborProjects: ['acme'] })
})

Deno.test('a tenant is told the platform\'s and other tenants\' are foreign; the legacy `default` stamp is the platform\'s', () => {
  const s = foreignScope('acme', NS)
  assertEquals(s.harborProjects, ['adhar'])
  assertEquals(s.namespaces, ['adhar', 'default', 'dev', 'pariksha', 'pariksha-dev'])
})

Deno.test('a CI gate carries the organisation its run is labelled with', () => {
  const run = { metadata: { name: 'r', namespace: 'adhar-system', labels: { 'adhar.io/organisation': 'acme', 'tekton.dev/pipeline': 'app-ci' } }, status: {} }
  assertEquals(gateOf(run as never).organisation, 'acme')
  assertEquals('organisation' in gateOf({ metadata: { name: 'r', namespace: 'adhar-system' } } as never), false)
})

Deno.test('the projects list carries the foreign scope the browser filters by', async () => {
  const src = await Deno.readTextFile(new URL('../workspace/handlers.ts', import.meta.url))
  assertMatch(src, /\.\.\.\(nsOrgs \? \{ foreign: foreignScope\(ctx\.org\.slug, nsOrgs\) \} : \{\}\)/)
  assertMatch(src, /namespaceOrgs: \(\) => namespaceOrgs\(\),/)
})

Deno.test('the team lens reads the foreign scope and hands it to every view', async () => {
  const src = await Deno.readTextFile(new URL('../../../../../packages/shell-ui/src/team-scope.tsx', import.meta.url))
  assertMatch(src, /setForeign\(\{ namespaces: body\.foreign\?\.namespaces \?\? \[\], harborProjects: body\.foreign\?\.harborProjects \?\? \[\] \}\)/)
  assertMatch(src, /foreignNamespaces: new Set\(foreign\.namespaces\),\n\s+foreignHarborProjects: new Set\(foreign\.harborProjects\),/)
})
