/**
 * What every new organisation starts with — one place, because the
 * provisioning job (tenant-provisioner.ts), the Teams page's bootstrap
 * (workspace/handlers.ts `ensureDefaultTeam`) and the onboarding wizard all
 * have to agree on it.
 *
 * An organisation's first team is its own Platform Team, slug `platform`, the
 * platform's organisation (`adhar`) included. The slug is only unique inside
 * its organisation, and everything derived from it carries the organisation:
 * the Keycloak group `ws-team-<org>.platform`, the Team XR `<org>-platform`,
 * the Gitea team inside `<org>`, the quota key `<org>.platform`. So a tenant's
 * Platform Team shares nothing with the platform's (`ws-team-adhar.platform`).
 * Until 2026-12-20 a tenant's was "Core Team", slug `core`, from the days when
 * groups and quotas were keyed by the bare slug; first-team.ts moves those.
 *
 * In `adhar` the stack declares the team (`Team/platform` in
 * 95-default-tenancy.yaml); the console only shows it.
 *
 * The first project is named after the organisation: it lives in the
 * organisation's own home namespace (the Project composition defers that
 * namespace to the Organisation), and its environments are `<org>-dev`,
 * `<org>-test` and `<org>-prod` — names nobody else can hold.
 */
import { PLATFORM_ORG_SLUG } from './org-access.ts'

export const DEFAULT_TEAM_SLUG = 'platform'
export const DEFAULT_TEAM_NAME = 'Platform Team'
/** A tenant's first team until 2026-12-20. */
export const FORMER_DEFAULT_TEAM_SLUG = 'core'
export const FORMER_DEFAULT_TEAM_NAME = 'Core Team'
/** What the console writes into a seeded first team; one still carrying it was never edited. */
export const FIRST_TEAM_DESCRIPTION = 'The organization’s first team. Rename it, or add more in Workspace → Teams.'
/** What the provisioning job writes into the same team. */
export const provisionedTeamDescription = (orgName: string): string =>
  `The first team of ${orgName}. Rename it, or add more in Settings → Teams.`

/**
 * A `core` first team as one of the two seeders left it. Renaming it to
 * today's default name by hand is not a claim to it either.
 */
export const isUntouchedFirstTeam = (t: { slug: string; name: string; description?: string }): boolean =>
  t.slug === FORMER_DEFAULT_TEAM_SLUG && (t.name === FORMER_DEFAULT_TEAM_NAME || t.name === DEFAULT_TEAM_NAME) &&
  (t.description === FIRST_TEAM_DESCRIPTION || /^The first team of .+\. Rename it, or add more in Settings → Teams\.$/.test(t.description ?? ''))

/** The platform team of the platform organisation: owned by the stack, never by the console. */
export const isStackOwnedTeam = (orgSlug: string, teamSlug: string): boolean =>
  orgSlug === PLATFORM_ORG_SLUG && teamSlug === DEFAULT_TEAM_SLUG
export const DEFAULT_ENVIRONMENTS = ['dev', 'test', 'prod'] as const
export type EnvironmentName = (typeof DEFAULT_ENVIRONMENTS)[number]

export const isEnvironmentName = (v: unknown): v is EnvironmentName =>
  typeof v === 'string' && (DEFAULT_ENVIRONMENTS as readonly string[]).includes(v)
