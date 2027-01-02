import { assertEquals } from 'jsr:@std/assert@1'
import { applicationsInScope, reposInScope } from './tenant-apps.ts'

const app = (name: string, project?: unknown) => ({ metadata: { name }, spec: { parameters: { project } } })
const APPS = [app('console', 'adhar'), app('exam', 'pariksha'), app('shop', 'acme-web'), app('loose')]
const org = new Set(['adhar', 'pariksha'])
const names = (as: { metadata: { name: string } }[]) => as.map((a) => a.metadata.name)

Deno.test('only the selected organisation\'s applications', () => {
  assertEquals(names(applicationsInScope(APPS, { filtering: false, projectNames: org, namespaces: new Set(), orgProjectNames: org })), ['console', 'exam'])
})

Deno.test('with a team, only its projects\' applications, and none when it owns none', () => {
  const lens = { filtering: true, projectNames: new Set(['pariksha']), namespaces: new Set<string>(), orgProjectNames: org }
  assertEquals(names(applicationsInScope(APPS, lens)), ['exam'])
  assertEquals(applicationsInScope(APPS, { ...lens, projectNames: new Set() }), [])
})

Deno.test('while the organisation\'s projects are unknown, nothing is narrowed', () => {
  assertEquals(applicationsInScope(APPS, { filtering: false, projectNames: new Set(), namespaces: new Set(), orgProjectNames: null }).length, 4)
})

Deno.test('with a team, only its projects\' repositories and the ones its applications deploy', () => {
  const repos = [
    { full_name: 'pariksha/exam-api', owner: { login: 'pariksha' } },
    { full_name: 'adhar/exam-web', owner: { login: 'adhar' } },
    { full_name: 'adhar/console', owner: { login: 'adhar' } },
    { full_name: 'shop/cart', owner: { login: 'shop' } },
  ]
  const apps = [{ metadata: { name: 'exam-web' }, spec: { parameters: { project: 'pariksha', source: { repoURL: 'http://gitea-http.adhar-system.svc.cluster.local:3000/adhar/exam-web.git' } } } }]
  const lens = { filtering: true, giteaOrgs: new Set(['pariksha']) }
  assertEquals(reposInScope(repos, lens, apps).map((r) => r.full_name), ['pariksha/exam-api', 'adhar/exam-web'])
  assertEquals(reposInScope(repos, { filtering: true, giteaOrgs: new Set() }, []), [])
  assertEquals(reposInScope(repos, { filtering: false, giteaOrgs: new Set() }, []).length, 4)
})

Deno.test('Design\'s catalog narrows its repositories with the same team as its applications', async () => {
  const src = await Deno.readTextFile(new URL('./platform.ts', import.meta.url))
  if (!/reposInScope\(\(repos\.data \?\? \[\]\)\.filter\(\(r\) => !isPlatformRepo\(r\)\), team, scopedApps\)/.test(src)) throw new Error('usePlatformCatalog no longer narrows repositories by team')
})
