import { assertEquals } from 'jsr:@std/assert@1'
import { teamFilter } from './project-environments.ts'

Deno.test('a team chooses between its own projects, and has none to choose when it owns none', () => {
  const options = ['adhar', 'pariksha'].map((name) => ({ name, declared: true, envCount: 3 }))
  const names = (filtering: boolean, ...slugs: string[]) => teamFilter(options, { filtering, slugs: new Set(slugs) }).map((o) => o.name)
  assertEquals(names(true, 'pariksha'), ['pariksha'])
  assertEquals(names(true, 'research'), [])
  assertEquals(names(true), [])
  assertEquals(names(false), ['adhar', 'pariksha'])
})

Deno.test('no team: the organisation\'s projects and the platform\'s environments, never another organisation\'s', () => {
  const options = ['adhar', 'pariksha', 'adhar-environments', 'acme-web'].map((name) => ({ name, declared: true, envCount: 3 }))
  const names = (org: string, orgProjectNames: Set<string> | null) => teamFilter(options, { filtering: false, slugs: new Set(), orgProjectNames, org }).map((o) => o.name)
  assertEquals(names('adhar', new Set(['adhar', 'pariksha'])), ['adhar', 'pariksha', 'adhar-environments'])
  assertEquals(names('acme', new Set(['acme-web'])), ['acme-web'])
  assertEquals(names('adhar', null).length, 4)
})

Deno.test('the project environments hook and the findings picker use the organisation and Platform Team', async () => {
  const hook = await Deno.readTextFile(new URL('./project-environments.ts', import.meta.url))
  assertEquals(/orgProjectNames: orgNames === null \? null : new Set\(orgNames \? orgNames\.split\(','\) : \[\]\),\n\s+org: team\.org,/.test(hook), true)
  const findings = await Deno.readTextFile(new URL('../views/security/findings.tsx', import.meta.url))
  assertEquals(/\|\| \(team\.platformTeam && !p\.external_id\)\) \}/.test(findings), true)
})
