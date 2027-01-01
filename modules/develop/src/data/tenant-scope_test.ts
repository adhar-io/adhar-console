import { assertEquals } from 'jsr:@std/assert@1'
import { candidateNamespaces, inNamespaceScope, namespaceScope, scopeApplications, scopeList, scopeProjects } from './tenant-scope.ts'

const project = (name: string, envs: string[]) => ({ metadata: { name }, status: { environments: envs.map((e) => ({ name: e, namespace: `${name}-${e}` })) } })
// Organisation adhar: the Platform Team's `adhar`, Pariksha's `pariksha`. Organisation acme: `acme-web`.
const PROJECTS = [project('adhar', ['dev']), project('pariksha', ['dev', 'prod']), project('acme-web', ['dev'])]
const org = new Set(['adhar', 'pariksha'])
const noTeam = { filtering: false, projectNames: org, namespaces: new Set<string>(), orgProjectNames: org }
const pariksha = { filtering: true, projectNames: new Set(['pariksha']), namespaces: new Set(['pariksha', 'pariksha-dev', 'pariksha-prod']), orgProjectNames: org }
const names = (ps: { metadata: { name: string } }[]) => ps.map((p) => p.metadata.name)

Deno.test('only the organisation\'s projects, and of those only the team\'s', () => {
  assertEquals(names(scopeProjects(PROJECTS, noTeam).mine), ['adhar', 'pariksha'])
  assertEquals(names(scopeProjects(PROJECTS, pariksha).mine), ['pariksha'])
  assertEquals(names(scopeProjects(PROJECTS, pariksha).org), ['adhar', 'pariksha'])
  // A team that owns nothing sees nothing.
  assertEquals(scopeProjects(PROJECTS, { ...pariksha, projectNames: new Set() }).mine, [])
  // Ownership unknown: nothing to narrow by.
  assertEquals(names(scopeProjects(PROJECTS, { ...noTeam, orgProjectNames: null }).mine), ['adhar', 'pariksha', 'acme-web'])
})

Deno.test('applications follow their project', () => {
  const app = (project?: string) => ({ spec: { parameters: { project } } })
  const apps = [app('adhar'), app('pariksha'), app('acme-web'), app()]
  assertEquals(scopeApplications(apps, pariksha).map((a) => a.spec.parameters.project), ['pariksha'])
  assertEquals(scopeApplications(apps, noTeam).map((a) => a.spec.parameters.project), ['adhar', 'pariksha'])
  assertEquals(scopeApplications(apps, { ...noTeam, orgProjectNames: null }).length, 4)
})

Deno.test('with a team, only its namespaces; without, anything but another organisation\'s', () => {
  const team = namespaceScope(PROJECTS, pariksha)
  assertEquals(['pariksha-dev', 'pariksha-prod', 'adhar-dev', 'dev', 'acme-web-dev', undefined].map((n) => inNamespaceScope(team, n)), [true, true, false, false, false, false])
  const all = namespaceScope(PROJECTS, noTeam)
  assertEquals(['pariksha-dev', 'adhar-dev', 'dev', 'acme-web', 'acme-web-dev', undefined].map((n) => inNamespaceScope(all, n)), [true, true, true, false, false, true])
})

Deno.test('the platform\'s environments are candidates only with no team selected', () => {
  assertEquals(candidateNamespaces(['pariksha-dev'], ['dev', 'prod'], undefined, true), ['pariksha-dev'])
  assertEquals(candidateNamespaces(['pariksha-dev'], ['dev', 'prod'], 'mine', false), ['pariksha-dev', 'dev', 'prod', 'mine'])
})

Deno.test('a cluster-wide list keeps only what the scope shows', () => {
  const item = (namespace?: string) => ({ metadata: { namespace } })
  const list = { items: [item('pariksha-dev'), item('adhar-dev'), item('acme-web-dev')], scope: 'cluster', namespaces: ['pariksha-dev', 'adhar-dev', 'acme-web-dev'] }
  assertEquals(scopeList(list, namespaceScope(PROJECTS, pariksha))?.items.map((i) => i.metadata.namespace), ['pariksha-dev'])
  assertEquals(scopeList(list, namespaceScope(PROJECTS, pariksha))?.namespaces, ['pariksha-dev'])
  assertEquals(scopeList(list, namespaceScope(PROJECTS, noTeam))?.items.length, 2)
  assertEquals(scopeList(undefined, namespaceScope(PROJECTS, noTeam)), undefined)
})
