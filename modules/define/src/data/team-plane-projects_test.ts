import { assertEquals } from 'jsr:@std/assert@1'
import { planeProjectsOfTeam, planeProjectTeams } from './team-plane-projects.ts'

// The live case: organisation `adhar`, the Platform Team owns `adhar`, Pariksha owns `pariksha`,
// and Plane's one workspace also holds a project somebody made in Plane itself.
const known = {
  items: [{ slug: 'web', name: 'Web', teams: ['gone-team'], argoProject: 'adhar-web', xrName: 'adhar-web' }],
  owners: [
    { project: 'adhar', teams: ['platform'] },
    { project: 'pariksha', teams: ['pariksha'] },
    { project: 'adhar-web', teams: ['pariksha', 'platform'] },
  ],
}
const plane = (id: string, external_id: string | null, external_source: string | null = 'adhar') => ({ id, name: id, external_id, external_source })
const projects = [plane('Adhar', 'adhar'), plane('Pariksha', 'pariksha'), plane('Scratch', null, null), plane('Web', 'adhar-web')]
const ids = (team: string, metas = new Map()) => planeProjectsOfTeam(projects, metas, known, 'adhar', team).map((p) => p.id)

Deno.test('a team sees only the Plane projects of the platform projects it owns', () => {
  assertEquals(ids('pariksha'), ['Pariksha', 'Web'])
  assertEquals(ids('platform'), ['Adhar', 'Web'])
})

Deno.test('no team selected: every project of the workspace', () => {
  assertEquals(ids(''), ['Adhar', 'Pariksha', 'Scratch', 'Web'])
})

Deno.test('a team that owns nothing sees nothing, never the organisation', () => {
  assertEquals(ids('ops'), [])
})

Deno.test('ownership is the control plane\'s, not a console record naming a team that is gone', () => {
  assertEquals(ids('gone-team'), [])
})

Deno.test('the link chosen in a project\'s settings wins, and so does a direct team', () => {
  const metas = new Map([
    ['Scratch', { teams: ['ops'] }],
    ['Adhar', { adharProject: 'pariksha' }],
    ['Pariksha', { adharProject: null }],
  ])
  assertEquals(ids('ops', metas), ['Scratch'])
  assertEquals(ids('pariksha', metas), ['Adhar', 'Web'])
  // "Not linked" belongs to no team.
  assertEquals(planeProjectTeams(projects[1], { adharProject: null }, known, 'adhar'), [])
})

Deno.test('while the organisation\'s projects are unknown only direct teams count', () => {
  assertEquals(planeProjectTeams(projects[0], undefined, undefined, 'adhar'), [])
  assertEquals(planeProjectTeams(projects[0], { teams: ['platform'] }, undefined, 'adhar'), ['platform'])
})

Deno.test('the platform organisation\'s Platform Team also sees the Plane projects no team owns', () => {
  assertEquals(planeProjectsOfTeam(projects, new Map(), known, 'adhar', 'platform', true).map((p) => p.id), ['Adhar', 'Scratch', 'Web'])
  // Any other team still sees none of them.
  assertEquals(planeProjectsOfTeam(projects, new Map(), known, 'adhar', 'pariksha', false).map((p) => p.id), ['Pariksha', 'Web'])
})

Deno.test('Define\'s project list tells the lens whether the Platform Team is selected', async () => {
  const src = await Deno.readTextFile(new URL('./plane.ts', import.meta.url))
  assertEquals(/planeProjectsOfTeam\(all\.data, metaById, owned\.data, organisation, team, platformTeam\)/.test(src), true)
  assertEquals(/const \{ platformTeam \} = useTeamProjects\(\)/.test(src), true)
})
