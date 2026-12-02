/**
 * The /api/organizations test harness: a fake Keycloak, an in-memory console
 * database with two organisations (acme: alice admin, bob member; beta), a
 * platform admin (pat) and an outsider (dave), and every dependency of
 * handleOrganizations replaced. Shared by the organisation test files.
 */
import { groupExistsIn, handleOrganizations, type OrganizationsDeps, type Registry } from './organizations.ts'
import { FakeKeycloak } from './workspace/testing/fake-keycloak.ts'
import { MemoryDb } from './workspace/testing/memory-store.ts'
import { OrgDirectory } from './tenancy/directory.ts'
import { createLiveGroups } from './tenancy/entitlement.ts'
import { NO_ACCESS, orgAccess } from './tenancy/org-access.ts'
import type { RequestContext } from './request-user.ts'
import type { XrManifest } from './control-plane.ts'
import { AttemptLimiter, issueInvitation, memoryInvitationStore } from './tenancy/invitations.ts'

export const ACME = 'acme-x1y2z'
export const BETA = 'beta-q9w8e'

export async function setup() {
  const kc = new FakeKeycloak()
  const db = new MemoryDb()
  db.put('_directory', 'workspace.org-directory', 'acme', { slug: 'acme', tenantId: ACME, name: 'Acme', createdAt: '2026-01-01T00:00:00Z' })
  db.put('_directory', 'workspace.org-directory', 'beta', { slug: 'beta', tenantId: BETA, name: 'Beta', createdAt: '2026-01-02T00:00:00Z' })
  const ids = {
    alice: kc.addUser({ username: 'alice@acme.test' }),
    bob: kc.addUser({ username: 'bob@acme.test' }),
    pat: kc.addUser({ username: 'pat@platform.test' }),
    dave: kc.addUser({ username: 'dave@else.test' }),
  }
  for (const g of ['org-acme', 'org-acme-admin']) kc.join(ids.alice, g)
  kc.join(ids.bob, 'org-acme')
  kc.join(ids.bob, 'ws-team-acme.payments')
  kc.join(ids.pat, 'platform-admin')

  const directory = new OrgDirectory(db.directorySource(), { log: () => {} })
  const client = kc.client()
  const sessions: Array<{ tenantId: string; refresh: boolean }> = []
  const backfilled: XrManifest[] = []
  const migrated: string[] = []
  const invitations = memoryInvitationStore()
  const gitea: string[] = []
  const deletedXrs: XrManifest[] = []
  /** What a refreshed token's groups are; defaults to Keycloak's current answer. */
  const state = { refreshedGroups: null as string[] | null, tokenGroups: {} as Record<string, string[]> }
  const deps: Partial<OrganizationsDeps> = {
    unauthenticated: () => Promise.resolve('unauthenticated'),
    requirePermission: () => Promise.resolve(null),
    directory,
    kc: () => client,
    liveGroups: createLiveGroups(() => client),
    readRegistry: (userId, fallback) => {
      const raw = db.registry(userId) as unknown as Registry | undefined
      if (raw?.orgs?.length) return Promise.resolve({ orgs: raw.orgs, activeId: raw.activeId || raw.orgs[0].id })
      return Promise.resolve({
        orgs: [{ id: fallback || 'default', name: 'Default Organization', slug: fallback || 'default', createdAt: '' }],
        activeId: fallback || 'default',
        seeded: true,
      })
    },
    writeRegistry: (userId, _user, reg) => {
      db.setRegistry(userId, reg as unknown as Record<string, unknown>)
      return Promise.resolve(true)
    },
    issueSession: (_req, tenantId, opts) => {
      sessions.push({ tenantId, refresh: opts.refresh })
      return Promise.resolve({ cookie: `adhar_session=${tenantId || 'none'}; Path=/`, groups: state.refreshedGroups ?? [] })
    },
    renameWorkspaceDoc: () => Promise.resolve(),
    openStore: (t) => Promise.resolve(db.store(t)),
    startProvisioning: (input) =>
      Promise.resolve({
        id: 'job-1',
        orgId: input.orgId,
        orgName: input.orgName,
        orgSlug: input.orgSlug,
        status: 'running' as const,
        steps: [],
        startedAt: '2026-01-01T00:00:00Z',
        requestedBy: input.user,
      }),
    backfillXrs: (ms) => void backfilled.push(...ms),
    slugChecks: { namespaceExists: () => Promise.resolve(false), groupExists: groupExistsIn(client) },
    isMigrated: () => Promise.resolve(true),
    migrateTenant: (t) => {
      migrated.push(t)
      return Promise.resolve({ status: 'migrated' })
    },
    originOk: () => true,
    invitations,
    attempts: new AttemptLimiter(),
    orgCreateLimit: () => 100,
    ensureGitea: (input) => {
      gitea.push(`+${input.org}:${input.role}`)
      return Promise.resolve({ status: 'done', detail: 'added' })
    },
    removeGitea: (input) => {
      gitea.push(`-${input.org}`)
      return Promise.resolve({ status: 'done', detail: 'removed' })
    },
    reconcileGitea: () => Promise.resolve(),
    deleteXr: (m) => {
      deletedXrs.push(m)
      return Promise.resolve({ ok: true, status: 200, detail: 'deleted' })
    },
    latestJob: () => Promise.resolve(null),
  }
  // Creating an organisation needs a create-org invitation (or platform staff):
  // `call` sends this one with every create that names none.
  const issued = await issueInvitation(invitations, { kind: 'create-org', maxUses: 50 }, { id: 'staff', label: 'staff' })
  const createToken = 'token' in issued ? issued.token : ''
  return { kc, db, ids, directory, deps, sessions, backfilled, migrated, state, invitations, createToken, gitea, deletedXrs }
}

export type H = Awaited<ReturnType<typeof setup>>

export async function call(
  h: H,
  as: { userId: string; groups?: string[]; tenant?: string },
  method: string,
  subpath: string,
  body?: unknown,
) {
  const groups = as.groups ?? h.kc.groupsOf(as.userId)
  const tenant = as.tenant ?? ACME
  const org = tenant.startsWith('_') ? null : await h.directory.byTenant(tenant)
  const u = h.kc.users.get(as.userId)!
  const ctx: RequestContext = {
    user: { id: as.userId, email: u.email ?? '', name: u.username, roles: ['viewer'], groups, tenants: [] },
    activeTenant: tenant,
    org,
    access: org ? orgAccess(groups, org.slug) : NO_ACCESS,
    personal: !org,
    degraded: false,
  }
  if (method === 'POST' && subpath === '' && body && typeof body === 'object' && !('invitation' in body)) {
    body = { ...body, invitation: h.createToken }
  }
  const req = new Request(`http://console.test/api/organizations/${subpath}`, {
    method,
    ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  })
  const res = await handleOrganizations(req, subpath, { ...h.deps, context: () => Promise.resolve(ctx) })
  return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie') }
}
