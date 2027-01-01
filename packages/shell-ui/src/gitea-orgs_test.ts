import { assertEquals } from 'jsr:@std/assert@^1'
import { giteaOrgsOfProjects, giteaOrgsOfProjectXRs } from './gitea-orgs.ts'

Deno.test('giteaOrgsOfProjects: owners and recorded projects name the organisations', () => {
  assertEquals(
    giteaOrgsOfProjects({ items: [{ giteaOrg: 'anvita' }, {}], owners: [{ project: 'shop', giteaOrganisation: 'shop' }, { project: 'old' }] }),
    ['shop', 'anvita'],
  )
  assertEquals(giteaOrgsOfProjects(null), [])
})

Deno.test('giteaOrgsOfProjectXRs: only the projects of the caller\'s organisation', () => {
  const body = {
    items: [
      { spec: { parameters: { organisation: 'anvita' } }, status: { giteaOrganisation: 'shop' } },
      { spec: { parameters: { organisation: 'other' } }, status: { giteaOrganisation: 'theirs' } },
      { metadata: { labels: { 'adhar.io/organisation': 'anvita' } }, status: { giteaOrganisation: 'labs' } },
      { spec: { parameters: { organisation: 'anvita' } }, status: {} },
      { status: { giteaOrganisation: 'platform-proj' } },
    ],
  }
  assertEquals(giteaOrgsOfProjectXRs(body, 'anvita'), ['shop', 'labs'])
  assertEquals(giteaOrgsOfProjectXRs(body, 'adhar'), ['platform-proj'])
})
