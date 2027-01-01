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
  /** The team that owns it (`spec.parameters.team`, a team slug). */
  team?: string | null
  /** The namespaces it runs in: its home and one per environment. */
  namespaces?: string[]
  /**
   * The Gitea organisation holding its repository and its applications'
   * (`status.giteaOrganisation`): its own, named after it, for a project
   * created since 2026-12-31; its organisation's for one created before.
   * Absent until the composition has written it.
   */
  giteaOrganisation?: string | null
}

const TTL_MS = 30_000
let cache: { at: number; items: ProjectOwner[] } | null = null

const PROJECTS_PATH = '/apis/platform.adhar.io/v1alpha1/namespaces/adhar-system/projects'
const APPLICATIONS_PATH = '/apis/platform.adhar.io/v1alpha1/namespaces/adhar-system/applications'

function ownerOf(
  o: {
    metadata?: { name?: string; labels?: Record<string, string> }
    spec?: { parameters?: Record<string, unknown> }
    status?: { giteaOrganisation?: unknown }
  },
): ProjectOwner | null {
  const name = o.metadata?.name
  if (!name) return null
  const p = o.spec?.parameters?.organisation
  const org = typeof p === 'string' && p ? p : o.metadata?.labels?.['adhar.io/organisation'] || null
  const t = o.spec?.parameters?.team
  const team = typeof t === 'string' && t ? t : o.metadata?.labels?.['adhar.io/team'] || null
  const envs = Array.isArray(o.spec?.parameters?.environments) ? o.spec.parameters.environments as Array<{ name?: unknown; namespace?: unknown }> : []
  const namespaces = envs.flatMap((e) =>
    typeof e?.namespace === 'string' && e.namespace ? [e.namespace] : typeof e?.name === 'string' && e.name ? [`${name}-${e.name}`] : []
  )
  const g = o.status?.giteaOrganisation
  const giteaOrganisation = typeof g === 'string' && g ? g : null
  return { name, organisation: org, team, namespaces: [...new Set([name, ...namespaces])], giteaOrganisation }
}

/** Who owns one project inside an organisation, for deciding whose services are whose. */
export interface ProjectOwnership {
  /** The Project XR's name — what an Application's `project` and an Argo CD app's `spec.project` say. */
  project: string
  teams: string[]
  namespaces: string[]
  /**
   * The Gitea organisation holding the project's repositories, when its XR
   * says (`status.giteaOrganisation`) — what the console's repository lists
   * read besides the organisation's own.
   */
  giteaOrganisation?: string
}

interface RecordedProject {
  slug: string
  xrName?: unknown
  argoProject?: string
  teams?: string[]
}

/** The Project XR a console project record stands for. */
function recordedProjectName(org: string, doc: RecordedProject, owners: readonly ProjectOwner[]): string {
  if (typeof doc.xrName === 'string' && doc.xrName) return doc.xrName
  // Records from before the console declared XRs name none: the organisation's
  // own XR of that name is it, else the Argo CD project they were given.
  const mine = (n: string) => owners.some((o) => o.name === n && o.organisation === org)
  if (mine(`${org}-${doc.slug}`)) return `${org}-${doc.slug}`
  if (mine(doc.slug)) return doc.slug
  return doc.argoProject && doc.argoProject !== 'default' ? doc.argoProject : doc.slug
}

/**
 * The teams of a console project record: those it names that still exist, else
 * the one its Project XR names. A record can outlive its teams (the seeded
 * `core` team of the platform organisation was retired), and a project whose
 * only team is gone is still owned — by whoever the control plane says.
 */
export function effectiveTeams(recorded: readonly string[] | undefined, known: ReadonlySet<string>, declared: string | null | undefined): string[] {
  const live = [...new Set((recorded ?? []).filter((t) => known.has(t)))]
  return live.length ? live : declared ? [declared] : []
}

/**
 * Every project of organisation `org` with the teams that own it: the console's
 * own records, plus the organisation's Project XRs it has no record of. A
 * record never claims a project whose XR names another organisation.
 * `owners` null = the cluster could not be asked; the records answer alone.
 */
export function projectOwnership(
  org: string,
  docs: readonly RecordedProject[],
  owners: readonly ProjectOwner[] | null,
  teams: ReadonlySet<string>,
): ProjectOwnership[] {
  const xrs = owners ?? []
  const byName = new Map(xrs.map((o) => [o.name, o]))
  const out = new Map<string, ProjectOwnership>()
  for (const doc of docs) {
    const project = recordedProjectName(org, doc, xrs)
    const xr = byName.get(project)
    if (xr && xr.organisation !== org) continue
    const had = out.get(project)
    out.set(project, {
      project,
      teams: [...new Set([...(had?.teams ?? []), ...effectiveTeams(doc.teams, teams, xr?.team)])],
      namespaces: xr?.namespaces ?? [project],
      ...(xr?.giteaOrganisation ? { giteaOrganisation: xr.giteaOrganisation } : {}),
    })
  }
  for (const xr of xrs) {
    if (xr.organisation !== org || out.has(xr.name)) continue
    out.set(xr.name, {
      project: xr.name,
      teams: xr.team ? [xr.team] : [],
      namespaces: xr.namespaces ?? [xr.name],
      ...(xr.giteaOrganisation ? { giteaOrganisation: xr.giteaOrganisation } : {}),
    })
  }
  return [...out.values()].sort((a, b) => a.project.localeCompare(b.project))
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
