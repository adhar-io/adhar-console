import { assertEquals } from 'jsr:@std/assert@1'
import { effectiveTeams, type ProjectOwner, projectOwnership } from './org-projects.ts'

const XRS: ProjectOwner[] = [
  { name: 'adhar', organisation: 'adhar', team: 'platform', namespaces: ['adhar', 'dev', 'test', 'prod'] },
  { name: 'pariksha', organisation: 'anvita', team: 'pariksha', namespaces: ['pariksha', 'pariksha-dev'] },
  { name: 'anvita-web', organisation: 'anvita', team: 'core', namespaces: ['anvita-web'] },
]
const teams = new Set(['pariksha', 'design'])

Deno.test('an organisation’s projects are its own, with the teams that own them', () => {
  assertEquals(projectOwnership('anvita', [{ slug: 'pariksha', xrName: 'pariksha', teams: ['pariksha', 'design'] }], XRS, teams), [
    // Declared on the cluster, not recorded in the console: still owned.
    { project: 'anvita-web', teams: ['core'], namespaces: ['anvita-web'] },
    { project: 'pariksha', teams: ['pariksha', 'design'], namespaces: ['pariksha', 'pariksha-dev'] },
  ])
  assertEquals(projectOwnership('adhar', [], XRS, new Set(['platform'])).map((p) => [p.project, p.teams]), [['adhar', ['platform']]])
})

Deno.test('a record whose teams are gone is owned by whoever the control plane names', () => {
  assertEquals(effectiveTeams(['core'], new Set(['platform']), 'platform'), ['platform'])
  assertEquals(effectiveTeams(['platform', 'core'], new Set(['platform']), 'ops'), ['platform'])
  assertEquals(effectiveTeams(undefined, new Set(), null), [])
})

Deno.test('a record never claims another organisation’s project', () => {
  assertEquals(projectOwnership('anvita', [{ slug: 'adhar', argoProject: 'adhar', teams: ['pariksha'] }], [XRS[0]], teams), [])
})

Deno.test('a record from before the console declared XRs finds its project by name', () => {
  assertEquals(projectOwnership('anvita', [{ slug: 'web', argoProject: 'default', teams: ['design'] }], XRS, teams).find((p) => p.project === 'anvita-web')?.teams, ['design'])
})

Deno.test('with the cluster unreadable the console’s records answer alone', () => {
  assertEquals(projectOwnership('anvita', [{ slug: 'pariksha', xrName: 'pariksha', teams: ['pariksha'] }], null, teams), [
    { project: 'pariksha', teams: ['pariksha'], namespaces: ['pariksha'] },
  ])
})

Deno.test('projectOwnership: a project names the Gitea organisation its repositories live in', () => {
  const xrs: ProjectOwner[] = [
    { name: 'shop', organisation: 'anvita', team: 'web', namespaces: ['shop'], giteaOrganisation: 'shop' },
    { name: 'old', organisation: 'anvita', team: 'web', namespaces: ['old'], giteaOrganisation: null },
    { name: 'theirs', organisation: 'other', team: 'x', namespaces: ['theirs'], giteaOrganisation: 'theirs' },
  ]
  const out = projectOwnership('anvita', [{ slug: 'shop', xrName: 'shop', teams: ['web'] }], xrs, new Set(['web']))
  assertEquals(out.map((p) => [p.project, p.giteaOrganisation]), [['old', undefined], ['shop', 'shop']])
})
