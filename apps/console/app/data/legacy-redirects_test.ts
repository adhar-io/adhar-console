import { assertEquals } from 'jsr:@std/assert@1'
import { legacyRedirect } from './legacy-redirects.ts'

Deno.test('moved pages redirect to their new home', () => {
  assertEquals(legacyRedirect('platform', { section: 'ci' }), { to: '/develop', search: { section: 'builds' } })
  assertEquals(legacyRedirect('develop', { section: 'codebuilder' }), { to: '/design', search: { section: 'builder' } })
  assertEquals(legacyRedirect('platform', { section: 'chaos' }), { to: '/deliver', search: { section: 'chaos' } })
})

Deno.test('deep-link params survive where the page itself moved', () => {
  assertEquals(legacyRedirect('develop', { section: 'performance', run: 'ns/r1' }), { to: '/deliver', search: { section: 'performance', run: 'ns/r1' } })
  assertEquals(legacyRedirect('deliver', { section: 'functions', fn: 'x' }), { to: '/develop', search: { section: 'functions', fn: 'x' } })
  assertEquals(legacyRedirect('platform', { section: 'ci', run: 'ns/r1' }), { to: '/develop', search: { section: 'builds', run: 'ns/r1' } })
  assertEquals(
    legacyRedirect('platform', { section: 'chaos', tab: 'gamedays', gameday: 'ns/g1' }),
    { to: '/deliver', search: { section: 'chaos', tab: 'gamedays', gameday: 'ns/g1' } },
  )
})

Deno.test('current homes are left alone', () => {
  for (const [phase, section] of [['deliver', 'performance'], ['deliver', 'chaos'], ['develop', 'builds'], ['develop', 'functions'], ['platform', undefined]] as const) {
    assertEquals(legacyRedirect(phase, { section }), null)
  }
})

Deno.test('Batch moved from Develop to Platform → Batch & Workflows, its old view a tab of its own', () => {
  assertEquals(legacyRedirect('develop', { section: 'batch' }), { to: '/platform', search: { section: 'batch' } })
  assertEquals(
    legacyRedirect('develop', { section: 'batch', view: 'tonight', job: 'prod/importer' }),
    { to: '/platform', search: { section: 'batch-tonight', job: 'prod/importer' } },
  )
})

Deno.test('Automation moved from Define to Platform → Batch & Workflows, its project kept', () => {
  assertEquals(legacyRedirect('define', { section: 'automation' }), { to: '/platform', search: { section: 'automation' } })
  assertEquals(legacyRedirect('define', { section: 'automation', project: 'p1' }), { to: '/platform', search: { section: 'automation', project: 'p1' } })
  assertEquals(legacyRedirect('platform', { section: 'automation' }), null)
})
