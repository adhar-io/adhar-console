import { useMemo } from 'react'
import { PLATFORM_ORG, type TeamProject, useTeamProjects } from '@adhar/shell-ui'
import type { ProjectRef } from './dora-sources.ts'
import { useDecideParams } from './params.ts'
import { PLATFORM, projectOfNamespace } from './cost.ts'

/**
 * The scope every Decide page reads: the console's team lens (a filter, not a
 * boundary — see shell-ui `team-scope.tsx`) narrowed further by an optional
 * `?project=` and a `?range=`.
 */

export const RANGES = [
  { id: '7d', label: '7 days', days: 7 },
  { id: '30d', label: '30 days', days: 30 },
  { id: '90d', label: '90 days', days: 90 },
] as const

export type RangeId = (typeof RANGES)[number]['id']

export function rangeOf(id: string | undefined): (typeof RANGES)[number] {
  return RANGES.find((r) => r.id === id) ?? RANGES[1]
}

export interface DecideScope {
  team: string
  filtering: boolean
  /** Projects visible in the lens (all projects when not filtering). */
  projects: TeamProject[]
  total: number
  ready: boolean
  /** `?project=` when it is one of `projects`. */
  project: string
  /** Project slugs in scope, or null for "everything" (no team lens, no project). */
  inScope: Set<string> | null
  refs: ProjectRef[]
  teamsOf(project: string): string[]
  matches(project: string): boolean
  /**
   * Whether a namespace's cost counts (namespaceInScope): never another
   * organisation's; with a team or project, only theirs.
   */
  keepNamespace(ns: string): boolean
  range: (typeof RANGES)[number]
  label: string
}

/**
 * Which project names a Decide page counts (pure; tested in `scope_test.ts`).
 *
 * Deploys, runs and alerts are read cluster-wide and name their project by
 * console slug, control-plane name or Argo CD project, and the platform's own
 * packages by no project at all (''). So:
 * - `?project=`: that one.
 * - a team: its projects under any of their names, and for the platform
 *   organisation's Platform Team the platform's own ('');
 * - no team: the organisation's projects (any name) and, in the platform
 *   organisation, the platform's own — never another organisation's, which
 *   the unscoped view counted until 2027-01-02. Everything while unknown.
 * `inScope` stays what the pages read as "narrowed" (null with no team).
 */
export function decideMatcher(input: {
  project: string
  filtering: boolean
  ready: boolean
  projects: readonly Pick<TeamProject, 'slug' | 'xrName' | 'argoProject'>[]
  org?: string | null
  orgProjectNames?: ReadonlySet<string> | null
  platformTeam?: boolean
}): { inScope: Set<string> | null; matches(project: string): boolean } {
  const names = (ps: typeof input.projects) => new Set(ps.flatMap((p) => [p.slug, p.xrName, p.argoProject]).filter((v): v is string => Boolean(v)).map((v) => v.toLowerCase()))
  if (input.project) {
    const one = new Set([input.project])
    return { inScope: one, matches: (p) => one.has(p) }
  }
  if (input.filtering) {
    const mine = names(input.projects)
    const inScope = new Set(input.projects.map((p) => p.slug))
    return { inScope, matches: (p) => (p ? inScope.has(p) || mine.has(p.toLowerCase()) : Boolean(input.platformTeam)) }
  }
  if (!input.ready || !input.orgProjectNames) return { inScope: null, matches: () => true }
  const org = new Set([...names(input.projects), ...[...input.orgProjectNames].map((v) => v.toLowerCase())])
  const platformOrg = !input.org || input.org === PLATFORM_ORG
  return { inScope: null, matches: (p) => (p ? org.has(p.toLowerCase()) : platformOrg) }
}

export function useDecideScope(): DecideScope {
  const tp = useTeamProjects()
  const params = useDecideParams()
  const range = rangeOf(params.range)
  // useTeamProjects returns fresh arrays every render; key the memo on content.
  const key = `${tp.ready}|${tp.filtering}|${tp.team}|${tp.total}|${tp.org ?? ''}|${tp.platformTeam}|${tp.orgProjectNames ? [...tp.orgProjectNames].sort().join('+') : '?'}|${
    tp.projects.map((p) => `${p.slug}:${p.xrName ?? ''}:${p.argoProject ?? ''}:${(p.teams ?? []).join('+')}`).join(',')
  }|${[...tp.foreignNamespaces].sort().join('+')}`
  const foreign = tp.foreignNamespaces
  return useMemo(() => {
    const project = params.project && (!tp.ready || tp.projects.some((p) => p.slug === params.project)) ? params.project : ''
    const { inScope, matches } = decideMatcher({
      project,
      filtering: tp.filtering,
      ready: tp.ready,
      projects: tp.projects,
      org: tp.org,
      orgProjectNames: tp.orgProjectNames,
      platformTeam: tp.platformTeam,
    })
    const refs: ProjectRef[] = tp.projects.map((p) => ({ slug: p.slug, argoProject: p.argoProject, teams: p.teams ?? [] }))
    const teams = new Map(refs.map((r) => [r.slug, r.teams]))
    const label = project ? `project ${project}` : tp.filtering ? `team ${tp.team}` : 'all projects'
    return {
      team: tp.team,
      filtering: tp.filtering,
      projects: tp.projects,
      total: tp.total,
      ready: tp.ready,
      project,
      inScope,
      refs,
      teamsOf: (p: string) => teams.get(p) ?? [],
      matches,
      keepNamespace: (ns: string) => namespaceInScope({ inScope, matches, foreign }, ns),
      range,
      label,
    }
  }, [key, params.project, range])
}

/**
 * Whether a namespace's spend counts on a Decide page (pure; `scope_test.ts`).
 *
 * Never another organisation's: the Adhar organisation's staff read OpenCost
 * for the whole cluster, so with no team selected the cost panels summed every
 * tenant's namespaces (2027-01-02); `foreign` is what the server says belongs
 * to other organisations (shell-ui useTeamProjects). With a team or project
 * selected, only the namespaces of its projects, never the platform's.
 */
export function namespaceInScope(
  scope: { inScope: ReadonlySet<string> | null; matches(project: string): boolean; foreign: ReadonlySet<string> },
  ns: string,
): boolean {
  if (scope.foreign.has(ns)) return false
  if (!scope.inScope) return true
  const p = projectOfNamespace(ns)
  return p !== PLATFORM && scope.matches(p)
}
