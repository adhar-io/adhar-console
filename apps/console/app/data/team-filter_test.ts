import { assertEquals } from 'jsr:@std/assert@1'
import {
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
  // `legacy` has no organisation of its own: it kept its repositories in the organisation's.
  assertEquals([...pariksha.giteaOrgs!].sort(), ['adhar', 'pariksha'])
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
