import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { routeLinkTarget } from './route-link.tsx'

/**
 * A console href is split for the router; everything else stays a plain
 * anchor. `<Link to="/deliver?section=apps">` — the whole string as a pathname
 * — is the bug this exists to make impossible.
 */

Deno.test('a console href becomes a pathname plus search', () => {
  assertEquals(routeLinkTarget('/deliver?section=apps&app=shop'), { to: '/deliver', search: { section: 'apps', app: 'shop' } })
  assertEquals(routeLinkTarget('/platform'), { to: '/platform', search: {} })
  assertEquals(routeLinkTarget('/catalog?entity=component%3Ashop&tab=deploy'), { to: '/catalog', search: { entity: 'component:shop', tab: 'deploy' } })
})

Deno.test('a hash is kept apart from the search', () => {
  assertEquals(routeLinkTarget('/changelog#release-notes'), { to: '/changelog', search: {}, hash: 'release-notes' })
  assertEquals(routeLinkTarget('/help?pattern=gitops#top'), { to: '/help', search: { pattern: 'gitops' }, hash: 'top' })
})

Deno.test('anything that is not a console page is left to the browser', () => {
  for (const href of ['https://adhar.io', 'mailto:a@b.io', '#release-notes', '//evil.io/x', '/\\evil.io', '/api/diagnostics', '/api', 'deliver?section=apps', '?clusters', '']) {
    assertEquals(routeLinkTarget(href), null, href)
  }
})
