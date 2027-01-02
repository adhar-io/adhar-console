import { orgOwns, type TeamLensState, teamOwns } from '@adhar/shell-ui'
import type { AppXR } from './platform-model.ts'

/**
 * The Application XRs Design shows (pure; tested in `tenant-apps_test.ts`).
 *
 * They are read from `adhar-system`, where the control plane keeps every
 * organisation's, so the Catalog APIs tab and the diagram/ADR entity context
 * listed other organisations' services (2027-01-01). Only the selected
 * organisation's; with a team selected, only its projects' (none when it owns
 * none).
 */
export function applicationsInScope<A extends AppXR>(apps: readonly A[], lens: TeamLensState & { orgProjectNames: ReadonlySet<string> | null }): A[] {
  return apps.filter((a) => {
    const p = a.spec?.parameters?.project
    const project = typeof p === 'string' && p ? p : undefined
    return orgOwns(lens.orgProjectNames, project) && teamOwns(lens, { project })
  })
}

/** `owner/name` of a clone URL (`https://gitea/acme/cart.git` → `acme/cart`). */
function repoPathOf(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined
  const m = /([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim())
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : undefined
}

/**
 * The repositories Design's catalog shows beside `apps` (already narrowed by
 * `applicationsInScope`). With a team selected, only its projects' own Gitea
 * organisations' repositories and the ones its applications deploy; the
 * organisation's shared Gitea holds every team's older repositories, so it
 * names no team. Until 2027-01-02 the applications were narrowed and the
 * repositories were not, so a team's Catalog, API & Schemas and diagram
 * context listed every other team's repositories as its services.
 */
export function reposInScope<R extends { full_name?: string; name?: string; owner?: { login?: string } }>(
  repos: readonly R[],
  lens: { filtering: boolean; giteaOrgs: ReadonlySet<string> },
  apps: readonly AppXR[],
): R[] {
  if (!lens.filtering) return [...repos]
  const deployed = new Set(apps.map((a) => repoPathOf((a.spec?.parameters?.source as { repoURL?: unknown } | undefined)?.repoURL)).filter(Boolean) as string[])
  return repos.filter((r) => {
    const owner = r.owner?.login || r.full_name?.split('/')[0]
    return Boolean(owner && lens.giteaOrgs.has(owner)) || deployed.has((r.full_name ?? '').toLowerCase())
  })
}
