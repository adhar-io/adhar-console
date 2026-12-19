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
