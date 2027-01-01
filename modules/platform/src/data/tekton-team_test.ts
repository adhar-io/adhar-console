import { assertEquals } from 'jsr:@std/assert@1'
import { runOfTeam } from './tekton-team.ts'

const run = (labels: Record<string, string>, namespace = 'adhar-system') => ({ metadata: { namespace, labels } })
const lens = { filtering: true, projectNames: new Set(['pariksha']), namespaces: new Set(['pariksha-dev']), giteaOrgs: new Set(['pariksha']) }

Deno.test('a team sees its projects\' CI runs, whoever\'s namespace they run in', () => {
  const live = run({ 'tekton.dev/pipeline': 'app-ci', 'adhar.io/organisation': 'adhar', 'adhar.io/repo-owner': 'pariksha', 'triggers.tekton.dev/trigger': 'app-push-project-pariksha' })
  assertEquals(runOfTeam(live, lens), true)
  assertEquals(runOfTeam(run({ 'triggers.tekton.dev/trigger': 'app-push-project-pariksha' }), lens), true)
  assertEquals(runOfTeam(run({ 'adhar.io/repo-owner': 'pariksha' }), lens), true)
  assertEquals(runOfTeam(run({ 'adhar.io/project': 'pariksha' }), lens), true)
  assertEquals(runOfTeam(run({}, 'pariksha-dev'), lens), true)
})

Deno.test('another team\'s runs and the platform\'s releases stay out; nothing is hidden with no team', () => {
  const other = run({ 'adhar.io/repo-owner': 'adhar', 'triggers.tekton.dev/trigger': 'app-push-adhar' })
  const release = run({ 'tekton.dev/pipeline': 'release-adhar-kit' })
  assertEquals([runOfTeam(other, lens), runOfTeam(release, lens), runOfTeam(run({ 'triggers.tekton.dev/trigger': 'app-push-project-shop' }), lens)], [false, false, false])
  assertEquals(runOfTeam(release, { ...lens, filtering: false }), true)
})
