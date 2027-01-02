import { kargo } from '@adhar/api-clients'
import { PLATFORM_ORG } from '@adhar/shell-ui'
import { PLATFORM_ENVIRONMENTS } from './functions-model.ts'

/**
 * Which projects, applications and namespaces Develop's lists (Functions,
 * Workers, Batch, Performance) show (pure; tested in `tenant-scope_test.ts`).
 *
 * The control plane keeps every organisation's Project and Application XRs in
 * `adhar-system`, and a platform admin can read them all, so these pages used
 * to offer one organisation's environments to another and list its functions
 * (2027-01-01). Only the selected organisation's count; with a team selected,
 * only that team's projects, and a team that owns none sees none (no fallback,
 * as for services — `teamProjectLens`). RBAC, not this, is the boundary.
 */

export interface DevelopLens {
  /** A team is selected and its ownership is known. */
  filtering: boolean
  /** The team's projects (the organisation's with no team). */
  projectNames: ReadonlySet<string>
  /** Namespaces of the team's projects, as the server reports them. */
  namespaces: ReadonlySet<string>
  /** Every project of the organisation; null while unknown. */
  orgProjectNames: ReadonlySet<string> | null
  /** The selected organisation's slug; null/absent while unknown. */
  org?: string | null
  /** The platform organisation's Platform Team is selected (shell-ui isPlatformTeam). */
  platformTeam?: boolean
}

type Named = { metadata: { name: string } }

const ofOrg = (lens: DevelopLens, name: string | undefined) => !lens.orgProjectNames || Boolean(name && lens.orgProjectNames.has(name))

/** The organisation's projects (`org`) and, of those, the ones the lens shows (`mine`). */
export function scopeProjects<P extends Named>(projects: readonly P[], lens: DevelopLens): { org: P[]; mine: P[] } {
  const org = projects.filter((p) => ofOrg(lens, p.metadata.name))
  return { org, mine: lens.filtering ? org.filter((p) => lens.projectNames.has(p.metadata.name)) : org }
}

/** Applications of a project the lens shows. */
export function scopeApplications<A extends { spec?: { parameters?: { project?: string } } }>(apps: readonly A[], lens: DevelopLens): A[] {
  return apps.filter((a) => {
    const project = a.spec?.parameters?.project
    return ofOrg(lens, project) && (!lens.filtering || Boolean(project && lens.projectNames.has(project)))
  })
}

/** A project's own namespace and its environments' namespaces. */
function namespacesOf(p: kargo.ProjectLike): string[] {
  return [p.metadata.name, ...kargo.projectEnvironments(p).map((e) => e.namespace)]
}

export interface NamespaceScope {
  filtering: boolean
  /** The namespaces the lens shows with a team selected. */
  mine: ReadonlySet<string>
  /** Namespaces of OTHER organisations' projects, hidden with no team selected. */
  foreign: ReadonlySet<string>
  /**
   * The platform's own environments (`dev`/`test`/`prod`) are shown: in the
   * platform organisation with no team, or to its Platform Team. Until
   * 2027-01-02 every team lost them (Platform Team included) and every
   * tenant organisation saw them with no team selected.
   */
  platform: boolean
}

export function namespaceScope(projects: readonly kargo.ProjectLike[], lens: DevelopLens): NamespaceScope {
  const { org, mine } = scopeProjects(projects, lens)
  const own = new Set(org.flatMap(namespacesOf))
  const tenant = Boolean(lens.org && lens.org !== PLATFORM_ORG)
  const platform = lens.filtering ? Boolean(lens.platformTeam) : !tenant
  return {
    filtering: lens.filtering,
    mine: new Set([...(lens.filtering ? lens.namespaces : []), ...mine.flatMap(namespacesOf), ...(lens.filtering && platform ? PLATFORM_ENVIRONMENTS : [])]),
    foreign: new Set([
      ...projects.filter((p) => !org.includes(p)).flatMap(namespacesOf),
      ...(tenant ? PLATFORM_ENVIRONMENTS : []),
    ].filter((n) => !own.has(n))),
    platform,
  }
}

/**
 * Whether something in `namespace` shows: with a team, only in its projects'
 * namespaces; without one, anywhere but another organisation's projects (the
 * platform's own environments included).
 */
export function inNamespaceScope(scope: NamespaceScope, namespace: string | undefined): boolean {
  if (!namespace) return !scope.filtering
  return scope.filtering ? scope.mine.has(namespace) : !scope.foreign.has(namespace)
}

/**
 * Where to look when the caller cannot list cluster-wide: the projects'
 * environment namespaces, the platform's environments unless a team is
 * selected (they are nobody's team), and the namespace the shell selected.
 */
export function candidateNamespaces(envNamespaces: readonly string[], platformEnvironments: readonly string[], shellNamespace: string | undefined, filtering: boolean): string[] {
  return [...new Set([...envNamespaces, ...(filtering ? [] : platformEnvironments), ...(shellNamespace ? [shellNamespace] : [])])]
}

/** A list read cluster-wide, narrowed to what the scope shows. */
export function scopeList<L extends { items: Array<{ metadata: { namespace?: string } }>; namespaces?: string[] }>(list: L | undefined, scope: NamespaceScope): L | undefined {
  if (!list) return list
  return {
    ...list,
    items: list.items.filter((i) => inNamespaceScope(scope, i.metadata.namespace)),
    ...(list.namespaces ? { namespaces: list.namespaces.filter((n) => inNamespaceScope(scope, n)) } : {}),
  }
}
