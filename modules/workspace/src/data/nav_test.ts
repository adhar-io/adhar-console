import { assert, assertEquals } from 'jsr:@std/assert@1'
import { dirname, fromFileUrl, join, resolve } from 'jsr:@std/path@^1.0.0'
import { SETTINGS_CATEGORIES } from '@adhar/shell-ui'
import { inAppLink } from './nav.ts'

/**
 * The settings pages and the links out of them: every `?section=` the shared
 * registry (the sidebar's rows, this page's tabs) names is a page home.tsx
 * serves, and every in-app link in the module opens a section that exists.
 */

const HERE = dirname(fromFileUrl(import.meta.url))
const SRC = resolve(HERE, '..')
const ROOT = resolve(SRC, '../../..')

function sectionUnion(file: string): string[] {
  const src = Deno.readTextFileSync(join(ROOT, file))
  const m = /type Section =\s*((?:\s*\|\s*'[a-z0-9-]+')+)/.exec(src)
  assert(m, `${file}: no Section union`)
  return [...m[1].matchAll(/'([a-z0-9-]+)'/g)].map((x) => x[1])
}

const SERVED: Record<string, Set<string>> = {
  settings: new Set(sectionUnion('modules/workspace/src/home.tsx')),
  // `chaos` and `performance` are loaded by the host under Deliver.
  deliver: new Set([...sectionUnion('modules/deliver/src/home.tsx'), 'chaos', 'performance']),
}

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const e of Deno.readDirSync(dir)) {
    const p = join(dir, e.name)
    if (e.isDirectory) out.push(...sourceFiles(p))
    else if (/\.tsx?$/.test(e.name) && !/_test\.tsx?$/.test(e.name)) out.push(p)
  }
  return out
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '')
}

Deno.test('every settings section in the shared registry is a page this module serves', () => {
  for (const c of SETTINGS_CATEGORIES) {
    for (const id of c.sections) assert(SERVED.settings.has(id), `${c.label}: no settings page "${id}"`)
  }
})

Deno.test('no source file holds a dead link or one to a section that does not exist', () => {
  const bad: string[] = []
  for (const file of sourceFiles(SRC)) {
    const src = stripComments(Deno.readTextFileSync(file))
    const rel = file.slice(ROOT.length + 1)
    for (const m of src.matchAll(/\/(settings|deliver)\?section=([a-z0-9-]+)/g)) {
      if (!SERVED[m[1]].has(m[2])) bad.push(`${rel}: /${m[1]}?section=${m[2]} — no such section`)
    }
    for (const m of src.matchAll(/\/(platform|develop|define|design|discover|decide)\?section=/g)) bad.push(`${rel}: ${m[0]}… — add /${m[1]} to this test's SERVED before linking there`)
    for (const m of src.matchAll(/href[=:]\s*\{?\s*['"`](\?[^'"`]*)['"`]/g)) bad.push(`${rel}: href "${m[1]}" — write the full path`)
    for (const m of src.matchAll(/href=(?:"#?"|\{'#?'\})/g)) bad.push(`${rel}: dead ${m[0]}`)
    for (const m of src.matchAll(/<a\s[^>]*?href=(?:["']|\{['"`])\/(?!api\/)[^>]*>/g)) bad.push(`${rel}: ${m[0].slice(0, 80)} — use inAppLink()`)
  }
  assertEquals(bad, [])
})

Deno.test('an in-app link keeps its href and takes over only a plain left click', () => {
  const link = inAppLink('/deliver?section=policy')
  assertEquals(link.href, '/deliver?section=policy')
  const click = (over: Record<string, unknown>) => {
    let prevented = false
    link.onClick({ button: 0, preventDefault: () => { prevented = true }, ...over })
    return prevented
  }
  assertEquals(click({ metaKey: true }), false)
  assertEquals(click({ button: 1 }), false)
  assertEquals(click({}), true)
})
