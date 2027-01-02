import { assertEquals } from 'jsr:@std/assert@1'
import { isPlatformRun, isPlatformTeam, lensOrAll, ofAnotherOrganisation, orgOwns, platformTeamOwnsRepo, teamGiteaOrgs, teamNamespaces, teamOwns, teamProjectLens, teamProjectNames } from './team-lens.ts'

Deno.test('lensOrAll narrows while something matches', () => {
  assertEquals(lensOrAll([1, 2, 3, 4], (n) => n % 2 === 0), [2, 4])
})

Deno.test('lensOrAll shows everything when the lens would hide everything', () => {
  assertEquals(lensOrAll([1, 3], (n) => n % 2 === 0), [1, 3])
  assertEquals(lensOrAll([], () => false), [])
})

Deno.test('lensOrAll is a no-op when inactive', () => {
  assertEquals(lensOrAll([1, 2], () => false, false), [1, 2])
})

const projects = [{ slug: 'shop', teams: ['payments'] }, { slug: 'ops', teams: ['platform'] }, { slug: 'lab' }]

Deno.test('teamProjectLens keeps the team’s projects', () => {
  const r = teamProjectLens(projects, 'payments', true)
  assertEquals(r.filtering, true)
  assertEquals(r.projects.map((p) => p.slug), ['shop'])
})

Deno.test('teamProjectLens shows nobody else’s projects to a team that owns none', () => {
  const r = teamProjectLens(projects, 'research', true)
  assertEquals(r.filtering, true)
  assertEquals(r.projects, [])
})

Deno.test('teamProjectLens does nothing without a team or when not filtering', () => {
  assertEquals(teamProjectLens(projects, '', true).filtering, false)
  assertEquals(teamProjectLens(projects, 'payments', false).projects.length, 3)
})

Deno.test('teamProjectNames: the control-plane names of one team, or of the whole organization', () => {
  const owners = [{ project: 'acme-web', teams: ['web'] }, { project: 'acme-ops', teams: ['ops', 'web'] }, { project: 'acme-lab', teams: [] }]
  assertEquals([...teamProjectNames(owners, 'ops')], ['acme-ops'])
  assertEquals([...teamProjectNames(owners, 'web')], ['acme-web', 'acme-ops'])
  assertEquals([...teamProjectNames(owners, 'research')], [])
  assertEquals(teamProjectNames(owners, '').size, 3)
})

const owners = [
  { project: 'adhar', teams: ['platform'], namespaces: ['adhar', 'adhar-dev'] },
  { project: 'pariksha', teams: ['pariksha'], namespaces: ['pariksha', 'pariksha-dev', 'pariksha-prod'] },
  { project: 'legacy', teams: ['pariksha'] },
]

Deno.test('teamNamespaces: the namespaces of one team\'s projects, or of the whole organization', () => {
  assertEquals([...teamNamespaces(owners, 'pariksha')], ['pariksha', 'pariksha-dev', 'pariksha-prod', 'legacy'])
  assertEquals(teamNamespaces(owners, '').size, 6)
  assertEquals([...teamNamespaces(owners, 'ops')], [])
})

Deno.test('teamOwns: a selected team sees what its projects own, by project or by namespace, and nothing of nobody', () => {
  const lens = { filtering: true, projectNames: teamProjectNames(owners, 'pariksha'), namespaces: teamNamespaces(owners, 'pariksha') }
  assertEquals(teamOwns(lens, { project: 'pariksha' }), true)
  assertEquals(teamOwns(lens, { namespace: 'pariksha-prod' }), true)
  assertEquals(teamOwns(lens, { project: 'adhar' }), false)
  assertEquals(teamOwns(lens, { namespace: 'adhar-dev' }), false)
  // A platform package belongs to no project.
  assertEquals(teamOwns(lens, { project: 'default', namespace: 'adhar-system' }), false)
  assertEquals(teamOwns(lens, {}), false)
  assertEquals(teamOwns({ ...lens, filtering: false }, { project: 'default' }), true)
})

Deno.test('orgOwns: only the organization\'s projects, and everything while they are unknown', () => {
  const org = teamProjectNames(owners, '')
  assertEquals([orgOwns(org, 'pariksha'), orgOwns(org, 'acme-web'), orgOwns(org, undefined)], [true, false, false])
  assertEquals(orgOwns(null, 'acme-web'), true)
})

Deno.test('teamGiteaOrgs: a project\'s own Gitea organisation, not one another team shares', () => {
  const o = [
    { project: 'adhar', teams: ['platform'], giteaOrganisation: 'adhar' },
    { project: 'shop', teams: ['payments'], giteaOrganisation: 'adhar' },
    { project: 'pariksha', teams: ['pariksha'], giteaOrganisation: 'pariksha' },
    { project: 'old', teams: ['pariksha'] },
  ]
  assertEquals([...teamGiteaOrgs(o, 'pariksha')], ['pariksha'])
  assertEquals([...teamGiteaOrgs(o, 'platform')], [])
  assertEquals([...teamGiteaOrgs(o, '')], [])
})

Deno.test('the Platform Team is the platform organisation\'s first team, not every organisation\'s', () => {
  assertEquals([isPlatformTeam('adhar', 'platform'), isPlatformTeam('acme', 'platform'), isPlatformTeam('adhar', 'web'), isPlatformTeam(null, 'platform')], [true, false, false, false])
})

Deno.test('the Platform Team owns the platform\'s repositories in the platform organisation only', () => {
  assertEquals(platformTeamOwnsRepo({ full_name: 'adhar/adhar-kit', owner: { login: 'adhar' } }), true)
  assertEquals(platformTeamOwnsRepo({ name: 'adhar-ui', owner: { login: 'adhar' } }), true)
  assertEquals(platformTeamOwnsRepo({ full_name: 'adhar/upstream-thing', mirror: true }), true)
  assertEquals(platformTeamOwnsRepo({ full_name: 'adhar/shop-web', owner: { login: 'adhar' } }), false)
  assertEquals(platformTeamOwnsRepo({ full_name: 'acme/adhar-kit', owner: { login: 'acme' } }), false)
})

Deno.test('a library release is a platform run; an application build is not', () => {
  assertEquals([isPlatformRun({ 'adhar.io/library': 'adhar-kit' }), isPlatformRun({ 'tekton.dev/pipeline': 'app-ci' }), isPlatformRun(undefined)], [true, false, false])
})

Deno.test('ofAnotherOrganisation: by namespace, Harbor project or a named organisation; unknown stays', () => {
  const lens = { org: 'adhar', foreignNamespaces: new Set(['acme-dev']), foreignHarborProjects: new Set(['acme']) }
  assertEquals([
    ofAnotherOrganisation(lens, { namespace: 'acme-dev' }),
    ofAnotherOrganisation(lens, { harborProject: 'acme' }),
    ofAnotherOrganisation(lens, { organisation: 'acme' }),
    ofAnotherOrganisation(lens, { organisation: 'default' }),
    ofAnotherOrganisation(lens, { namespace: 'adhar-system', harborProject: 'library', organisation: 'adhar' }),
    ofAnotherOrganisation({}, { namespace: 'acme-dev', organisation: 'acme' }),
  ], [true, true, true, false, false, false])
})
