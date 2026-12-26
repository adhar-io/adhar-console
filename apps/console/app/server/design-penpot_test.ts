import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { camelize, pagesOf, penpotLinks, slugify, teamsFor } from './design-penpot.ts'

const Z = '00000000-0000-0000-0000-000000000000'
const P1 = 'a1b2c3d4-0000-4000-8000-000000000001'
const P2 = 'b1b2c3d4-0000-4000-8000-000000000002'
const B1 = 'c1b2c3d4-0000-4000-8000-000000000003'
const R1 = 'd1b2c3d4-0000-4000-8000-000000000004'

Deno.test('camelize turns kebab names into camelCase but keeps UUID keys', () => {
  const out = camelize({ 'team-id': 1, 'is-shared?': true, data: { 'pages-index': { [P1]: { name: 'Home' } } } })
  assertEquals(out, { teamId: 1, isShared: true, data: { pagesIndex: { [P1]: { name: 'Home' } } } })
})

Deno.test('teamsFor narrows to the organisation team; staff see all', () => {
  const teams = [
    { id: '1', name: 'Default', isDefault: true },
    { id: '2', name: 'Acme Corp' },
    { id: '3', name: 'globex' },
  ]
  assertEquals(teamsFor(teams, { slug: 'acme-corp', name: 'Acme Corp' }, false).map((t) => t.id), ['2'])
  assertEquals(teamsFor(teams, { slug: 'globex', name: 'Globex Inc' }, false).map((t) => t.id), ['3'])
  assertEquals(teamsFor(teams, null, false), [])
  assertEquals(teamsFor(teams, null, true).length, 3)
  assertEquals(slugify('  Acme  Corp! '), 'acme-corp')
})

Deno.test('penpotLinks builds workspace and viewer addresses', () => {
  const l = penpotLinks('https://penpot.example.com/', { id: 'f', teamId: 't', pageId: 'p' })
  assertEquals(l.workspace, 'https://penpot.example.com/#/workspace?team-id=t&file-id=f&page-id=p')
  assertEquals(l.view, 'https://penpot.example.com/#/view?file-id=f&page-id=p&section=interactions&index=0')
  assertEquals(penpotLinks('', { id: 'f' }).workspace, '')
})

Deno.test('pagesOf keeps page order and lists top-level boards only', () => {
  const data = camelize({
    pages: [P2, P1],
    'pages-index': {
      [P1]: { name: 'Home', objects: { [Z]: { id: Z, type: 'frame', 'parent-id': Z }, [B1]: { id: B1, name: 'Desktop', type: 'frame', 'parent-id': Z, width: 1440, height: 900 }, [R1]: { id: R1, type: 'rect', 'parent-id': B1 } } },
      [P2]: { name: 'Cover', objects: {} },
    },
  })
  assertEquals(pagesOf(data), [
    { id: P2, name: 'Cover', boards: [] },
    { id: P1, name: 'Home', boards: [{ id: B1, name: 'Desktop', width: 1440, height: 900 }] },
  ])
  assertEquals(pagesOf(undefined), [])
})
