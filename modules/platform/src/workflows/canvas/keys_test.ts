import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { type Command, commandFor, commandIn, type KeyLike, KEYMAP } from './keys.ts'

/**
 * The keyboard (design 0029 §9 #10): every row of the help is a key that does
 * something, the new keys mean what the help says, and the keys that act on
 * the selection or move it act only from the canvas — so Tab on a toolbar
 * still moves focus, and c in the inspector is a letter.
 */

/** One press per row of the help (the Monaco row is Monaco's own and is not bound here). */
const PRESSES: Record<string, Array<[KeyLike, Command]>> = {
  'f': [[{ key: 'f' }, 'fit']],
  '/': [[{ key: '/' }, 'search']],
  'Enter': [[{ key: 'Enter' }, 'inspect']],
  'Tab / ⇧Tab': [[{ key: 'Tab' }, 'next'], [{ key: 'Tab', shiftKey: true }, 'prev']],
  '⌥ + arrows': [
    [{ key: 'ArrowLeft', altKey: true }, 'go-left'],
    [{ key: 'ArrowRight', altKey: true }, 'go-right'],
    [{ key: 'ArrowUp', altKey: true }, 'go-up'],
    [{ key: 'ArrowDown', altKey: true }, 'go-down'],
  ],
  'Arrows (⇧ ×10)': [[{ key: 'ArrowUp' }, 'nudge-up'], [
    { key: 'ArrowUp', shiftKey: true },
    'nudge-up-far',
  ]],
  'c': [[{ key: 'c' }, 'connect']],
  'Delete': [[{ key: 'Delete' }, 'remove'], [{ key: 'Backspace' }, 'remove']],
  '⌘A': [[{ key: 'a', metaKey: true }, 'select-all'], [{ key: 'a', ctrlKey: true }, 'select-all']],
  '⌘C / ⌘X / ⌘V': [[{ key: 'c', metaKey: true }, 'copy'], [{ key: 'x', metaKey: true }, 'cut'], [{
    key: 'v',
    metaKey: true,
  }, 'paste']],
  '⌘D': [[{ key: 'd', metaKey: true }, 'duplicate']],
  'g': [[{ key: 'g' }, 'group']],
  'o': [[{ key: 'o' }, 'open']],
  '⌘Z / ⇧⌘Z': [[{ key: 'z', metaKey: true }, 'undo'], [
    { key: 'z', metaKey: true, shiftKey: true },
    'redo',
  ]],
  '⌘S': [[{ key: 's', metaKey: true }, 'save']],
  '⌘↵': [[{ key: 'Enter', metaKey: true }, 'test-run']],
  'l': [[{ key: 'l' }, 'layout']],
  't': [[{ key: 't' }, 'tidy']],
  '+ / − / 0': [[{ key: '+', shiftKey: true }, 'zoom-in'], [{ key: '=' }, 'zoom-in'], [
    { key: '-' },
    'zoom-out',
  ], [{ key: '0' }, 'zoom-reset']],
  '?': [[{ key: '?', shiftKey: true }, 'help']],
  'Esc': [[{ key: 'Escape' }, 'deselect']],
}

/** Rows whose keys are handled by React Flow itself (pointer gestures), not by the page's key handler. */
const NOT_KEYS = new Set(['⇧-click, drag on the canvas', 'Space + drag', 'Ctrl+M (⌃⇧M on a Mac)'])

Deno.test('every row of the keyboard help is bound to what it says', () => {
  for (const row of KEYMAP) {
    if (NOT_KEYS.has(row.keys)) continue
    const presses = PRESSES[row.keys]
    assert(presses, `the help row "${row.keys}" has no test press: bind it or remove it`)
    for (const [k, want] of presses) {
      assertEquals(commandFor(k, false), want, `${row.keys}: ${JSON.stringify(k)}`)
    }
  }
})

Deno.test('in a text field a letter is a letter: c, g, o, Tab, 0 and ? type', () => {
  for (const key of ['c', 'g', 'o', 'Tab', '0', '?', '-', '+']) {
    assertEquals(commandFor({ key }, true), null, key)
  }
  // ⌘A selects the field's text, ⌘D is the browser's.
  assertEquals(commandFor({ key: 'a', metaKey: true }, true), null)
  assertEquals(commandFor({ key: 'd', metaKey: true }, true), null)
})

Deno.test('the selection keys act only from the canvas: Tab on a toolbar button still moves focus', () => {
  const el = (tagName: string, inCanvas: boolean) => ({
    tagName,
    closest: (s: string) => (s === '.react-flow' && inCanvas ? {} : null),
  })
  const card = el('DIV', true)
  const button = el('BUTTON', false)
  const root = { contains: (n: unknown) => n === card || n === button }
  for (
    const k of [
      { key: 'Tab' },
      { key: 'Tab', shiftKey: true },
      { key: 'c' },
      { key: 'g' },
      { key: 'o' },
      { key: 'a', metaKey: true },
      { key: 'd', metaKey: true },
      { key: 'x', metaKey: true },
      { key: 'ArrowLeft', altKey: true },
    ]
  ) {
    assertEquals(commandIn(k, button, root), null, JSON.stringify(k))
    assert(commandIn(k, card, root) !== null, JSON.stringify(k))
  }
  // View keys work wherever focus is on the page (but never inside a dialog's portal).
  assertEquals(commandIn({ key: '0' }, button, root), 'zoom-reset')
  assertEquals(commandIn({ key: '?', shiftKey: true }, button, root), 'help')
  assertEquals(commandIn({ key: '?', shiftKey: true }, el('BUTTON', false), root), null)
})

Deno.test('⌥ with anything but an arrow is not a command (it types characters on a Mac)', () => {
  assertEquals(commandFor({ key: 'c', altKey: true }, false), null)
  assertEquals(commandFor({ key: 'ArrowLeft', altKey: true, shiftKey: true }, false), null)
})

Deno.test("Tab on a button inside the canvas (the selection toolbar) is the browser's, so the toolbar can be tabbed through", () => {
  const inCanvasButton = {
    tagName: 'BUTTON',
    closest: (s: string) => (s === '.react-flow' ? {} : null),
  }
  const card = { tagName: 'DIV', closest: (s: string) => (s === '.react-flow' ? {} : null) }
  const root = { contains: () => true }
  assertEquals(commandIn({ key: 'Tab' }, inCanvasButton, root), null)
  assertEquals(commandIn({ key: 'Tab', shiftKey: true }, inCanvasButton, root), null)
  assertEquals(commandIn({ key: 'Tab' }, card, root), 'next')
})

Deno.test('Tab outside the canvas (a focusable panel, a list row) is never taken for the canvas walk', () => {
  const panel = { tagName: 'DIV', closest: () => null }
  const root = { contains: () => true }
  assertEquals(commandIn({ key: 'Tab' }, panel, root), null)
  assertEquals(commandIn({ key: 'Tab', shiftKey: true }, panel, root), null)
})

Deno.test('the canvas itself (focus returned there after a fix) counts as the canvas for step keys', () => {
  const canvasRoot = {
    tagName: 'DIV',
    closest: (s: string) => (s === '[data-designer-canvas]' ? {} : null),
  }
  const root = { contains: () => true }
  assertEquals(commandIn({ key: 'Delete' }, canvasRoot, root), 'remove')
  assertEquals(commandIn({ key: 'z', metaKey: true }, canvasRoot, root), 'undo')
})
