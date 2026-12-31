import { PLATFORM_ORG_SLUG } from './org-access.ts'
import {
  applicationProject,
  defaultProjectOf,
  listProjectOwners,
  projectsOfOrg,
} from './org-projects.ts'
import { DEFAULT_PROJECT } from '../control-plane.ts'

/**
 * Where a scaffold may write — decided BEFORE anything is created.
 *
 * The scaffolder runs with the console's own Gitea credentials and the
 * console's ServiceAccount, so these are its only guard. Until 2026-11-29:
 *
 *   - every repository went into the install-wide Gitea org (`GITEA_ORG`,
 *     the platform's own), whatever organisation the person worked in — and
 *     the organisation's own AppProject admits only `<org>/*` repositories, so
 *     the service could never deploy there anyway;
 *   - the Application XR's project was whatever the request said, defaulting
 *     to `adhar` — the PLATFORM's project — with no check that the caller's
 *     organisation owns it;
 *   - Application XRs share one namespace (adhar-system), so scaffolding a
 *     name another organisation already uses server-side-applied over THEIR
 *     Application (same field manager, so no conflict was even reported);
 *   - `scaffold.templatesRepo` named any `owner/repo`, which was then read
 *     with the admin credential and copied into the caller's new repository.
 *
 * Platform staff keep their latitude (any project, the install's org from the
 * platform organisation or a personal tenant). Everyone else gets their
 * organisation's Gitea org, a project their organisation owns, and a 409 on a
 * name another organisation holds.
 */

export interface ScaffoldScopeInput {
  staff: boolean
  /** The organisation the caller works in; null = a personal tenant. */
  org: string | null
  requestedProject?: string
  /** The team the service is created for (its declared owner, `group:<slug>`). */
  owner?: string
  gitops: boolean
  appName: string
  /** `GITEA_ORG` — the platform organisation's Gitea org. */
  installGiteaOrg: string
  /** `scaffold.templatesRepo` as the request named it, if it did. */
  templatesRepo?: string
  /** The platform's templates repository, `owner/repo`. */
  platformTemplatesRepo: string
}

export interface ScaffoldScopeDeps {
  /** The projects an organisation owns; null = cannot be read. */
  projectsOfOrg(slug: string): Promise<string[] | null>
  /** The projects one team of an organisation owns; null = cannot be read. */
  projectsOfTeam?(org: string, team: string): Promise<string[] | null>
  /** A project's organisation; null = no such project; undefined = cannot be read. */
  projectOrganisation(name: string): Promise<string | null | undefined>
  /**
   * The Gitea organisation a project's repositories go in, when it has one of
   * its own (Project `status.giteaOrganisation`); null/'' = its organisation's
   * (a project created before 2026-12-31, or not composed yet); undefined =
   * cannot be read.
   */
  projectGiteaOrganisation?(name: string): Promise<string | null | undefined>
  /** An existing Application XR and its project; null = cannot be read. */
  applicationProject(
    name: string,
  ): Promise<{ exists: false } | { exists: true; project: string | null } | null>
}

export type ScaffoldScope =
  /**
   * giteaOrg: where the repository is created (the project's own Gitea
   * organisation when it has one). imageOrg: the organisation's Gitea org,
   * which names the Harbor project app-ci publishes the image to — a project's
   * Gitea organisation has no Harbor project of its own.
   */
  | { ok: true; giteaOrg: string; imageOrg: string; project: string }
  | { ok: false; status: number; error: string; detail: string }

const refuse = (status: number, error: string, detail: string): ScaffoldScope => ({
  ok: false,
  status,
  error,
  detail,
})

/** The project the owning team's services go in, or '' when it has none (or nobody was named). */
async function projectOfTeam(i: ScaffoldScopeInput, deps: ScaffoldScopeDeps): Promise<string> {
  const team = (i.owner ?? '').trim().toLowerCase().replace(/^.*[:/]/, '')
  if (!team || !i.org || !deps.projectsOfTeam) return ''
  const mine = (await deps.projectsOfTeam(i.org, team)) ?? []
  return defaultProjectOf(i.org, mine) ?? mine[0] ?? ''
}

export async function scaffoldScope(
  i: ScaffoldScopeInput,
  deps: ScaffoldScopeDeps,
): Promise<ScaffoldScope> {
  if (!i.staff && i.templatesRepo && i.templatesRepo !== i.platformTemplatesRepo) {
    return refuse(
      403,
      'templates_repo_refused',
      `Templates come from ${i.platformTemplatesRepo}; only platform staff can scaffold from another repository.`,
    )
  }

  const tenantOrg = i.org && i.org !== PLATFORM_ORG_SLUG ? i.org : null
  let giteaOrg: string
  if (tenantOrg) giteaOrg = tenantOrg
  else if (i.org === PLATFORM_ORG_SLUG || i.staff) giteaOrg = i.installGiteaOrg
  else {
    return refuse(
      409,
      'no_organisation',
      'Switch to an organisation before creating a service: a personal workspace has no Gitea organisation or project to put it in.',
    )
  }
  if (!i.gitops) return { ok: true, giteaOrg, imageOrg: giteaOrg, project: '' }

  // ── the project ──
  let project: string
  // `adhar` is also the DEFAULT a template's own `project` parameter carries
  // (agent-service): in a tenant organisation that is the template speaking,
  // not the person choosing the platform's project, so it means "unset".
  const raw = i.requestedProject?.trim()
  const requested = raw === DEFAULT_PROJECT && tenantOrg ? undefined : raw
  if (requested) {
    if (!i.staff) {
      const owner = await deps.projectOrganisation(requested)
      if (owner === undefined) {
        return refuse(
          503,
          'project_check_unavailable',
          'The control plane could not be asked who owns that project; try again shortly.',
        )
      }
      if (owner === null) {
        return refuse(404, 'project_not_found', `There is no project "${requested}".`)
      }
      if (owner !== i.org) {
        return refuse(
          403,
          'project_not_in_organisation',
          `Project "${requested}" belongs to another organisation.`,
        )
      }
    }
    project = requested
  } else if ((project = await projectOfTeam(i, deps)) !== '') {
    // The catalog lists a service under the team that owns its project, so one
    // made for a team goes in that team's project — the organisation's default
    // project may be another team's, and the service would be listed there.
  } else if (i.staff && !tenantOrg) {
    project = DEFAULT_PROJECT
  } else {
    const org = i.org!
    const projects = await deps.projectsOfOrg(org)
    if (projects === null) {
      return refuse(
        503,
        'project_check_unavailable',
        "The control plane could not be asked for your organisation's projects; try again shortly.",
      )
    }
    const chosen = defaultProjectOf(org, projects)
    if (!chosen) {
      return projects.length === 0
        ? refuse(
          409,
          'no_project',
          `Organisation "${org}" has no project to deploy into yet; ask an organisation admin to create one.`,
        )
        : refuse(
          400,
          'project_required',
          `Choose a project for the service: ${projects.join(', ')}.`,
        )
    }
    project = chosen
  }

  // ── the name: Application XRs are one namespace for every organisation ──
  const existing = await deps.applicationProject(i.appName)
  if (existing === null) {
    if (!i.staff) {
      return refuse(
        503,
        'application_check_unavailable',
        'The control plane could not be asked whether that name is free; try again shortly.',
      )
    }
  } else if (existing.exists && existing.project !== project) {
    const theirs = existing.project ? await deps.projectOrganisation(existing.project) : null
    const ours = tenantOrg ?? (await deps.projectOrganisation(project)) ?? i.org
    if (!theirs || theirs !== ours) {
      return refuse(
        409,
        'application_name_taken',
        `An application named "${i.appName}" already exists in another organisation; choose another name.`,
      )
    }
  }
  // ── the repository's Gitea organisation: the project's own, when it has one ──
  // Read after the project is decided (and, for anyone but staff, checked to be
  // the caller's organisation's). A Gitea organisation that is the
  // organisation's own, or one that cannot be read, leaves the repository in
  // the organisation's: a repository is the one thing a re-run cannot undo, and
  // the organisation's AppProject admits its own organisation's repositories.
  const own = deps.projectGiteaOrganisation ? await deps.projectGiteaOrganisation(project) : null
  if (own === undefined) {
    return refuse(
      503,
      'project_check_unavailable',
      'The control plane could not be asked where that project keeps its repositories; try again shortly.',
    )
  }
  return { ok: true, giteaOrg: own || giteaOrg, imageOrg: giteaOrg, project }
}

/** The control-plane lookups, read with the console's ServiceAccount. */
export const clusterScaffoldScopeDeps: ScaffoldScopeDeps = {
  projectsOfOrg: (slug) => projectsOfOrg(slug),
  projectsOfTeam: async (org, team) => {
    const all = await listProjectOwners()
    return all?.filter((p) => p.organisation === org && p.team === team).map((p) => p.name).sort() ?? null
  },
  projectOrganisation: async (name) => {
    const all = await listProjectOwners()
    if (!all) return undefined
    const p = all.find((x) => x.name === name)
    // A project that names no organisation belongs to none a caller can be in.
    return p ? p.organisation ?? '' : null
  },
  projectGiteaOrganisation: async (name) => {
    const all = await listProjectOwners()
    if (!all) return undefined
    return all.find((x) => x.name === name)?.giteaOrganisation ?? null
  },
  applicationProject: (name) => applicationProject(name),
}
