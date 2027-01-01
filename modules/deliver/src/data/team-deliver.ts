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
import { orgOwns, type TeamLensState, teamOwns } from '@adhar/shell-ui'
import { isActiveWaiver, isExpiringSoon } from './security-findings.ts'
import type { GateView, Waiver } from './security-types.ts'

/** An Argo CD application: by its AppProject, or the namespace it deploys into. */
export function argoAppOfTeam(lens: TeamLensState, app: { spec?: { project?: string; destination?: { namespace?: string } } }): boolean {
  return teamOwns(lens, { project: app.spec?.project, namespace: app.spec?.destination?.namespace })
}

/** A Kargo stage, freight, warehouse or promotion: its Kargo project is its namespace. */
export function kargoOfTeam(lens: TeamLensState, item: { project: string }): boolean {
  return teamOwns(lens, { project: item.project, namespace: item.project })
}

/** A namespaced report (Trivy vulnerability/SBOM report): by the namespace it describes. */
export function reportOfTeam(lens: TeamLensState, r: { metadata?: { namespace?: string } }): boolean {
  return teamOwns(lens, { namespace: r.metadata?.namespace })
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
