import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { DEFAULT_NAV, type NavItem } from './nav-tree.tsx'
import { destinationOf, hasActiveDescendant, isItemActive } from './nav-item.tsx'

/**
 * One URL lights one row — over the shipped sidebar, every destination.
 *
 * Kubernetes and Batch & Workflows are both groups at `/platform`; a group used
 * to match the URL itself whenever it named no section, so bare /platform (where
 * clicking either header went) lit both. These walk every row, every page a
 * category row owns, every bare module URL and an unknown section, and check
 * that exactly one leaf row and exactly one top-level entry are lit, and that a
 * group header lands on a page inside its own group.
 */

const TOP: NavItem[] = DEFAULT_NAV.flatMap((s) => s.items)
const flatten = (items: NavItem[]): NavItem[] => items.flatMap((i) => [i, ...flatten(i.children ?? [])])
const ALL = flatten(TOP)
const LEAVES = ALL.filter((i) => !i.children?.length && i.to)

function lit(pathname: string, search: Record<string, unknown>) {
  const leaves = LEAVES.filter((i) => isItemActive(i, pathname, search)).map((i) => i.id)
  const tops = TOP.filter((i) => isItemActive(i, pathname, search) || hasActiveDescendant(i, pathname, search)).map((i) => i.id)
  return { leaves, tops }
}

const urlOf = (to: string, section?: string) => ({ pathname: to, search: section ? { section } : {} })

Deno.test('every row, and every page a row owns, lights that row alone', () => {
  for (const row of LEAVES) {
    if (row.crossLink) continue
    for (const section of [row.search, ...(row.alsoActiveFor ?? [])]) {
      const { pathname, search } = urlOf(row.to!, section)
      const { leaves, tops } = lit(pathname, search)
      assertEquals(leaves, [row.id], `${row.to}?section=${section}`)
      assertEquals(tops.length, 1, `${row.to}?section=${section} lit ${tops.join(', ')}`)
    }
  }
})

Deno.test('a bare module URL and an unknown section light the module default, and only it', () => {
  const tos = [...new Set(ALL.filter((i) => i.children?.length).map((i) => i.to!))]
  for (const to of tos) {
    const def = LEAVES.filter((i) => i.to === to && i.sectionDefault)
    assertEquals(def.length, 1, `${to} needs exactly one default row`)
    for (const section of [undefined, 'zz-no-such-section']) {
      const { pathname, search } = urlOf(to, section)
      const { leaves, tops } = lit(pathname, search)
      assertEquals(leaves, [def[0].id], `${to}${section ? `?section=${section}` : ''}`)
      assertEquals(tops.length, 1, `${to}${section ? `?section=${section}` : ''} lit ${tops.join(', ')}`)
    }
  }
})

Deno.test('Kubernetes and Batch & Workflows are never lit together', () => {
  for (const section of [undefined, 'dashboard', 'workflows', 'batch', 'batch-queues', 'workflow-schedules', 'deployments', 'catalog']) {
    const { pathname, search } = urlOf('/platform', section)
    const { tops } = lit(pathname, search)
    assert(!(tops.includes('platform-root') && tops.includes('platform-workflows')), `section=${section}: ${tops.join(', ')}`)
  }
  assertEquals(lit('/platform', { section: 'workflow-schedules' }).leaves, ['platform.workflows'])
})

Deno.test('a group header lands on a page inside its own group', () => {
  for (const group of ALL.filter((i) => i.children?.length && i.to)) {
    const dest = destinationOf(group)
    const { pathname, search } = urlOf(dest.to, dest.search)
    const { tops, leaves } = lit(pathname, search)
    assertEquals(leaves.length, 1, `${group.id} → ${dest.to}?${dest.search}`)
    assert(flatten(group.children!).some((c) => c.id === leaves[0]), `${group.id} lands on ${leaves[0]}, outside the group`)
    if (TOP.includes(group)) assertEquals(tops, [group.id])
  }
  assertEquals(destinationOf(TOP.find((i) => i.id === 'platform-workflows')!), { to: '/platform', search: 'workflows' })
  assertEquals(destinationOf(TOP.find((i) => i.id === 'platform-root')!), { to: '/platform', search: 'dashboard' })
})
