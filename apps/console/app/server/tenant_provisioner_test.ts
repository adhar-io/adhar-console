/**
 * Provisioning an organisation is one observable journey: each part is
 * reported as the control plane says it is — `done` only once its XR is
 * Ready (and TenancyReady for the project), `failed` with Crossplane's own
 * words when the composition refused it — never because the console applied
 * it. A control plane that REFUSES is not "absent": nothing is provisioned
 * around a refusal. And a job is re-read from the cluster when looked at, so
 * a slow convergence ends `succeeded` without a retry.
 */
import { assert, assertEquals, assertFalse } from 'jsr:@std/assert@1'
import {
  jobStatusOf,
  type ProvisionDeps,
  type ProvisionStepResult,
  refreshSteps,
  runProvisioning,
} from './tenant-provisioner.ts'
import { readinessOf, type XrManifest, type XrReadiness } from './control-plane.ts'
import { FakeKeycloak } from './workspace/testing/fake-keycloak.ts'
import { MemoryDb } from './workspace/testing/memory-store.ts'
import { KIND } from './workspace/store.ts'
import { getProvisioningJob, PROVISIONING_KIND, startProvisioning } from './provisioning-jobs.ts'

const ready = (kind: string, name: string, status: Record<string, unknown> = {}) =>
  readinessOf(kind, name, { status: { ...status, conditions: [{ type: 'Synced', status: 'True' }, { type: 'Ready', status: 'True' }] } })
const creating = (kind: string, name: string) =>
  readinessOf(kind, name, { status: { conditions: [{ type: 'Synced', status: 'True' }, { type: 'Ready', status: 'False', reason: 'Creating' }] } })

function setup() {
  const kc = new FakeKeycloak()
  const db = new MemoryDb()
  const user = { id: kc.addUser({ username: 'dave@else.test' }), name: 'dave@else.test', email: 'dave@else.test' }
  kc.join(user.id, 'org-gamma')
  kc.join(user.id, 'org-gamma-admin')
  const client = kc.client()
  let clock = 0
  const applied: XrManifest[] = []
  /** What the control plane says about each kind, per read. */
  const plane: Record<string, () => XrReadiness | null> = {
    Organisation: () => ready('Organisation', 'gamma', { phase: 'Provisioned', deliveryStore: 'tenant-gamma' }),
    Team: () => ready('Team', 'gamma-platform'),
    Project: () => ready('Project', 'gamma'),
  }
  const direct: string[] = []
  const gitea: string[] = []
  const state = { applyStatus: 200, applyDetail: 'applied', giteaStatus: 'done' as 'done' | 'pending' }
  const deps: ProvisionDeps = {
    kc: () => client,
    applyXr: (m) => {
      applied.push(m)
      const ok = state.applyStatus < 300
      return Promise.resolve({ ok: ok || m.kind !== 'Organisation', status: m.kind === 'Organisation' ? state.applyStatus : 200, detail: m.kind === 'Organisation' ? state.applyDetail : 'applied' })
    },
    readXr: (m) => Promise.resolve(plane[m.kind]()),
    openStore: (t) => Promise.resolve(db.store(t)),
    ensureGitea: (input) => {
      gitea.push(`${input.org}:${input.role}`)
      return Promise.resolve({ status: state.giteaStatus, detail: state.giteaStatus })
    },
    identity: () => Promise.resolve({ system: 'keycloak', label: 'identity', status: 'done' }),
    grafana: () => Promise.resolve({ system: 'grafana', label: 'grafana', status: 'skipped', detail: 'not configured' }),
    direct: {
      namespace: () => (direct.push('namespace'), Promise.resolve({ system: 'namespace', label: 'Namespace', status: 'done' })),
      gitea: () => (direct.push('gitea'), Promise.resolve({ system: 'gitea', label: 'Gitea', status: 'done' })),
      harbor: () => (direct.push('harbor'), Promise.resolve({ system: 'harbor', label: 'Harbor', status: 'done' })),
    },
    sleep: (ms) => {
      clock += ms
      return Promise.resolve()
    },
    now: () => clock,
  }
  const input = { slug: 'gamma', name: 'Gamma', userRef: user.id, tenant: 'gamma-a1b2c', user }
  return { kc, db, deps, applied, plane, direct, gitea, state, input, user }
}

const statusOf = (steps: ProvisionStepResult[], sys: string) => steps.find((s) => s.system === sys)?.status

Deno.test('the journey applies the Organisation, the default team and the default project — and is done only when they are Ready', async () => {
  const h = setup()
  let reads = 0
  h.plane.Project = () => (++reads < 3 ? creating('Project', 'gamma') : ready('Project', 'gamma'))
  const updates: ProvisionStepResult[][] = []
  const steps = await runProvisioning(h.input, h.deps, (s) => void updates.push(s), { pollMs: 5_000 })
  assertEquals(h.applied.map((m) => `${m.kind}/${m.metadata.name}`), ['Organisation/gamma', 'Team/gamma-platform', 'Project/gamma'])
  const project = h.applied.find((m) => m.kind === 'Project')!
  assertEquals([project.spec.parameters.organisation, project.spec.parameters.team], ['gamma', 'platform'])
  // While the project converged it was `waiting`, never `done`.
  assert(updates.some((u) => statusOf(u, 'project') === 'waiting'))
  assertFalse(updates.slice(0, -1).some((u) => statusOf(u, 'project') === 'done' && reads < 3))
  assertEquals(steps.map((s) => `${s.system}:${s.status}`), [
    'keycloak:done',
    'controlplane:done',
    'credentials:done',
    'team:done',
    'project:done',
    'gitea-access:done',
    'grafana:skipped',
  ])
  assertEquals(jobStatusOf(steps), 'succeeded')
  // The creator is in the default team's group and the console has its records.
  assertEquals(h.kc.membersOf('ws-team-gamma.platform'), [h.user.id])
  assertEquals(h.db.all<{ slug: string; name: string }>('gamma-a1b2c', KIND.team).map((d) => [d.data.slug, d.data.name]), [['platform', 'Platform Team']])
  const proj = h.db.all<{ slug: string; giteaOrg: string; harborProject: string; environments: string[] }>('gamma-a1b2c', KIND.project)[0].data
  assertEquals([proj.slug, proj.giteaOrg, proj.harborProject, proj.environments], ['gamma', 'gamma', 'gamma', ['dev', 'test', 'prod']])
  assertEquals(h.gitea, ['gamma:admin'], 'the creator becomes an Owner of the Gitea organisation')
  assertEquals(h.direct, [], 'nothing was provisioned around the control plane')
})

Deno.test('a composition that refuses the organisation is a failure in its own words, not a fallback', async () => {
  const h = setup()
  h.plane.Organisation = () =>
    readinessOf('Organisation', 'gamma', {
      status: { conditions: [{ type: 'Synced', status: 'False', reason: 'ReconcileError', message: 'cannot take namespace "gamma": it belongs to organisation "acme"' }] },
    })
  const steps = await runProvisioning(h.input, h.deps, () => {}, { pollMs: 5_000 })
  assertEquals(statusOf(steps, 'controlplane'), 'failed')
  assert(steps.find((s) => s.system === 'controlplane')!.detail!.includes('belongs to organisation "acme"'))
  assertEquals(h.direct, [])
  assertFalse(jobStatusOf(steps) === 'succeeded')
})

Deno.test('a control plane that refuses the WRITE is not "absent": nothing is provisioned directly', async () => {
  const h = setup()
  h.state.applyStatus = 409
  h.state.applyDetail = 'Organisation/gamma belongs to a different organisation'
  const steps = await runProvisioning(h.input, h.deps, () => {}, { pollMs: 5_000 })
  assertEquals(statusOf(steps, 'controlplane'), 'failed')
  assertEquals(h.direct, [], 'no namespace, Gitea or Harbor made around the refusal')
  assertEquals(h.applied.map((m) => m.kind), ['Organisation'], 'no team or project for a refused organisation')
})

Deno.test('without a control plane (no Organisation CRD) the console provisions directly', async () => {
  const h = setup()
  h.state.applyStatus = 404
  const steps = await runProvisioning(h.input, h.deps, () => {}, { pollMs: 5_000 })
  assertEquals(h.direct.sort(), ['gitea', 'harbor', 'namespace'], 'no Argo CD AppProject, even here')
  assertEquals(statusOf(steps, 'controlplane'), 'skipped')
  assertEquals(statusOf(steps, 'credentials'), 'done')
})

Deno.test('out of time: what is still converging is `waiting` and the job `partial` — until it is looked at again and is Ready', async () => {
  const h = setup()
  let projectReady = false
  h.plane.Project = () => (projectReady ? ready('Project', 'gamma') : creating('Project', 'gamma'))
  const steps = await runProvisioning(h.input, h.deps, () => {}, { pollMs: 5_000, deadlineMs: 30_000 })
  assertEquals(statusOf(steps, 'project'), 'waiting')
  assertEquals(jobStatusOf(steps), 'partial')
  projectReady = true
  const now = await refreshSteps(h.input, steps, { readXr: h.deps.readXr })
  assertEquals(statusOf(now, 'project'), 'done')
  assertEquals(jobStatusOf(now), 'succeeded')
})

Deno.test('Gitea access waits for the creator\'s first Gitea sign-in without failing the journey', async () => {
  const h = setup()
  h.state.giteaStatus = 'pending'
  const steps = await runProvisioning(h.input, h.deps, () => {}, { pollMs: 5_000 })
  assertEquals(statusOf(steps, 'gitea-access'), 'deferred')
  assertEquals(jobStatusOf(steps), 'succeeded')
})

Deno.test('a job is persisted at every change and re-read from the cluster when it is partial', async () => {
  const h = setup()
  let projectReady = false
  h.plane.Project = () => (projectReady ? ready('Project', 'gamma') : creating('Project', 'gamma'))
  const job = await startProvisioning(
    { tenant: 'gamma-a1b2c', orgId: 'gamma-a1b2c', orgName: 'Gamma', orgSlug: 'gamma', user: h.user },
    {
      openStore: (t) => Promise.resolve(h.db.store(t)),
      provision: h.deps,
      options: { pollMs: 5_000, deadlineMs: 20_000 },
      mailConfigured: () => Promise.resolve(false),
      notify: () => Promise.resolve('n1'),
    },
  )
  await job.done
  const stored = h.db.all<{ status: string }>('gamma-a1b2c', PROVISIONING_KIND)[0].data
  assertEquals([stored.status, (stored as { emailStatus?: string }).emailStatus], ['partial', 'not_configured'])
  projectReady = true
  const seen = await getProvisioningJob('gamma-a1b2c', job.id, { openStore: (t) => Promise.resolve(h.db.store(t)), readXr: h.deps.readXr }, Date.now() + 60_000)
  assertEquals(seen?.status, 'succeeded')
})

Deno.test('the console never creates an Argo CD AppProject — the Project composition owns that name', async () => {
  // Every path: the XR journey applies only tenancy XRs, and no code in the
  // provisioner can reach the AppProject API (the direct path has no step for it).
  const h = setup()
  await runProvisioning(h.input, h.deps, () => {}, { pollMs: 5_000 })
  assertEquals(h.applied.filter((m) => !['Organisation', 'Team', 'Project'].includes(m.kind)), [])
  const src = await Deno.readTextFile(new URL('./tenant-provisioner.ts', import.meta.url))
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  assertFalse(/appprojects/i.test(code), 'no request path names appprojects')
  assertFalse(/kind:\s*'AppProject'/.test(code), 'no AppProject manifest')
})

const cond = (type: string, status: string, reason?: string, message?: string) => ({ type, status, reason, message })
const xr = (kind: string, name: string, ...c: ReturnType<typeof cond>[]) =>
  readinessOf(kind, name, { status: { conditions: [cond('Synced', 'True'), ...c] } })

Deno.test('the organisation is done only with CredentialsReady, and a retrying setup says how often it failed', async () => {
  const h = setup()
  let n = 0
  h.plane.Organisation = () =>
    ++n < 3
      ? xr('Organisation', 'gamma', cond('Ready', 'False', 'Creating'), cond('CredentialsReady', 'False', 'Retrying', 'setup Job adhar-system/org-gamma-setup-1 has failed 3 time(s) and keeps retrying; read its log'))
      : xr('Organisation', 'gamma', cond('Ready', 'True'), cond('CredentialsReady', 'True', 'Provisioned', 'Gitea organisation gamma … are ready'))
  const seen: ProvisionStepResult[][] = []
  const steps = await runProvisioning(h.input, h.deps, (s) => void seen.push(s), { pollMs: 5_000 })
  const retrying = seen.map((s) => s.find((x) => x.system === 'credentials')!).find((x) => x.status === 'waiting' && x.detail?.includes('failed 3 times'))
  assert(retrying, 'the failure count is shown while it retries')
  assertEquals(statusOf(steps, 'credentials'), 'done')
  // Ready alone is not enough while CredentialsReady says otherwise.
  assertEquals(xr('Organisation', 'g', cond('Ready', 'True'), cond('CredentialsReady', 'False', 'Provisioning')).state, 'waiting')
})

Deno.test('a team is done only with GiteaTeamReady; a project only with TenancyReady', () => {
  assertEquals(xr('Team', 't', cond('Ready', 'True'), cond('GiteaTeamReady', 'False', 'Retrying', 'Job has failed attempts')).state, 'waiting')
  assertEquals(xr('Team', 't', cond('Ready', 'True'), cond('GiteaTeamReady', 'True', 'Created')).state, 'ready')
  assertEquals(xr('Project', 'p', cond('Ready', 'True'), cond('TenancyReady', 'Unknown')).state, 'waiting')
  assertEquals(xr('Project', 'p', cond('Ready', 'True'), cond('TenancyReady', 'True', 'Resolved')).state, 'ready')
})
