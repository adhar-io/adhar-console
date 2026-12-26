import type { k8s } from '@adhar/api-clients'
import type { Entity } from './catalog.ts'

/**
 * Whose service is it — the pure half of scoping the catalog to the
 * organisation and team chosen in the switcher.
 *
 *     Organisation ─< Team ─< Project ─< Application
 *
 * An Application names only its project, and the project names its teams, so a
 * service belongs to a team through its project. The server answers which
 * projects are the organisation's and whose they are (`owners` of
 * `GET /api/workspace/projects`, tenancy/org-projects.ts).
 *
 * Until 2026-12-19 the catalog asked none of this: it listed every Application
 * on the cluster, so every organisation and team showed the same services.
 *
 * A team that owns nothing has an EMPTY catalog. This is deliberately not the
 * `lensOrAll` rule: showing another team's services under a team's name is a
 * wrong answer, and the page says why it is empty.
 *
 * This decides what is SHOWN. What a person may read is the cluster's RBAC.
 */

export interface ProjectOwnership {
  project: string
  teams: string[]
  namespaces: string[]
}

export interface OrgProjects {
  byName: ReadonlyMap<string, ProjectOwnership>
  byNamespace: ReadonlyMap<string, string>
}

export function orgProjects(owners: readonly ProjectOwnership[]): OrgProjects {
  const byName = new Map(owners.map((o) => [o.project, o]))
  const byNamespace = new Map<string, string>()
  for (const o of owners) for (const ns of o.namespaces ?? []) byNamespace.set(ns, o.project)
  return { byName, byNamespace }
}

type Labelled = { metadata?: { name?: string; namespace?: string; labels?: Record<string, string> } }

/** The project an Application XR is in; the control plane reads none (or `default`) as `adhar`. */
export function projectOfApplication(app: Labelled & { spec?: unknown }): string {
  const params = (app.spec as { parameters?: { project?: unknown } } | undefined)?.parameters
  const p = typeof params?.project === 'string' ? params.project.trim() : ''
  const named = p || (app.metadata?.labels?.['adhar.io/project'] ?? '').trim()
  return !named || named === 'default' ? 'adhar' : named
}

/** The Application XRs of the organisation's own projects. `null` = not known yet, nothing is dropped. */
export function applicationsOfOrg<T extends Labelled & { spec?: unknown }>(apps: readonly T[], projects: OrgProjects | null): T[] {
  return projects ? apps.filter((a) => projects.byName.has(projectOfApplication(a))) : [...apps]
}

/**
 * The organisation's project a workload runs in: by its namespace, which only
 * the platform creates, else by its project label. Undefined for a workload of
 * another organisation.
 */
export function projectOfWorkload(obj: Labelled, projects: OrgProjects): string | undefined {
  const byNs = projects.byNamespace.get(obj.metadata?.namespace ?? '')
  if (byNs) return byNs
  const label = obj.metadata?.labels?.['adhar.io/project'] ?? ''
  return projects.byName.has(label) ? label : undefined
}

/** `<owner>/<repo>` of a Git URL, lowercased. */
function repoPath(url: unknown): string {
  if (typeof url !== 'string') return ''
  const m = /^(?:[a-z+]+:\/\/)?[^/]+[/:]([^/]+)\/([^/?#]+?)(?:\.git)?\/?$/i.exec(url.trim())
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : ''
}

type RepositoryRequest = {
  metadata?: { name?: string }
  spec?: { parameters?: { organisation?: unknown; project?: unknown } }
  status?: { cloneURL?: unknown }
}

/** `<organisation>/<repo>` a Repository request asks for, lowercased: its clone URL's, else its parameters'. */
function requestedPath(r: RepositoryRequest): string {
  const fromUrl = repoPath(r.status?.cloneURL)
  if (fromUrl) return fromUrl
  const org = r.spec?.parameters?.organisation
  const name = r.metadata?.name
  return typeof org === 'string' && org && name ? `${org}/${name}`.toLowerCase() : ''
}

/**
 * The project of a repository in the organisation's Gitea org: that of the
 * Application built from it; else the project its Repository request names
 * (`adhar repo create --project`); else that of the Application or project it is
 * named after. Undefined for a repository nothing deploys or requested — then its
 * descriptor's owner is all there is to go by.
 *
 * A request counts only for one of the organisation's own projects, and only for
 * the repository at its exact `<organisation>/<repo>`.
 */
export function projectOfRepo(
  repo: { name: string; full_name?: string },
  applications: readonly k8s.Generic[],
  projects: OrgProjects,
  requests: readonly k8s.Generic[] = [],
): string | undefined {
  const full = (repo.full_name ?? '').toLowerCase()
  const name = repo.name.toLowerCase()
  const sourceOf = (a: k8s.Generic) =>
    repoPath((a as { spec?: { parameters?: { source?: { repoURL?: unknown } } } }).spec?.parameters?.source?.repoURL)
  const app = (full ? applications.find((a) => sourceOf(a) === full) : undefined) ??
    applications.find((a) => a.metadata?.name?.toLowerCase() === name)
  if (app) return projectOfApplication(app)
  const request = full ? (requests as readonly RepositoryRequest[]).find((r) => requestedPath(r) === full) : undefined
  const requested = request?.spec?.parameters?.project
  if (typeof requested === 'string' && projects.byName.has(requested.trim())) return requested.trim()
  return projects.byName.has(name) ? name : undefined
}

/** The team slug an owner reference names: `group:default/payments`, `group:payments` and `payments` are one team. */
function ownerSlug(owner: string | undefined): string {
  return (owner ?? '').trim().toLowerCase().replace(/^.*[:/]/, '')
}

export type Ownership = 'mine' | 'other' | 'none'

/**
 * Is `entity` the team's? Its project decides when it has one; a declared owner
 * (`catalog-info.yaml`, the Register form) only speaks for what no project owns.
 */
export function ownershipOf(entity: Entity, team: string, projects: OrgProjects): Ownership {
  const slug = team.toLowerCase()
  if (entity.kind === 'Group') return entity.metadata.name.toLowerCase() === slug ? 'mine' : 'other'
  const teams = entity.project ? projects.byName.get(entity.project)?.teams ?? [] : []
  if (teams.length) return teams.some((t) => t.toLowerCase() === slug) ? 'mine' : 'other'
  const owner = ownerSlug(entity.spec.owner)
  if (!owner) return 'none'
  return owner === slug ? 'mine' : 'other'
}

export interface TeamCatalog {
  entities: Entity[]
  /** Services of the organisation that other teams own. */
  otherTeams: number
  /** Services of the organisation that no team owns — nobody's list has them. */
  unowned: Entity[]
}

/** The team's entities. No team selected = the whole organisation's. */
export function teamCatalog(entities: Entity[], team: string, projects: OrgProjects | null): TeamCatalog {
  if (!team || !projects) return { entities, otherTeams: 0, unowned: [] }
  const mine: Entity[] = []
  const unowned: Entity[] = []
  let otherTeams = 0
  for (const e of entities) {
    const o = ownershipOf(e, team, projects)
    if (o === 'mine') mine.push(e)
    else if (o === 'none') unowned.push(e)
    else if (e.kind !== 'Group') otherTeams++
  }
  return { entities: mine, otherTeams, unowned }
}

/**
 * What to narrow by, from the state of the projects query.
 *
 * `pending`: nothing may be listed yet — an unscoped list would show another
 * organisation's services for a moment. `failed`: the projects could not be
 * read while a team is selected, so nothing can be attributed; the page says so
 * rather than listing everybody's. With no team selected (a personal tenant, or
 * an install without a database, has none) there is nothing to narrow by.
 */
export type CatalogScope =
  | { state: 'pending' }
  | { state: 'failed'; error: unknown }
  | { state: 'ready'; team: string; projects: OrgProjects | null }

export function catalogScope(
  team: string,
  q: { data?: readonly ProjectOwnership[]; isPending: boolean; error: unknown },
): CatalogScope {
  if (q.data) return { state: 'ready', team, projects: orgProjects(q.data) }
  if (q.isPending) return { state: 'pending' }
  return team ? { state: 'failed', error: q.error } : { state: 'ready', team: '', projects: null }
}
