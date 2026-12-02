/**
 * What every new organisation starts with — one place, because the
 * provisioning job (tenant-provisioner.ts), the Teams page's bootstrap
 * (workspace/handlers.ts `ensureDefaultTeam`) and the onboarding wizard all
 * have to agree on it.
 *
 * The first team is `core`, not `platform`: `platform` is the platform's own
 * team (`ws-team-adhar.platform`), and the admission webhook that sizes a
 * team's quota keys it by the bare team name — a tenant team called
 * `platform` would have shared the platform team's allowance.
 *
 * The first project is named after the organisation: it lives in the
 * organisation's own home namespace (the Project composition defers that
 * namespace to the Organisation), and its environments are `<org>-dev`,
 * `<org>-test` and `<org>-prod` — names nobody else can hold.
 */
export const DEFAULT_TEAM_SLUG = 'core'
export const DEFAULT_TEAM_NAME = 'Core Team'
export const DEFAULT_ENVIRONMENTS = ['dev', 'test', 'prod'] as const
export type EnvironmentName = (typeof DEFAULT_ENVIRONMENTS)[number]

export const isEnvironmentName = (v: unknown): v is EnvironmentName =>
  typeof v === 'string' && (DEFAULT_ENVIRONMENTS as readonly string[]).includes(v)
