import { apiServerFetch } from './k8s/gateway.ts'
import { getK8sServiceToken, getTool } from './tool-registry.ts'
import { giteaConn, giteaFetcher } from './gitea-auth.ts'
import { getKeycloakAdmin, type IdentityDirectory } from './workspace/keycloak-admin.ts'
import {
  type ApplyOutcome,
  applyXr,
  failureCount,
  organisationManifest,
  projectManifest,
  readXr,
  teamManifest,
  type XrManifest,
  type XrReadiness,
} from './control-plane.ts'
import { orgAdminGroup, orgMemberGroup, teamGroup } from './tenancy/org-access.ts'
import { DEFAULT_ENVIRONMENTS, DEFAULT_TEAM_NAME, DEFAULT_TEAM_SLUG, provisionedTeamDescription } from './tenancy/defaults.ts'
import { ensureGiteaOrgMembership, type GiteaMembershipResult } from './tenancy/gitea-membership.ts'
import { KIND, openStore, type ProjectDoc, type Store, type TeamDoc } from './workspace/store.ts'

/**
 * Tenant provisioner — turns a new organisation into a real, isolated tenant,
 * and reports each part as the system that owns it says it is.
 *
 * Through the control plane (ADR-0026), which is the normal path:
 *
 *   • **Identity**      — Keycloak groups `org-<slug>` / `org-<slug>-admin`, the
 *                         creator in both (the console's: Keycloak is the only
 *                         user store, and the composition only BINDS them).
 *   • **Organisation**  — the Organisation XR. Its composition makes the home
 *                         namespace, quota and RBAC, the Gitea organisation,
 *                         the private Harbor project `<slug>`, and the
 *                         organisation's OWN delivery credentials (a Gitea bot,
 *                         a Harbor robot, an object-store user and a RabbitMQ
 *                         vhost) behind its credential store `tenant-<slug>`.
 *   • **Default team**  — "Platform Team": its Keycloak group `ws-team-<slug>.platform` (the
 *                         creator in it) and the Team XR (its Gitea team).
 *   • **Default project** — the Project XR `<slug>`: environments dev, test and
 *                         prod, their namespaces, quotas and network policy,
 *                         the Argo CD AppProject and the Kargo project.
 *   • **Gitea access**  — the creator in the Gitea organisation's Owners team,
 *                         so they can push (tenancy/gitea-membership.ts).
 *   • **Grafana**       — a folder and team (the console's; nothing composes it).
 *
 * Every XR step is reported from its CONDITIONS — `done` only once Ready=True
 * (and TenancyReady for the project), `failed` when the composition refused
 * it (Synced=False: a reserved name, a namespace someone else holds) — never
 * because the console applied it. Applying is idempotent (server-side apply),
 * so the whole run can be retried.
 *
 * Without a control plane (the Organisation CRD absent, or no ServiceAccount)
 * the console provisions directly: namespace and RBAC, the Gitea and Harbor
 * organisations — never an Argo CD AppProject (see below). A control plane that
 * REFUSES the Organisation is not "absent": that refusal is reported and
 * nothing is provisioned around it.
 */

export type StepStatus = 'pending' | 'running' | 'waiting' | 'done' | 'deferred' | 'skipped' | 'failed'

export type ProvisionSystem =
  | 'keycloak'
  | 'controlplane'
  | 'credentials'
  | 'team'
  | 'project'
  | 'gitea-access'
  | 'grafana'
  // the direct (no control plane) path
  | 'namespace'
  | 'gitea'
  | 'harbor'

export interface ProvisionStepResult {
  system: ProvisionSystem
  label: string
  /**
   * `waiting`  — accepted, the control plane is still converging
   * `deferred` — completes by itself later (e.g. Gitea access at the person's
   *              first Gitea sign-in); not a failure
   */
  status: StepStatus
  detail?: string
}

export interface ProvisionInput {
  slug: string
  name: string
  /** The creating user's Keycloak id (the token's `sub`), put in both groups. */
  userRef?: string
  /** What the organisation is for, as typed during onboarding. */
  description?: string
  /** The console tenant id holding the organisation's documents. */
  tenant?: string
  /** The creator, for their Gitea access. */
  user?: { id: string; name: string; email: string }
}

/** The organisation's member group — the name Grafana and Harbor are given for it. */
export const groupForOrg = (slug: string) => orgMemberGroup(slug)

const ok = (status: number) => status >= 200 && status < 300

async function k8sApply(token: string, path: string, manifest: unknown): Promise<Response> {
  return apiServerFetch(token, path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(manifest),
  })
}

/* ── Keycloak identity groups ── */
async function provisionKeycloak(input: ProvisionInput): Promise<ProvisionStepResult> {
  const label = `Keycloak groups ${orgMemberGroup(input.slug)}, ${orgAdminGroup(input.slug)}`
  const kc = getKeycloakAdmin()
  if (!kc) return { system: 'keycloak', label, status: 'skipped', detail: 'Keycloak admin not configured' }
  try {
    // Organisation creation already did this inline (organizations.ts); it is
    // repeated, idempotently, so the job's report is about what is TRUE.
    await kc.ensureOrgGroups(input.slug)
    if (input.userRef) {
      await kc.addUserToGroup(input.userRef, orgMemberGroup(input.slug))
      await kc.addUserToGroup(input.userRef, orgAdminGroup(input.slug))
    }
    return { system: 'keycloak', label, status: 'done', detail: input.userRef ? 'groups ready, creator is admin' : 'groups ready' }
  } catch (e) {
    return { system: 'keycloak', label, status: 'failed', detail: (e as Error).message }
  }
}

/* ── Kubernetes namespace + RBAC (the isolation boundary) ── */
async function provisionNamespace(input: ProvisionInput): Promise<ProvisionStepResult> {
  const label = `Namespace ${input.slug} + RBAC`
  const token = getK8sServiceToken()
  if (!token) return { system: 'namespace', label, status: 'skipped', detail: 'no service-account token' }
  try {
    const nsRes = await k8sApply(token, '/api/v1/namespaces', {
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: {
        name: input.slug,
        labels: {
          'adhar.io/tenant': input.slug,
          'adhar.io/org': input.slug,
          'app.kubernetes.io/managed-by': 'adhar-console',
        },
      },
    })
    if (!ok(nsRes.status) && nsRes.status !== 409) {
      return { system: 'namespace', label, status: 'failed', detail: `namespace ${nsRes.status}` }
    }
    // The same two bindings the Organisation composition makes (admin-rbac /
    // member-rbac in compositions/organisation/local.yaml), with the
    // apiserver's `oidc:` group prefix: admins administer the namespace,
    // members may read it. Binding the MEMBER group to admin — as this path
    // once did — made every member an administrator.
    for (const binding of [
      { name: `${input.slug}-org-admin`, role: 'admin', group: orgAdminGroup(input.slug) },
      { name: `${input.slug}-org-view`, role: 'view', group: orgMemberGroup(input.slug) },
    ]) {
      const rbRes = await k8sApply(
        token,
        `/apis/rbac.authorization.k8s.io/v1/namespaces/${input.slug}/rolebindings`,
        {
          apiVersion: 'rbac.authorization.k8s.io/v1',
          kind: 'RoleBinding',
          metadata: { name: binding.name, namespace: input.slug, labels: { 'adhar.io/organisation': input.slug } },
          roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: binding.role },
          subjects: [
            { kind: 'Group', name: `oidc:${binding.group}`, apiGroup: 'rbac.authorization.k8s.io' },
          ],
        },
      )
      if (!ok(rbRes.status) && rbRes.status !== 409) {
        return {
          system: 'namespace',
          label,
          status: 'failed',
          detail: `namespace ready, RoleBinding ${binding.name} ${rbRes.status}`,
        }
      }
    }
    return {
      system: 'namespace',
      label,
      status: 'done',
      detail: `namespace; ${orgAdminGroup(input.slug)} admin, ${orgMemberGroup(input.slug)} view`,
    }
  } catch (e) {
    return { system: 'namespace', label, status: 'failed', detail: (e as Error).message }
  }
}

/*
 * No Argo CD AppProject — on ANY path. The Project composition composes the
 * AppProject `<project>` (the default project is `<slug>`) and refuses to take
 * an AppProject of that name it did not make; one the console made first
 * would hold the organisation's own default project unready forever. With no
 * control plane there is no Project either, and nothing deploys through an
 * AppProject the console invents. Pinned by tenant_provisioner_test.ts.
 */

/* ── Gitea org for the tenant's repositories ── */
async function provisionGitea(input: ProvisionInput): Promise<ProvisionStepResult> {
  const label = `Gitea org ${input.slug}`
  const tool = getTool('gitea')
  const conn = giteaConn()
  if (!tool?.baseUrl || !conn) {
    return { system: 'gitea', label, status: 'skipped', detail: 'Gitea admin not configured' }
  }
  try {
    // `giteaConn()` already ends `base` at `/api/v1`, so paths here are
    // relative to it — passing `/api/v1/orgs` built `…/api/v1/api/v1/orgs`,
    // which Gitea answers with a plain 404. The step then reported
    // `gitea 404` and every tenant was created without its Gitea org.
    const res = await giteaFetcher(conn)('/orgs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: input.slug,
        full_name: input.name,
        visibility: 'private',
      }),
    })
    if (res.status === 422) {
      return { system: 'gitea', label, status: 'done', detail: 'org already exists' }
    }
    if (!ok(res.status)) {
      return { system: 'gitea', label, status: 'failed', detail: `gitea ${res.status}` }
    }
    return { system: 'gitea', label, status: 'done', detail: 'org created (private)' }
  } catch (e) {
    return { system: 'gitea', label, status: 'failed', detail: (e as Error).message }
  }
}

/* ── Shared: basic-auth fetch for tools the console holds admin creds for ── */

/**
 * Admin-credentialled call to a backing tool.
 *
 * Grafana and Harbor both take HTTP Basic with the admin account the console
 * already holds for its proxy, so there is no separate credential to provision
 * or rotate for this. Returns null when the tool is not configured, which the
 * callers report as `skipped` rather than `failed` — an install without Harbor
 * has not failed to provision Harbor.
 */
function adminFetch(tool: 'grafana' | 'harbor') {
  const def = getTool(tool)
  if (!def?.baseUrl || !def.username || !def.password) return null
  const auth = `Basic ${btoa(`${def.username}:${def.password}`)}`
  const base = def.baseUrl.replace(/\/$/, '')
  return (path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`${base}${path}`, {
      ...init,
      headers: {
        accept: 'application/json',
        authorization: auth,
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...(init.headers as Record<string, string> | undefined),
      },
    })
}

/* ── Grafana: a folder per tenant, owned by the tenant's team ── */

/**
 * Give the organization somewhere of its own in Grafana.
 *
 * A folder, a team, and the permission that ties them together. The folder is
 * the part that matters: without it every tenant's dashboards land in the same
 * flat list, and "which of these are ours" stops having an answer as soon as
 * there is a second tenant.
 *
 * The team is created too, and named for the Keycloak group, so that an install
 * with Grafana team sync configured has something to sync INTO. Open-source
 * Grafana has no team sync, so membership fills in by hand or as people are
 * added — which is why a missing team is reported, not fatal.
 *
 * Idempotent: an existing folder (412 Precondition Failed on a duplicate uid)
 * and an existing team (409) are both treated as success.
 */
async function provisionGrafana(input: ProvisionInput): Promise<ProvisionStepResult> {
  const label = `Grafana folder ${input.name}`
  const call = adminFetch('grafana')
  if (!call) return { system: 'grafana', label, status: 'skipped', detail: 'Grafana admin not configured' }

  const uid = `org-${input.slug}`.slice(0, 40)
  try {
    const folderRes = await call('/api/folders', {
      method: 'POST',
      body: JSON.stringify({ uid, title: input.name }),
    })
    // 409/412 both mean "already there", which is the desired end state.
    if (!ok(folderRes.status) && folderRes.status !== 409 && folderRes.status !== 412) {
      return { system: 'grafana', label, status: 'failed', detail: `folder ${folderRes.status}` }
    }

    // Best-effort from here: the folder exists, and that is the useful part.
    const teamName = groupForOrg(input.slug)
    let teamId: number | undefined
    const teamRes = await call('/api/teams', { method: 'POST', body: JSON.stringify({ name: teamName }) })
    if (ok(teamRes.status)) {
      teamId = ((await teamRes.json().catch(() => ({}))) as { teamId?: number }).teamId
    } else if (teamRes.status === 409) {
      const found = await call(`/api/teams/search?name=${encodeURIComponent(teamName)}`)
      const body = (await found.json().catch(() => ({}))) as { teams?: Array<{ id: number }> }
      teamId = body.teams?.[0]?.id
    }

    if (teamId) {
      await call(`/api/folders/${uid}/permissions`, {
        method: 'POST',
        // 2 = Edit. The tenant's own people manage their own dashboards.
        body: JSON.stringify({ items: [{ teamId, permission: 2 }] }),
      }).catch(() => undefined)
      return { system: 'grafana', label, status: 'done', detail: `folder + team ${teamName} (edit)` }
    }
    return { system: 'grafana', label, status: 'done', detail: 'folder ready; team not created' }
  } catch (e) {
    return { system: 'grafana', label, status: 'failed', detail: (e as Error).message }
  }
}

/* ── Harbor: a private project per tenant ── */

/**
 * A registry project the tenant pushes to.
 *
 * The platform's own project model already expects one — `ProjectDoc` carries a
 * `harborProject` alongside `giteaOrg` and `argoProject` — but nothing created
 * it, so that field pointed at a project that did not exist and every tenant
 * shared `library`.
 *
 * Private by default: a registry that is public until someone remembers to
 * change it is the wrong default for a multi-tenant platform. The Keycloak group
 * is added as a project member where Harbor's OIDC group support allows it, so
 * access follows the same group as everything else.
 */
async function provisionHarbor(input: ProvisionInput): Promise<ProvisionStepResult> {
  const label = `Harbor project ${input.slug}`
  const call = adminFetch('harbor')
  if (!call) return { system: 'harbor', label, status: 'skipped', detail: 'Harbor admin not configured' }

  try {
    const res = await call('/api/v2.0/projects', {
      method: 'POST',
      body: JSON.stringify({
        project_name: input.slug,
        metadata: { public: 'false' },
      }),
    })
    // 409 = already exists, which is the end state we want.
    if (!ok(res.status) && res.status !== 409) {
      return { system: 'harbor', label, status: 'failed', detail: `harbor ${res.status}` }
    }

    // Group membership is best-effort: it needs Harbor configured for OIDC
    // groups, and the project existing is the part that unblocks pushes.
    await call(`/api/v2.0/projects/${encodeURIComponent(input.slug)}/members`, {
      method: 'POST',
      body: JSON.stringify({
        // 2 = Developer: push and pull, but not project administration.
        role_id: 2,
        member_group: { group_name: groupForOrg(input.slug), group_type: 3 },
      }),
    }).catch(() => undefined)

    return {
      system: 'harbor',
      label,
      status: 'done',
      detail: res.status === 409 ? 'project already exists' : 'project created (private)',
    }
  } catch (e) {
    return { system: 'harbor', label, status: 'failed', detail: (e as Error).message }
  }
}


/* ───────────────────────── the journey ───────────────────────── */

/** What one provisioning run talks to — the seam tests replace. */
export interface ProvisionDeps {
  kc(): IdentityDirectory | null
  applyXr(m: XrManifest): Promise<ApplyOutcome>
  /** Null when the cluster cannot be asked (not the same as "not ready"). */
  readXr(m: XrManifest): Promise<XrReadiness | null>
  openStore(tenant: string): Promise<Store | null>
  ensureGitea(input: { org: string; role: 'admin'; subject?: string; email?: string; username?: string }): Promise<GiteaMembershipResult>
  identity(input: ProvisionInput): Promise<ProvisionStepResult>
  grafana(input: ProvisionInput): Promise<ProvisionStepResult>
  /** The direct path, for a platform without a control plane. */
  direct: {
    namespace(input: ProvisionInput): Promise<ProvisionStepResult>
    gitea(input: ProvisionInput): Promise<ProvisionStepResult>
    harbor(input: ProvisionInput): Promise<ProvisionStepResult>
  }
  sleep(ms: number): Promise<void>
  now(): number
}

export const DEFAULT_PROVISION_DEPS: ProvisionDeps = {
  kc: getKeycloakAdmin,
  applyXr: (m) => applyXr(m),
  readXr: (m) => readXr(m),
  openStore,
  ensureGitea: (input) => ensureGiteaOrgMembership(input),
  identity: provisionKeycloak,
  grafana: provisionGrafana,
  direct: { namespace: provisionNamespace, gitea: provisionGitea, harbor: provisionHarbor },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
}

export interface ProvisionOptions {
  /** How long the run waits for the control plane before it reports what is still converging. */
  deadlineMs?: number
  pollMs?: number
}

/** The XRs of the journey, by step. */
export function journeyManifests(input: ProvisionInput): { organisation: XrManifest; team: XrManifest; project: XrManifest } {
  return {
    organisation: organisationManifest({ slug: input.slug, name: input.name, description: input.description }),
    team: teamManifest({ slug: DEFAULT_TEAM_SLUG, name: DEFAULT_TEAM_NAME, description: `The first team of ${input.name}.` }, input.slug),
    project: projectManifest({
      name: input.slug,
      organisation: input.slug,
      team: DEFAULT_TEAM_SLUG,
      description: input.description || `The default project of ${input.name}.`,
    }),
  }
}

/** The steps a run reports, before any has run — what the progress screen shows first. */
export function plannedSteps(input: Pick<ProvisionInput, 'slug' | 'name'>): ProvisionStepResult[] {
  return [
    { system: 'keycloak', label: `Identity groups ${orgMemberGroup(input.slug)} and ${orgAdminGroup(input.slug)}`, status: 'pending' },
    { system: 'controlplane', label: `Organisation ${input.slug}: namespace, quota and access`, status: 'pending' },
    { system: 'credentials', label: 'Gitea organisation, private Harbor project, delivery credentials, object storage and messaging', status: 'pending' },
    { system: 'team', label: `Default team "${DEFAULT_TEAM_NAME}" (${teamGroup(input.slug, DEFAULT_TEAM_SLUG)})`, status: 'pending' },
    { system: 'project', label: `Default project ${input.slug}: ${DEFAULT_ENVIRONMENTS.join(', ')} environments, Argo CD and Kargo`, status: 'pending' },
    { system: 'gitea-access', label: `Your admin access to the Gitea organisation ${input.slug}`, status: 'pending' },
    { system: 'grafana', label: `Grafana folder and team for ${input.name}`, status: 'pending' },
  ]
}

const TERMINAL: ReadonlySet<StepStatus> = new Set(['done', 'deferred', 'skipped', 'failed'])

function fromReadiness(r: XrReadiness | null, prev: ProvisionStepResult): ProvisionStepResult {
  if (!r) return { ...prev, status: 'waiting', detail: 'The control plane could not be asked just now; trying again.' }
  if (r.state === 'ready') return { ...prev, status: 'done', detail: r.detail }
  if (r.state === 'failed') return { ...prev, status: 'failed', detail: r.detail }
  if (r.state === 'missing') return { ...prev, status: 'waiting', detail: r.detail }
  return { ...prev, status: 'waiting', detail: r.detail }
}

/**
 * The organisation's delivery set-up, from its `CredentialsReady` condition
 * (Provisioning → Retrying with the setup Job's failure count → Provisioned),
 * or — on a control plane older than that condition — `status.phase`.
 */
export function credentialsFrom(r: XrReadiness | null, prev: ProvisionStepResult): ProvisionStepResult {
  if (!r || r.state === 'missing') return { ...prev, status: 'waiting', detail: 'Waiting for the organisation resource.' }
  if (r.state === 'failed') return { ...prev, status: 'failed', detail: 'The organisation resource was refused, so nothing was set up for it.' }
  const c = r.conditions.find((x) => x.type === 'CredentialsReady')
  if (c) {
    if (c.status === 'True') return { ...prev, status: 'done', detail: c.message || 'ready' }
    const n = failureCount(c)
    return {
      ...prev,
      status: 'waiting',
      detail: n !== null
        ? `Retrying — the setup job has failed ${n} time${n === 1 ? '' : 's'} so far and keeps trying${c.message ? ` (${c.message})` : ''}`
        : c.message || 'The organisation set-up job is creating them (Gitea, Harbor, object storage, messaging).',
    }
  }
  const phase = typeof r.status.phase === 'string' ? r.status.phase : ''
  const store = typeof r.status.deliveryStore === 'string' ? r.status.deliveryStore : ''
  if (phase === 'Provisioned' || r.state === 'ready') {
    return { ...prev, status: 'done', detail: store ? `ready; credentials served by store ${store}` : 'ready' }
  }
  return { ...prev, status: 'waiting', detail: 'The organisation set-up job is creating them (Gitea, Harbor, object storage, messaging).' }
}

/**
 * One provisioning run: apply everything (idempotently), then follow the
 * control plane until every part is ready, refused, or the deadline passes.
 * `onUpdate` receives the steps each time any of them changes. Never throws.
 */
export async function runProvisioning(
  input: ProvisionInput,
  deps: ProvisionDeps = DEFAULT_PROVISION_DEPS,
  onUpdate: (steps: ProvisionStepResult[]) => Promise<void> | void = () => {},
  opts: ProvisionOptions = {},
): Promise<ProvisionStepResult[]> {
  const deadlineMs = opts.deadlineMs ?? 15 * 60_000
  const pollMs = opts.pollMs ?? 5_000
  let steps = plannedSteps(input)
  const at = (sys: ProvisionSystem) => steps.find((s) => s.system === sys)!
  let last = ''
  const set = async (sys: ProvisionSystem, next: Partial<ProvisionStepResult>) => {
    steps = steps.map((s) => (s.system === sys ? { ...s, ...next } : s))
    const now = JSON.stringify(steps)
    if (now !== last) {
      last = now
      try {
        await onUpdate(steps)
      } catch {
        // a progress write failing must not stop the provisioning
      }
    }
  }
  const xrs = journeyManifests(input)

  // 1. Identity — first, because everything else binds these groups.
  await set('keycloak', { status: 'running' })
  const identity = await deps.identity(input).catch((e) => ({ system: 'keycloak' as const, label: at('keycloak').label, status: 'failed' as const, detail: String(e) }))
  await set('keycloak', { status: identity.status, detail: identity.detail })

  // 2. The Organisation XR.
  await set('controlplane', { status: 'running', detail: undefined })
  const applied = await deps.applyXr(xrs.organisation)
  const noControlPlane = !applied.ok && (applied.status === 404 || /ServiceAccount token unavailable/.test(applied.detail))
  if (noControlPlane) {
    // The platform has no control plane: provision directly, as the console always did.
    await set('controlplane', { status: 'skipped', detail: `no control plane on this platform (${applied.detail}); provisioning directly` })
    const direct = await Promise.all([
      deps.direct.namespace(input),
      deps.direct.gitea(input),
      deps.direct.harbor(input),
    ])
    await set('credentials', {
      status: direct.some((d) => d.status === 'failed') ? 'failed' : 'done',
      detail: direct.map((d) => `${d.label}: ${d.status}${d.detail ? ` (${d.detail})` : ''}`).join('; '),
    })
    await set('team', { status: 'skipped', detail: 'teams need the control plane' })
    await set('project', { status: 'skipped', detail: 'projects need the control plane' })
  } else if (!applied.ok) {
    // Refused (a name another organisation's XR holds, an invalid object):
    // reported, and nothing is provisioned around the refusal.
    await set('controlplane', { status: 'failed', detail: applied.detail })
    await set('credentials', { status: 'failed', detail: 'not set up: the organisation resource was refused' })
    await set('team', { status: 'skipped', detail: 'not created: the organisation resource was refused' })
    await set('project', { status: 'skipped', detail: 'not created: the organisation resource was refused' })
  } else {
    await set('controlplane', { status: 'waiting', detail: applied.detail })
    // 3. The default team: its Keycloak group (the creator in it), its console
    //    record, its Team XR. The control plane holds the project until both exist.
    await set('team', { status: 'running' })
    const teamPrep = await prepareTeam(input, deps)
    if (teamPrep) await set('team', { status: 'failed', detail: teamPrep.detail })
    else {
      const teamOut = await deps.applyXr(xrs.team)
      await set('team', teamOut.ok ? { status: 'waiting', detail: teamOut.detail } : { status: 'failed', detail: teamOut.detail })
    }
    // 4. The default project.
    await set('project', { status: 'running' })
    await prepareProject(input, deps)
    const projOut = await deps.applyXr(xrs.project)
    await set('project', projOut.ok ? { status: 'waiting', detail: projOut.detail } : { status: 'failed', detail: projOut.detail })
  }

  // 5. Grafana — the console's own, independent of everything above.
  await set('grafana', { status: 'running' })
  const graf = await deps.grafana(input).catch((e) => ({ status: 'failed' as const, detail: String(e) }))
  await set('grafana', { status: graf.status, detail: graf.detail })

  // 6. Follow the control plane until done, refused or out of time.
  const started = deps.now()
  let giteaTriedAt = -Infinity
  for (;;) {
    if (!noControlPlane && applied.ok) {
      const [org, team, project] = await Promise.all([
        deps.readXr(xrs.organisation),
        at('team').status === 'failed' ? Promise.resolve(null) : deps.readXr(xrs.team),
        at('project').status === 'failed' ? Promise.resolve(null) : deps.readXr(xrs.project),
      ])
      await set('controlplane', fromReadiness(org, at('controlplane')))
      await set('credentials', credentialsFrom(org, at('credentials')))
      if (at('team').status !== 'failed') await set('team', fromReadiness(team, at('team')))
      if (at('project').status !== 'failed') await set('project', fromReadiness(project, at('project')))
    }
    // Gitea access once the Gitea organisation can exist; retried every 30 s.
    const giteaUp = noControlPlane || at('credentials').status === 'done' || at('controlplane').status === 'done'
    if (!TERMINAL.has(at('gitea-access').status) || at('gitea-access').status === 'deferred') {
      if (at('controlplane').status === 'failed') {
        await set('gitea-access', { status: 'skipped', detail: 'no Gitea organisation: the organisation resource was refused' })
      } else if (giteaUp && deps.now() - giteaTriedAt >= 30_000 && input.user) {
        giteaTriedAt = deps.now()
        const g = await deps.ensureGitea({ org: input.slug, role: 'admin', subject: input.user.id, email: input.user.email, username: input.user.name })
        await set('gitea-access', {
          status: g.status === 'pending' ? 'deferred' : g.status,
          detail: g.detail,
        })
      } else if (!input.user) {
        await set('gitea-access', { status: 'skipped', detail: 'no creator to add' })
      } else if (at('gitea-access').status === 'pending') {
        await set('gitea-access', { status: 'waiting', detail: 'Waiting for the Gitea organisation.' })
      }
    }
    const open = steps.filter((s) => !TERMINAL.has(s.status))
    const giteaStillTrying = at('gitea-access').status === 'deferred' && open.length > 0
    if (open.length === 0 && !giteaStillTrying) break
    if (deps.now() - started >= deadlineMs) {
      // Out of time: say what is still converging rather than calling it failed.
      for (const s of open) {
        await set(s.system, { status: 'waiting', detail: `${s.detail ?? 'still converging'} — still in progress after ${Math.round(deadlineMs / 60_000)} min; it finishes on its own, or retry provisioning.` })
      }
      break
    }
    await deps.sleep(pollMs)
  }
  return steps
}

/** The overall outcome of a run's steps. */
export function jobStatusOf(steps: ProvisionStepResult[]): 'succeeded' | 'partial' | 'failed' {
  const failed = steps.filter((s) => s.status === 'failed')
  const open = steps.filter((s) => !TERMINAL.has(s.status))
  if (failed.length > 0 && failed.length + steps.filter((s) => s.status === 'skipped').length === steps.length) return 'failed'
  if (failed.length > 0 || open.length > 0) return 'partial'
  return 'succeeded'
}

/**
 * The default team, before its XR: the Keycloak group the Team XR publishes
 * (`ws-team-<org>.platform`) with the creator in it, and the console's team record
 * (Settings → Teams). Null when done; the failure otherwise.
 */
async function prepareTeam(input: ProvisionInput, deps: ProvisionDeps): Promise<{ detail: string } | null> {
  const kc = deps.kc()
  const group = teamGroup(input.slug, DEFAULT_TEAM_SLUG)
  try {
    if (kc) {
      await kc.ensureGroup(group)
      if (input.userRef) await kc.addUserToGroup(input.userRef, group)
    }
    const store = input.tenant ? await deps.openStore(input.tenant) : null
    if (store) {
      const teams = await store.list<TeamDoc>(KIND.team)
      if (!teams.some((t) => t.data.slug === DEFAULT_TEAM_SLUG)) {
        const doc: TeamDoc = {
          slug: DEFAULT_TEAM_SLUG,
          name: DEFAULT_TEAM_NAME,
          description: provisionedTeamDescription(input.name),
          createdAt: new Date(deps.now()).toISOString(),
        }
        await store.put(KIND.team, crypto.randomUUID(), doc, input.userRef ?? 'system')
      }
    }
    return null
  } catch (e) {
    return { detail: `team ${group}: ${e instanceof Error ? e.message : String(e)}` }
  }
}

/** The console's record of the default project (Settings → Projects). Best-effort. */
async function prepareProject(input: ProvisionInput, deps: ProvisionDeps): Promise<void> {
  const store = input.tenant ? await deps.openStore(input.tenant).catch(() => null) : null
  if (!store) return
  try {
    const projects = await store.list<ProjectDoc>(KIND.project)
    if (projects.some((p) => p.data.slug === input.slug)) return
    const doc: ProjectDoc = {
      slug: input.slug,
      name: input.name,
      description: input.description || `The default project of ${input.name}.`,
      tenantId: input.tenant!,
      teams: [DEFAULT_TEAM_SLUG],
      giteaOrg: input.slug,
      argoProject: input.slug,
      harborProject: input.slug,
      xrName: input.slug,
      environments: [...DEFAULT_ENVIRONMENTS],
      createdAt: new Date(deps.now()).toISOString(),
    }
    await store.put(KIND.project, crypto.randomUUID(), doc, input.userRef ?? 'system')
  } catch (e) {
    console.warn('[provisioning] could not record the default project:', e instanceof Error ? e.message : e)
  }
}

/**
 * Re-read the control plane for a finished or orphaned run's steps (a job left
 * `running` by a console that restarted, or `partial` because it timed out)
 * and say what is true now. Applies nothing.
 */
export async function refreshSteps(
  input: ProvisionInput,
  steps: ProvisionStepResult[],
  deps: Pick<ProvisionDeps, 'readXr'> = DEFAULT_PROVISION_DEPS,
): Promise<ProvisionStepResult[]> {
  const xrs = journeyManifests(input)
  const by = (sys: ProvisionSystem) => steps.find((s) => s.system === sys)
  const org = by('controlplane')
  if (!org || org.status === 'skipped') return steps
  const [o, t, p] = await Promise.all([deps.readXr(xrs.organisation), deps.readXr(xrs.team), deps.readXr(xrs.project)])
  return steps.map((s) => {
    if (s.status === 'failed' && s.system !== 'controlplane' && s.system !== 'team' && s.system !== 'project') return s
    switch (s.system) {
      case 'controlplane':
        return fromReadiness(o, s)
      case 'credentials':
        return credentialsFrom(o, s)
      case 'team':
        return fromReadiness(t, s)
      case 'project':
        return fromReadiness(p, s)
      default:
        return s
    }
  })
}
