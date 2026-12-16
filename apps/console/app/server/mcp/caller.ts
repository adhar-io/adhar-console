import type { K8sIdentity } from '../k8s/gateway.ts'
import type { GitCaller } from '../ai/git-tools.ts'
import { getOrgDirectory } from '../tenancy/directory.ts'
import { type EntitlementDeps, resolveActiveTenant, sharedLiveGroups } from '../tenancy/entitlement.ts'
import { isPlatformAdmin } from '../tenancy/org-access.ts'
import type { McpPrincipal } from './auth.ts'

/**
 * Turn a verified MCP bearer into the SAME identities the console's own
 * /api/ai/run builds from a session:
 *
 *   • K8sIdentity for the Kubernetes gateway — token + subject + username +
 *     groups. In `user` auth mode the gateway forwards the token to the
 *     apiserver (so the MCP client's token must also carry the `kubernetes`
 *     audience); in `impersonate` mode (managed control planes, e.g. DOKS) it
 *     never leaves the console and the apiserver sees `Impersonate-User/Group`
 *     for this user. Either way the apiserver enforces the CALLER's RBAC.
 *   • GitCaller for the source tools — the caller's organisation, resolved
 *     with the console's tenancy rules (tenancy/entitlement.ts), read in Gitea
 *     AS the caller (Sudo). Platform staff status is read live from Keycloak.
 *
 * A session remembers which organisation the user is working in; a bearer has
 * no such memory. The organisation is therefore the user's last-activated one
 * (their registry), the platform's, or the one named by an `X-Adhar-Org`
 * request header — always re-checked against their groups, so naming an
 * organisation they do not belong to simply does not select it.
 */

export interface ResolvedCaller {
  identity: K8sIdentity
  source?: GitCaller
  tenant: string
  org: string | null
}

export type ResolveCaller = (p: McpPrincipal, req: Request) => Promise<ResolvedCaller>

export function k8sIdentityFor(p: McpPrincipal): K8sIdentity {
  return {
    token: p.token,
    user: { id: p.sub, name: p.name, email: p.email, username: p.username, groups: p.groups },
  }
}

function deps(): EntitlementDeps {
  const registry = async (userId: string) => {
    const { getMigratedDb, getPreferences } = await import('@adhar/db')
    const conn = await getMigratedDb()
    if (!conn) return null
    return (await getPreferences(conn, userId, 'organizations')) as { activeId?: unknown; orgs?: unknown } | null
  }
  return {
    directory: getOrgDirectory(),
    liveGroups: sharedLiveGroups,
    registryActiveId: async (userId) => {
      const reg = await registry(userId)
      return typeof reg?.activeId === 'string' ? reg.activeId : null
    },
    registryOrgIds: async (userId) => {
      const reg = await registry(userId)
      return (Array.isArray(reg?.orgs) ? reg.orgs : [])
        .map((o) => (o && typeof o === 'object' ? (o as { id?: unknown }).id : undefined))
        .filter((id): id is string => typeof id === 'string')
    },
    devMode: false,
  }
}

const ORG_HEADER = /^[a-z0-9][a-z0-9-]{0,62}$/

export const defaultResolveCaller: ResolveCaller = async (p, req) => {
  const identity = k8sIdentityFor(p)
  try {
    const d = deps()
    let sessionTenant = ''
    const wanted = req.headers.get('x-adhar-org')?.trim().toLowerCase()
    if (wanted && ORG_HEADER.test(wanted)) {
      const entry = (await d.directory.entries().catch(() => [])).find((e) => e.slug === wanted)
      if (entry) sessionTenant = entry.tenantId
    }
    const r = await resolveActiveTenant({ userId: p.sub, groups: p.groups, sessionTenant }, d)
    // Cached up to a minute (entitlement.ts): this runs on every tool call, not once per chat run.
    const live = await sharedLiveGroups.get(p.sub).catch(() => null)
    const orgSlug = r.degraded ? null : r.org?.slug ?? null
    return {
      identity,
      tenant: r.tenant,
      org: orgSlug,
      source: { staff: (live ? isPlatformAdmin(live) : false), orgSlug, email: p.email, username: p.username },
    }
  } catch {
    // Tenancy unreadable: cluster tools still work as the caller; source tools refuse (no organisation).
    return { identity, tenant: '', org: null }
  }
}
