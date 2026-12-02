import { apiServerFetch } from '../k8s/gateway.ts'
import { getK8sServiceToken } from '../tool-registry.ts'

/**
 * Which organisation owns which control-plane Project.
 *
 * A `Project` XR (platform.adhar.io, namespace adhar-system) names its owner in
 * `spec.parameters.organisation`, and its composition creates an Argo CD
 * AppProject of the SAME name whose source repositories are that
 * organisation's Gitea org and whose destinations are the project's own
 * namespaces. So "may this person deploy into project P", "which Argo CD
 * projects are this organisation's" and "which project does a new service of
 * this organisation land in" are all answered from the Project XRs, read with
 * the console's ServiceAccount (`console-event-watcher` grants get/list on
 * projects and applications).
 *
 * The listing is cached briefly per replica. `null` means the cluster could not
 * be asked — never "no projects": a caller that would otherwise refuse or allow
 * on the answer must treat null as "cannot decide" and fail closed.
 */

export interface ProjectOwner {
  name: string
  organisation: string | null
}

const TTL_MS = 30_000
let cache: { at: number; items: ProjectOwner[] } | null = null

const PROJECTS_PATH = '/apis/platform.adhar.io/v1alpha1/namespaces/adhar-system/projects'
const APPLICATIONS_PATH = '/apis/platform.adhar.io/v1alpha1/namespaces/adhar-system/applications'

function ownerOf(
  o: {
    metadata?: { name?: string; labels?: Record<string, string> }
    spec?: { parameters?: Record<string, unknown> }
  },
): ProjectOwner | null {
  const name = o.metadata?.name
  if (!name) return null
  const p = o.spec?.parameters?.organisation
  const org = typeof p === 'string' && p ? p : o.metadata?.labels?.['adhar.io/organisation'] || null
  return { name, organisation: org }
}

/** Every Project XR with its organisation; null when the cluster cannot be asked. */
export async function listProjectOwners(
  token: string | undefined = getK8sServiceToken(),
): Promise<ProjectOwner[] | null> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.items
  if (!token) return null
  try {
    const res = await apiServerFetch(token, PROJECTS_PATH, { signal: AbortSignal.timeout(8_000) })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      return null
    }
    const body = (await res.json()) as { items?: Array<Parameters<typeof ownerOf>[0]> }
    const items = (body.items ?? []).map(ownerOf).filter((p): p is ProjectOwner => p !== null)
    cache = { at: Date.now(), items }
    return items
  } catch {
    return null
  }
}

/** The projects organisation `slug` owns, sorted; null when the cluster cannot be asked. */
export async function projectsOfOrg(
  slug: string,
  list: () => Promise<ProjectOwner[] | null> = listProjectOwners,
): Promise<string[] | null> {
  const all = await list()
  if (!all) return null
  return all.filter((p) => p.organisation === slug).map((p) => p.name).sort()
}

/**
 * The project a new service of organisation `slug` lands in when nobody named
 * one: the project named after the organisation, else its only project.
 * Several and none of them named after it → null (the caller asks).
 */
export function defaultProjectOf(slug: string, projects: readonly string[]): string | null {
  if (projects.includes(slug)) return slug
  return projects.length === 1 ? projects[0] : null
}

/** An existing Application XR: which project it is in, or null when there is none. */
export async function applicationProject(
  name: string,
  token: string | undefined = getK8sServiceToken(),
): Promise<{ exists: false } | { exists: true; project: string | null } | null> {
  if (!token) return null
  try {
    const res = await apiServerFetch(token, `${APPLICATIONS_PATH}/${encodeURIComponent(name)}`, {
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
    const o = (await res.json()) as {
      metadata?: { labels?: Record<string, string> }
      spec?: { parameters?: { project?: unknown } }
    }
    const p = o.spec?.parameters?.project
    return {
      exists: true,
      project: typeof p === 'string' && p ? p : o.metadata?.labels?.['adhar.io/project'] || null,
    }
  } catch {
    return null
  }
}

/** Test seam. */
export function resetProjectOwners(): void {
  cache = null
}
