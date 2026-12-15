import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { DEFAULT_NAV, type NavItem } from './nav-tree.tsx'
import { flattenNav } from './assist/nav.ts'
import { K8S_CATEGORIES } from './k8s-sections.ts'
import { DYNAMIC_XR_SECTION_PREFIX, XR_SECTIONS } from './xr-sections.ts'
import { BATCH_WORKFLOWS_PAGES } from './batch-workflows-sections.ts'
import { SETTINGS_CATEGORIES } from './settings-sections.ts'

/**
 * Every link lands on a page that exists.
 *
 * The console's URL model is `/<route>?section=<id>`: the route is a file in
 * the host's `routes/`, and the section is one the page behind it serves — a
 * module's own list (`type Section` in its `home.tsx`), the shared registries
 * in this package, or a page the host draws itself. A link that names a section
 * nobody serves does not fail; the page quietly shows its dashboard, and a link
 * that drops `section=` (`/deliver?apps`) does the same. Both shipped.
 *
 * So this walks every sidebar row, every page behind a category row, every
 * command-palette entry, and every `/<route>?section=<id>` written in the host,
 * the shared packages and the modules, and checks each against what the target
 * serves. The module lists are read from the source text — importing a module's
 * `home.tsx` would pull its whole React tree into a unit test.
 */

const ROOT = new URL('../../../', import.meta.url)
const read = (path: string) => Deno.readTextFileSync(new URL(path, ROOT))

/** The quoted members of `type Section = | 'a' | 'b'` in a module's home.tsx. */
function sectionUnion(path: string): Set<string> {
  const m = /type Section =([\s\S]*?)\n\s*\n/.exec(read(path))
  assert(m, `${path}: no \`type Section\` union`)
  const ids = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1])
  assert(ids.length > 0, `${path}: empty \`type Section\` union`)
  return new Set(ids)
}

const PHASES = ['define', 'design', 'develop', 'deliver', 'discover', 'decide', 'platform'] as const

/** Sections the host draws itself, ahead of the phase's own module (routes/$phase/index.tsx). */
function hostDrawn(): Array<[string, string]> {
  const src = read('apps/console/app/routes/$phase/index.tsx')
  return [...src.matchAll(/phase === '([a-z]+)' && search\.section === '([a-z-]+)'/g)].map((m) => [m[1], m[2]])
}

/** Sections that moved: the host redirects them (data/legacy-redirects.ts), so a link to one points at an old home. */
function moved(): Array<[string, string]> {
  const src = read('apps/console/app/data/legacy-redirects.ts')
  return [...src.matchAll(/phase === '([a-z]+)' && section === '([a-z-]+)'/g)].map((m) => [m[1], m[2]])
}

const K8S_IDS = K8S_CATEGORIES.flatMap((c) => c.pages.flatMap((p) => [p.id, ...(p.aliases ?? [])]))

function buildRegistry(): Map<string, Set<string>> {
  const reg = new Map<string, Set<string>>()
  for (const phase of PHASES) reg.set(`/${phase}`, sectionUnion(`modules/${phase}/src/home.tsx`))
  const platform = reg.get('/platform')!
  for (const id of [...K8S_IDS, ...XR_SECTIONS.map((s) => s.id), ...BATCH_WORKFLOWS_PAGES.map((p) => p.id)]) platform.add(id)
  for (const [phase, section] of hostDrawn()) reg.get(`/${phase}`)!.add(section)
  for (const [phase, section] of moved()) reg.get(`/${phase}`)!.delete(section)
  reg.set('/settings', sectionUnion('modules/workspace/src/home.tsx'))
  // routes/catalog.tsx: `section: z.enum(['browse', 'create'])`.
  const catalog = /section: z\.enum\(\[([^\]]+)\]\)/.exec(read('apps/console/app/routes/catalog.tsx'))
  assert(catalog, 'routes/catalog.tsx: no section enum')
  reg.set('/catalog', new Set([...catalog[1].matchAll(/'([^']+)'/g)].map((x) => x[1])))
  return reg
}

const REGISTRY = buildRegistry()

/** Top-level host routes: `routes/help.tsx` → `/help`, `routes/auth.logout.tsx` → `/auth/logout`. */
function hostRoutes(): Set<string> {
  const out = new Set<string>(['/', ...PHASES.map((p) => `/${p}`)])
  for (const e of Deno.readDirSync(new URL('apps/console/app/routes/', ROOT))) {
    if (!e.isFile || !/\.tsx?$/.test(e.name) || /^[_$]/.test(e.name) || e.name === 'index.tsx') continue
    out.add(`/${e.name.replace(/\.tsx?$/, '').replaceAll('.', '/')}`)
  }
  return out
}

const ROUTES = hostRoutes()

/** Why `to?section=` is not a page, or null when it is one. */
function problem(to: string, section: string | undefined): string | null {
  if (!ROUTES.has(to)) return `${to} is not a route`
  if (section === undefined) return null
  const served = REGISTRY.get(to)
  if (!served) return `${to} takes no section, got "${section}"`
  if (served.has(section)) return null
  // Platform pages for kinds only the cluster names, and Workflows pages the area answers itself.
  if (to === '/platform' && (section.startsWith('workflow-') || section.startsWith(DYNAMIC_XR_SECTION_PREFIX))) return null
  return `${to} serves no section "${section}"`
}

const flatten = (items: NavItem[]): NavItem[] => items.flatMap((i) => [i, ...flatten(i.children ?? [])])
const ROWS = flatten(DEFAULT_NAV.flatMap((s) => s.items))

Deno.test('the registry is read from the modules, not empty', () => {
  for (const phase of PHASES) assert(REGISTRY.get(`/${phase}`)!.has('dashboard'), `${phase} has a dashboard`)
  assert(REGISTRY.get('/develop')!.has('builds'), 'Builds is drawn by the host under Develop')
  assert(!REGISTRY.get('/platform')!.has('ci'), 'Builds left Platform')
  assert(REGISTRY.get('/settings')!.has('organization'))
  assert(ROUTES.has('/catalog') && ROUTES.has('/auth/logout') && !ROUTES.has('/workspace'))
})

Deno.test('every sidebar row, and every page behind one, is a page its target serves', () => {
  const bad: string[] = []
  for (const row of ROWS) {
    if (!row.to) continue
    for (const section of [row.search, ...(row.alsoActiveFor ?? []), ...(row.pages ?? []).map((p) => p.id)]) {
      const why = problem(row.to, section)
      if (why) bad.push(`${row.id}: ${why}`)
    }
  }
  assertEquals(bad, [])
})

Deno.test('every command-palette entry is a page its target serves', () => {
  const bad: string[] = []
  for (const item of flattenNav(DEFAULT_NAV)) {
    assert(item.to, `${item.id} has a destination`)
    const section = item.search?.section
    assert(section === undefined || typeof section === 'string', `${item.id}: section is a string`)
    const why = problem(item.to, section as string | undefined)
    if (why) bad.push(`${item.id}: ${why}`)
  }
  assertEquals(bad, [])
})

Deno.test('every settings tab is a page the Workspace module serves', () => {
  const served = REGISTRY.get('/settings')!
  for (const c of SETTINGS_CATEGORIES) for (const s of c.sections) assert(served.has(s), `settings section "${s}" (${c.id})`)
})

/* ---------------------------------------------------------------- source scan */

const SCAN_DIRS = ['apps/console/app', 'packages/shell-ui/src', 'packages/builder/src', 'packages/platform-info/src', 'modules']
const SKIP_DIR = /^(node_modules|dist|\.output|\.vinxi|generated)$/

function* sources(dir: string): Generator<string> {
  for (const e of Deno.readDirSync(new URL(`${dir}/`, ROOT))) {
    const path = `${dir}/${e.name}`
    if (e.isDirectory) {
      if (!SKIP_DIR.test(e.name)) yield* sources(path)
    } else if (/\.(tsx?|md)$/.test(e.name) && !/_test\.tsx?$/.test(e.name) && e.name !== 'routeTree.gen.ts') {
      yield path
    }
  }
}

const ROUTE_ALT = [...PHASES, 'settings', 'catalog'].join('|')
/** `/deliver?section=apps` as written in code, Markdown or a prompt. A `${…}` section is not checked. */
const HREF = new RegExp(`(?<![\\w/.-])/(${ROUTE_ALT})\\?section=([a-z0-9-]+)(?![a-z0-9-]*\\$\\{)`, 'g')
/** `/deliver?apps` — a query with no key, which the page ignores. */
const KEYLESS = new RegExp(`['"\`(]/(${ROUTE_ALT})\\?[a-z0-9-]+['"\`)]`, 'g')
/** Prose that names a retired link on purpose (the redirect table and the notes beside it). */
const HISTORICAL = /legacy-redirects\.ts$|batch-workflows-sections\.ts$|nav-ownership\.ts$/

Deno.test('every /route?section= written in the source is a page its target serves', () => {
  const bad: string[] = []
  let seen = 0
  for (const dir of SCAN_DIRS) {
    for (const path of sources(dir)) {
      if (HISTORICAL.test(path)) continue
      const lines = read(path).split('\n')
      lines.forEach((line, i) => {
        // A comment recounting where a page used to live is not a link.
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) return
        for (const m of line.matchAll(HREF)) {
          seen++
          const why = problem(`/${m[1]}`, m[2])
          if (why) bad.push(`${path}:${i + 1}: ${why}`)
        }
        for (const m of line.matchAll(KEYLESS)) bad.push(`${path}:${i + 1}: ${m[0]} has no section= key`)
      })
    }
  }
  assert(seen > 50, `the scan found ${seen} links — it is not reading the source`)
  assertEquals(bad, [])
})
