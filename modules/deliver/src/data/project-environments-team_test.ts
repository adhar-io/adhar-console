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
