import { assertEquals, assertMatch } from 'jsr:@std/assert@1'
import { isPlatformTeam, PLATFORM_ORG, PLATFORM_REPOS as LENS_PLATFORM_REPOS, PLATFORM_TEAM } from '../../../../packages/shell-ui/src/team-lens.ts'
import { PLATFORM_REPOS } from './catalog-platform-repos.ts'
import { PLATFORM_ORG_SLUG } from '../server/tenancy/org-access.ts'
import { DEFAULT_TEAM_SLUG } from '../server/tenancy/defaults.ts'

// The browser decides "the Platform Team is selected" from the organisation
// the projects endpoint names; the server seeds that organisation and team.
// If either side renamed its half, adhar-kit and adhar-ui would vanish from
// Develop → Builds and Repositories again for the very team that owns them.
Deno.test('the lens\'s platform organisation and team are the ones the server seeds', () => {
  assertEquals([PLATFORM_ORG, PLATFORM_TEAM], [PLATFORM_ORG_SLUG, DEFAULT_TEAM_SLUG])
  assertEquals(isPlatformTeam(PLATFORM_ORG_SLUG, DEFAULT_TEAM_SLUG), true)
})

Deno.test('the lens and the catalog agree on which repositories are the platform\'s', () => {
  assertEquals([...LENS_PLATFORM_REPOS].sort(), [...PLATFORM_REPOS].sort())
})

Deno.test('the projects list names its organisation, which the team lens reads', async () => {
  const handlers = await Deno.readTextFile(new URL('../server/workspace/handlers.ts', import.meta.url))
  assertMatch(handlers, /async function listProjects[\s\S]*?return json\(\{[\s\S]*?\borg: ctx\.org\.slug,/)
  const scope = await Deno.readTextFile(new URL('../../../../packages/shell-ui/src/team-scope.tsx', import.meta.url))
  assertMatch(scope, /setOrg\(body\.org \?\? null\)/)
  assertMatch(scope, /const platformTeam = lens\.filtering && isPlatformTeam\(org, team\)/)
  const git = await Deno.readTextFile(new URL('../../../../modules/develop/src/data/git.ts', import.meta.url))
  assertMatch(git, /platformTeam: team\.platformTeam/)
})
