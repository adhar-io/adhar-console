import { getOrgDirectory, type OrgDirectory } from './directory.ts'
import { isStoredSlug } from './org-access.ts'

/**
 * The console tenant id that holds organisation `slug`'s data, or null when no
 * organisation has that slug.
 *
 * Anything that learns an organisation from the cluster — a namespace label,
 * an alert label — knows its SLUG; the console keeps the organisation's data
 * under a random tenant id (tenancy/directory.ts). Opening the store with the
 * slug is the bug this exists to prevent: it writes into a tenant nobody reads,
 * or, given a label carrying another organisation's tenant id, into theirs.
 * Throws `DirectoryUnavailable` when the directory cannot be read.
 */
export async function tenantIdOfOrg(
  slug: string,
  directory: Pick<OrgDirectory, 'bySlug'> = getOrgDirectory(),
): Promise<string | null> {
  if (!isStoredSlug(slug)) return null
  return (await directory.bySlug(slug))?.tenantId ?? null
}
