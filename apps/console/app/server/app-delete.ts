import { env } from '@adhar/utils'
import { CONSOLE_PERMISSIONS } from '@adhar/auth/server'
import { requirePermission } from './k8s/access.ts'
import { getRequestContext, type RequestContext, unauthorized } from './request-user.ts'
import { giteaConn, giteaFetcher } from './gitea-auth.ts'
import { apiServerFetch, type K8sIdentity, resolveIdentity } from './k8s/gateway.ts'
import { isPlatformAdmin } from './tenancy/org-access.ts'
import { type LiveGroups, sharedLiveGroups } from './tenancy/entitlement.ts'
import {
  type ApplicationOrg,
  applicationOrganisation,
  type GiteaApi,
  giteaAsUser,
  giteaOrgOf,
  repoOrgFor,
} from './tenancy/repo-scope.ts'
import { isPlatformRepo } from '../data/catalog-platform-repos.ts'
import { APPLICATION_GVR, CONTROL_PLANE_NAMESPACE } from '../data/catalog-custom-apps.ts'

/**
 * `POST /api/apps/delete` — delete a custom application from the platform.
 *
 * Request:  `{ name: string, deleteRepo: boolean, confirm: string }`
 * Response: `{ ok, name, deleting, steps: AppDeleteStep[] }` (200), or
 *           `{ error, detail }` with 400 / 401 / 403 / 405 / 502 / 503 when the
 *           request is refused before anything is touched.
 *
 * An application created through the control plane is ONE Application XR in
 * `adhar-system`; Crossplane composes everything else from it — an Argo CD
 * Application per environment, and the databases, caches and event pools the
 * app declared. Deleting the composed Argo CD apps directly (what the generic
 * catalog teardown does) only makes Crossplane put them back. So this handler
 * deletes the XR and lets Crossplane remove what it composed.
 *
 *   1. Application XR — deleted AS THE SIGNED-IN USER through the k8s gateway
 *      (impersonation on clusters without OIDC), so the user's own RBAC
 *      decides; a 403 from the apiserver is reported verbatim. Foreground
 *      propagation: the XR stays (with a deletionTimestamp) until the garbage
 *      collector has removed its composed resources, so "still deleting" is
 *      observable instead of the XR vanishing while its database lingers.
 *   2. Gitea repository `<org>/<name>` — only when asked, and only after step 1
 *      succeeded (or the XR was already gone). `<org>` is the APPLICATION's
 *      organisation (the install org only for the platform's own), and the
 *      delete runs AS the caller through Gitea's Sudo, so Gitea's permissions
 *      apply too. Platform repositories, pull mirrors and archived
 *      repositories are refused before anything is deleted.
 *
 * Before either, the Application must be the caller's organisation's
 * (tenancy/repo-scope.ts); platform staff may delete any.
 *
 * A missing object counts as done: the goal is the platform state.
 */

export interface AppDeleteRequest {
  name?: unknown
  deleteRepo?: unknown
  confirm?: unknown
}

export interface AppDeleteStep {
  id: 'application' | 'repo'
  label: string
  ok: boolean
  /** True when there was nothing to do (already gone, not asked). */
  skipped?: boolean
  detail?: string
}

export interface AppDeleteResult {
  ok: boolean
  name: string
  /** True when the XR is still finalising (Crossplane removing composed resources). */
  deleting: boolean
  steps: AppDeleteStep[]
}

/*
 * Who may delete an application is Kubernetes RBAC:
 * `delete applications.console.adhar.io` (CONSOLE_PERMISSIONS.applicationsDelete).
 * The XR delete below also runs as the caller, but the source repository is
 * removed with Gitea ADMIN credentials, so the console's own check is the gate.
 */

/** DNS-1123 label — what an Application XR name and its repo name must be. */
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/

export type Validation =
  | { ok: true; name: string; deleteRepo: boolean }
  | { ok: false; status: number; error: string; detail: string }

/** Validate the request body. Pure — no I/O. */
export function validateAppDelete(body: AppDeleteRequest | null | undefined): Validation {
  if (!body || typeof body !== 'object') {
    return { ok: false, status: 400, error: 'invalid_body', detail: 'Expected a JSON object.' }
  }
  const { name, confirm, deleteRepo } = body
  if (typeof name !== 'string' || !DNS_LABEL.test(name)) {
    return { ok: false, status: 400, error: 'invalid_name', detail: 'The application name must be a DNS-1123 label (lowercase letters, digits and dashes, at most 63 characters).' }
  }
  if (typeof confirm !== 'string' || confirm !== name) {
    return { ok: false, status: 400, error: 'confirm_mismatch', detail: `Type the application name (${name}) to confirm.` }
  }
  if (deleteRepo !== undefined && typeof deleteRepo !== 'boolean') {
    return { ok: false, status: 400, error: 'invalid_body', detail: '`deleteRepo` must be a boolean.' }
  }
  if (isPlatformRepo(name)) {
    return { ok: false, status: 400, error: 'platform_app', detail: `${name} is part of the platform and cannot be deleted from the catalog.` }
  }
  return { ok: true, name, deleteRepo: deleteRepo === true }
}

/** Why a Gitea repository must not be deleted from here, or null when it may be. Pure. */
export function repoRefusal(repo: { name?: string; mirror?: boolean; archived?: boolean }): string | null {
  if (isPlatformRepo(repo.name, repo)) {
    return repo.mirror
      ? `${repo.name} is a pull mirror of upstream code, not an application repository.`
      : `${repo.name} is a platform repository.`
  }
  if (repo.archived) return `${repo.name} is archived — unarchive it in Gitea first if it really should go.`
  return null
}

/** The Gitea org the catalog lists repositories from (same rule as /api/config's `giteaOrg`). */
export function catalogOrg(): string {
  return env('GITEA_TEMPLATES_ORG') ?? env('GITEA_ORG') ?? 'adhar'
}

function json(body: unknown, status: number, cookie?: string): Response {
  const res = Response.json(body, { status })
  if (cookie) res.headers.append('set-cookie', cookie)
  return res
}

async function readErr(r: Response): Promise<string> {
  const t = await r.text().catch(() => '')
  try {
    const j = JSON.parse(t) as { message?: string }
    if (j.message) return j.message.slice(0, 400)
  } catch { /* plain text */ }
  return t.slice(0, 400)
}

function auditLine(entry: Record<string, unknown>): void {
  try {
    console.log(JSON.stringify({ ts: new Date().toISOString(), kind: 'app.delete', ...entry }))
  } catch { /* never let logging break a request */ }
}

/** What the handler talks to — the seam tests replace. */
export interface AppDeleteDeps {
  context(req: Request): Promise<RequestContext | null>
  permit(req: Request): Promise<Response | null>
  /** The caller's groups straight from Keycloak (null: cannot ask; the token's are used). */
  liveGroups: LiveGroups
  /** The Application XR's organisation (tenancy/repo-scope.ts). */
  appOrg(name: string): Promise<ApplicationOrg>
  /** Gitea's REST API with the admin credentials; null when Gitea is not wired. */
  gitea(): GiteaApi | null
  identity(req: Request): Promise<K8sIdentity | null>
  apiServer: typeof apiServerFetch
  /** The platform organisation's Gitea org (`GITEA_ORG`). */
  installOrg(): string
}

const DEFAULT_DEPS: AppDeleteDeps = {
  context: getRequestContext,
  permit: (req) => requirePermission(req, CONSOLE_PERMISSIONS.applicationsDelete),
  liveGroups: sharedLiveGroups,
  appOrg: (name) => applicationOrganisation(name),
  gitea: () => {
    const c = giteaConn()
    return c ? giteaFetcher(c) : null
  },
  identity: (req) => resolveIdentity(req),
  apiServer: apiServerFetch,
  installOrg: catalogOrg,
}

/**
 * Delete an application, scoped to the caller's organisation:
 *
 *   • the Application XR must be THEIR organisation's (its adhar.io/organisation
 *     label, else its project's organisation) — someone else's is "not found",
 *     and nothing is touched; one whose organisation cannot be told is refused;
 *   • the repository is `<their org>/<name>` (the install org `adhar` only for
 *     the platform organisation, and for platform staff deleting a platform
 *     app), deleted AS the caller through Gitea's Sudo, so Gitea's own
 *     permissions apply too.
 *
 * Platform staff may delete any organisation's application; its repository is
 * then that organisation's.
 */
export async function handleAppDelete(req: Request, overrides: Partial<AppDeleteDeps> = {}): Promise<Response> {
  const deps: AppDeleteDeps = { ...DEFAULT_DEPS, ...overrides }
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 })
  const auth = await deps.context(req)
  if (!auth) return unauthorized()
  const cookie = auth.refreshedCookie
  const who = (auth.user as { username?: string }).username ?? auth.user.email ?? auth.user.id

  const denied = await deps.permit(req)
  if (denied) {
    if (cookie) denied.headers.append('set-cookie', cookie)
    return denied
  }

  let body: AppDeleteRequest
  try {
    body = (await req.json()) as AppDeleteRequest
  } catch {
    return json({ error: 'invalid_json', detail: 'The request body is not JSON.' }, 400, cookie)
  }
  const v = validateAppDelete(body)
  if (!v.ok) return json({ error: v.error, detail: v.detail }, v.status, cookie)
  const { name, deleteRepo } = v

  // ── whose application is this? Decided before anything is touched. ──
  const live = await deps.liveGroups.get(auth.user.id, 0).catch(() => null)
  const staff = (live ? isPlatformAdmin(live) : false)
  const callerOrg = auth.org?.slug ?? null
  const installOrg = deps.installOrg()
  const scope = repoOrgFor({ staff, orgSlug: callerOrg }, installOrg)
  if ('refuse' in scope) return json({ error: 'no_organisation', detail: scope.refuse }, 409, cookie)
  const owner = await deps.appOrg(name)
  if (owner === null) {
    return json({ error: 'ownership_unavailable', detail: 'The control plane could not be asked whose application this is; nothing was deleted. Try again shortly.' }, 503, cookie)
  }
  if (owner.exists && !staff) {
    if (owner.org === null) {
      return json({ error: 'ownership_unknown', detail: `${name} names no organisation, so only a platform admin can delete it.` }, 403, cookie)
    }
    if (owner.org !== callerOrg) {
      // Another organisation's application: not this caller's to know about.
      return json({ error: 'not_found', detail: `There is no application ${name} in your organisation.` }, 404, cookie)
    }
  }
  // The repository's org: the application's organisation when known, else the caller's.
  const appOrgSlug = owner.exists && owner.org ? owner.org : callerOrg
  // (The ownership check above already holds a non-staff caller to their own
  // organisation, and an application that is already gone to the caller's.)
  const org = appOrgSlug ? giteaOrgOf(appOrgSlug, installOrg) : installOrg

  // Check the repository BEFORE deleting anything, so a refusal (mirror,
  // archived, Gitea unreachable, no Gitea account) leaves the application
  // untouched. Reads use the admin identity; the delete runs as the caller.
  const api = deleteRepo ? deps.gitea() : null
  let asUser: GiteaApi | null = null
  let repoGone = false
  if (deleteRepo) {
    if (!api) return json({ error: 'gitea_not_configured', detail: 'Gitea is not configured on the console, so the repository cannot be deleted. Untick it to delete only the application.' }, 503, cookie)
    try {
      const r = await api(`/repos/${encodeURIComponent(org)}/${encodeURIComponent(name)}`)
      if (r.status === 404) {
        repoGone = true
        await r.body?.cancel()
      } else if (!r.ok) {
        return json({ error: 'gitea_unavailable', detail: `Could not check ${org}/${name} in Gitea (${r.status} ${await readErr(r)}). Nothing was deleted.` }, 502, cookie)
      } else {
        const repo = (await r.json()) as { name?: string; mirror?: boolean; archived?: boolean }
        const why = repoRefusal({ ...repo, name: repo.name ?? name })
        if (why) return json({ error: 'repo_protected', detail: `${why} Nothing was deleted.` }, 400, cookie)
      }
      if (!repoGone) {
        const as = await giteaAsUser(api, { subject: auth.user.id, email: auth.user.email, username: (auth.user as { username?: string }).username })
        if (!as.ok) return json({ error: 'gitea_account_missing', detail: `The repository is deleted as you, and ${as.detail}. Nothing was deleted.` }, 409, cookie)
        asUser = as.fetch
      }
    } catch (e) {
      return json({ error: 'gitea_unavailable', detail: `Could not reach Gitea: ${e instanceof Error ? e.message : String(e)}. Nothing was deleted.` }, 502, cookie)
    }
  }

  const steps: AppDeleteStep[] = []
  let deleting = false

  /* ── 1. Application XR, as the user ── */
  const id = await deps.identity(req)
  const xrPath = `/apis/${APPLICATION_GVR.group}/${APPLICATION_GVR.version}/namespaces/${CONTROL_PLANE_NAMESPACE}/${APPLICATION_GVR.resource}/${encodeURIComponent(name)}`
  if (!id) {
    steps.push({ id: 'application', label: 'Application resource', ok: false, detail: 'No cluster identity for your session — sign in again.' })
  } else {
    try {
      const r = await deps.apiServer(id, xrPath, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'DeleteOptions', apiVersion: 'v1', propagationPolicy: 'Foreground' }),
      })
      if (r.status === 404) {
        await r.body?.cancel()
        steps.push({ id: 'application', label: 'Application resource', ok: true, skipped: true, detail: `${CONTROL_PLANE_NAMESPACE}/${name} was already gone` })
      } else if (r.ok) {
        // 200 with the object while finalizers run; 200 with a Status when it
        // was removed outright. Either way the deletion is accepted.
        const obj = (await r.json().catch(() => ({}))) as { kind?: string; metadata?: { deletionTimestamp?: string } }
        deleting = obj.kind !== 'Status' && Boolean(obj.metadata?.deletionTimestamp)
        steps.push({
          id: 'application',
          label: 'Application resource',
          ok: true,
          detail: deleting
            ? `${CONTROL_PLANE_NAMESPACE}/${name} is deleting — Crossplane is removing its Argo CD apps and composed resources`
            : `${CONTROL_PLANE_NAMESPACE}/${name} deleted`,
        })
      } else {
        // RBAC refusals and anything else, verbatim from the apiserver.
        steps.push({ id: 'application', label: 'Application resource', ok: false, detail: `${r.status} ${await readErr(r)}` })
      }
    } catch (e) {
      steps.push({ id: 'application', label: 'Application resource', ok: false, detail: e instanceof Error ? e.message : String(e) })
    }
  }
  const xrOk = steps[0]?.ok === true

  /* ── 2. Gitea repository (admin connection, only after step 1) ── */
  if (!deleteRepo) {
    steps.push({ id: 'repo', label: 'Source repository', ok: true, skipped: true, detail: 'kept' })
  } else if (!xrOk) {
    steps.push({ id: 'repo', label: 'Source repository', ok: true, skipped: true, detail: `kept — ${org}/${name} is only deleted after the application is` })
  } else if (repoGone) {
    steps.push({ id: 'repo', label: 'Source repository', ok: true, skipped: true, detail: `${org}/${name} was already gone` })
  } else {
    try {
      // As the caller (Sudo): Gitea's own permissions apply on top of the console's.
      const r = await asUser!(`/repos/${encodeURIComponent(org)}/${encodeURIComponent(name)}`, { method: 'DELETE' })
      if (r.status === 404) steps.push({ id: 'repo', label: 'Source repository', ok: true, skipped: true, detail: `${org}/${name} was already gone` })
      else if (r.ok) steps.push({ id: 'repo', label: 'Source repository', ok: true, detail: `${org}/${name} deleted` })
      else steps.push({ id: 'repo', label: 'Source repository', ok: false, detail: `${r.status} ${await readErr(r)}` })
      await r.body?.cancel().catch(() => {})
    } catch (e) {
      steps.push({ id: 'repo', label: 'Source repository', ok: false, detail: e instanceof Error ? e.message : String(e) })
    }
  }

  const ok = steps.every((s) => s.ok)
  auditLine({
    user: who,
    app: name,
    deleteRepo,
    repo: deleteRepo ? `${org}/${name}` : undefined,
    org: callerOrg,
    staff,
    ok,
    steps: steps.map((s) => ({ id: s.id, ok: s.ok, skipped: s.skipped ?? false, detail: s.detail })),
  })
  const result: AppDeleteResult = { ok, name, deleting, steps }
  return json(result, 200, cookie)
}
