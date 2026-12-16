import { assert, assertEquals } from 'jsr:@std/assert@1'
import { coverSize, coverSource, coverSvg, cropRect, GALLERY, galleryUrl, linkProblem } from './cover-gallery.ts'

Deno.test('gallery covers are unique, small, and round-trip to their id', () => {
  assertEquals(new Set(GALLERY.map((g) => g.id)).size, GALLERY.length)
  assertEquals(new Set(GALLERY.map(galleryUrl)).size, GALLERY.length)
  for (const g of GALLERY) {
    const url = galleryUrl(g)
    assert(url.startsWith('data:image/svg+xml,'), g.id)
    assert(url.length < 1500, `${g.id} is ${url.length} chars`)
    assert(!/[#<>"]/.test(url.slice(19)), `${g.id} has a character a data URL must escape`)
    assertEquals(coverSource(url), { source: 'gallery', galleryId: g.id })
    assert(coverSvg(g).includes(g.from) && coverSvg(g).includes(g.to))
  }
})

Deno.test('cover source: none, upload, link, and covers Plane keeps itself', () => {
  assertEquals(coverSource(''), { source: 'none' })
  assertEquals(coverSource(null, true), { source: 'plane' })
  assertEquals(coverSource('data:image/webp;base64,AAAA'), { source: 'upload' })
  assertEquals(coverSource('data:image/svg+xml,%3Csvg/%3E'), { source: 'upload' })
  assertEquals(coverSource('https://example.com/a.jpg'), { source: 'link' })
  assertEquals(coverSource('/api/assets/v2/static/abc/'), { source: 'plane' })
})

Deno.test('links must be https web addresses', () => {
  assertEquals(linkProblem('https://example.com/a.png'), null)
  assert(linkProblem('http://example.com/a.png')?.includes('https'))
  assert(linkProblem('not a url'))
  assert(linkProblem('  '))
  assert(linkProblem(`https://example.com/${'a'.repeat(2100)}`))
})

Deno.test('uploads are centre-cropped to the cover shape and never enlarged', () => {
  assertEquals(cropRect(2400, 900, 1200, 450), { sx: 0, sy: 0, sw: 2400, sh: 900 })
  assertEquals(cropRect(3000, 900, 1200, 450), { sx: 300, sy: 0, sw: 2400, sh: 900 })
  assertEquals(cropRect(1200, 1200, 1200, 450), { sx: 0, sy: 375, sw: 1200, sh: 450 })
  assertEquals(coverSize(4000, 3000), { w: 1200, h: 450 })
  assertEquals(coverSize(600, 600), { w: 600, h: 225 })
})
