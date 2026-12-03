import { resolveGiteaUsername } from '../gitea-sudo.ts'
import { apiServerFetch } from '../k8s/gateway.ts'
import { getK8sServiceToken } from '../tool-registry.ts'
import { listProjectOwners } from './org-projects.ts'
import { PLATFORM_ORG_SLUG } from './org-access.ts'

/**
 * Whose repositories a console request may CHANGE, and as whom.
 *
 * The console holds Gitea ADMIN credentials. Every handler that deleted or
 * wrote a repository named by the request — deleting an application with its
 * repository, the catalog teardown, scorecard fixes — used to hold the target
 * to the install-wide org (`GITEA_ORG`, the platform's own `adhar`) or to
 * nothing at all, so a tenant deleting THEIR app deleted `adhar/<name>`, and
 * anyone allowed to fix scorecards could commit into another organisation's
 * repository. Two rules now, applied by each of them:
 *
 *   1. WHERE — the Gitea org must be the caller's organisation (a tenant's own
 *      slug; the platform organisation's repositories live in the install
 *      org). Platform staff may act anywhere.
 *   2. AS WHOM — the write goes to Gitea with its `Sudo` header naming the
 *      caller's own Gitea account, so Gitea's permissions apply on top of the
 *      console's (gitea-sudo.ts explains the mapping). A caller with no Gitea
 *      account yet gets an answer saying so, never an admin write.
 */

/** Gitea REST relative to `/api/v1`, with the admin credentials. */
export type GiteaApi = (path: string, init?: RequestInit) => Promise<Response>

/**
 * The Gitea org whose repositories a caller may change from the console, or
 * null for "any" (platform staff) — `{ refuse }` when they may change none.
 */
export function repoOrgFor(
  who: { staff: boolean; orgSlug: string | null },
  installOrg: string,
): { org: string } | { org: null } | { refuse: string } {
  if (who.staff) return { org: null }
  if (who.orgSlug && who.orgSlug !== PLATFORM_ORG_SLUG) return { org: who.orgSlug }
  if (who.orgSlug === PLATFORM_ORG_SLUG) return { org: installOrg }
  return { refuse: 'Switch to an organisation first: a personal workspace owns no repositories.' }
}

/** The Gitea org an organisation's repositories live in. */
export function giteaOrgOf(orgSlug: string, installOrg: string): string {
  return orgSlug === PLATFORM_ORG_SLUG ? installOrg : orgSlug
}

/** May `who` change a repository of Gitea org `owner`? Case-insensitive, as Gitea is. */
export function mayChangeRepoOf(who: { staff: boolean; orgSlug: string | null }, owner: string, installOrg: string): boolean {
  const scope = repoOrgFor(who, installOrg)
  if ('refuse' in scope) return false
  return scope.org === null || scope.org.toLowerCase() === owner.toLowerCase()
}

/**
 * A Gitea fetch that runs AS the caller (`Sudo: <their Gitea username>`), or
 * why it cannot. Reads may stay on the admin identity; writes go through this.
 */
export async function giteaAsUser(
  api: GiteaApi,
  who: { email?: string; username?: string },
): Promise<{ ok: true; username: string; fetch: GiteaApi } | { ok: false; detail: string }> {
  const r = await resolveGiteaUsername(who, (path) => api(path.replace(/^\/api\/v1/, '')))
  if (!r.ok) {
    return {
      ok: false,
      detail: r.reason === 'lookup_failed'
        ? `your Gitea account could not be looked up (${r.detail})`
        : 'your Gitea account is still being created (within five minutes of sign-up) — try again shortly, or open Gitea once to create it now',
    }
  }
  const username = r.username
  return {
    ok: true,
    username,
    fetch: (path, init = {}) =>
      api(path, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Sudo: username } }),
  }
}

/** An Application XR's organisation: `{exists:false}`, its org (null = unknown), or null when it cannot be asked. */
export type ApplicationOrg = { exists: false } | { exists: true; org: string | null } | null

/**
 * The organisation an Application XR belongs to — its `adhar.io/organisation`
 * label (what the catalog matches on), else the organisation of the Project
 * it names (spec.parameters.project, the label `adhar.io/project`).
 */
export async function applicationOrganisation(
  name: string,
  token: string | undefined = getK8sServiceToken(),
  projects: typeof listProjectOwners = listProjectOwners,
): Promise<ApplicationOrg> {
  if (!token) return null
  try {
    const res = await apiServerFetch(token, `/apis/platform.adhar.io/v1alpha1/namespaces/adhar-system/applications/${encodeURIComponent(name)}`, {
      signal: AbortSignal.timeout(8_000),
    })
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {})
      return { exists: false }
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      return null
    }
    const o = (await res.json()) as { metadata?: { labels?: Record<string, string> }; spec?: { parameters?: { project?: unknown } } }
    const labelled = o.metadata?.labels?.['adhar.io/organisation']
    if (labelled) return { exists: true, org: labelled }
    const p = o.spec?.parameters?.project
    const project = typeof p === 'string' && p ? p : o.metadata?.labels?.['adhar.io/project']
    if (!project) return { exists: true, org: null }
    const owners = await projects()
    if (!owners) return null
    return { exists: true, org: owners.find((x) => x.name === project)?.organisation ?? null }
  } catch {
    return null
  }
}
