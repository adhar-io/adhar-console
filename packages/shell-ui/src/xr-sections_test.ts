import { assert, assertEquals } from 'jsr:@std/assert@1'
import {
  DYNAMIC_XR_SECTION_PREFIX,
  dynamicXrPlural,
  dynamicXrSectionId,
  XR_FAMILIES,
  XR_SECTIONS,
  xrFamilyFromHints,
  xrSectionsOf,
} from './xr-sections.ts'

Deno.test('every Adhar Resource page has its own id and its own kind', () => {
  const ids = XR_SECTIONS.map((s) => s.id)
  assertEquals(ids.length, new Set(ids).size)
  const plurals = XR_SECTIONS.map((s) => s.plural)
  assertEquals(plurals.length, new Set(plurals).size)
  // A curated id must never read as a derived one.
  assertEquals(ids.filter((id) => id.startsWith(DYNAMIC_XR_SECTION_PREFIX)), [])
})

Deno.test('every category has a first page — the sidebar row links to it', () => {
  for (const f of XR_FAMILIES) assert(xrSectionsOf(f.id).length > 0, `${f.id} has no pages`)
  const families = new Set(XR_FAMILIES.map((f) => f.id))
  for (const s of XR_SECTIONS) assert(families.has(s.family), `${s.id} → unknown family ${s.family}`)
})

Deno.test('a derived section id round-trips, and no other id reads as one', () => {
  assertEquals(dynamicXrPlural(dynamicXrSectionId('inferencepools')), 'inferencepools')
  assertEquals(dynamicXrPlural('xr-clusters'), undefined)
  assertEquals(dynamicXrPlural('xrd-'), undefined)
  assertEquals(dynamicXrPlural(undefined), undefined)
})

Deno.test('an uncurated kind is categorised by its XRD categories, then its name', () => {
  assertEquals(xrFamilyFromHints({ kind: 'Anything', categories: ['adhar', 'ai'] }), 'ai')
  assertEquals(xrFamilyFromHints({ kind: 'Anything', categories: ['monitoring'] }), 'observability')
  assertEquals(xrFamilyFromHints({ kind: 'InferenceEndpoint' }), 'ai')
  assertEquals(xrFamilyFromHints({ kind: 'EventStream' }), 'messaging')
  assertEquals(xrFamilyFromHints({ kind: 'Warehouse' }), 'data')
  assertEquals(xrFamilyFromHints({ kind: 'Tenant' }), 'tenancy')
  assertEquals(xrFamilyFromHints({ kind: 'Gadget' }), 'compute')
})
