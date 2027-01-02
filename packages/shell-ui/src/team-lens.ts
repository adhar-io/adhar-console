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
 * The platform's own organisation and its first team. The server names them
 * `PLATFORM_ORG_SLUG` (tenancy/org-access.ts) and `DEFAULT_TEAM_SLUG`
 * (tenancy/defaults.ts); `platform_team_constants_test.ts` keeps the two in step.
 */
export const PLATFORM_ORG = 'adhar'
export const PLATFORM_TEAM = 'platform'

/**
 * The platform organisation's Platform Team is selected. What no project owns
 * but the platform does — the shared libraries' repositories and their release
 * runs — is that team's, or no team would ever see it: adhar-kit and adhar-ui
 * disappeared from Develop → Builds and Repositories as soon as a team was
 * picked (2027-01-02). Every organisation's first team is called `platform`, so
 * the organisation has to be the platform's too.
 */
export function isPlatformTeam(org: string | null | undefined, team: string | null | undefined): boolean {
  return org === PLATFORM_ORG && team === PLATFORM_TEAM
}

/**
 * Gitea repositories that are platform infrastructure, not an organisation's
 * software: the seeded GitOps repos, the golden-path templates, the shared
 * libraries and the platform's own mirrored source. Any pull mirror is too.
 * (Why each is here: apps/console/app/data/catalog-platform-repos.ts.)
 */
export const PLATFORM_REPOS: ReadonlySet<string> = new Set([
  'packages',
  'environments',
  'templates',
  'adhar-templates',
  'adhar-ui',
  'adhar-kit',
  'adhar',
])

/** True for a platform repo that should not surface as a catalog service. */
export function isPlatformRepo(name: string | undefined, repo?: { mirror?: boolean }): boolean {
  if (repo?.mirror) return true
  return PLATFORM_REPOS.has((name ?? '').toLowerCase())
}

/** A platform repository in the platform organisation's Gitea: the Platform Team's. */
export function platformTeamOwnsRepo(repo: { name?: string; full_name?: string; owner?: { login?: string }; mirror?: boolean }): boolean {
  const owner = repo.owner?.login || repo.full_name?.split('/')[0]
  const name = repo.full_name?.includes('/') ? repo.full_name.split('/')[1] : repo.name
  return owner === PLATFORM_ORG && isPlatformRepo(name, repo)
}

/**
 * A CI run of the platform itself: a shared library's release (`adhar.io/library`,
 * stamped by the push triggers and by the bootstrap release hook alike).
 */
export function isPlatformRun(labels: Record<string, string> | undefined): boolean {
  return Boolean(labels?.['adhar.io/library'])
}

/** What the projects endpoint says belongs to other organisations (shell-ui useTeamProjects). */
export interface ForeignLens {
  org?: string | null
  foreignNamespaces?: ReadonlySet<string>
  foreignHarborProjects?: ReadonlySet<string>
}

/**
 * Whether an item is ANOTHER organisation's: it lives in one of their
 * namespaces, comes from one of their Harbor projects, or names another
 * organisation outright. Lists read with a platform-staff identity hold every
 * organisation's; this is what keeps the Adhar organisation's pages to its own
 * with no team selected. Unknown stays visible. The platform tenant id
 * `default` is the platform organisation.
 */
export function ofAnotherOrganisation(
  lens: ForeignLens,
  ref: { namespace?: string | null; harborProject?: string | null; organisation?: string | null },
): boolean {
  if (ref.namespace && lens.foreignNamespaces?.has(ref.namespace)) return true
  if (ref.harborProject && lens.foreignHarborProjects?.has(ref.harborProject)) return true
  if (ref.organisation && lens.org) {
    const o = ref.organisation === 'default' ? PLATFORM_ORG : ref.organisation
    return o !== lens.org
  }
  return false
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
