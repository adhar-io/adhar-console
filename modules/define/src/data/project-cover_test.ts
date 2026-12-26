import { assertEquals } from 'jsr:@std/assert@1'
import { coverImageUrl, decodeEmoji, emojiPatch, encodeEmoji, identifierProblem, projectEmoji, projectIconColor } from './project-cover.ts'

Deno.test('decodeEmoji reads Plane code points and passes glyphs through', () => {
  assertEquals(decodeEmoji('128640'), '🚀')
  assertEquals(decodeEmoji('9917-65039'), '⚽️')
  assertEquals(decodeEmoji('🛰️'), '🛰️')
  assertEquals(decodeEmoji('rocket'), undefined)
  assertEquals(decodeEmoji(''), undefined)
  assertEquals(decodeEmoji(null), undefined)
})

Deno.test('projectEmoji prefers an emoji-mode logo_props, else the emoji field', () => {
  assertEquals(projectEmoji({ logo_props: { in_use: 'emoji', emoji: { value: '127775' } }, emoji: '128640' }), '🌟')
  assertEquals(projectEmoji({ emoji: '128640' }), '🚀')
  assertEquals(projectEmoji({ logo_props: { in_use: 'icon', icon: { name: 'home', color: '#6d28d9' } } }), undefined)
  assertEquals(projectIconColor({ logo_props: { in_use: 'icon', icon: { name: 'home', color: '#6d28d9' } } }), '#6d28d9')
})

Deno.test('an emoji saved through the public API survives the icon logo Plane assigned at create', () => {
  // The public API drops logo_props on PATCH, so after saving 🚀 Plane returns
  // the new `emoji` beside the random icon it gave the project when created.
  const saved = { emoji: '🚀', logo_props: { in_use: 'icon', icon: { name: 'home', color: '#6d28d9' } } }
  assertEquals(projectEmoji(saved), '🚀')
  assertEquals(projectIconColor(saved), undefined)
  assertEquals(projectEmoji({ ...saved, emoji: null }), undefined)
  assertEquals(projectIconColor({ logo_props: { in_use: 'icon', icon: { color: 'red;background:url(x)' } } }), undefined)
})

Deno.test('coverImageUrl routes Plane paths through the proxy', () => {
  assertEquals(coverImageUrl({ cover_image_url: '/api/assets/v2/static/abc/' }), '/api/svc/plane/api/assets/v2/static/abc/')
  assertEquals(coverImageUrl({ cover_image_asset: 'abc' }), '/api/svc/plane/api/assets/v2/static/abc/')
  assertEquals(coverImageUrl({ cover_image: 'https://images.unsplash.com/photo-1?w=1' }), 'https://images.unsplash.com/photo-1?w=1')
  assertEquals(coverImageUrl({ cover_image: 'https://plane.example.io/api/assets/v2/static/x/' }, 'https://plane.example.io/'), '/api/svc/plane/api/assets/v2/static/x/')
  assertEquals(coverImageUrl({ cover_image_url: '', cover_image: null }), undefined)
  assertEquals(coverImageUrl({ cover_image: 'javascript:alert(1)' }), undefined)
  assertEquals(coverImageUrl(undefined), undefined)
})

Deno.test('emoji patch writes both of Plane\'s logo forms and round-trips', () => {
  assertEquals(encodeEmoji('⚽️'), '9917-65039')
  assertEquals(decodeEmoji(encodeEmoji('🛰️')), '🛰️')
  assertEquals(emojiPatch('🚀'), { emoji: '🚀', logo_props: { in_use: 'emoji', emoji: { value: '128640', url: '' } } })
  assertEquals(projectEmoji(emojiPatch('🚀')), '🚀')
  assertEquals(emojiPatch('  '), { emoji: null, logo_props: {} })
})

Deno.test('project identifiers: capitals and digits, letter first, at most 12', () => {
  assertEquals(identifierProblem('CON2'), null)
  for (const bad of ['', 'con', '2CON', 'A-B', 'ABCDEFGHIJKLM']) assertEquals(typeof identifierProblem(bad), 'string', bad)
})
