import { env } from '@adhar/utils'
import { getRequestContext } from './request-user.ts'
import { isPlatformAdmin } from './tenancy/org-access.ts'
import { sharedLiveGroups } from './tenancy/entitlement.ts'
import { namespaceOrgs } from './tenancy/namespace-orgs.ts'
import { observabilityTenant, OBSERVABILITY_PLATFORM_TENANT } from './tool-scope.ts'

/**
 * The Loki / Mimir / Tempo tenant a SERVER-SIDE reader runs as.
 *
 * The backends keep one tenant per organisation (adhar design 0030; Loki runs
 * with auth_enabled), and the tool registry's static `X-Scope-OrgID` is the
 * platform's (`adhar`). The proxy already chooses the tenant per caller
 * (proxy.ts → tool-scope.ts `observabilityTenant`); the console's own readers
 * — workflow step logs and engine metrics, support-ticket evidence — used the
 * static header, so every organisation's workflow logs were read as the
 * platform's: members saw none of their own, and anything the platform
 * tenant holds was answered to anyone who could open a run. They now ask
 * here, which reuses `observabilityTenant` (a member: their organisation's
 * tenant; platform staff: the federated list) with the same organisation list
 * the proxy gives it.
 */

export type Signal = 'loki' | 'mimir' | 'tempo'

/** The tenant holding each backend's history from before the per-organisation split (as the proxy reads it). */
export function legacyTenant(signal: Signal): string {
  return signal === 'mimir'
    ? env('MIMIR_LEGACY_TENANT') ?? 'anonymous'
    : signal === 'loki'
    ? env('LOKI_LEGACY_TENANT') ?? 'fake'
    : env('TEMPO_LEGACY_TENANT') ?? 'single-tenant'
}

export interface ObsCaller {
  staff: boolean
  /** The organisation slug the caller (or the record) belongs to; null = none. */
  org: string | null
}

const defaultOrganisations = async (): Promise<Iterable<string>> => (await namespaceOrgs()).values()

/** The `X-Scope-OrgID` for `caller`, or null when they have no organisation to read as. */
export async function tenantFor(
  signal: Signal,
  caller: ObsCaller,
  organisations: () => Promise<Iterable<string>> = defaultOrganisations,
): Promise<string | null> {
  return observabilityTenant(
    { staff: caller.staff, org: caller.staff ? null : caller.org },
    caller.staff ? await organisations().catch(() => []) : [],
    legacyTenant(signal),
  )
}

/**
 * The tenant for an ORGANISATION's own record (a support ticket raised in its
 * tenant), with no person behind it: the organisation's tenant, and for the
 * platform's own organisation the federated list its operators read.
 */
export function organisationCaller(orgSlug: string | null): ObsCaller {
  return orgSlug === OBSERVABILITY_PLATFORM_TENANT ? { staff: true, org: null } : { staff: false, org: orgSlug }
}

/** Who is asking, for `tenantFor`: their active organisation and whether they are platform staff (live groups first). */
export async function obsCallerOf(req: Request): Promise<ObsCaller | null> {
  const ctx = await getRequestContext(req).catch(() => null)
  if (!ctx) return null
  const live = await sharedLiveGroups.get(ctx.user.id, 0).catch(() => null)
  return { staff: isPlatformAdmin(live ?? ctx.user.groups ?? []), org: ctx.org?.slug ?? null }
}

/** Headers with `X-Scope-OrgID` set to `tenant` (replacing the static one, whatever its case). */
export function withTenant(headers: Record<string, string>, tenant: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() !== 'x-scope-orgid') out[k] = v
  out['X-Scope-OrgID'] = tenant
  return out
}

/** Refusal used when there is no tenant to read as. */
export class NoTelemetryTenant extends Error {
  constructor() {
    super('telemetry is kept per organisation, and there is no organisation to read it for')
    this.name = 'NoTelemetryTenant'
  }
}
