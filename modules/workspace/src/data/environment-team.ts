import { type TeamLensState, teamOwns } from '@adhar/shell-ui'

/** The platform organisation's own namespaces: its environments and the control plane. */
export const PLATFORM_NAMESPACES: ReadonlySet<string> = new Set(['dev', 'test', 'prod', 'adhar-system'])

/**
 * Whether a workspace environment record shows (pure; tested in
 * `environment-team_test.ts`). The records are the organisation's already (the
 * document store is per organisation). With a team selected: the ones its
 * projects deploy to, and for the platform organisation's Platform Team also
 * the platform's own namespaces, which no project owns (until 2027-01-02 no
 * team, the Platform Team included, ever saw those).
 */
export function environmentOfTeam(lens: TeamLensState & { platformTeam?: boolean }, env: { namespace?: string }): boolean {
  return teamOwns(lens, { namespace: env.namespace }) || Boolean(lens.platformTeam && env.namespace && PLATFORM_NAMESPACES.has(env.namespace))
}
