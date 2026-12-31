import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { camelize, ownTeamIds, pagesOf, penpotLinks, slugify, teamsFor } from './design-penpot.ts'

const Z = '00000000-0000-0000-0000-000000000000'
const P1 = 'a1b2c3d4-0000-4000-8000-000000000001'
const P2 = 'b1b2c3d4-0000-4000-8000-000000000002'
const B1 = 'c1b2c3d4-0000-4000-8000-000000000003'
const R1 = 'd1b2c3d4-0000-4000-8000-000000000004'

Deno.test('camelize turns kebab names into camelCase but keeps UUID keys', () => {
  const out = camelize({ 'team-id': 1, 'is-shared?': true, data: { 'pages-index': { [P1]: { name: 'Home' } } } })
  assertEquals(out, { teamId: 1, isShared: true, data: { pagesIndex: { [P1]: { name: 'Home' } } } })
})

Deno.test('teamsFor narrows to the organisation team; staff see every shared team', () => {
  const teams = [
    { id: '1', name: 'Default', isDefault: true },
    { id: '2', name: 'Acme Corp' },
    { id: '3', name: 'globex' },
  ]
  assertEquals(teamsFor(teams, { slug: 'acme-corp', name: 'Acme Corp' }, false).map((t) => t.id), ['2'])
  assertEquals(teamsFor(teams, { slug: 'globex', name: 'Globex Inc' }, false).map((t) => t.id), ['3'])
  assertEquals(teamsFor(teams, null, false), [])
  assertEquals(teamsFor(teams, null, true).map((t) => t.id), ['2', '3'])
  // The console account's personal team is nobody's to join, staff included.
  assertEquals(teamsFor(teams, { slug: 'adhar', name: 'Adhar' }, true).map((t) => t.id), ['2', '3'])
  assertEquals(teamsFor([{ id: '1', name: 'Default', isDefault: true }, { id: '4', name: 'Default' }], null, true).map((t) => t.id), ['4'])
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

Deno.test('authMode: a token wins; a service account needs both email and password', async () => {
  const { authMode } = await import('./design-penpot.ts')
  assertEquals(authMode({ token: 't', email: '', password: '' }), 'token')
  assertEquals(authMode({ token: 't', email: 'a@b', password: 'p' }), 'token')
  assertEquals(authMode({ token: '', email: 'a@b', password: 'p' }), 'account')
  assertEquals(authMode({ token: '', email: 'a@b', password: '' }), null)
  assertEquals(authMode({ token: '', email: '', password: '' }), null)
})

Deno.test('sessionFrom: turns Set-Cookie headers into a Cookie header', async () => {
  const { sessionFrom } = await import('./design-penpot.ts')
  assertEquals(sessionFrom(['auth-token=abc.def; Path=/; HttpOnly; SameSite=Lax']), 'auth-token=abc.def')
  // The cookie name is configurable in Penpot: send back whatever it set.
  assertEquals(sessionFrom(['penpot-session=xyz; Path=/', 'locale=en; Path=/']), 'penpot-session=xyz; locale=en')
  assertEquals(sessionFrom(['broken']), undefined)
  assertEquals(sessionFrom([]), undefined)
})

Deno.test('membership: per team, case-insensitive; unknown without an email or a member list', async () => {
  const { membership } = await import('./design-penpot.ts')
  const members = new Map([['t1', new Set(['asha@example.test'])], ['t2', new Set(['ben@example.test'])]])
  assertEquals(membership(['t1', 't2', 't3'], members, 'Asha@Example.test'), { t1: true, t2: false, t3: null })
  assertEquals(membership(['t1'], members, undefined), { t1: null })
})

Deno.test('ownTeamIds: a person is put only in their own organisation\'s team, staff included', () => {
  const teams = [
    { id: '1', name: 'Default', isDefault: true },
    { id: '2', name: 'Adhar' },
    { id: '3', name: 'Acme Corp' },
  ]
  // Platform staff in the platform organisation see all three, but belong only in Adhar's.
  assertEquals([...ownTeamIds(teams, { slug: 'adhar', name: 'Adhar' })], ['2'])
  assertEquals([...ownTeamIds(teams, { slug: 'acme-corp', name: 'Acme Corp' })], ['3'])
  // Never the console account's personal team, and nothing without an organisation.
  assertEquals([...ownTeamIds([{ id: '1', name: 'adhar', isDefault: true }], { slug: 'adhar', name: 'Adhar' })], [])
  assertEquals([...ownTeamIds(teams, null)], [])
})
