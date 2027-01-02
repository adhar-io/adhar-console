import { useEffect, useState } from 'react'
import { useTeamScope } from './selection-store.ts'
import { isPlatformTeam, teamGiteaOrgs, teamNamespaces, teamProjectLens, teamProjectNames } from './team-lens.ts'

/**
 * Applying the active team as a lens over what a view shows.
 *
 * **A default view, not a hard boundary.** The console narrows what it displays
 * to the team you are working in, and always offers a way to see everything.
 * It does not, and must not, decide what you are *allowed* to see: real
 * isolation is enforced by Kubernetes RBAC against the signed-in user (every
 * cluster read is impersonated) and by the Keycloak groups behind it. A console
 * filter that looked like an access boundary would be security theatre — it
 * would suggest a guarantee it cannot make, while hiding things people
 * legitimately need and have permission to see. What it does promise is that a
 * list narrowed to a team holds only that team's services: a team that owns no
 * project sees none, and the view says so (see `team-lens.ts`).
 *
 * The chain it relies on already exists in the data model:
 *
 *     Team ──< Project (`ProjectDoc.teams`) ──< App (`spec.project` == `argoProject`)
 *
 * so an app belongs to a team transitively, through the project that owns it.
 */

export interface TeamProject {
  id: string
  slug: string
  name: string
  teams: string[]
  argoProject?: string
  xrName?: string
  giteaOrg?: string
  harborProject?: string
}

export interface TeamProjects {
  /** True when a team is selected and the organization's projects are known (or still loading). */
  filtering: boolean
  team: string
  /** Projects owned by the active team — possibly none; all projects when not filtering. */
  projects: TeamProject[]
  /** Argo CD AppProject names for those projects — the link from team to app. */
  argoProjects: Set<string>
  /**
   * Control-plane names of the team's projects (every project of the
   * organization when not filtering): what to match applications by.
   */
  projectNames: Set<string>
  /**
   * Namespaces of the team's projects (of every project of the organization
   * when not filtering): what to match runs, reports and resources by.
   */
  namespaces: Set<string>
  /** Gitea organisations holding only the team's repositories (none with no team): teamGiteaOrgs. */
  giteaOrgs: Set<string>
  /**
   * The platform organisation's Platform Team is selected (isPlatformTeam): it
   * also owns the platform's own repositories and library releases.
   */
  platformTeam: boolean
  /** Slug of the selected organisation, as the projects endpoint names it; null until known. */
  org: string | null
  /**
   * Other organisations' namespaces and Harbor projects (the server reads the
   * namespaces' labels: tenancy/foreign-scope.ts); empty until known, so
   * nothing is hidden meanwhile. See `ofAnotherOrganisation`.
   */
  foreignNamespaces: Set<string>
  foreignHarborProjects: Set<string>
  /** Control-plane names of every project of the organization; null until known (or when unreadable). */
  orgProjectNames: Set<string> | null
  /** Changes only when the lens does: a memo key (the sets are fresh every render). */
  key: string
  /** Total projects in the organization, for "showing N of M" copy. */
  total: number
  ready: boolean
  /** Still reading the projects: a team's list is not empty yet, just unknown. */
  loading: boolean
}

/**
 * Projects owned by the active team, and the Argo CD projects they map to.
 *
 * Fetched once per mount from the same endpoint Workspace uses; small enough
 * (a tenant's project list) that a shared cache would cost more than it saves.
 */
export function useTeamProjects(): TeamProjects {
  const { team, filtering } = useTeamScope()
  const [all, setAll] = useState<TeamProject[]>([])
  const [owners, setOwners] = useState<Array<{ project: string; teams: string[]; namespaces?: string[]; giteaOrganisation?: string | null }>>([])
  const [org, setOrg] = useState<string | null>(null)
  const [foreign, setForeign] = useState<{ namespaces: string[]; harborProjects: string[] }>({ namespaces: [], harborProjects: [] })
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    fetch('/api/workspace/projects', {
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return res.json()
      })
      .then((body: { org?: string; foreign?: { namespaces?: string[]; harborProjects?: string[] }; items?: TeamProject[]; owners?: Array<{ project: string; teams: string[]; namespaces?: string[]; giteaOrganisation?: string | null }> }) => {
        if (cancelled) return
        setAll(body.items ?? [])
        setOwners(body.owners ?? [])
        setOrg(body.org ?? null)
        setForeign({ namespaces: body.foreign?.namespaces ?? [], harborProjects: body.foreign?.harborProjects ?? [] })
        setReady(true)
      })
      .catch(() => {
        // No database, or not signed in. An unavailable project list must not
        // blank a view — it just means there is nothing to narrow by.
        if (!cancelled) setFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const projectNames = teamProjectNames(owners, filtering ? team : '')
  const namespaces = teamNamespaces(owners, filtering ? team : '')
  // A record can name a team that is gone; the server's `owners` says who owns it now.
  const owned = (p: TeamProject) => projectNames.has(p.xrName ?? p.argoProject ?? p.slug)
  const lens = teamProjectLens(all.map((p) => (filtering && owned(p) ? { ...p, teams: [...new Set([...(p.teams ?? []), team])] } : p)), team, filtering && !failed)
  const scoped = lens.projects
  const platformTeam = lens.filtering && isPlatformTeam(org, team)
  return {
    filtering: lens.filtering,
    team,
    projects: scoped,
    argoProjects: new Set(scoped.map((p) => p.argoProject).filter((v): v is string => Boolean(v))),
    projectNames,
    namespaces,
    giteaOrgs: teamGiteaOrgs(owners, filtering ? team : ''),
    platformTeam,
    org,
    foreignNamespaces: new Set(foreign.namespaces),
    foreignHarborProjects: new Set(foreign.harborProjects),
    orgProjectNames: ready ? teamProjectNames(owners, '') : null,
    key: `${org ?? ''}|${foreign.namespaces.length}:${foreign.harborProjects.length}|${lens.filtering ? team : ''}|${platformTeam}|${ready}|${[...projectNames].sort().join(',')}|${[...namespaces].sort().join(',')}|${[...teamGiteaOrgs(owners, filtering ? team : '')].sort().join(',')}`,
    total: all.length,
    ready,
    loading: !ready && !failed,
  }
}
