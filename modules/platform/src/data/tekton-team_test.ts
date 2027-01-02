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
  const release = run({ 'tekton.dev/pipeline': 'release-adhar-kit', 'adhar.io/library': 'adhar-kit' })
  assertEquals([runOfTeam(other, lens), runOfTeam(release, lens), runOfTeam(run({ 'triggers.tekton.dev/trigger': 'app-push-project-shop' }), lens)], [false, false, false])
  assertEquals(runOfTeam(release, { ...lens, filtering: false }), true)
})

Deno.test('the platform organisation\'s Platform Team sees the library releases, and only those beyond its own', () => {
  // The labels a push-triggered release carries on a live cluster (2027-01-02).
  const kit = run({ 'adhar.io/library': 'adhar-kit', 'adhar.io/trigger': 'push', 'tekton.dev/pipeline': 'release-adhar-kit', 'triggers.tekton.dev/trigger': 'adhar-kit-push' })
  const ui = run({ 'adhar.io/library': 'adhar-ui', 'tekton.dev/pipeline': 'release-adhar-ui' })
  const platform = { filtering: true, projectNames: new Set<string>(), namespaces: new Set<string>(), giteaOrgs: new Set<string>(), platformTeam: true }
  assertEquals([runOfTeam(kit, platform), runOfTeam(ui, platform)], [true, true])
  assertEquals(runOfTeam(run({ 'adhar.io/repo-owner': 'pariksha', 'triggers.tekton.dev/trigger': 'app-push-project-pariksha' }), platform), false)
  assertEquals(runOfTeam(kit, { ...platform, platformTeam: false }), false)
})
