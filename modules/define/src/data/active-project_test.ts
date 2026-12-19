import { assertEquals, assertNotEquals } from 'jsr:@std/assert@1'
import { activeProjectIn, activeProjectKey, settleProject } from './active-project.ts'

Deno.test('a project picked in one organisation is not opened in another', () => {
  const picked = { workspace: 'adhar', id: 'sup' }
  assertEquals(activeProjectIn(picked, 'adhar'), 'sup')
  assertEquals(activeProjectIn(picked, 'anvita'), undefined)
  assertEquals(settleProject(picked, 'anvita', ['web'], undefined)?.id, 'web')
  assertNotEquals(activeProjectKey('adhar'), activeProjectKey('anvita'))
})

Deno.test('an organisation with no projects has none selected', () => {
  assertEquals(settleProject({ workspace: 'adhar', id: 'sup' }, 'anvita', [], 'gone'), undefined)
  assertEquals(settleProject({ workspace: 'anvita', id: 'gone', restored: true }, 'anvita', [], 'gone'), undefined)
})

Deno.test('the last visit is restored at once, and dropped when the project is gone', () => {
  const restored = settleProject(undefined, 'anvita', undefined, 'web')
  assertEquals(restored, { workspace: 'anvita', id: 'web', restored: true })
  assertEquals(settleProject(restored, 'anvita', ['api', 'web'], 'web'), restored)
  assertEquals(settleProject(restored, 'anvita', ['api'], 'web')?.id, 'api')
  assertEquals(settleProject(undefined, 'anvita', undefined, undefined), undefined)
})

Deno.test('a project created just now stays selected before the list has it', () => {
  const created = { workspace: 'anvita', id: 'new' }
  assertEquals(settleProject(created, 'anvita', ['web'], 'new'), created)
})
