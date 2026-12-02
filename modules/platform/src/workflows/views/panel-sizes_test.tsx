import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { renderToStaticMarkup } from 'npm:react-dom@^19.2.0/server'
import {
  clamp,
  defaults,
  keySize,
  LIMITS,
  loadSizes,
  saveSizes,
  STEP,
  STEP_FAR,
  STORAGE_KEY,
  type StoreLike,
} from './panel-sizes.ts'
import { Sheet, Splitter } from './panels.tsx'

/**
 * Resizable side panels (design 0029 §9 #13): widths stay inside their
 * limits, a splitter moves by keyboard as it says, and the widths a person
 * chose come back next visit — while a blocked, full or garbled storage
 * quietly means the defaults, never an error.
 */

function memory(init: Record<string, string> = {}): StoreLike & { data: Record<string, string> } {
  const data = { ...init }
  return { data, getItem: (k) => data[k] ?? null, setItem: (k, v) => void (data[k] = v) }
}

Deno.test("widths are clamped to each panel's limits; nonsense is the default", () => {
  assertEquals(clamp('palette', 10), LIMITS.palette.min)
  assertEquals(clamp('inspector', 9999), LIMITS.inspector.max)
  assertEquals(clamp('yaml', 500.6), 501)
  assertEquals(clamp('palette', Number.NaN), LIMITS.palette.def)
})

Deno.test('a splitter by keyboard: arrows step (⇧ further), Home and End go to the limits, other keys are not its', () => {
  // The palette is on the left: → widens it. The inspector is on the right: ← widens it.
  assertEquals(keySize('palette', 240, 'ArrowRight', false, 'ArrowRight'), 240 + STEP)
  assertEquals(keySize('palette', 300, 'ArrowLeft', true, 'ArrowRight'), 300 - STEP_FAR)
  assertEquals(keySize('inspector', 320, 'ArrowLeft', false, 'ArrowLeft'), 320 + STEP)
  assertEquals(keySize('inspector', 320, 'Home', false, 'ArrowLeft'), LIMITS.inspector.min)
  assertEquals(keySize('inspector', 320, 'End', false, 'ArrowLeft'), LIMITS.inspector.max)
  assertEquals(
    keySize('palette', LIMITS.palette.max, 'ArrowRight', true, 'ArrowRight'),
    LIMITS.palette.max,
  )
  assertEquals(keySize('palette', 240, 'a', false, 'ArrowRight'), null)
})

Deno.test('widths are remembered, and a broken storage means the defaults', () => {
  const store = memory()
  saveSizes({ palette: 300, inspector: 400, yaml: 600 }, store)
  assertEquals(loadSizes(store), { palette: 300, inspector: 400, yaml: 600 })
  // Out-of-range or garbled values are clamped or ignored, one by one.
  assertEquals(loadSizes(memory({ [STORAGE_KEY]: '{"palette": 5000, "inspector": "wide"}' })), {
    ...defaults(),
    palette: LIMITS.palette.max,
  })
  assertEquals(loadSizes(memory({ [STORAGE_KEY]: 'not json' })), defaults())
  const throwing: StoreLike = {
    getItem: () => {
      throw new Error('SecurityError')
    },
    setItem: () => {
      throw new Error('QuotaExceededError')
    },
  }
  assertEquals(loadSizes(throwing), defaults())
  saveSizes(defaults(), throwing)
  assertEquals(loadSizes(undefined), defaults())
})

Deno.test('the splitter is a labelled, focusable ARIA separator that says its width; a closed sheet renders nothing', () => {
  const html = renderToStaticMarkup(
    <Splitter
      panel='palette'
      size={240}
      grows='ArrowRight'
      label='Resize the step palette'
      onSize={() => {}}
    />,
  )
  for (
    const a of [
      'role="separator"',
      'aria-orientation="vertical"',
      'aria-label="Resize the step palette"',
      `aria-valuemin="${LIMITS.palette.min}"`,
      `aria-valuemax="${LIMITS.palette.max}"`,
      'aria-valuenow="240"',
      'tabindex="0"',
    ]
  ) {
    assert(html.includes(a), `${a} in ${html}`)
  }
  assertEquals(
    renderToStaticMarkup(
      <Sheet open={false} side='left' label='Steps' onClose={() => {}}>x</Sheet>,
    ),
    '',
  )
  const open = renderToStaticMarkup(
    <Sheet open side='right' label='Inspector' onClose={() => {}}>inside</Sheet>,
  )
  assert(
    open.includes('role="dialog"') && open.includes('aria-modal="true"') &&
      open.includes('aria-label="Inspector"') && open.includes('aria-label="Close Inspector"'),
  )
})
