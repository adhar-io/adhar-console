import { assertEquals } from 'jsr:@std/assert@1'
import { applicationsInScope } from './tenant-apps.ts'

const app = (name: string, project?: unknown) => ({ metadata: { name }, spec: { parameters: { project } } })
const APPS = [app('console', 'adhar'), app('exam', 'pariksha'), app('shop', 'acme-web'), app('loose')]
const org = new Set(['adhar', 'pariksha'])
const names = (as: { metadata: { name: string } }[]) => as.map((a) => a.metadata.name)

Deno.test('only the selected organisation\'s applications', () => {
  assertEquals(names(applicationsInScope(APPS, { filtering: false, projectNames: org, namespaces: new Set(), orgProjectNames: org })), ['console', 'exam'])
})

Deno.test('with a team, only its projects\' applications, and none when it owns none', () => {
  const lens = { filtering: true, projectNames: new Set(['pariksha']), namespaces: new Set<string>(), orgProjectNames: org }
  assertEquals(names(applicationsInScope(APPS, lens)), ['exam'])
  assertEquals(applicationsInScope(APPS, { ...lens, projectNames: new Set() }), [])
})

Deno.test('while the organisation\'s projects are unknown, nothing is narrowed', () => {
  assertEquals(applicationsInScope(APPS, { filtering: false, projectNames: new Set(), namespaces: new Set(), orgProjectNames: null }).length, 4)
})
