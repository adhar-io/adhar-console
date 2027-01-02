import { isPlatformRun, type TeamLensState, teamOwns } from '@adhar/shell-ui'

/**
 * Which CI runs the selected team sees (pure; tested in `tekton-team_test.ts`).
 *
 * Every organisation's app-ci runs in `adhar-system`, so the namespace names no
 * team there. A run is the team's when its trigger is one of the team's
 * projects' (`app-push-project-<project>`), when its repository's Gitea owner is
 * a Gitea organisation only the team's projects use, or when it runs in one of
 * the team's namespaces. The platform's own library releases (adhar-kit,
 * adhar-ui) are the platform organisation's Platform Team's: they named no
 * team, so with any team selected they vanished from Builds (2027-01-02).
 */
export interface RunLike {
  metadata?: { namespace?: string; labels?: Record<string, string> }
}

const PROJECT_TRIGGER = 'app-push-project-'

export function runOfTeam(run: RunLike, lens: TeamLensState & { giteaOrgs: ReadonlySet<string>; platformTeam?: boolean }): boolean {
  const labels = run.metadata?.labels ?? {}
  const trigger = labels['triggers.tekton.dev/trigger'] ?? ''
  const project = labels['adhar.io/project'] || (trigger.startsWith(PROJECT_TRIGGER) ? trigger.slice(PROJECT_TRIGGER.length) : undefined)
  const owner = labels['adhar.io/repo-owner']
  // teamOwns passes everything while no team is selected.
  return teamOwns(lens, { project, namespace: run.metadata?.namespace }) || Boolean(owner && lens.giteaOrgs.has(owner)) ||
    Boolean(lens.platformTeam && isPlatformRun(labels))
}
