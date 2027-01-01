import { assert, assertEquals } from 'jsr:@std/assert@^1'
import { K8S_CATEGORIES, XR_FAMILIES, xrSectionsOf } from '@adhar/shell-ui'
import { CATEGORY_TAB_ICON, categoryTabIconName, ICON_NAMES, tabInitial } from './category-tab-icons.ts'

/** Every tab row the Platform category pages draw: `[row, tab ids]`. */
const ROWS: Array<[string, string[]]> = [
  ...K8S_CATEGORIES.map((c) => [`Kubernetes / ${c.label}`, c.pages.map((p) => p.id)] as [string, string[]]),
  ...XR_FAMILIES.map((f) => [`Adhar Resources / ${f.label}`, xrSectionsOf(f.id).map((s) => s.id)] as [string, string[]]),
]

Deno.test('category tabs: every tab of every row has an icon', () => {
  assert(ROWS.length >= 13)
  for (const [row, ids] of ROWS) {
    assert(ids.length > 0, `${row} has no tabs`)
    for (const id of ids) assert(categoryTabIconName(id), `${row}: tab "${id}" has no icon`)
  }
})

Deno.test('category tabs: no two tabs of one row share an icon', () => {
  for (const [row, ids] of ROWS) {
    const seen = new Map<string, string>()
    for (const id of ids) {
      const icon = categoryTabIconName(id)!
      assert(!seen.has(icon), `${row}: "${id}" and "${seen.get(icon)}" both use ${icon}`)
      seen.set(icon, id)
    }
  }
})

Deno.test('category tabs: the lookup names only drawn icons and no tab that is gone', () => {
  const names = new Set<string>(ICON_NAMES)
  const ids = new Set(ROWS.flatMap(([, list]) => list))
  for (const [id, icon] of Object.entries(CATEGORY_TAB_ICON)) {
    assert(names.has(icon), `${id} → unknown icon ${icon}`)
    assert(ids.has(id), `${id} is not a tab of any category`)
  }
  assertEquals(new Set(ICON_NAMES).size, ICON_NAMES.length)
})

Deno.test('category tabs: a kind no registry names falls back to its initial', () => {
  assertEquals(categoryTabIconName('xrd-widgets'), undefined)
  assertEquals(categoryTabIconName('constructor'), undefined)
  assertEquals(tabInitial('Widgets'), 'W')
  assertEquals(tabInitial('  9 lives'), '9')
  assertEquals(tabInitial(undefined), '?')
})
