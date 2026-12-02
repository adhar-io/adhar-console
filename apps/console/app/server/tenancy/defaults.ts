/**
 * What every new organisation starts with — one place, because the
 * provisioning job (tenant-provisioner.ts), the Teams page's bootstrap
 * (workspace/handlers.ts `ensureDefaultTeam`) and the onboarding wizard all
 * have to agree on it.
 *
 * A tenant's first team is `core`, not `platform`: `platform` is the
 * platform's own team (`ws-team-adhar.platform`), and a tenant team of that
 * name reads as the platform's in every list that shows bare team names.
 *
 * The platform organisation itself (`adhar`) is the exception: its first team
 * IS the platform team — `Team/platform` in 95-default-tenancy.yaml, the team
 * `Project/adhar` binds — so the console shows that team, not a `core` team of
 * its own that nothing binds.
 *
 * The first project is named after the organisation: it lives in the
 * organisation's own home namespace (the Project composition defers that
 * namespace to the Organisation), and its environments are `<org>-dev`,
 * `<org>-test` and `<org>-prod` — names nobody else can hold.
 */
import { PLATFORM_ORG_SLUG } from './org-access.ts'

export const DEFAULT_TEAM_SLUG = 'core'
export const DEFAULT_TEAM_NAME = 'Core Team'
/** The platform organisation's team; the stack owns its Team XR (named `platform`, not `adhar-platform`). */
export const PLATFORM_TEAM_SLUG = 'platform'
export const PLATFORM_TEAM_NAME = 'Platform Team'
/** What the console writes into a seeded first team; a `core` team still carrying it was never touched. */
export const FIRST_TEAM_DESCRIPTION = 'The organization’s first team. Rename it, or add more in Workspace → Teams.'

export const defaultTeamFor = (orgSlug: string): { slug: string; name: string } =>
  orgSlug === PLATFORM_ORG_SLUG
    ? { slug: PLATFORM_TEAM_SLUG, name: PLATFORM_TEAM_NAME }
    : { slug: DEFAULT_TEAM_SLUG, name: DEFAULT_TEAM_NAME }

/** The platform team of the platform organisation: owned by the stack, never by the console. */
export const isStackOwnedTeam = (orgSlug: string, teamSlug: string): boolean =>
  orgSlug === PLATFORM_ORG_SLUG && teamSlug === PLATFORM_TEAM_SLUG
export const DEFAULT_ENVIRONMENTS = ['dev', 'test', 'prod'] as const
export type EnvironmentName = (typeof DEFAULT_ENVIRONMENTS)[number]

export const isEnvironmentName = (v: unknown): v is EnvironmentName =>
  typeof v === 'string' && (DEFAULT_ENVIRONMENTS as readonly string[]).includes(v)
