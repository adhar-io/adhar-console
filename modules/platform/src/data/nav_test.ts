import { assert, assertEquals } from 'jsr:@std/assert@1'
import { dirname, fromFileUrl, join, resolve } from 'jsr:@std/path@^1.0.0'
import { BATCH_WORKFLOWS_PAGES, K8S_CATEGORIES, k8sPageOf, SETTINGS_CATEGORIES, XR_SECTION_BY_ID } from '@adhar/shell-ui'
import { QUICK_START } from './dashboard-links.ts'
import { exploreHref, inAppLink, isInAppHref, platformHref } from './nav.ts'

/**
 * Every in-app link the Platform module writes must open a page that exists.
 *
 * The dashboard's bottom row once linked to `?clusters`, `?nodes`… — no
 * `section=` key, so every link went nowhere. Two checks stop that class:
 * the dashboard's own links against the registries the sidebar is built from,
 * and a scan of the module's source for any `/<phase>?section=<id>` literal
 * (or a bare `?…` href) against the sections each phase actually serves.
 */

const HERE = dirname(fromFileUrl(import.meta.url))
const SRC = resolve(HERE, '..')
const ROOT = resolve(SRC, '../../..')

/** The `type Section = | 'a' | 'b'` union of a module's home.tsx. */
function sectionUnion(file: string): string[] {
  const src = Deno.readTextFileSync(join(ROOT, file))
  const m = /type Section =\s*((?:\s*\|\s*'[a-z0-9-]+')+)/.exec(src)
  assert(m, `${file}: no Section union`)
  return [...m[1].matchAll(/'([a-z0-9-]+)'/g)].map((x) => x[1])
}

const k8sIds = K8S_CATEGORIES.flatMap((c) => c.pages.map((p) => p.id))
const k8sAliases = K8S_CATEGORIES.flatMap((c) => c.pages.flatMap((p) => p.aliases ?? []))

/** What each phase serves: its module's own sections, plus the ones the host routes to another module. */
const SERVED: Record<string, Set<string>> = {
  platform: new Set([...sectionUnion('modules/platform/src/home.tsx'), ...k8sIds, ...k8sAliases, ...Object.keys(XR_SECTION_BY_ID), ...BATCH_WORKFLOWS_PAGES.map((p) => p.id)]),
  // `chaos` (platform/Chaos) and `performance` (develop/Performance) are loaded by the host under Deliver.
  deliver: new Set([...sectionUnion('modules/deliver/src/home.tsx'), 'chaos', 'performance']),
  // `builds` (platform/Builds) is loaded by the host under Develop.
  develop: new Set([...sectionUnion('modules/develop/src/home.tsx'), 'builds']),
  settings: new Set(SETTINGS_CATEGORIES.flatMap((c) => [...c.sections])),
  catalog: new Set(['browse', 'create']),
}

/** Pages that moved: a link to the old home works only through the host's redirect, so new code must not write one. */
const MOVED = new Set(['platform:ci', 'platform:chaos', 'develop:batch', 'develop:workers', 'develop:performance', 'develop:codebuilder', 'deliver:functions'])

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const e of Deno.readDirSync(dir)) {
    const p = join(dir, e.name)
    if (e.isDirectory) {
      if (e.name !== 'testdata' && e.name !== 'corpus') out.push(...sourceFiles(p))
    } else if (/\.tsx?$/.test(e.name) && !/_test\.tsx?$/.test(e.name)) out.push(p)
  }
  return out
}

/** Comments say where a page used to live; only code is checked. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '')
}

Deno.test('the dashboard quick-start links each open a real Platform page', () => {
  assert(QUICK_START.length > 0)
  for (const g of QUICK_START) {
    for (const l of g.links) {
      assert(SERVED.platform.has(l.section), `${g.title} → ${l.label}: no Platform section "${l.section}"`)
      // The page itself, not a retired id that only resolves through an alias.
      assert(!k8sAliases.includes(l.section), `${g.title} → ${l.label}: "${l.section}" is a retired id; link to "${k8sPageOf(l.section)?.id}"`)
      assert(!MOVED.has(`platform:${l.section}`), `${g.title} → ${l.label}: "${l.section}" moved out of Platform`)
      // In the sidebar's registries, or one of the module's own always-there pages.
      assert(k8sIds.includes(l.section) || XR_SECTION_BY_ID[l.section] || l.section === 'catalog' || l.section === 'marketplace' || l.section === 'shell', `${g.title} → ${l.label}: "${l.section}" has no sidebar home`)
      assertEquals(platformHref(l.section), `/platform?section=${l.section}`)
    }
  }
})

Deno.test('no source file links to a section its phase does not serve', () => {
  const bad: string[] = []
  for (const file of sourceFiles(SRC)) {
    const src = stripComments(Deno.readTextFileSync(file))
    const rel = file.slice(ROOT.length + 1)
    for (const m of src.matchAll(/\/(platform|deliver|develop|settings|catalog)\?section=([a-z0-9-]+)/g)) {
      if (!SERVED[m[1]].has(m[2])) bad.push(`${rel}: /${m[1]}?section=${m[2]} — no such section`)
      if (MOVED.has(`${m[1]}:${m[2]}`)) bad.push(`${rel}: /${m[1]}?section=${m[2]} — that page moved`)
    }
    // A query-only href (`?nodes`, `?section=x`) depends on the page it is on, and reloads it.
    for (const m of src.matchAll(/href[=:]\s*\{?\s*['"`](\?[^'"`]*)['"`]/g)) bad.push(`${rel}: href "${m[1]}" — use platformHref()`)
    for (const m of src.matchAll(/href=(?:"#?"|\{'#?'\})/g)) bad.push(`${rel}: dead ${m[0]}`)
    // An in-app anchor is followed in place (inAppLink), never a bare href that reloads the console.
    for (const m of src.matchAll(/<a\s[^>]*?href=(?:["']|\{['"`])\/(?!api\/)[^>]*>/g)) bad.push(`${rel}: ${m[0].slice(0, 80)} — use inAppLink()`)
    // Section ids passed to the helpers.
    for (const m of src.matchAll(/platformHref\(\s*'([a-z0-9-]+)'/g)) if (!SERVED.platform.has(m[1])) bad.push(`${rel}: platformHref('${m[1]}') — no such section`)
    for (const m of src.matchAll(/deliverHref\(\s*'([a-z0-9-]+)'/g)) if (!SERVED.deliver.has(m[1])) bad.push(`${rel}: deliverHref('${m[1]}') — no such section`)
  }
  assertEquals(bad, [])
})

Deno.test('hrefs carry the section key and encode their params', () => {
  assertEquals(platformHref('nodes'), '/platform?section=nodes')
  assertEquals(platformHref('explore', { kind: 'pods', obj: undefined }), '/platform?section=explore&kind=pods')
  assertEquals(exploreHref('ingresses.networking.k8s.io', { namespace: 'shop', name: 'web' }), '/platform?section=explore&kind=ingresses.networking.k8s.io&obj=shop%2Fweb')
  assertEquals(exploreHref('ClusterPolicy', { name: 'require-labels' }), '/platform?section=explore&kind=ClusterPolicy&obj=require-labels')
  // No kind, no object: Explore itself.
  assertEquals(exploreHref(undefined, { name: 'x' }), '/platform?section=explore')
  assertEquals(new URLSearchParams(exploreHref('pods', { namespace: 'a', name: 'b' }).split('?')[1]).get('obj'), 'a/b')
})

Deno.test('only console pages are followed in place', () => {
  assert(isInAppHref('/platform?section=explore'))
  assert(isInAppHref('/deliver?section=scans&tab=review'))
  assert(!isInAppHref('https://kyverno.io/policies/'))
  assert(!isInAppHref('//evil.example/x'))
  assert(!isInAppHref('/api/diagnostics'))
})

Deno.test('an in-app link keeps its href and takes over only a plain left click', () => {
  const link = inAppLink('/platform?section=nodes')
  assertEquals(link.href, '/platform?section=nodes')
  const click = (over: Record<string, unknown>) => {
    let prevented = false
    link.onClick({ button: 0, preventDefault: () => { prevented = true }, ...over })
    return prevented
  }
  // New tab / new window / download / middle click stay the browser's.
  assertEquals(click({ metaKey: true }), false)
  assertEquals(click({ ctrlKey: true }), false)
  assertEquals(click({ shiftKey: true }), false)
  assertEquals(click({ altKey: true }), false)
  assertEquals(click({ button: 1 }), false)
  assertEquals(click({ defaultPrevented: true }), false)
  // A plain click is taken over (no history here, so nothing else happens).
  assertEquals(click({}), true)
})
