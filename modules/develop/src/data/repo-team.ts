/**
 * The repositories the selected team sees (pure; tested in `repo-team_test.ts`).
 *
 * Develop listed the organisation's repositories and every project's whatever
 * team was selected (2027-01-01). A repository is the team's when it lives in a
 * Gitea organisation only the team's projects use (`useTeamProjects().giteaOrgs`:
 * a project's own organisation, never the organisation's shared one another
 * team also keeps repositories in). With no team selected nothing is narrowed.
 */
export function reposOfTeam<R extends { full_name?: string; owner?: { login?: string } }>(
  repos: readonly R[],
  lens: { filtering: boolean; giteaOrgs: ReadonlySet<string> },
): R[] {
  if (!lens.filtering) return [...repos]
  return repos.filter((r) => {
    const owner = r.owner?.login || r.full_name?.split('/')[0]
    return Boolean(owner && lens.giteaOrgs.has(owner))
  })
}
