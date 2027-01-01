import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { type TeamLensState, teamOwns, useGiteaOrg, useTeamProjects } from '@adhar/shell-ui'

/**
 * The team lens for the Overview widgets (pure predicates tested in
 * `team-filter_test.ts`, the hook below binds them to the selected team).
 *
 * Every widget on the Overview read the whole install: with the Pariksha team
 * selected, the Deliver tile still counted the Platform Team's applications,
 * the incident list showed platform alerts and the CI panels every build
 * (2027-01-01). A widget's data belongs to a team through one of:
 *
 *   - an Argo CD application's `spec.project` (the control-plane project name);
 *   - the namespace something lives in (the team's projects' namespaces);
 *   - a PipelineRun's `adhar.io/project`, else its `adhar.io/repo-owner` (a
 *     project's own Gitea organisation is named after the project), else its
 *     namespace — app-ci runs all live in adhar-system, so that alone says nothing;
 *   - a repository's Gitea owner, against the Gitea organisations the team's
 *     projects keep their repositories in.
 *
 * What none of those ties to a project (a platform package, a cluster alert,
 * a run of a platform pipeline) is nobody's service and stays out while a team
 * is selected; with no team selected everything shows, as before. This is a
 * display lens, not an access boundary (see shell-ui `team-scope.tsx`).
 */

/** The lens plus the Gitea side: the team's repository owners (null while unknown). */
export interface TeamFilterState extends TeamLensState {
  /** Gitea organisations holding the team's projects' repositories; null = unknown, narrow nothing. */
  giteaOrgs: ReadonlySet<string> | null
  /** The tenancy organisation's own Gitea organisation: a repository named without an owner lives there. */
  home: string
}

export function ownsArgoApp(lens: TeamLensState, app: { spec?: { project?: string } }): boolean {
  return teamOwns(lens, { project: app.spec?.project })
}

export function ownsNamespace(lens: TeamLensState, namespace: string | null | undefined): boolean {
  return teamOwns(lens, { namespace })
}

/** An alert or metric sample, by the namespace its labels name. */
export function ownsLabels(lens: TeamLensState, labels: Record<string, string | undefined> | null | undefined): boolean {
  return teamOwns(lens, { namespace: labels?.namespace ?? labels?.exported_namespace })
}

export function ownsRun(lens: TeamLensState, run: { labels?: Record<string, string> | null; namespace?: string | null }): boolean {
  const l = run.labels ?? {}
  return teamOwns(lens, { project: l['adhar.io/project'] }) ||
    teamOwns(lens, { project: l['adhar.io/repo-owner'] }) ||
    teamOwns(lens, { namespace: run.namespace })
}

/** `owner/name`, or a bare name in the home organisation (how the Overview's repo lists name repositories). */
export function repoOwner(repo: string, home: string): string {
  const i = repo.indexOf('/')
  return i > 0 ? repo.slice(0, i) : home
}

export function ownsRepo(f: TeamFilterState, repo: string | null | undefined): boolean {
  if (!f.filtering || !f.giteaOrgs) return true
  return Boolean(repo && f.giteaOrgs.has(repoOwner(repo, f.home)))
}

/**
 * The Gitea organisations of `team`'s projects: a project's own organisation
 * (`status.giteaOrganisation`), else the tenancy organisation's, where every
 * project kept its repositories before projects had their own.
 */
export function teamGiteaOrgs(
  owners: readonly { project: string; teams: string[]; giteaOrganisation?: string }[],
  team: string,
  home: string,
): Set<string> {
  return new Set(owners.filter((o) => o.teams.includes(team)).map((o) => o.giteaOrganisation || home))
}

/** A Plane project the way the Overview reads it, with the console's per-project settings. */
export interface PlaneProjectRef {
  id: string
  external_source?: string | null
  external_id?: string | null
}
export interface PlaneProjectMeta {
  adharProject?: string | null
  teams?: string[]
}

/**
 * Whether the team owns a Plane project, by the same rule Define applies
 * (modules/define/src/data/team-plane-projects.ts, which the host cannot
 * import): the teams its settings name, else the platform project it is linked
 * to — the one chosen in its settings ("not linked" = nobody's), else the one
 * the platform created it for (`external_id`). `teamSlugs` are the console
 * slugs of the team's projects, which is what a chosen link records.
 */
export function ownsPlaneProject(
  lens: TeamLensState,
  p: PlaneProjectRef,
  meta: PlaneProjectMeta | undefined,
  team: string,
  teamSlugs: ReadonlySet<string>,
): boolean {
  if (!lens.filtering) return true
  if (meta?.teams?.includes(team)) return true
  if (meta?.adharProject === null) return false
  const chosen = meta?.adharProject
  if (chosen) return teamSlugs.has(chosen) || lens.projectNames.has(chosen)
  return p.external_source === 'adhar' && Boolean(p.external_id) && lens.projectNames.has(p.external_id!)
}

/* ───────────────────────── the hook ───────────────────────── */

interface Owners {
  owners?: Array<{ project: string; teams: string[]; giteaOrganisation?: string }>
}

/**
 * The selected team's predicates for the Overview widgets, stable while the
 * lens is (keyed on `team.key`, since `useTeamProjects` hands out fresh sets
 * every render).
 */
export function useTeamFilter() {
  const team = useTeamProjects()
  const home = useGiteaOrg()
  // The repository owners need the projects' Gitea organisations, which only
  // the ownership list carries.
  const owners = useQuery({
    queryKey: ['overview', 'team-filter', 'owners'],
    queryFn: async (): Promise<Owners> => {
      const res = await fetch('/api/workspace/projects', { credentials: 'same-origin', headers: { accept: 'application/json' } })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return await res.json() as Owners
    },
    enabled: team.filtering,
    staleTime: 60_000,
    retry: false,
  })
  const ownersKey = (owners.data?.owners ?? []).map((o) => `${o.project}:${o.giteaOrganisation ?? ''}:${o.teams.join('+')}`).join(',')
  const slugsKey = team.projects.map((p) => p.slug).sort().join(',')
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on content: the sets are fresh every render
  return useMemo(() => {
    const state: TeamFilterState = {
      filtering: team.filtering,
      projectNames: team.projectNames,
      namespaces: team.namespaces,
      giteaOrgs: owners.data ? teamGiteaOrgs(owners.data.owners ?? [], team.team, home) : null,
      home,
    }
    const slugs = new Set(team.projects.map((p) => p.slug))
    return {
      state,
      filtering: team.filtering,
      team: team.team,
      app: (a: { spec?: { project?: string } }) => ownsArgoApp(state, a),
      namespace: (ns: string | null | undefined) => ownsNamespace(state, ns),
      labels: (l: Record<string, string | undefined> | null | undefined) => ownsLabels(state, l),
      run: (r: { labels?: Record<string, string> | null; namespace?: string | null }) => ownsRun(state, r),
      repo: (name: string | null | undefined) => ownsRepo(state, name),
      plane: (p: PlaneProjectRef, meta?: PlaneProjectMeta) => ownsPlaneProject(state, p, meta, team.team, slugs),
    }
  }, [team.key, ownersKey, slugsKey, home, owners.data ? 1 : 0])
}

export type TeamFilter = ReturnType<typeof useTeamFilter>
