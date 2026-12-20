/**
 * A Plane project's Adhar side — the applications its linked Adhar project
 * deploys and the repositories it owns (pure; tested in `project-adhar_test.ts`).
 */

/** A platform project as `GET /api/workspace/projects` has it. */
export interface AdharProject {
  slug: string
  name: string
  teams?: string[]
  argoProject?: string
  giteaOrg?: string
  /** The Project object's name. */
  xrName?: string
}

export interface AdharProjects {
  items: AdharProject[]
  /** Every Project object of the organisation, also those the console did not create. */
  owners: Array<{ project: string; teams: string[] }>
}

export interface PlaneSide {
  name: string
  external_source?: string | null
  external_id?: string | null
}

/**
 * The platform project a Plane project belongs to. What somebody chose in the
 * project's settings wins, "not linked" (null) included; otherwise it is the one the
 * platform created it for, which Plane keeps in `external_id`. `project` is missing
 * when that one is not (or not yet) in the organisation's list.
 */
export function linkedAdharProject(
  chosen: string | null | undefined,
  plane: PlaneSide | undefined,
  known: AdharProjects | undefined,
  organisation: string,
): { slug: string; project?: AdharProject } | null {
  if (chosen === null) return null
  const own = plane?.external_source === 'adhar' ? plane.external_id : undefined
  const name = chosen || own
  if (!name) return null
  const recorded = (chosen && known?.items.find((p) => p.slug === chosen)) || known?.items.find((p) => (p.xrName ?? p.argoProject) === name)
  if (recorded) return { slug: recorded.slug, project: recorded }
  // One the console holds no record of: made by the CLI or from Git.
  const owner = known?.owners.find((o) => o.project === name)
  return { slug: name, project: owner && { slug: name, name: name === own && plane ? plane.name : name, teams: owner.teams, argoProject: name, giteaOrg: organisation } }
}

export interface AppRow {
  name: string
  namespace: string
  sync: string
  health: string
  /** Needs a person's attention: not healthy, or drifted from Git. */
  attention: boolean
}

export interface RawApp {
  metadata: { name: string }
  spec: { project: string; destination: { namespace?: string } }
  status: { sync: { status: string }; health: { status: string } }
}

/** Applications of one Argo CD project; what needs attention first, then by name. */
export function appRows(apps: RawApp[], argoProject: string): AppRow[] {
  return apps
    .filter((a) => a.spec.project === argoProject)
    .map((a) => {
      const sync = a.status.sync.status || 'Unknown'
      const health = a.status.health.status || 'Unknown'
      return { name: a.metadata.name, namespace: a.spec.destination.namespace ?? '', sync, health, attention: !['Healthy', 'Progressing'].includes(health) || sync === 'OutOfSync' }
    })
    .sort((a, b) => Number(b.attention) - Number(a.attention) || a.name.localeCompare(b.name))
}

export type Tone = 'healthy' | 'failed' | 'paused' | 'info' | 'unknown'

export function healthTone(health: string): Tone {
  if (health === 'Healthy') return 'healthy'
  if (health === 'Degraded' || health === 'Missing') return 'failed'
  if (health === 'Progressing') return 'info'
  if (health === 'Suspended') return 'paused'
  return 'unknown'
}

/** One line for the section heading: "5 applications · 1 needs attention". */
export function appsSummary(rows: AppRow[]): string {
  const bad = rows.filter((r) => r.attention).length
  const n = `${rows.length} application${rows.length === 1 ? '' : 's'}`
  return bad ? `${n} · ${bad} need${bad === 1 ? 's' : ''} attention` : rows.length ? `${n} · all healthy and in sync` : n
}

export interface RepoRow {
  name: string
  openPrs: number
  language?: string
  updated: string
}

export function repoRows(repos: Array<{ name: string; open_pr_counter?: number; language?: string; updated_at: string; archived?: boolean }>, max = 8): { rows: RepoRow[]; more: number } {
  const live = repos.filter((r) => !r.archived).sort((a, b) => b.updated_at.localeCompare(a.updated_at))
  return { rows: live.slice(0, max).map((r) => ({ name: r.name, openPrs: r.open_pr_counter ?? 0, language: r.language || undefined, updated: r.updated_at })), more: Math.max(0, live.length - max) }
}
