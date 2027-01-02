import { PLATFORM_ORG_SLUG, PLATFORM_TENANT_ID } from './org-access.ts'

/**
 * What belongs to OTHER organisations, for the one being viewed (pure; tested
 * in `foreign_scope_test.ts`).
 *
 * The platform organisation's people are platform staff, so the lists the
 * console reads with their identity — Trivy reports, Harbor projects, CI
 * gates, OpenCost namespaces — hold every organisation's. The team lens could
 * narrow a team's view, but with no team selected the Adhar organisation's
 * pages showed every tenant's findings, registry projects and spend
 * (2027-01-02). The browser cannot tell a tenant namespace from a platform
 * one; the namespaces' own labels can, so the server says which are foreign.
 *
 * A namespace's organisation is its `adhar.io/org` / `adhar.io/organisation`
 * label (tenancy/namespace-orgs.ts); one with neither is the platform's and is
 * never foreign. Each organisation's Harbor project is named after it (the
 * Organisation composition creates it). The legacy value `default` — the
 * platform tenant's id, stamped on the `default` namespace by a 2026-10-13
 * backfill — is read as the platform organisation.
 *
 * This is a default view, not a boundary: staff still open a tenant's items by
 * switching to that organisation, and RBAC decides what anybody may read.
 */
export interface ForeignScope {
  namespaces: string[]
  harborProjects: string[]
}

function normalise(org: string): string {
  return org === PLATFORM_TENANT_ID ? PLATFORM_ORG_SLUG : org
}

export function foreignScope(org: string, namespaceOrgs: ReadonlyMap<string, string>): ForeignScope {
  const mine = normalise(org)
  const namespaces: string[] = []
  const orgs = new Set<string>()
  for (const [ns, owner] of namespaceOrgs) {
    const o = normalise(owner)
    if (o === mine) continue
    namespaces.push(ns)
    orgs.add(o)
  }
  return { namespaces: namespaces.sort(), harborProjects: [...orgs].sort() }
}
