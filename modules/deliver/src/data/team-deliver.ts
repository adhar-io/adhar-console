/**
 * The selected team's lens over Deliver's data (pure; tested in
 * `team-deliver_test.ts`).
 *
 * Deliver's hooks read cluster-wide lists — every Argo CD application, every
 * Kargo project, every Trivy report, every Harbor repository — so with the
 * Pariksha team selected the pages showed the Platform Team's work too
 * (2027-01-01). The hooks narrow here, once, so every view that reads them
 * agrees. The rule is `teamOwns`: with a team selected, only what one of its
 * projects owns; platform packages (Argo CD project `default`, Kargo project
 * `adhar-environments`) belong to no project and stay out; with no team,
 * nothing changes. Raw Project XR lists cross organisations, so they are also
 * narrowed to the organisation (`orgOwns`).
 */
import { type ForeignLens, ofAnotherOrganisation, orgOwns, PLATFORM_ORG, type TeamLensState, teamOwns } from '@adhar/shell-ui'
import { isActiveWaiver, isExpiringSoon } from './security-findings.ts'
import type { GateView, Waiver } from './security-types.ts'

/**
 * What the platform itself owns, which no project does: its packages' Argo CD
 * project, the Kargo project of its environments, and the namespaces its own
 * workloads run in. The platform organisation's Platform Team owns these
 * (shell-ui isPlatformTeam); until 2027-01-02 no team did, so with the
 * Platform Team selected Deliver showed none of the platform's own work.
 */
export const PLATFORM_ARGO_PROJECT = 'default'
export const PLATFORM_KARGO_PROJECT = 'adhar-environments'
export const PLATFORM_NAMESPACES: ReadonlySet<string> = new Set(['adhar-system', 'kube-system', 'local-path-storage', PLATFORM_KARGO_PROJECT])

/** The lens as Deliver reads it: `useTeamProjects()`. */
export interface DeliverLens extends TeamLensState {
  /** Control-plane names of the organisation's projects; null while unknown. */
  orgProjectNames?: ReadonlySet<string> | null
  /** The selected organisation's slug; null while unknown. */
  org?: string | null
  /** The platform organisation's Platform Team is selected. */
  platformTeam?: boolean
}

/** The platform's own items belong to the platform organisation (or show while it is unknown). */
function inPlatformOrg(lens: { org?: string | null }): boolean {
  return !lens.org || lens.org === PLATFORM_ORG
}

/**
 * An Argo CD application under a selected team: by its AppProject, or the
 * namespace it deploys into; the platform's packages for the Platform Team.
 */
export function argoAppOfTeam(lens: DeliverLens, app: { spec?: { project?: string; destination?: { namespace?: string } } }): boolean {
  return teamOwns(lens, { project: app.spec?.project, namespace: app.spec?.destination?.namespace }) ||
    Boolean(lens.filtering && lens.platformTeam && app.spec?.project === PLATFORM_ARGO_PROJECT)
}

/**
 * An Argo CD application with no team selected: every project of the
 * organisation, and in the platform organisation its packages too. Reading
 * only the organisation's one configured AppProject (`default` for the
 * platform organisation) hid every project's applications (2027-01-02);
 * while the projects are unknown it is still that one, so nothing blanks.
 */
export function argoAppOfOrg(lens: DeliverLens, app: { spec?: { project?: string } }, configuredProject: string): boolean {
  const project = app.spec?.project
  if (!lens.orgProjectNames) return project === configuredProject
  return Boolean(project && (project === configuredProject || lens.orgProjectNames.has(project) || (inPlatformOrg(lens) && project === PLATFORM_ARGO_PROJECT)))
}

/** A Kargo stage, freight, warehouse or promotion: its Kargo project is its namespace; the platform's environments for the Platform Team. */
export function kargoOfTeam(lens: DeliverLens, item: { project: string }): boolean {
  return teamOwns(lens, { project: item.project, namespace: item.project }) ||
    Boolean(lens.filtering && lens.platformTeam && item.project === PLATFORM_KARGO_PROJECT)
}

/**
 * Kargo objects with no team selected: the organisation's projects', and the
 * platform's environments in the platform organisation — never another
 * organisation's (the Kargo lists are cluster-wide). Everything while unknown.
 */
export function kargoOfOrg(lens: Pick<DeliverLens, 'orgProjectNames' | 'org'>, item: { project: string }): boolean {
  if (!lens.orgProjectNames) return true
  return lens.orgProjectNames.has(item.project) || (inPlatformOrg(lens) && item.project === PLATFORM_KARGO_PROJECT)
}

/** A namespaced report (Trivy vulnerability/SBOM report): by the namespace it describes; the platform's namespaces for the Platform Team. */
export function reportOfTeam(lens: DeliverLens, r: { metadata?: { namespace?: string } }): boolean {
  const ns = r.metadata?.namespace
  return teamOwns(lens, { namespace: ns }) || Boolean(lens.filtering && lens.platformTeam && ns && PLATFORM_NAMESPACES.has(ns))
}

/**
 * Applications (Flow, Rollouts) by project: the team's with a team selected;
 * with none, the organisation's — the lists are cluster-wide and held every
 * organisation's, plus — in the platform organisation — what no project owns
 * (the platform's packages). Nothing is narrowed while the organisation's
 * projects are unknown. A selected team stays strict: no platform packages.
 */
export function projectAppsInScope<A extends { project?: string }>(
  apps: readonly A[],
  lens: { filtering: boolean; projectNames: ReadonlySet<string>; orgProjectNames?: ReadonlySet<string> | null; org?: string | null },
): A[] {
  const scope = lens.filtering ? lens.projectNames : lens.orgProjectNames
  if (!scope) return [...apps]
  const lower = new Set([...scope].map((p) => p.toLowerCase()))
  const keepUnowned = !lens.filtering && inPlatformOrg(lens)
  return apps.filter((a) => (a.project ? lower.has(a.project.toLowerCase()) : keepUnowned))
}

/**
 * Names of the applications the team's projects own: each Application XR's
 * name (its project resolved by the caller) and each Project XR's
 * `status.applications`. What Harbor repositories and CI gates are matched by,
 * since both are named after the application, not the project.
 */
export function teamApplicationNames(
  lens: TeamLensState,
  apps: readonly { name: string; project: string }[],
  projects: readonly { name: string; applications?: readonly string[] }[],
): Set<string> {
  const out = new Set<string>()
  for (const a of apps) if (lens.projectNames.has(a.project)) out.add(a.name)
  for (const p of projects) if (lens.projectNames.has(p.name)) for (const a of p.applications ?? []) out.add(a)
  return out
}

/** The last path segment of a repository or image name, without `.git` or a tag: `adhar/shop/web:1` → `web`. */
export function repoLeaf(repo: string | undefined): string {
  if (!repo) return ''
  const path = repo.replace(/[?#].*$/, '').replace(/\.git$/, '').replace(/[@:][^/]*$/, '').replace(/\/+$/, '')
  return path.slice(path.lastIndexOf('/') + 1)
}

/** A Harbor repository (`<harbor project>/<app>`): the team's when it is named after one of its applications. */
export function registryRepoOfTeam(lens: TeamLensState, teamApps: ReadonlySet<string>, repo: string): boolean {
  if (!lens.filtering) return true
  return teamApps.has(repoLeaf(repo))
}

/**
 * A CI security gate. Every app-ci run lives in `adhar-system`, so the
 * namespace rarely says whose it is; the application and the repository do.
 */
export function gateOfTeam(lens: TeamLensState, teamApps: ReadonlySet<string>, gate: Pick<GateView, 'namespace' | 'app' | 'repo'>): boolean {
  if (!lens.filtering) return true
  return teamOwns(lens, { namespace: gate.namespace }) || (!!gate.app && teamApps.has(gate.app)) || teamApps.has(repoLeaf(gate.repo))
}

/** A waiver: it names the project it was requested for. */
export function waiverOfTeam(lens: TeamLensState, w: Pick<Waiver, 'target'>): boolean {
  return teamOwns(lens, { project: w.target?.project })
}

/** The waiver list narrowed to the team, with its counts recounted so they describe what is listed. */
export function waiversOfTeam<R extends { items: Waiver[]; counts: { requested: number; active: number; expiringSoon: number } }>(
  lens: TeamLensState,
  resp: R,
  now: number,
): R {
  if (!lens.filtering) return resp
  const items = resp.items.filter((w) => waiverOfTeam(lens, w))
  return {
    ...resp,
    items,
    counts: {
      requested: items.filter((w) => w.status === 'requested').length,
      active: items.filter((w) => isActiveWaiver(w, now)).length,
      expiringSoon: items.filter((w) => isExpiringSoon(w, now)).length,
    },
  }
}

/**
 * Project names read straight from the control plane: always only the
 * organisation's (the XR list holds every organisation's projects), and only
 * the team's while a team is selected.
 */
export function projectNamesInScope(lens: TeamLensState, orgProjects: ReadonlySet<string> | null, names: readonly string[]): string[] {
  return names.filter((n) => orgOwns(orgProjects, n) && teamOwns(lens, { project: n }))
}

/**
 * Clusters under the team lens: each counts only the team's applications.
 * Argo CD's own per-cluster count is every application on it, which a cluster
 * holding none of the team's would otherwise still show.
 */
export function teamClusterRows<C extends { appsCount: number; environments: { apps: readonly unknown[] }[] }>(rows: readonly C[], filtering: boolean): C[] {
  if (!filtering) return [...rows]
  return rows.map((c) => ({ ...c, appsCount: c.environments.reduce((n, e) => n + e.apps.length, 0) }))
}

/* ─── other organisations' items (no team selected included) ─── */

/**
 * The Harbor project of an image reference (`harbor.<host>/<project>/<repo>:tag`),
 * or undefined when it names no registry host.
 */
export function harborProjectOfImage(image: string | undefined): string | undefined {
  const parts = (image ?? '').split('@')[0].split('/')
  return parts.length >= 3 ? parts[1] : undefined
}

/**
 * A Trivy report shows unless it sits in another organisation's namespace; with
 * a team selected, only the team's (reportOfTeam). The Adhar organisation's
 * staff read every namespace's reports, so with no team the tenants' showed.
 */
export function reportInScope(lens: DeliverLens & ForeignLens, r: { metadata?: { namespace?: string } }): boolean {
  if (ofAnotherOrganisation(lens, { namespace: r.metadata?.namespace })) return false
  return !lens.filtering || reportOfTeam(lens, r)
}

/**
 * A CI gate shows unless it is another organisation's build — by the run's
 * organisation label, its namespace or its image's Harbor project; with a team
 * selected, only the team's (gateOfTeam).
 */
export function gateInScope(
  lens: TeamLensState & ForeignLens,
  teamApps: ReadonlySet<string>,
  gate: Pick<GateView, 'namespace' | 'app' | 'repo' | 'image' | 'organisation'>,
): boolean {
  if (ofAnotherOrganisation(lens, { namespace: gate.namespace, organisation: gate.organisation, harborProject: harborProjectOfImage(gate.image) })) return false
  return gateOfTeam(lens, teamApps, gate)
}

/** Harbor projects of this organisation and the platform's; never another organisation's own. */
export function harborProjectsInScope<P extends { name: string }>(lens: ForeignLens, projects: readonly P[]): P[] {
  return projects.filter((p) => !ofAnotherOrganisation(lens, { harborProject: p.name }))
}
