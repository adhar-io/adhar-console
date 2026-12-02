import { env } from '@adhar/utils'
import { openStore, type Store } from './workspace/store.ts'
import {
  DEFAULT_PROVISION_DEPS,
  jobStatusOf,
  plannedSteps,
  type ProvisionDeps,
  type ProvisionOptions,
  type ProvisionStepResult,
  refreshSteps,
  runProvisioning,
} from './tenant-provisioner.ts'
import { emitNotification } from './notify.ts'
import { isMailConfigured, provisioningMail, sendMail } from './mail.ts'

/**
 * Asynchronous organisation provisioning — one observable journey.
 *
 * Creating an organisation returns at once; the work (identity, the
 * Organisation / Team / Project XRs, Gitea access, Grafana) runs in the
 * background and is persisted as a `console.provisioning` document after
 * EVERY change, so:
 *
 *   • the onboarding screen shows each part as the control plane reports it
 *     (waiting → done, or refused with Crossplane's own words), live;
 *   • the user can close the tab — a notification lands when it finishes, and
 *     an email goes to the workspace contact when mail is configured;
 *   • a job left `running` by a console that restarted, or `partial` because
 *     the control plane was slow, is re-read from the cluster when it is next
 *     looked at — so it ends `succeeded` without anyone retrying;
 *   • `POST /api/organizations/provisioning/retry` runs the whole thing again
 *     (every step is idempotent).
 *
 * Jobs are keyed by id and owned by the tenant that was just created.
 */

export const PROVISIONING_KIND = 'console.provisioning'

export type JobStatus = 'running' | 'succeeded' | 'partial' | 'failed'

export interface ProvisioningJob {
  id: string
  orgId: string
  orgName: string
  orgSlug: string
  orgDescription?: string
  status: JobStatus
  steps: ProvisionStepResult[]
  startedAt: string
  finishedAt?: string
  /** When the steps were last re-read from the cluster. */
  checkedAt?: string
  /** Where the completion email went (when configured). */
  notifiedEmail?: string
  emailStatus?: 'sent' | 'not_configured' | 'failed' | 'skipped'
  requestedBy: { id: string; name: string; email: string }
  [k: string]: unknown
}

export interface StartInput {
  tenant: string
  orgId: string
  orgName: string
  orgSlug: string
  orgDescription?: string
  user: { id: string; name: string; email: string }
  /** Contact address for the completion email; defaults to the requester. */
  contactEmail?: string
  contactName?: string
}

/** Public console URL for links in notifications / email. */
function consoleUrl(): string {
  return (env('AUTH_PUBLIC_URL') ?? env('ADHAR_CONSOLE_URL') ?? '').replace(/\/$/, '') || '/'
}

/** Jobs this process is running now — a `running` job not here is orphaned. */
const active = new Set<string>()

export interface JobDeps {
  openStore(tenant: string): Promise<Store | null>
  provision: ProvisionDeps
  options: ProvisionOptions
  mailConfigured(): Promise<boolean>
  send: typeof sendMail
  notify: typeof emitNotification
}

const DEFAULT_JOB_DEPS: JobDeps = {
  openStore: (t) => openStore(t),
  provision: DEFAULT_PROVISION_DEPS,
  options: {},
  mailConfigured: () => isMailConfigured(),
  send: (m) => sendMail(m),
  notify: emitNotification,
}

/**
 * Start provisioning in the background and return the job record immediately.
 * Never throws for a provisioning failure — that is reported through the job.
 * `done` resolves when the run (and its email and notification) is finished.
 */
export async function startProvisioning(input: StartInput, overrides: Partial<JobDeps> = {}): Promise<ProvisioningJob & { done?: Promise<void> }> {
  const deps: JobDeps = { ...DEFAULT_JOB_DEPS, ...overrides }
  const job: ProvisioningJob = {
    id: crypto.randomUUID(),
    orgId: input.orgId,
    orgName: input.orgName,
    orgSlug: input.orgSlug,
    ...(input.orgDescription ? { orgDescription: input.orgDescription } : {}),
    status: 'running',
    steps: plannedSteps({ slug: input.orgSlug, name: input.orgName }),
    startedAt: new Date().toISOString(),
    requestedBy: input.user,
  }
  const store = await deps.openStore(input.tenant).catch(() => null)
  const save = async (j: ProvisioningJob) => {
    const st = store ?? (await deps.openStore(input.tenant).catch(() => null))
    if (st) await st.put(PROVISIONING_KIND, j.id, j as Record<string, unknown>, input.user.id).catch(() => {})
  }
  await save(job)
  active.add(job.id)

  // Fire-and-forget: the HTTP response does not wait for this.
  const done = (async () => {
    let current = job
    try {
      const steps = await runProvisioning(
        {
          slug: input.orgSlug,
          name: input.orgName,
          description: input.orgDescription,
          // The Keycloak id, never the email: membership calls take ids only.
          userRef: input.user.id,
          tenant: input.tenant,
          user: input.user,
        },
        deps.provision,
        async (steps) => {
          current = { ...current, steps }
          await save(current)
        },
        deps.options,
      )
      current = { ...current, steps }
    } catch (e) {
      current = {
        ...current,
        steps: current.steps.map((s) => (s.status === 'done' ? s : { ...s, status: 'failed', detail: e instanceof Error ? e.message : String(e) })),
      }
    }
    const status = jobStatusOf(current.steps)
    const finished: ProvisioningJob = { ...current, status, finishedAt: new Date().toISOString(), checkedAt: new Date().toISOString() }

    // Email the workspace contact (falls back to the requester).
    const to = (input.contactEmail || input.user.email || '').trim()
    if (!to) finished.emailStatus = 'skipped'
    else if (!(await deps.mailConfigured().catch(() => false))) finished.emailStatus = 'not_configured'
    else {
      const msg = provisioningMail({
        orgName: input.orgName,
        orgSlug: input.orgSlug,
        recipientName: input.contactName || input.user.name,
        consoleUrl: consoleUrl(),
        steps: finished.steps.map((s) => ({
          label: s.label,
          status: s.status === 'done' || s.status === 'deferred' ? 'done' : s.status === 'failed' ? 'failed' : 'skipped',
          detail: s.detail,
        })),
      })
      const res = await deps.send({ ...msg, to })
      finished.emailStatus = res.sent ? 'sent' : res.reason === 'not_configured' ? 'not_configured' : 'failed'
      if (res.sent) finished.notifiedEmail = to
    }

    await save(finished)
    const st = store ?? (await deps.openStore(input.tenant).catch(() => null))
    if (st) await notifyDone(st, finished, input.user.id, deps.notify)
    active.delete(job.id)
  })()
  return Object.assign(job, { done })
}

async function notifyDone(store: Store, job: ProvisioningJob, userId: string, notify: typeof emitNotification) {
  const failed = job.steps.filter((s) => s.status === 'failed')
  const waiting = job.steps.filter((s) => s.status === 'waiting' || s.status === 'pending' || s.status === 'running')
  const emailNote = job.emailStatus === 'sent'
    ? ` A confirmation was emailed to ${job.notifiedEmail}.`
    : job.emailStatus === 'not_configured'
    ? ' Email delivery is not configured on this platform, so no message was sent.'
    : job.emailStatus === 'failed'
    ? ' The confirmation email could not be delivered.'
    : ''
  await notify(
    store,
    {
      kind: job.status === 'succeeded' ? 'success' : job.status === 'partial' ? 'warning' : 'error',
      source: 'workspace',
      title: job.status === 'succeeded'
        ? `Organisation "${job.orgName}" is ready`
        : job.status === 'partial'
        ? `Organisation "${job.orgName}" is still being set up`
        : `Organisation "${job.orgName}" could not be provisioned`,
      description: (failed.length
        ? `${failed.map((s) => s.label).join(', ')} need attention. `
        : waiting.length
        ? `${waiting.map((s) => s.label).join(', ')} ${waiting.length === 1 ? 'is' : 'are'} still converging. `
        : 'Its namespace, team, project, Git organisation and registry are in place. ') + emailNote.trim(),
      href: '/onboarding?provisioning=1',
      target: { type: 'organization', id: job.orgId, label: job.orgName },
      severity: job.status === 'failed' ? 'high' : job.status === 'partial' ? 'medium' : 'low',
      audience: [userId],
      prompt: failed.length > 0
        ? `Provisioning the organisation "${job.orgName}" failed at: ${failed.map((s) => `${s.label} (${s.detail ?? 'no detail'})`).join('; ')}. Explain the likely cause and how to fix each one.`
        : undefined,
      at: new Date().toISOString(),
    },
    userId,
  )
}

/** How often a job that is not running here may be re-read from the cluster. */
const REFRESH_GAP_MS = 15_000
/** A `running` job older than this with no runner in this process is orphaned (or another replica's). */
const ORPHAN_AFTER_MS = 20 * 60_000

/**
 * Read one job (tenant-scoped). A job that is not being run by this process
 * and is `partial`, or `running` long past any run's deadline, is re-read from
 * the cluster first, so what it says is what is true now.
 */
export async function getProvisioningJob(
  tenant: string,
  id: string,
  deps: { openStore(t: string): Promise<Store | null>; readXr: ProvisionDeps['readXr'] } = {
    openStore: (t) => openStore(t),
    readXr: DEFAULT_PROVISION_DEPS.readXr,
  },
  now = Date.now(),
): Promise<ProvisioningJob | null> {
  const store = await deps.openStore(tenant).catch(() => null)
  if (!store) return null
  const doc = await store.get<ProvisioningJob>(PROVISIONING_KIND, id).catch(() => null)
  if (!doc) return null
  const job: ProvisioningJob = { ...doc.data, id: doc.id }
  const stale = job.status === 'partial' || (job.status === 'running' && !active.has(job.id) && now - Date.parse(job.startedAt) > ORPHAN_AFTER_MS)
  const recently = job.checkedAt && now - Date.parse(job.checkedAt) < REFRESH_GAP_MS
  if (!stale || recently || active.has(job.id)) return job
  const steps = await refreshSteps(
    { slug: job.orgSlug, name: job.orgName, description: job.orgDescription },
    job.steps,
    { readXr: deps.readXr },
  ).catch(() => job.steps)
  const status = jobStatusOf(steps)
  const next: ProvisioningJob = {
    ...job,
    steps,
    status: status === 'succeeded' ? 'succeeded' : job.status === 'running' ? 'partial' : status,
    checkedAt: new Date(now).toISOString(),
    ...(job.finishedAt ? {} : { finishedAt: new Date(now).toISOString() }),
  }
  await store.put(PROVISIONING_KIND, job.id, next as Record<string, unknown>, 'system').catch(() => {})
  return next
}

/** Most recent jobs for the tenant, newest first. */
export async function listProvisioningJobs(tenant: string, limit = 10): Promise<ProvisioningJob[]> {
  const store = await openStore(tenant).catch(() => null)
  if (!store) return []
  const page = await store
    .query<ProvisioningJob>(PROVISIONING_KIND, { sort: { path: 'startedAt', direction: 'desc' }, limit, offset: 0 })
    .catch(() => null)
  return page ? page.items.map((d) => ({ ...d.data, id: d.id })) : []
}
