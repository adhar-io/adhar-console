import { assertEquals } from 'jsr:@std/assert@1'
import {
  argoAppOfTeam,
  gateOfTeam,
  kargoOfTeam,
  projectNamesInScope,
  registryRepoOfTeam,
  repoLeaf,
  teamClusterRows,
  reportOfTeam,
  teamApplicationNames,
  waiversOfTeam,
} from './team-deliver.ts'
import type { Waiver } from './security-types.ts'

// The live cluster: Pariksha owns project `pariksha` (namespaces pariksha, pariksha-dev/-test/-prod);
// the Platform Team owns `adhar`; platform packages sit in Argo CD project `default`.
const pariksha = {
  filtering: true,
  projectNames: new Set(['pariksha']),
  namespaces: new Set(['pariksha', 'pariksha-dev', 'pariksha-test', 'pariksha-prod']),
}
const none = { ...pariksha, filtering: false }
const app = (project: string, namespace?: string) => ({ spec: { project, destination: { namespace } } })

Deno.test('argo apps: a team sees its own project, never the platform packages or another team', () => {
  assertEquals(argoAppOfTeam(pariksha, app('pariksha', 'pariksha-dev')), true)
  assertEquals(argoAppOfTeam(pariksha, app('default', 'adhar-system')), false)
  assertEquals(argoAppOfTeam(pariksha, app('adhar', 'adhar-dev')), false)
  // Deployed into one of the team's namespaces from another AppProject: still the team's.
  assertEquals(argoAppOfTeam(pariksha, app('legacy', 'pariksha-prod')), true)
  assertEquals(argoAppOfTeam(none, app('default', 'adhar-system')), true)
})

Deno.test('kargo: the project is the namespace; the platform environments chain is nobody\'s', () => {
  assertEquals([kargoOfTeam(pariksha, { project: 'pariksha' }), kargoOfTeam(pariksha, { project: 'adhar-environments' })], [true, false])
  assertEquals(kargoOfTeam(none, { project: 'adhar-environments' }), true)
})

Deno.test('reports: by the namespace they describe', () => {
  assertEquals(reportOfTeam(pariksha, { metadata: { namespace: 'pariksha-prod' } }), true)
  assertEquals(reportOfTeam(pariksha, { metadata: { namespace: 'adhar-system' } }), false)
  assertEquals(reportOfTeam(pariksha, {}), false)
  assertEquals(reportOfTeam(none, { metadata: { namespace: 'adhar-system' } }), true)
})

const apps = teamApplicationNames(
  pariksha,
  [{ name: 'billing', project: 'pariksha' }, { name: 'console', project: 'adhar' }],
  [{ name: 'pariksha', applications: ['taxonomy'] }, { name: 'adhar', applications: ['gateway'] }],
)

Deno.test('the team\'s applications come from its Application XRs and its projects\' status', () => {
  assertEquals([...apps].sort(), ['billing', 'taxonomy'])
})

Deno.test('repoLeaf: the application part of a repository, image or clone URL', () => {
  assertEquals(
    ['adhar/billing', 'harbor.x/adhar/billing:1.2', 'adhar/billing@sha256:ab', 'https://gitea.x/pariksha/billing.git', 'billing', '', undefined].map(repoLeaf),
    ['billing', 'billing', 'billing', 'billing', 'billing', '', ''],
  )
})

Deno.test('registry: only repositories named after the team\'s applications', () => {
  assertEquals(registryRepoOfTeam(pariksha, apps, 'adhar/billing'), true)
  assertEquals(registryRepoOfTeam(pariksha, apps, 'adhar/console'), false)
  assertEquals(registryRepoOfTeam(pariksha, apps, 'library/busybox'), false)
  assertEquals(registryRepoOfTeam(none, apps, 'library/busybox'), true)
})

Deno.test('gates: by namespace, application or repository', () => {
  assertEquals(gateOfTeam(pariksha, apps, { namespace: 'adhar-system', app: 'billing' }), true)
  assertEquals(gateOfTeam(pariksha, apps, { namespace: 'adhar-system', repo: 'pariksha/taxonomy' }), true)
  assertEquals(gateOfTeam(pariksha, apps, { namespace: 'pariksha-dev' }), true)
  assertEquals(gateOfTeam(pariksha, apps, { namespace: 'adhar-system', app: 'console', repo: 'adhar/console' }), false)
  assertEquals(gateOfTeam(none, apps, { namespace: 'adhar-system', app: 'console' }), true)
})

const waiver = (project: string, status: string, expiresAt = '2099-01-01T00:00:00Z') => ({ target: { project }, status, expiresAt }) as unknown as Waiver

Deno.test('waivers: the team\'s, with counts that describe the list', () => {
  const resp = { items: [waiver('pariksha', 'requested'), waiver('pariksha', 'approved'), waiver('adhar', 'requested'), waiver('adhar', 'approved')], counts: { requested: 2, active: 2, expiringSoon: 0 } }
  const mine = waiversOfTeam(pariksha, resp, Date.parse('2027-01-01'))
  assertEquals(mine.items.map((w) => w.target.project), ['pariksha', 'pariksha'])
  assertEquals(mine.counts, { requested: 1, active: 1, expiringSoon: 0 })
  assertEquals(waiversOfTeam(none, resp, 0), resp)
})

Deno.test('project names: the organisation\'s always, the team\'s while one is selected', () => {
  const org = new Set(['adhar', 'pariksha'])
  const all = ['acme-web', 'adhar', 'pariksha']
  assertEquals(projectNamesInScope(none, org, all), ['adhar', 'pariksha'])
  assertEquals(projectNamesInScope(pariksha, org, all), ['pariksha'])
  // The organisation's projects not known yet: nothing to narrow the organisation by.
  assertEquals(projectNamesInScope(none, null, all), all)
})

Deno.test('clusters under the team lens count only the team\'s applications', () => {
  const rows = [{ appsCount: 150, environments: [{ apps: [1, 2] }, { apps: [3] }] }, { appsCount: 40, environments: [] }]
  assertEquals(teamClusterRows(rows, true).map((c) => c.appsCount), [3, 0])
  assertEquals(teamClusterRows(rows, false).map((c) => c.appsCount), [150, 40])
})
