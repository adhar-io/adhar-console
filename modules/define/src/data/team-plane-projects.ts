/**
 * The Plane projects of the selected team (pure; tested in
 * `team-plane-projects_test.ts`).
 *
 * An organisation has ONE Plane workspace, so Plane itself lists every team's
 * projects together. Define showed all of them whatever team was selected, so
 * the Pariksha team saw the Platform Team's projects too (2027-01-01). A Plane
 * project belongs to a team the way a service does, through the platform
 * project it is linked to (`linkedAdharProject`: the link chosen in its
 * settings, else the one the platform created it for), or directly when its
 * settings name teams. Ownership of a platform project is what the server's
 * `owners` says, not the console record, which can name a team that is gone.
 *
 * Like services (`teamProjectLens`), a team that owns none sees none: there is
 * no fallback to the organisation. A project linked to nothing belongs to no
 * project team; in the platform organisation it is the platform's own, so the
 * Platform Team (shell-ui isPlatformTeam) sees it (2027-01-02).
 */
import { type AdharProjects, linkedAdharProject, type PlaneSide } from './project-adhar.ts'

export interface PlaneProjectMeta {
  adharProject?: string | null
  teams?: string[]
}

/** The teams that own one Plane project; empty when it is linked to nothing. */
export function planeProjectTeams(
  plane: PlaneSide,
  meta: PlaneProjectMeta | undefined,
  known: AdharProjects | undefined,
  organisation: string,
): string[] {
  const direct = meta?.teams ?? []
  const link = linkedAdharProject(meta?.adharProject, plane, known, organisation)
  if (!link) return [...new Set(direct)]
  const name = link.project ? (link.project.xrName ?? link.project.argoProject ?? link.slug) : link.slug
  const owner = known?.owners.find((o) => o.project === name)
  const viaProject = owner ? owner.teams : (link.project?.teams ?? [])
  return [...new Set([...direct, ...viaProject])]
}

/**
 * `projects` narrowed to those `team` owns (and, for the platform
 * organisation's Platform Team, those no team owns); every one when no team
 * is selected.
 */
export function planeProjectsOfTeam<P extends PlaneSide & { id: string }>(
  projects: readonly P[],
  metas: ReadonlyMap<string, PlaneProjectMeta>,
  known: AdharProjects | undefined,
  organisation: string,
  team: string,
  platformTeam = false,
): P[] {
  if (!team) return [...projects]
  return projects.filter((p) => {
    const teams = planeProjectTeams(p, metas.get(p.id), known, organisation)
    return teams.includes(team) || (platformTeam && teams.length === 0)
  })
}
