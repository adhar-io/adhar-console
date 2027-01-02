import { assertEquals, assertMatch } from 'jsr:@std/assert@1'
import { environmentOfTeam } from './environment-team.ts'

const envs = [{ namespace: 'adhar-dev' }, { namespace: 'pariksha-dev' }, { namespace: 'dev' }, { namespace: 'adhar-system' }, {}]
const shown = (lens: Parameters<typeof environmentOfTeam>[0]) => envs.filter((e) => environmentOfTeam(lens, e)).map((e) => e.namespace ?? '-')

Deno.test('a team sees its projects\' environments; the Platform Team also the platform\'s own', () => {
  const platform = { filtering: true, projectNames: new Set(['adhar']), namespaces: new Set(['adhar', 'adhar-dev']), platformTeam: true }
  assertEquals(shown(platform), ['adhar-dev', 'dev', 'adhar-system'])
  assertEquals(shown({ filtering: true, projectNames: new Set(['pariksha']), namespaces: new Set(['pariksha-dev']), platformTeam: false }), ['pariksha-dev'])
  assertEquals(shown({ filtering: false, projectNames: new Set(), namespaces: new Set() }).length, 5)
})

Deno.test('the Environments view filters through environmentOfTeam', async () => {
  const src = await Deno.readTextFile(new URL('../views/environments.tsx', import.meta.url))
  assertMatch(src, /\.filter\(\(e\) => environmentOfTeam\(team, e\)\)/)
})
