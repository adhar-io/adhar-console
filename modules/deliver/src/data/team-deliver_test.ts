import { assertEquals } from 'jsr:@std/assert@1'
import {
  gateInScope,
  harborProjectOfImage,
  harborProjectsInScope,
  reportInScope,
  argoAppOfOrg,
  argoAppOfTeam,
  kargoOfOrg,
  projectAppsInScope,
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

// The platform organisation's Platform Team owns project `adhar` AND the
// platform's own work: packages in Argo CD project `default`, the Kargo project
// `adhar-environments`, reports in adhar-system (2027-01-02).
const platformTeam = {
  filtering: true,
  projectNames: new Set(['adhar']),
  namespaces: new Set(['adhar', 'adhar-dev', 'adhar-test', 'adhar-prod']),
  orgProjectNames: new Set(['adhar', 'pariksha']),
  org: 'adhar',
  platformTeam: true,
}
const orgWide = { ...platformTeam, filtering: false, platformTeam: false }

Deno.test('the Platform Team sees the platform\'s packages, environments and reports; Pariksha does not', () => {
  assertEquals(argoAppOfTeam(platformTeam, app('default', 'adhar-system')), true)
  assertEquals(argoAppOfTeam(platformTeam, app('pariksha', 'pariksha-dev')), false)
  assertEquals(argoAppOfTeam({ ...pariksha, platformTeam: false }, app('default', 'adhar-system')), false)
  assertEquals(kargoOfTeam(platformTeam, { project: 'adhar-environments' }), true)
  assertEquals(kargoOfTeam(pariksha, { project: 'adhar-environments' }), false)
  assertEquals(reportOfTeam(platformTeam, { metadata: { namespace: 'adhar-system' } }), true)
  assertEquals(reportOfTeam(pariksha, { metadata: { namespace: 'adhar-system' } }), false)
})

Deno.test('no team: every project\'s Argo CD applications of the organisation, never another\'s', () => {
  // The platform organisation's configured AppProject is `default`; reading only
  // it hid the 10 `pariksha` applications and every `adhar` one.
  const live = [app('default', 'adhar-system'), app('adhar', 'adhar-dev'), app('pariksha', 'pariksha-dev'), app('acme-web', 'acme-web-dev')]
  assertEquals(live.map((a) => argoAppOfOrg(orgWide, a, 'default')), [true, true, true, false])
  // A tenant organisation: its projects only, never the platform's packages.
  const acme = { ...orgWide, org: 'acme', orgProjectNames: new Set(['acme-web']) }
  assertEquals(live.map((a) => argoAppOfOrg(acme, a, 'acme-web')), [false, false, false, true])
  // Projects not known yet: the configured project, so nothing blanks.
  assertEquals(live.map((a) => argoAppOfOrg({ ...orgWide, orgProjectNames: null }, a, 'default')), [true, false, false, false])
})

Deno.test('no team: Kargo objects of the organisation and the platform\'s environments, never another\'s', () => {
  const projects = ['adhar', 'pariksha', 'adhar-environments', 'acme-web']
  assertEquals(projects.map((project) => kargoOfOrg(orgWide, { project })), [true, true, true, false])
  assertEquals(projects.map((project) => kargoOfOrg({ ...orgWide, org: 'acme', orgProjectNames: new Set(['acme-web']) }, { project })), [false, false, false, true])
  assertEquals(projects.map((project) => kargoOfOrg({ ...orgWide, orgProjectNames: null }, { project })).every(Boolean), true)
})

Deno.test('Flow and Rollouts: the team\'s apps; with no team the organisation\'s (and unowned ones in the platform org)', () => {
  const apps = [{ project: 'adhar' }, { project: 'Pariksha' }, { project: 'acme-web' }, {}]
  assertEquals(projectAppsInScope(apps, { filtering: true, projectNames: new Set(['pariksha']), orgProjectNames: new Set(['adhar', 'pariksha']), org: 'adhar' }), [{ project: 'Pariksha' }])
  assertEquals(projectAppsInScope(apps, { filtering: false, projectNames: new Set(), orgProjectNames: new Set(['adhar', 'pariksha']), org: 'adhar' }), [{ project: 'adhar' }, { project: 'Pariksha' }, {}])
  assertEquals(projectAppsInScope(apps, { filtering: false, projectNames: new Set(), orgProjectNames: new Set(['acme-web']), org: 'acme' }), [{ project: 'acme-web' }])
  assertEquals(projectAppsInScope(apps, { filtering: false, projectNames: new Set(), orgProjectNames: null }).length, 4)
})

Deno.test('the Deliver hooks and views apply the organisation scope', async () => {
  const delivery = await Deno.readTextFile(new URL('./delivery.ts', import.meta.url))
  assertEquals(/team\.filtering \? argoAppOfTeam\(team, a\) : argoAppOfOrg\(team, a, project\)/.test(delivery), true)
  assertEquals(/queryKey: \['argocd', 'apps', '\*all\*'\],\n\s+queryFn: \(\) => argocdClient\.listApplications\(\),\n\s+refetchInterval: useArgoAppsSignal\(\),\n\s+select,/.test(delivery), true)
  assertEquals(/team\.filtering \? kargoOfTeam\(team, x\) : kargoOfOrg\(team, x\)/.test(delivery), true)
  for (const view of ['../views/flow.tsx', '../views/rollouts.tsx']) {
    const src = await Deno.readTextFile(new URL(view, import.meta.url))
    assertEquals(/projectAppsInScope\(all(Apps)?, \{ filtering: (team\.filtering|false), projectNames: [^}]*orgProjectNames: orgNames === null \? null : [^}]*org: team\.org \}/.test(src), true, view)
  }
})

Deno.test('no team: the platform\'s packages stay the platform organisation\'s whatever project the install configures', () => {
  // ARGOCD_PROJECT may name another project; `default` is still the platform's packages.
  assertEquals(argoAppOfOrg(orgWide, app('default', 'adhar-system'), 'adhar'), true)
  assertEquals(argoAppOfOrg({ ...orgWide, org: 'acme', orgProjectNames: new Set(['acme-web']) }, app('default', 'adhar-system'), 'acme-web'), false)
})

// With no team selected, the Adhar organisation's staff read every
// organisation's reports, gates and Harbor projects (2027-01-02).
const noTeam = { filtering: false, projectNames: new Set<string>(), namespaces: new Set<string>(), orgProjectNames: new Set(['adhar', 'pariksha']), org: 'adhar', platformTeam: false, foreignNamespaces: new Set(['acme', 'acme-shop-dev']), foreignHarborProjects: new Set(['acme']) }

Deno.test('no team: a tenant\'s Trivy reports stay out, the organisation\'s and the platform\'s show', () => {
  const at = (namespace: string) => ({ metadata: { namespace } })
  assertEquals(['pariksha-dev', 'adhar-system', 'acme-shop-dev', 'acme'].map((n) => reportInScope(noTeam, at(n))), [true, true, false, false])
  // A team still narrows to its own namespaces.
  assertEquals(reportInScope({ ...noTeam, filtering: true, namespaces: new Set(['pariksha-dev']) }, at('adhar-system')), false)
})

Deno.test('no team: a tenant\'s CI gates stay out, by organisation label or image project', () => {
  const g = (over: Record<string, string>) => ({ namespace: 'adhar-system', ...over })
  assertEquals([
    gateInScope(noTeam, new Set(), g({ organisation: 'adhar', app: 'shop' })),
    gateInScope(noTeam, new Set(), g({ organisation: 'acme', app: 'shop' })),
    gateInScope(noTeam, new Set(), g({ image: 'harbor.hub.adhar.io/acme/shop:abc' })),
    gateInScope(noTeam, new Set(), g({ image: 'harbor.hub.adhar.io/library/shop:abc' })),
    gateInScope(noTeam, new Set(), g({})),
  ], [true, false, false, true, true])
})

Deno.test('Harbor: another organisation\'s own project never lists; the platform\'s and ours do', () => {
  assertEquals(harborProjectsInScope(noTeam, [{ name: 'library' }, { name: 'adhar' }, { name: 'acme' }]).map((p) => p.name), ['library', 'adhar'])
  assertEquals([harborProjectOfImage('harbor.x/acme/shop:1'), harborProjectOfImage('harbor.x/acme/shop@sha256:ab'), harborProjectOfImage('shop:1'), harborProjectOfImage('acme/shop:1'), harborProjectOfImage(undefined)], ['acme', 'acme', undefined, undefined, undefined])
})

Deno.test('the Deliver hooks apply the organisation scope', async () => {
  const read = (f: string) => Deno.readTextFile(new URL(f, import.meta.url))
  const [reports, api, delivery, summaries] = await Promise.all([read('./security-reports.ts'), read('./security-api.ts'), read('./delivery.ts'), read('./scan-summaries.ts')])
  if (!reports.includes('items: r.items.filter((x) => reportInScope(team, x))')) throw new Error('reports no longer scoped')
  if (!api.includes('items: r.items.filter((g) => gateInScope(team, apps, g))')) throw new Error('gates no longer scoped')
  if (!delivery.includes('(list: harbor.Project[]) => harborProjectsInScope(team, list)') || !delivery.includes("queryFn: () => harborClient.listProjects(),\n    select,")) throw new Error('Harbor projects no longer scoped')
  if (!summaries.includes('rows.filter((r) => reportInScope(team, { metadata: { namespace: r.namespace } }))') || !summaries.includes('queryFn: fetchScanSummaries,\n    select,')) throw new Error('scan summaries no longer scoped')
})
