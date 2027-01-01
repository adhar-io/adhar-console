import type { Tenant } from './types.ts'

/**
 * What the platform's own organisation and its first team are called until
 * someone renames them. One place: the switcher's fallback below, the
 * server's directory entry and the registry seed all show these, and they
 * used to disagree ("Default Organization" here, "Adhar" there).
 */
export const PLATFORM_ORG_NAME = 'Adhar Organisation'
export const PLATFORM_TEAM_NAME = 'Platform Team'

/**
 * The platform's own organisation — the one every install starts with (tenant
 * id `default`, slug `adhar`), with its Platform Team.
 *
 * The shell's switcher lists the signed-in person's real organisations from
 * `/api/organizations` and only falls back to this while that list is loading
 * or when signed out, so what shows for that moment is the same organisation
 * and team the live list then names.
 */
export const DEFAULT_TENANT: Tenant = {
  id: 'default',
  name: PLATFORM_ORG_NAME,
  // The switcher's second line until the team list loads.
  description: PLATFORM_TEAM_NAME,
  namespacePrefix: 'adhar',
  giteaOrg: 'adhar',
  argoProject: 'default',
  harborProject: 'library',
  planeWorkspace: 'adhar',
}

/** The tenant list before the live `/api/organizations` list loads. */
export const STUB_TENANTS: Tenant[] = [DEFAULT_TENANT]
