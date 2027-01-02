import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { isPlatformRun, platformTeamOwnsRepo, type TeamLensState, teamOwns, useGiteaOrg, useTeamProjects } from '@adhar/shell-ui'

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
 * a run of a platform pipeline) is the PLATFORM's: it shows for the platform
 * organisation's Platform Team and stays out for every other team. Until
 * 2027-01-02 it was nobody's, so the Platform Team — whose project `adhar` runs
 * no app while the 86 platform packages sit in Argo CD project `default` —
 * saw an empty Deliver tile, no platform alert, scan or spend, and no library
 * release. With no team selected everything shows, as before. This is a
 * display lens, not an access boundary (see shell-ui `team-scope.tsx`).
 */

/**
 * Namespaces the platform itself runs in. Named, not matched by an `adhar-`
 * prefix: the platform organisation's console projects are `adhar-<slug>`, and
 * those are their teams'. A namespace of one of the organisation's projects is
 * never the platform's, whatever its name.
 */
const PLATFORM_NAMESPACES: ReadonlySet<string> = new Set(['adhar-system', 'adhar-environments', 'adhar-eventing', 'adhar-serving', 'local-path-storage'])

export function isPlatformNamespace(ns: string | null | undefined, orgNamespaces?: ReadonlySet<string> | null): boolean {
  if (!ns || orgNamespaces?.has(ns)) return false
  return PLATFORM_NAMESPACES.has(ns) || ns.startsWith('kube-')
}

/** The lens plus the Gitea side: the team's repository owners (null while unknown). */
export interface TeamFilterState extends TeamLensState {
  /** Gitea organisations holding the team's projects' repositories; null = unknown, narrow nothing. */
  giteaOrgs: ReadonlySet<string> | null
  /** The tenancy organisation's own Gitea organisation: a repository named without an owner lives there. */
  home: string
  /** The platform organisation's Platform Team is selected (shell-ui isPlatformTeam): it also owns the platform's own. */
  platformTeam?: boolean
  /** Namespaces of every project of the organisation, whichever team's; null while unknown. */
  orgNamespaces?: ReadonlySet<string> | null
}

/** Argo CD's `default` project is the platform's: every platform package is deployed in it. */
const PLATFORM_ARGO_PROJECT = 'default'

export function ownsArgoApp(lens: TeamFilterLens, app: { spec?: { project?: string } }): boolean {
  const project = app.spec?.project
  return teamOwns(lens, { project }) || Boolean(lens.platformTeam && (!project || project === PLATFORM_ARGO_PROJECT))
}

/** A namespace's things: the team's projects' namespaces, and for the Platform Team the platform's and the cluster's (no namespace). */
export function ownsNamespace(lens: TeamFilterLens, namespace: string | null | undefined): boolean {
  return teamOwns(lens, { namespace }) || Boolean(lens.platformTeam && (!namespace || isPlatformNamespace(namespace, lens.orgNamespaces)))
}

/** The pure predicates take the lens with the Platform Team's extras optional. */
type TeamFilterLens = TeamLensState & { platformTeam?: boolean; orgNamespaces?: ReadonlySet<string> | null }

/** An alert or metric sample, by the namespace its labels name. */
export function ownsLabels(lens: TeamFilterLens, labels: Record<string, string | undefined> | null | undefined): boolean {
  return ownsNamespace(lens, labels?.namespace ?? labels?.exported_namespace)
}

const PROJECT_TRIGGER = 'app-push-project-'

/**
 * A CI run: its project (label, else a project org's trigger), else its
 * repository's Gitea owner among the organisations only the team's projects
 * use (while those are unknown, an owner named like one of its projects), else
 * its namespace. The namespace is NEVER widened to the platform's here: every
 * organisation's app-ci runs in adhar-system. The Platform Team also owns the
 * platform's own runs (library releases).
 */
export function ownsRun(lens: TeamFilterState | TeamFilterLens, run: { labels?: Record<string, string> | null; namespace?: string | null }): boolean {
  const l = run.labels ?? {}
  const trigger = l['triggers.tekton.dev/trigger'] ?? ''
  const project = l['adhar.io/project'] || (trigger.startsWith(PROJECT_TRIGGER) ? trigger.slice(PROJECT_TRIGGER.length) : undefined)
  const owner = l['adhar.io/repo-owner']
  const orgs = 'giteaOrgs' in lens ? lens.giteaOrgs : null
  return teamOwns(lens, { project }) ||
    Boolean(owner && (orgs ? orgs.has(owner) : teamOwns(lens, { project: owner }))) ||
    teamOwns(lens, { namespace: run.namespace }) ||
    Boolean(lens.platformTeam && isPlatformRun(l))
}

/** `owner/name`, or a bare name in the home organisation (how the Overview's repo lists name repositories). */
export function repoOwner(repo: string, home: string): string {
  const i = repo.indexOf('/')
  return i > 0 ? repo.slice(0, i) : home
}

export function ownsRepo(f: TeamFilterState, repo: string | null | undefined): boolean {
  if (!f.filtering || !f.giteaOrgs) return true
  if (!repo) return false
  const owner = repoOwner(repo, f.home)
  if (f.giteaOrgs.has(owner)) return true
  const name = repo.includes('/') ? repo.slice(repo.indexOf('/') + 1) : repo
  return Boolean(f.platformTeam && platformTeamOwnsRepo({ full_name: `${owner}/${name}` }))
}

/**
 * The Gitea organisations that hold only `team`'s repositories: each of its
 * projects' own (`status.giteaOrganisation`), else the tenancy organisation's,
 * where every project kept its repositories before projects had their own —
 * unless a project of ANOTHER team keeps its repositories there too. Such a
 * shared organisation names no team (shell-ui `teamGiteaOrgs`, the rule Develop
 * → Repositories applies); counting it gave every team sharing it every
 * repository in it, the platform's packages and libraries included.
 */
export function teamGiteaOrgs(
  owners: readonly { project: string; teams: string[]; giteaOrganisation?: string }[],
  team: string,
  home: string,
): Set<string> {
  const orgOf = (o: { giteaOrganisation?: string }) => o.giteaOrganisation || home
  const shared = new Set(owners.filter((o) => !o.teams.includes(team)).map(orgOf))
  return new Set(owners.filter((o) => o.teams.includes(team)).map(orgOf).filter((g) => !shared.has(g)))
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
  owners?: Array<{ project: string; teams: string[]; namespaces?: string[]; giteaOrganisation?: string }>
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
  const ownersKey = (owners.data?.owners ?? []).map((o) => `${o.project}:${o.giteaOrganisation ?? ''}:${o.teams.join('+')}:${(o.namespaces ?? []).join('+')}`).join(',')
  const slugsKey = team.projects.map((p) => p.slug).sort().join(',')
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on content: the sets are fresh every render
  return useMemo(() => {
    const state: TeamFilterState = {
      filtering: team.filtering,
      projectNames: team.projectNames,
      namespaces: team.namespaces,
      giteaOrgs: owners.data ? teamGiteaOrgs(owners.data.owners ?? [], team.team, home) : null,
      home,
      platformTeam: team.platformTeam,
      orgNamespaces: owners.data ? new Set((owners.data.owners ?? []).flatMap((o) => o.namespaces?.length ? o.namespaces : [o.project])) : null,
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
  }, [team.key, team.platformTeam, ownersKey, slugsKey, home, owners.data ? 1 : 0])
}

export type TeamFilter = ReturnType<typeof useTeamFilter>
