import { assertEquals } from 'jsr:@std/assert@1'
import { K8S_CATEGORIES } from '../../../../packages/shell-ui/src/k8s-sections.ts'
import { XR_SECTIONS } from '../../../../packages/shell-ui/src/xr-sections.ts'
import { BATCH_WORKFLOWS_PAGES } from '../../../../packages/shell-ui/src/batch-workflows-sections.ts'
import { SETTINGS_CATEGORIES } from '../../../../packages/shell-ui/src/settings-sections.ts'
import { isConsoleHref } from './nav.ts'

/**
 * Every link the lifecycle modules write to a console page, checked against
 * the pages that exist.
 *
 * A page is `/<phase>?section=<id>`, and a `section` nobody handles does not
 * fail: the phase quietly shows its dashboard. That is how the Platform
 * dashboard's cards came to link to `?clusters`, and how a page that moves to
 * another phase leaves its old links behind. So this reads the source of
 * Define, Design, Develop, Discover and Decide (they link to each other, so
 * they are read together, from here), collects every `(phase, section)` they
 * name, and holds each against that phase's own section list.
 */

const ROOT = new URL('../../../../', import.meta.url)
const SCANNED = ['define', 'design', 'develop', 'discover', 'decide'] as const

/** The `type Section = | 'a' | 'b'` union of a module's home.tsx. */
function homeSections(module: string): string[] {
  const src = Deno.readTextFileSync(new URL(`modules/${module}/src/home.tsx`, ROOT))
  const union = /type Section =([\s\S]*?)\n\n/.exec(src)?.[1] ?? ''
  return [...union.matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1])
}

/** Sections the host renders itself under a phase (apps/console/app/routes/$phase/index.tsx). */
const HOST_RENDERED: Record<string, string[]> = { develop: ['builds'], deliver: ['performance', 'chaos'] }

/**
 * Pages that moved (apps/console/app/data/legacy-redirects.ts). The redirect
 * keeps a bookmark working; a link in the product should name the new home.
 */
const MOVED: Record<string, string[]> = {
  develop: ['codebuilder', 'performance', 'batch', 'workers'],
  deliver: ['functions'],
  platform: ['ci', 'chaos'],
}

function validSections(): Record<string, Set<string>> {
  const out: Record<string, Set<string>> = {}
  for (const phase of ['define', 'design', 'develop', 'deliver', 'discover', 'decide', 'platform']) {
    out[phase] = new Set([...homeSections(phase), ...(HOST_RENDERED[phase] ?? [])])
  }
  for (const c of K8S_CATEGORIES) for (const p of c.pages) [p.id, ...(p.aliases ?? [])].forEach((id) => out.platform.add(id))
  for (const s of XR_SECTIONS) out.platform.add(s.id)
  for (const p of BATCH_WORKFLOWS_PAGES) out.platform.add(p.id)
  for (const [phase, ids] of Object.entries(MOVED)) for (const id of ids) out[phase].delete(id)
  out.settings = new Set([...homeSections('workspace'), ...SETTINGS_CATEGORIES.flatMap((c) => c.sections)])
  out.catalog = new Set(['browse', 'create'])
  return out
}

function* sourceFiles(dir: URL): Generator<{ path: string; text: string }> {
  for (const e of Deno.readDirSync(dir)) {
    const url = new URL(`${e.name}${e.isDirectory ? '/' : ''}`, dir)
    if (e.isDirectory) yield* sourceFiles(url)
    else if (/\.tsx?$/.test(e.name) && !/_test\.tsx?$/.test(e.name)) {
      yield { path: url.pathname.slice(ROOT.pathname.length), text: Deno.readTextFileSync(url) }
    }
  }
}

const FILES = SCANNED.flatMap((m) => [...sourceFiles(new URL(`modules/${m}/src/`, ROOT))])

const lineOf = (text: string, index: number) => text.slice(0, index).split('\n').length

/** Each helper that takes a section as its first argument, and the phase it links into. */
const SECTION_HELPERS: Record<string, string> = {
  defineHref: 'define',
  planningHref: 'define',
  designHref: 'design',
  decideHref: 'decide',
  biHref: 'decide',
  discoverHref: 'discover',
  discoverUrl: 'discover',
  goDiscover: 'discover',
}

interface Target {
  at: string
  phase: string
  section: string
}

function targets(): Target[] {
  const out: Target[] = []
  for (const f of FILES) {
    const add = (index: number, phase: string, section: string) => out.push({ at: `${f.path}:${lineOf(f.text, index)}`, phase, section })
    // '/deliver?section=apps', in a string, a template or a comment.
    for (const m of f.text.matchAll(/\/(define|design|develop|deliver|discover|decide|platform|settings|catalog)\?section=([a-z0-9-]+)/g)) add(m.index, m[1], m[2])
    // phaseHref('deliver', 'stages')
    for (const m of f.text.matchAll(/\bphaseHref\(\s*'([a-z]+)',\s*'([a-z0-9-]+)'/g)) add(m.index, m[1], m[2])
    // planningHref('releases', {}, 'deliver') names its phase last.
    for (const m of f.text.matchAll(/\bplanningHref\(\s*'([a-z0-9-]+)',\s*\{[^}]*\},\s*'([a-z]+)'/g)) add(m.index, m[2], m[1])
    for (const m of f.text.matchAll(/\b(defineHref|planningHref|designHref|decideHref|biHref|discoverHref|discoverUrl|goDiscover)\(\s*'([a-z0-9-]+)'(?!,\s*\{[^}]*\},\s*')/g)) {
      add(m.index, SECTION_HELPERS[m[1]], m[2])
    }
    // router.navigate({ to: '/develop', search: { section: 'prs', … } })
    for (const m of f.text.matchAll(/to:\s*'\/([a-z]+)',\s*search:\s*\{\s*section:\s*'([a-z0-9-]+)'/g)) add(m.index, m[1], m[2])
  }
  return out
}

Deno.test('every console link in the lifecycle modules names a page that exists', () => {
  const valid = validSections()
  const found = targets()
  // The scan must be finding links at all, or the next assertion proves nothing.
  assertEquals(found.length > 60, true, `only ${found.length} links found — the scan is broken`)
  const broken = found
    .filter((t) => !valid[t.phase]?.has(t.section))
    .map((t) => `${t.at}  /${t.phase}?section=${t.section}`)
  assertEquals(broken, [])
})

Deno.test('no link is a bare query, an empty href or "#"', () => {
  const bad: string[] = []
  for (const f of FILES) {
    // href="?clusters" / to="?section=x": relative to wherever the page is, and with no `section=` at all.
    for (const m of f.text.matchAll(/\b(?:href|to)=\{?["'`](\?[^"'`]*|#|)["'`]\}?/g)) bad.push(`${f.path}:${lineOf(f.text, m.index)}  ${m[0]}`)
    for (const m of f.text.matchAll(/\bhref:\s*["'`](\?[^"'`]*|#|)["'`]/g)) bad.push(`${f.path}:${lineOf(f.text, m.index)}  ${m[0]}`)
  }
  assertEquals(bad, [])
})

/** The opening tag at `start` (`<a …>`), up to the `>` that closes it — an arrow's `=>` does not. */
function openingTag(text: string, start: number): string {
  for (let i = start; i < text.length; i++) {
    if (text[i] === '>' && text[i - 1] !== '=') return text.slice(start, i + 1)
  }
  return text.slice(start)
}

Deno.test('an anchor to a console page routes in-app instead of reloading the console', () => {
  // <a href="/catalog?…">, <a href={`/deliver?…`}> and <a href={someHref(…)}>
  // must carry an onClick (the module's in-app click handler). A bare anchor
  // works, but reloads every remote to move one page.
  const inApp = /\bhref=(?:["']\/[a-z]|\{`\/[a-z]|\{(?:defineHref|planningHref|issuesHref|designHref|adrHref|catalogHref|prHref|commitHref|branchHref|decideHref|phaseHref|discoverHref)\()/
  const bare: string[] = []
  for (const f of FILES) {
    if (!f.path.endsWith('.tsx')) continue
    for (const m of f.text.matchAll(/<a\s/g)) {
      const tag = openingTag(f.text, m.index)
      if (!inApp.test(tag)) continue
      if (/\bonClick=/.test(tag) || /\btarget=/.test(tag) || /\bdownload\b/.test(tag)) continue
      bare.push(`${f.path}:${lineOf(f.text, m.index)}  ${tag.replace(/\s+/g, ' ').slice(0, 120)}`)
    }
  }
  assertEquals(bare, [])
})

Deno.test('isConsoleHref tells a console page from another site', () => {
  assertEquals(isConsoleHref('/catalog?section=create'), true)
  assertEquals(isConsoleHref('/deliver?section=apps&app=shop'), true)
  assertEquals(isConsoleHref('https://gitea.example/org/repo'), false)
  assertEquals(isConsoleHref('//evil.example/x'), false)
  assertEquals(isConsoleHref('vscode:extension/coder.coder-remote'), false)
  assertEquals(isConsoleHref('#diff-a'), false)
  assertEquals(isConsoleHref(''), false)
  assertEquals(isConsoleHref(undefined), false)
})
