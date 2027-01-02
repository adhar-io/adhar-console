import { assertEquals, assertMatch } from 'jsr:@std/assert@1'
import { installHint, libraryOf, libraryReleases, PLATFORM_LIBRARIES } from './library-releases.ts'

const kit = PLATFORM_LIBRARIES['adhar-kit']
const ui = PLATFORM_LIBRARIES['adhar-ui']

Deno.test('only the platform organisation\'s adhar-kit and adhar-ui are platform libraries', () => {
  assertEquals(libraryOf({ full_name: 'adhar/adhar-kit', owner: { login: 'adhar' } }), kit)
  assertEquals(libraryOf({ name: 'adhar-ui', owner: { login: 'adhar' } }), ui)
  assertEquals(libraryOf({ full_name: 'acme/adhar-kit', owner: { login: 'acme' } }), undefined)
  assertEquals(libraryOf({ full_name: 'adhar/packages', owner: { login: 'adhar' } }), undefined)
  assertEquals(libraryOf({ full_name: 'adhar/toString', owner: { login: 'adhar' } }), undefined)
})

// The shapes Nexus's search answered on the live cluster (2027-01-02):
// maven-hosted `com.adhar.kit/<module> 0.1.0`, npm-hosted `adhar-ui/<pkg> 0.1.1`.
Deno.test('one release per version, with its packages, newest upload first', () => {
  const rels = libraryReleases(kit, [
    { group: 'com.adhar.kit', name: 'adhar-kit-core', version: '0.1.0', assets: [{ lastModified: '2027-01-02T08:00:00Z' }, { blobCreated: '2027-01-02T08:05:00Z' }] },
    { group: 'com.adhar.kit', name: 'adhar-kit-apisix', version: '0.1.0', assets: [{ lastModified: '2027-01-02T07:00:00Z' }] },
    { group: 'com.adhar.kit', name: 'adhar-kit-core', version: '0.0.9', assets: [{ lastModified: '2026-12-01T00:00:00Z' }] },
    { group: 'com.example', name: 'someone-else', version: '9.9.9', assets: [{ lastModified: '2027-01-03T00:00:00Z' }] },
    { group: 'com.adhar.kit', name: 'no-version', assets: [] },
  ])
  assertEquals(rels.map((r) => r.version), ['0.1.0', '0.0.9'])
  assertEquals(rels[0].publishedAt, '2027-01-02T08:05:00Z')
  assertEquals(rels[0].packages.map((p) => p.coordinate), ['com.adhar.kit:adhar-kit-apisix', 'com.adhar.kit:adhar-kit-core'])
})

Deno.test('npm packages are named by their scope, and the install hint is what a consumer writes', () => {
  const [rel] = libraryReleases(ui, [{ group: 'adhar-ui', name: 'react', version: '0.1.1', assets: [{ lastModified: '2027-01-02T08:00:00Z' }] }])
  assertEquals(installHint(ui, rel.packages[0], rel.version), '@adhar-ui/react@0.1.1')
  const [k] = libraryReleases(kit, [{ group: 'com.adhar.kit', name: 'adhar-kit-core', version: '0.1.0', assets: [] }])
  assertEquals(installHint(kit, k.packages[0], k.version), 'com.adhar.kit:adhar-kit-core:0.1.0')
})

Deno.test('the libraries\' Nexus repositories and pipelines are the ones the stack deploys to', async () => {
  // platform/stack/.../adhar-libraries: maven deploys to nexus-credentials' maven-hosted, pnpm to npm-hosted.
  assertEquals([kit.repository, kit.pipeline, ui.repository, ui.pipeline], ['maven-hosted', 'release-adhar-kit', 'npm-hosted', 'release-adhar-ui'])
  const drawer = await Deno.readTextFile(new URL('../components/repo-drawer.tsx', import.meta.url))
  assertMatch(drawer, /\{library \? <PublishedReleases spec=\{library\} \/> : null\}/)
  assertMatch(drawer, /const releaseCount = \(r\.release_counter \?\? releases\.data\?\.length \?\? 0\) \|\| \(published\.data\?\.length \?\? 0\)/)
  const query = await Deno.readTextFile(new URL('./library-releases-query.ts', import.meta.url))
  assertMatch(query, /search\(\{ repository: s\.repository, group: s\.group, continuationToken: token \}\)/)
  const client = await Deno.readTextFile(new URL('../../../../packages/api-clients/src/nexus/index.ts', import.meta.url))
  assertMatch(client, /group: params\.group,/)
})
