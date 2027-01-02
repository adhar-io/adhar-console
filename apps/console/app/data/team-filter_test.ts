import { assertEquals } from 'jsr:@std/assert@1'
import {
  isPlatformNamespace,
  ownsArgoApp,
  ownsLabels,
  ownsNamespace,
  ownsPlaneProject,
  ownsRepo,
  ownsRun,
  repoOwner,
  type TeamFilterState,
  teamGiteaOrgs,
} from './team-filter.ts'

// The live case: organisation `adhar`; the Platform Team owns project `adhar` (repos in the
// organisation's own Gitea org), Pariksha owns `pariksha` (its own Gitea org `pariksha`).
const owners = [
  { project: 'adhar', teams: ['platform'], giteaOrganisation: 'adhar' },
  { project: 'pariksha', teams: ['pariksha'], giteaOrganisation: 'pariksha' },
  { project: 'legacy', teams: ['pariksha'] },
]
const pariksha: TeamFilterState = {
  filtering: true,
  projectNames: new Set(['pariksha', 'legacy']),
  namespaces: new Set(['pariksha', 'pariksha-dev', 'pariksha-prod', 'legacy']),
  giteaOrgs: teamGiteaOrgs(owners, 'pariksha', 'adhar'),
  home: 'adhar',
}
const none: TeamFilterState = { ...pariksha, filtering: false }

Deno.test('Argo CD applications: the team\'s projects only; platform packages are nobody\'s', () => {
  assertEquals(ownsArgoApp(pariksha, { spec: { project: 'pariksha' } }), true)
  assertEquals(ownsArgoApp(pariksha, { spec: { project: 'adhar' } }), false)
  assertEquals(ownsArgoApp(pariksha, { spec: { project: 'default' } }), false)
  assertEquals(ownsArgoApp(pariksha, {}), false)
  assertEquals(ownsArgoApp(none, { spec: { project: 'default' } }), true)
})

Deno.test('namespaces and alert labels: the team\'s project namespaces only', () => {
  assertEquals([ownsNamespace(pariksha, 'pariksha-dev'), ownsNamespace(pariksha, 'adhar-system'), ownsNamespace(pariksha, null)], [true, false, false])
  assertEquals(ownsLabels(pariksha, { namespace: 'pariksha-prod', alertname: 'KubePodNotReady' }), true)
  assertEquals(ownsLabels(pariksha, { exported_namespace: 'pariksha' }), true)
  // A cluster alert names no namespace.
  assertEquals(ownsLabels(pariksha, { alertname: 'Watchdog' }), false)
  assertEquals(ownsLabels(none, { alertname: 'Watchdog' }), true)
})

Deno.test('CI runs: by project label, else the repository\'s owner, else the namespace', () => {
  // app-ci: every run in adhar-system, the project's Gitea organisation as repo-owner.
  assertEquals(ownsRun(pariksha, { labels: { 'adhar.io/repo-owner': 'pariksha' }, namespace: 'adhar-system' }), true)
  assertEquals(ownsRun(pariksha, { labels: { 'adhar.io/repo-owner': 'adhar' }, namespace: 'adhar-system' }), false)
  assertEquals(ownsRun(pariksha, { labels: { 'adhar.io/project': 'legacy', 'adhar.io/repo-owner': 'adhar' }, namespace: 'adhar-system' }), true)
  assertEquals(ownsRun(pariksha, { labels: null, namespace: 'pariksha-dev' }), true)
  // A platform pipeline's run.
  assertEquals(ownsRun(pariksha, { labels: { 'tekton.dev/pipeline': 'adhar-libraries' }, namespace: 'adhar-system' }), false)
  assertEquals(ownsRun(none, { namespace: 'adhar-system' }), true)
})

Deno.test('repositories: by their Gitea owner against the team\'s projects\' organisations', () => {
  assertEquals([repoOwner('pariksha/assessment', 'adhar'), repoOwner('adhar-console', 'adhar')], ['pariksha', 'adhar'])
  // `legacy` has no organisation of its own: it kept its repositories in the
  // organisation's, which the Platform Team's `adhar` uses too — so it names
  // neither team (until 2027-01-02 Pariksha was given every repository there,
  // the platform's packages and libraries included).
  assertEquals([...pariksha.giteaOrgs!].sort(), ['pariksha'])
  assertEquals([...teamGiteaOrgs(owners, 'platform', 'adhar')], [])
  assertEquals([...teamGiteaOrgs(owners.slice(0, 2), 'platform', 'adhar')], ['adhar'])
  const onlyOwn = { ...pariksha, giteaOrgs: teamGiteaOrgs(owners.slice(0, 2), 'pariksha', 'adhar') }
  assertEquals([ownsRepo(onlyOwn, 'pariksha/assessment'), ownsRepo(onlyOwn, 'adhar-console'), ownsRepo(onlyOwn, 'acme/x'), ownsRepo(onlyOwn, '')], [true, false, false, false])
  // Unknown owners narrow nothing; no team narrows nothing.
  assertEquals([ownsRepo({ ...onlyOwn, giteaOrgs: null }, 'adhar-console'), ownsRepo({ ...onlyOwn, filtering: false }, 'adhar-console')], [true, true])
  assertEquals([...teamGiteaOrgs(owners, 'ops', 'adhar')], [])
})

Deno.test('Plane projects: Define\'s rule — direct teams, a chosen link, else the one the platform made it for', () => {
  const slugs = new Set(['pariksha-app'])
  const own = (p: { id: string; external_source?: string | null; external_id?: string | null }, meta?: { adharProject?: string | null; teams?: string[] }) => ownsPlaneProject(pariksha, p, meta, 'pariksha', slugs)
  assertEquals(own({ id: '1', external_source: 'adhar', external_id: 'pariksha' }), true)
  assertEquals(own({ id: '2', external_source: 'adhar', external_id: 'adhar' }), false)
  assertEquals(own({ id: '3', external_source: 'jira', external_id: 'pariksha' }), false)
  assertEquals(own({ id: '4' }), false)
  assertEquals(own({ id: '5' }, { teams: ['pariksha'] }), true)
  assertEquals(own({ id: '6', external_source: 'adhar', external_id: 'adhar' }, { adharProject: 'pariksha-app' }), true)
  assertEquals(own({ id: '7', external_source: 'adhar', external_id: 'pariksha' }, { adharProject: null }), false)
  assertEquals(own({ id: '8', external_source: 'adhar', external_id: 'pariksha' }, { adharProject: 'other' }), false)
  assertEquals(ownsPlaneProject(none, { id: '9' }, undefined, 'pariksha', slugs), true)
})

// The Platform Team on the live cluster (2027-01-02): it owns project `adhar`,
// which runs no app, while the 86 platform packages sit in Argo CD project
// `default` and everything platform-side lives in adhar-system.
const platform: TeamFilterState = {
  filtering: true,
  projectNames: new Set(['adhar']),
  namespaces: new Set(['adhar', 'dev', 'test', 'prod']),
  giteaOrgs: teamGiteaOrgs(owners.slice(0, 2), 'platform', 'adhar'),
  home: 'adhar',
  platformTeam: true,
  orgNamespaces: new Set(['adhar', 'dev', 'test', 'prod', 'pariksha', 'pariksha-dev', 'adhar-shop']),
}

Deno.test('the Platform Team owns the platform\'s own: its Argo CD apps, namespaces, cluster alerts and library releases', () => {
  assertEquals([ownsArgoApp(platform, { spec: { project: 'default' } }), ownsArgoApp(platform, {}), ownsArgoApp(platform, { spec: { project: 'pariksha' } })], [true, true, false])
  assertEquals([ownsNamespace(platform, 'adhar-system'), ownsNamespace(platform, 'kube-system'), ownsNamespace(platform, null), ownsNamespace(platform, 'pariksha-dev')], [true, true, true, false])
  assertEquals([ownsLabels(platform, { alertname: 'Watchdog' }), ownsLabels(platform, { namespace: 'adhar-system' })], [true, true])
  const release = { labels: { 'adhar.io/library': 'adhar-kit', 'tekton.dev/pipeline': 'release-adhar-kit' }, namespace: 'adhar-system' }
  assertEquals(ownsRun(platform, release), true)
  assertEquals(ownsRun(pariksha, release), false)
  // Every organisation's app-ci runs in adhar-system: the namespace never makes a run the platform's.
  assertEquals(ownsRun(platform, { labels: { 'adhar.io/repo-owner': 'pariksha', 'tekton.dev/pipeline': 'app-ci' }, namespace: 'adhar-system' }), false)
  // The platform's repositories, wherever the Gitea side stands.
  assertEquals([ownsRepo({ ...platform, giteaOrgs: new Set() }, 'adhar-kit'), ownsRepo({ ...platform, giteaOrgs: new Set() }, 'adhar/adhar-ui'), ownsRepo({ ...platform, giteaOrgs: new Set() }, 'adhar/shop')], [true, true, false])
  // Other teams get none of it.
  assertEquals([ownsArgoApp(pariksha, { spec: { project: 'default' } }), ownsNamespace(pariksha, 'adhar-system'), ownsRepo(pariksha, 'adhar-kit')], [false, false, false])
})

Deno.test('a namespace of one of the organisation\'s projects is never the platform\'s, whatever its name', () => {
  assertEquals([isPlatformNamespace('adhar-system'), isPlatformNamespace('kube-public'), isPlatformNamespace('adhar-shop'), isPlatformNamespace('adhar-system', new Set(['adhar-system']))], [true, true, false, false])
  assertEquals(ownsNamespace(platform, 'adhar-shop'), false)
})

Deno.test('CI runs of a project org: by its trigger, and by an owner only the team uses', () => {
  assertEquals(ownsRun(pariksha, { labels: { 'triggers.tekton.dev/trigger': 'app-push-project-pariksha' }, namespace: 'adhar-system' }), true)
  // The organisation's own Gitea org, shared with another team's project: it names nobody.
  const shared = { ...platform, giteaOrgs: teamGiteaOrgs(owners, 'platform', 'adhar') }
  assertEquals(ownsRun(shared, { labels: { 'adhar.io/repo-owner': 'adhar' }, namespace: 'adhar-system' }), false)
  // While the Gitea side is unknown, an owner named like one of the team's projects still counts.
  assertEquals(ownsRun({ ...platform, giteaOrgs: null }, { labels: { 'adhar.io/repo-owner': 'adhar' }, namespace: 'adhar-system' }), true)
})

Deno.test('useTeamFilter hands the Platform Team and the organisation\'s namespaces to the predicates', async () => {
  const src = await Deno.readTextFile(new URL('./team-filter.ts', import.meta.url))
  if (!src.includes('platformTeam: team.platformTeam,')) throw new Error('useTeamFilter no longer passes platformTeam')
  if (!/orgNamespaces: owners\.data \? new Set\(/.test(src)) throw new Error('useTeamFilter no longer passes the organisation\'s namespaces')
})
