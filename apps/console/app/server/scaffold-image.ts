/**
 * The image an application of an organisation is published as.
 *
 * The platform's CI (app-ci) publishes `adhar/<repo>` as `library/<repo>` and
 * every other organisation's `<org>/<repo>` as `<org>/<repo>`, in that
 * organisation's own private Harbor project (adhar repo,
 * adhar-supply-chain/manifests/78-app-ci-tenants.yaml). The skeletons can only
 * spell the first, so a tenant's scaffolded service waited for ever on an image
 * nothing pushes. The CLI does the same (tenantImage in cmd/apps/scaffold.go).
 */
const HARBOR = 'harbor-core.adhar-system.svc.cluster.local'

/** The registry path of an organisation's images; `undefined` leaves the platform's default. */
export function tenantRegistry(org: string, platformOrg = 'adhar'): string | undefined {
  return org === platformOrg ? undefined : `${HARBOR}/${org}`
}

/**
 * Rename this application's own image in a rendered file, and no other image
 * of `library` (a `<name>-tools`, the platform's builder).
 */
export function tenantImage(content: string, org: string, name: string, platformOrg = 'adhar'): string {
  if (org === platformOrg) return content
  const literal = `${HARBOR}/library/${name}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return content.replace(new RegExp(`${literal}(?![A-Za-z0-9_-])`, 'g'), () => `${HARBOR}/${org}/${name}`)
}
