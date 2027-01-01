/**
 * The team lens as pure functions (tested in `team-lens_test.ts`).
 *
 * The console used to say what the active-team lens hid with a banner
 * ("Showing 3 of 9 projects — scoped to platform. Show all"). That banner is
 * gone, so the lens has to be safe on its own: a narrowing that would leave a
 * view empty is not a lens, it is a blank page that looks like missing data.
 * The rule for artifacts is therefore: narrow to the team's items, and when the
 * team owns none of them, show the organization's instead. Services are the
 * exception: they belong to the team that owns their project, and a team that
 * owns none sees none (2026-12-19).
 */

/**
 * `items` narrowed by `keep` while `active`; every item when the narrowing
 * would hide all of them.
 */
export function lensOrAll<T>(items: readonly T[], keep: (item: T) => boolean, active = true): T[] {
  if (!active) return [...items]
  const mine = items.filter(keep)
  return mine.length || !items.length ? mine : [...items]
}

/**
 * The control plane's names of the projects `team` owns — what an Application's
 * `project` and an Argo CD app's `spec.project` say. A console project's slug is
 * not that name (`web` is the project `acme-web`), and matching on slugs would
 * take another organization's `web` for this team's.
 */
export function teamProjectNames(owners: readonly { project: string; teams: string[] }[], team: string): Set<string> {
  return new Set(owners.filter((o) => !team || o.teams.includes(team)).map((o) => o.project))
}

/**
 * Projects the active team owns — none when it owns none.
 *
 * Services are listed by project, and a team's page must not show services
 * another team owns, so this one never falls back to the organization
 * (`lensOrAll` above still does, for artifacts such as documents and diagrams).
 * Views say that the team owns nothing here instead.
 */
export function teamProjectLens<P extends { teams?: string[] }>(
  all: readonly P[],
  team: string,
  filtering: boolean,
): { filtering: boolean; projects: P[] } {
  if (!filtering || !team) return { filtering: false, projects: [...all] }
  return { filtering: true, projects: all.filter((p) => (p.teams ?? []).includes(team)) }
}

/** What an item carries that ties it to a team: its control-plane project, or the namespace it lives in. */
export interface TeamRef {
  project?: string | null
  namespace?: string | null
}

/** The lens as `useTeamProjects` hands it out, enough to decide one item. */
export interface TeamLensState {
  /** A team is selected and its ownership is known. */
  filtering: boolean
  projectNames: ReadonlySet<string>
  namespaces: ReadonlySet<string>
}

/**
 * The namespaces of the projects `team` owns (of every project of the
 * organization with no team): where a team's workloads, runs, reports and
 * resources live.
 */
export function teamNamespaces(owners: readonly { project: string; teams: string[]; namespaces?: string[] }[], team: string): Set<string> {
  return new Set(owners.filter((o) => !team || o.teams.includes(team)).flatMap((o) => o.namespaces?.length ? o.namespaces : [o.project]))
}

/**
 * Whether an item shows under the team lens: everything with no team selected;
 * otherwise only what one of the team's projects owns, by project or by the
 * namespace it lives in. Something no project owns (a platform package, a
 * cluster-wide report) is nobody's service and stays out, with no fallback to
 * the organization (see `teamProjectLens`).
 */
export function teamOwns(lens: TeamLensState, ref: TeamRef): boolean {
  if (!lens.filtering) return true
  return Boolean((ref.project && lens.projectNames.has(ref.project)) || (ref.namespace && lens.namespaces.has(ref.namespace)))
}

/**
 * Whether an item belongs to the selected ORGANIZATION (team or not), for lists
 * read straight from the control plane, which holds every organization's
 * projects. `orgProjects` is null while unknown or unreadable: nothing to
 * narrow by, so everything shows (as RBAC allows) rather than nothing.
 */
export function orgOwns(orgProjects: ReadonlySet<string> | null, project: string | null | undefined): boolean {
  if (!orgProjects) return true
  return Boolean(project && orgProjects.has(project))
}

/**
 * The Gitea organisations that hold only `team`'s repositories: each project's
 * own (`giteaOrganisation`), unless another team's project shares it (an
 * organisation's Gitea holds every team's older repositories, so it names no
 * team). What a CI run's `adhar.io/repo-owner` is matched against.
 */
export function teamGiteaOrgs(owners: readonly { project: string; teams: string[]; giteaOrganisation?: string | null }[], team: string): Set<string> {
  const out = new Set<string>()
  for (const o of owners) {
    const g = o.giteaOrganisation
    if (!g || !o.teams.includes(team)) continue
    if (owners.some((x) => x.giteaOrganisation === g && !x.teams.includes(team))) continue
    out.add(g)
  }
  return out
}
