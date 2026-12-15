import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { fullscreenSupported, isFullscreen, toggleFullscreen } from './fullscreen-button.tsx'

// deno-lint-ignore no-explicit-any
function fakeDoc(over: Record<string, unknown> = {}): any {
  // deno-lint-ignore no-explicit-any
  const doc: any = {
    fullscreenEnabled: true,
    fullscreenElement: null,
    calls: [] as string[],
    documentElement: {
      requestFullscreen() {
        doc.calls.push('request')
        doc.fullscreenElement = doc.documentElement
        return Promise.resolve()
      },
    },
    exitFullscreen() {
      doc.calls.push('exit')
      doc.fullscreenElement = null
      return Promise.resolve()
    },
    ...over,
  }
  return doc
}

Deno.test('fullscreen: enters on the document element, then exits', async () => {
  const doc = fakeDoc()
  assert(fullscreenSupported(doc))
  assertEquals(isFullscreen(doc), false)
  assertEquals(await toggleFullscreen(doc), true)
  assertEquals(await toggleFullscreen(doc), false)
  assertEquals(doc.calls, ['request', 'exit'])
})

Deno.test('fullscreen: falls back to the webkit-prefixed API', async () => {
  // deno-lint-ignore no-explicit-any
  const doc: any = { webkitFullscreenEnabled: true, webkitFullscreenElement: null, calls: [] as string[] }
  doc.documentElement = { webkitRequestFullscreen() { doc.calls.push('request'); doc.webkitFullscreenElement = doc.documentElement } }
  doc.webkitExitFullscreen = () => { doc.calls.push('exit'); doc.webkitFullscreenElement = null }
  assert(fullscreenSupported(doc))
  assertEquals(await toggleFullscreen(doc), true)
  assertEquals(await toggleFullscreen(doc), false)
  assertEquals(doc.calls, ['request', 'exit'])
})

Deno.test('fullscreen: a refused request leaves the state unchanged and does not throw', async () => {
  const doc = fakeDoc()
  doc.documentElement.requestFullscreen = () => Promise.reject(new TypeError('Permissions check failed'))
  assertEquals(await toggleFullscreen(doc), false)
})

Deno.test('fullscreen: unsupported when the document forbids it', () => {
  assertEquals(fullscreenSupported(fakeDoc({ fullscreenEnabled: false })), false)
  assertEquals(fullscreenSupported(undefined), false)
})
