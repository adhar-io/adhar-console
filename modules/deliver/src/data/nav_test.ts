import { assert, assertEquals } from 'jsr:@std/assert@1'
import { dirname, fromFileUrl, join, resolve } from 'jsr:@std/path@^1.0.0'
import { BATCH_WORKFLOWS_PAGES, K8S_CATEGORIES, SETTINGS_CATEGORIES, XR_SECTION_BY_ID } from '@adhar/shell-ui'
import { inAppLink, isInAppHref, linkProps } from './nav.ts'
import { links } from './value-stream.ts'

/**
 * Every in-app link the Deliver module writes must open a page that exists:
 * a scan of the module's source for `/<phase>?section=<id>` literals against
 * the sections each phase actually serves, so a page that moves (Builds to
 * Develop, Chaos to Deliver, Batch to Platform) fails here, not for a person.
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

/** What each phase serves: its module's own sections, plus the ones the host routes to another module. */
const SERVED: Record<string, Set<string>> = {
  platform: new Set([
    ...sectionUnion('modules/platform/src/home.tsx'),
    ...K8S_CATEGORIES.flatMap((c) => c.pages.map((p) => p.id)),
    ...Object.keys(XR_SECTION_BY_ID),
    ...BATCH_WORKFLOWS_PAGES.map((p) => p.id),
  ]),
  // `chaos` (platform/Chaos) and `performance` (develop/Performance) are loaded by the host under Deliver.
  deliver: new Set([...sectionUnion('modules/deliver/src/home.tsx'), 'chaos', 'performance']),
  // `builds` (platform/Builds) is loaded by the host under Develop.
  develop: new Set([...sectionUnion('modules/develop/src/home.tsx'), 'builds']),
  settings: new Set(SETTINGS_CATEGORIES.flatMap((c) => [...c.sections])),
  catalog: new Set(['browse', 'create']),
}

/** Pages that moved: a link to the old home works only through the host's redirect. */
const MOVED = new Set(['platform:ci', 'platform:chaos', 'develop:batch', 'develop:workers', 'develop:performance', 'develop:codebuilder', 'deliver:functions'])

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const e of Deno.readDirSync(dir)) {
    const p = join(dir, e.name)
    if (e.isDirectory) {
      if (e.name !== 'testdata') out.push(...sourceFiles(p))
    } else if (/\.tsx?$/.test(e.name) && !/_test\.tsx?$/.test(e.name)) out.push(p)
  }
  return out
}

/** Comments say where a page used to live; only code is checked. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '')
}

function problems(href: string): string[] {
  const out: string[] = []
  for (const m of href.matchAll(/\/(platform|deliver|develop|settings|catalog)\?section=([a-z0-9-]+)/g)) {
    if (!SERVED[m[1]].has(m[2])) out.push(`/${m[1]}?section=${m[2]} — no such section`)
    if (MOVED.has(`${m[1]}:${m[2]}`)) out.push(`/${m[1]}?section=${m[2]} — that page moved`)
  }
  return out
}

Deno.test('no source file links to a section its phase does not serve', () => {
  const bad: string[] = []
  for (const file of sourceFiles(SRC)) {
    const src = stripComments(Deno.readTextFileSync(file))
    const rel = file.slice(ROOT.length + 1)
    for (const p of problems(src)) bad.push(`${rel}: ${p}`)
    // A query-only href (`?stages`, `?section=x`) depends on the page it is on, and reloads it.
    for (const m of src.matchAll(/href[=:]\s*\{?\s*['"`](\?[^'"`]*)['"`]/g)) bad.push(`${rel}: href "${m[1]}" — write the full /<phase>?section= path`)
    for (const m of src.matchAll(/href=(?:"#?"|\{'#?'\})/g)) bad.push(`${rel}: dead ${m[0]}`)
    // An in-app anchor is followed in place (inAppLink / linkProps), never a bare href that reloads the console.
    for (const m of src.matchAll(/<a\s[^>]*?href=(?:["']|\{['"`])\/(?!api\/)[^>]*>/g)) bad.push(`${rel}: ${m[0].slice(0, 80)} — use inAppLink()`)
  }
  assertEquals(bad, [])
})

Deno.test('the Delivery Flow links open real pages, with the params those pages read', () => {
  const built = [
    links.repo('cart'),
    links.commit('cart', 'ab'.repeat(20)),
    links.prs('cart'),
    links.pr('cart', 7),
    links.builds(),
    links.run('ci', 'cart-build-1'),
    links.review(),
    links.registry(),
    links.stages(),
    links.releases(),
    links.environments('shop'),
    links.argo(),
    links.rollouts(),
  ]
  for (const href of built) {
    assert(isInAppHref(href), href)
    assert(/^\/(develop|deliver)\?section=[a-z-]+/.test(href), href)
    assertEquals(problems(href), [], href)
  }
  assertEquals(links.catalog('cart'), '/catalog?entity=component%3Acart')
  assertEquals(new URLSearchParams(links.run('ci', 'cart-build-1').split('?')[1]).get('run'), 'ci/cart-build-1')
  assertEquals(new URLSearchParams(links.environments('shop').split('?')[1]).get('project'), 'shop')
})

Deno.test('an in-app link keeps its href and takes over only a plain left click', () => {
  const link = inAppLink('/deliver?section=stages')
  assertEquals(link.href, '/deliver?section=stages')
  const click = (over: Record<string, unknown>) => {
    let prevented = false
    link.onClick({ button: 0, preventDefault: () => { prevented = true }, ...over })
    return prevented
  }
  assertEquals(click({ metaKey: true }), false)
  assertEquals(click({ ctrlKey: true }), false)
  assertEquals(click({ shiftKey: true }), false)
  assertEquals(click({ button: 1 }), false)
  assertEquals(click({}), true)
})

Deno.test('links out of the console are left to the browser', () => {
  assertEquals(linkProps('https://gitea.example/org/cart'), { href: 'https://gitea.example/org/cart' })
  assertEquals(typeof linkProps('/develop?section=builds').onClick, 'function')
  assert(!isInAppHref('//evil.example/x'))
  assert(!isInAppHref('/api/svc/harbor/x'))
})
