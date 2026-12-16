/**
 * Onboarding provisioning client — the two *real* BFF calls the onboarding
 * wizard makes when a new workspace is created. Nothing here fabricates
 * success: every function surfaces the server's actual response (or the real
 * failure) so the live provisioning screen can report honest per-step status.
 *
 *   1. `createOrganization(name)` → `POST /api/organizations` (create + activate).
 *      The BFF generates the slug + id, persists the org into the caller's
 *      per-user registry, and re-signs the session cookie with the new
 *      `activeTenant`. See `app/server/organizations.ts`.
 *   2. `toggleTool(name, enabled)` → `POST /api/platform/appset/toggle`. This is
 *      the GitOps marketplace write — it flips the tool's `enabled:` flag in the
 *      Adhar ApplicationSet YAML in Gitea and commits it; ArgoCD then reconciles.
 *      See `app/server/appset.ts`. In an environment where Gitea isn't wired
 *      (503) or the ApplicationSet element can't be located (404) the call
 *      resolves to an honest `unavailable` outcome rather than throwing — the UI
 *      shows "requested / not available here", never a fake ✓.
 */

export interface CreatedOrg {
  id: string
  name: string
  slug: string
  createdAt?: string
}

/**
 * One part of provisioning, as the platform reports it (server:
 * tenant-provisioner.ts). `waiting` = accepted and converging; `deferred` =
 * finishes by itself later (Gitea access at your first Gitea sign-in).
 */
export interface ProvisionStepResult {
  system: string
  label: string
  status: 'pending' | 'running' | 'waiting' | 'done' | 'deferred' | 'skipped' | 'failed'
  detail?: string
}

export interface CreateOrgResult {
  ok: boolean
  org?: CreatedOrg
  activeId?: string
  /** HTTP status, for the UI to distinguish auth/db failures from validation. */
  status: number
  /** Machine error code from the BFF (e.g. `name_required`, `store_unavailable`). */
  error?: string
  /** Human-readable detail, shown verbatim. */
  detail?: string
  /** Real per-system tenant provisioning results (namespace, keycloak, …). */
  provisioning?: ProvisionStepResult[]
  /** Async provisioning job — watch it, or close the tab and get notified. */
  job?: ProvisioningJob
}

/** Outcome of a single tool toggle. `unavailable` = honestly requested, no backend here. */
export type ToggleOutcome = 'enabled' | 'already' | 'unavailable' | 'failed'

export interface ToggleResult {
  ok: boolean
  name: string
  outcome: ToggleOutcome
  status: number
  /** GitOps commit sha when the flip actually landed. */
  commit?: string
  commitUrl?: string
  repo?: string
  path?: string
  /** Human message — the server `note`/`detail`, shown verbatim. */
  detail?: string
  error?: string
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  try {
    return (await res.json()) as Record<string, unknown>
  } catch {
    return {}
  }
}

/**
 * Ask the BFF whether the session is still valid. Used to tell a *recoverable*
 * expiry apart from never having been signed in — mid-onboarding the user is
 * signed in, so "unauthenticated" must never be the story we tell them.
 */
export async function sessionAlive(): Promise<boolean> {
  try {
    const res = await fetch('/api/auth/session', { credentials: 'same-origin', headers: { accept: 'application/json' } })
    // `/api/auth/session` answers 200 whether or not anyone is signed in — the
    // answer is in the body, not the status. Trusting `res.ok` reported every
    // signed-out visitor as having a live session, which turned a plain
    // "you are not signed in" into "the console rejected the request even
    // though your session is valid" — the opposite of what had happened.
    if (!res.ok) return false
    const body = (await res.json().catch(() => null)) as { authenticated?: boolean } | null
    return body?.authenticated === true
  } catch {
    return false
  }
}

/** Send the user through a fresh sign-in and come back to where they were. */
export function reauthenticate(returnTo?: string): void {
  const target = returnTo ?? globalThis.location.pathname + globalThis.location.search
  globalThis.location.assign(`/api/auth/login?returnTo=${encodeURIComponent(target)}`)
}

/** Create + activate a new organization via the real BFF endpoint. */
export async function createOrganization(
  name: string,
  contact: { email?: string; name?: string; description?: string; invitation?: string } = {},
): Promise<CreateOrgResult> {
  const trimmed = name.trim()
  if (!trimmed) return { ok: false, status: 0, error: 'name_required', detail: 'Organization name is required.' }
  let res: Response
  try {
    res = await fetch('/api/organizations', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        name: trimmed,
        description: contact.description?.trim() || undefined,
        contactEmail: contact.email,
        contactName: contact.name,
        ...(contact.invitation ? { invitation: contact.invitation } : {}),
      }),
    })
  } catch (e) {
    return {
      ok: false,
      status: 0,
      error: 'network_error',
      detail: e instanceof Error ? e.message : 'Could not reach the console API.',
    }
  }
  const body = await readJson(res)
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      error: typeof body.error === 'string' ? body.error : `http_${res.status}`,
      detail:
        (typeof body.detail === 'string' && body.detail) ||
        (typeof body.error === 'string' && body.error) ||
        `HTTP ${res.status}`,
    }
  }
  const org = body.organization as CreatedOrg | undefined
  return {
    ok: true,
    status: res.status,
    org,
    activeId: body.activeId as string | undefined,
    provisioning: Array.isArray(body.provisioning)
      ? (body.provisioning as ProvisionStepResult[])
      : undefined,
    job: (body.job as ProvisioningJob | null) ?? undefined,
  }
}

/**
 * Refusals of the NAME itself, with what to tell the person when the server
 * gave no sentence of its own. Retrying the same name cannot succeed; another
 * name can — with the same invitation, which a refused create never spends.
 */
export const NAME_REFUSALS: Readonly<Record<string, string>> = Object.freeze({
  name_taken: 'An organization with that name already exists on this platform. Choose another name.',
  name_retired: 'An organization of that name existed before, and its data is still held under the name. Choose another name.',
  name_reserved: 'That name is reserved by the platform. Choose another name.',
  invalid_name: 'An organization name must start with a letter, and may not end in "admin". Choose another name.',
  name_too_long: 'An organization name is at most 60 characters. Choose a shorter one.',
  name_required: 'Give the organization a name.',
})

/** What the provisioning step offers after a create failed. */
export type CreateFailureAction = 'sign_in' | 'new_invitation' | 'choose_name' | 'retry'

export function createFailureAction(e: { status: number; error?: string }): CreateFailureAction {
  if (e.status === 401) return 'sign_in'
  if (e.error && Object.hasOwn(NAME_REFUSALS, e.error)) return 'choose_name'
  if (e.error?.startsWith('invitation') || e.error === 'org_limit_reached') return 'new_invitation'
  return 'retry'
}

/** The sentence to show for a failed create: the server's, unless all it sent was the code. */
export function createFailureDetail(e: { error?: string; detail?: string }): string {
  const own = e.detail && e.detail !== e.error ? e.detail : ''
  return own || (e.error && Object.hasOwn(NAME_REFUSALS, e.error) ? NAME_REFUSALS[e.error] : '') || e.detail || e.error ||
    'Organization creation failed.'
}

/* ─────────── async provisioning job ─────────── */

export interface ProvisioningJob {
  id: string
  orgId?: string
  orgSlug?: string
  orgName?: string
  status: 'running' | 'succeeded' | 'partial' | 'failed'
  steps?: ProvisionStepResult[]
  startedAt?: string
  finishedAt?: string
  emailStatus?: 'sent' | 'not_configured' | 'failed' | 'skipped'
  notifiedEmail?: string
}

/**
 * Poll one provisioning job. Provisioning runs server-side, so the user may
 * close the tab: this is only for the live progress view.
 */
export async function getProvisioningJob(id: string): Promise<ProvisioningJob | null> {
  try {
    const res = await fetch(`/api/organizations/provisioning/${encodeURIComponent(id)}`, {
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    })
    if (!res.ok) return null
    const body = await readJson(res)
    return (body.job as ProvisioningJob) ?? null
  } catch {
    return null
  }
}

/**
 * Enable (or disable) a platform tool through the GitOps ApplicationSet toggle.
 * Maps the BFF's real responses to an honest outcome:
 *   - 200 `{ changed:true }`  → `enabled` (commit landed)
 *   - 200 `{ changed:false }` → `already` (was already in the desired state)
 *   - 503 gitea_not_configured / 404 appset_file_not_found → `unavailable`
 *     (the tool is *requested* but this environment can't perform the GitOps write)
 *   - anything else → `failed` (retryable), with the server message verbatim
 */
export async function toggleTool(name: string, enabled = true, appset?: string): Promise<ToggleResult> {
  let res: Response
  try {
    res = await fetch('/api/platform/appset/toggle', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ name, enabled, ...(appset ? { appset } : {}) }),
    })
  } catch (e) {
    return {
      ok: false,
      name,
      outcome: 'failed',
      status: 0,
      error: 'network_error',
      detail: e instanceof Error ? e.message : 'Could not reach the console API.',
    }
  }
  const body = await readJson(res)
  if (res.ok && body.ok) {
    const changed = body.changed !== false
    return {
      ok: true,
      name,
      outcome: changed ? 'enabled' : 'already',
      status: res.status,
      commit: body.commit as string | undefined,
      commitUrl: body.commitUrl as string | undefined,
      repo: body.repo as string | undefined,
      path: body.path as string | undefined,
      detail: body.note as string | undefined,
    }
  }
  const code = typeof body.error === 'string' ? body.error : `http_${res.status}`
  const detail =
    (typeof body.detail === 'string' && body.detail) ||
    (typeof body.error === 'string' && body.error) ||
    `HTTP ${res.status}`
  // Environments without the GitOps backend wired: honest "requested / unavailable",
  // not a failure the user can act on.
  const unavailable =
    res.status === 503 ||
    code === 'appset_file_not_found' ||
    code === 'gitea_not_configured' ||
    code === 'gitea_service_token_missing'
  return {
    ok: false,
    name,
    outcome: unavailable ? 'unavailable' : 'failed',
    status: res.status,
    error: code,
    detail,
  }
}

/* ─────────── invitations ─────────── */

/** What an invitation token is for (POST /api/invitations/inspect). */
export interface InvitationPreview {
  kind: 'create-org' | 'join-org'
  orgName?: string
  orgSlug?: string
  role?: 'admin' | 'member'
  team?: string
  emailBound: boolean
  expiresAt: string
  invitedBy: string
  note?: string
}

export type ApiOutcome<T> = { ok: true; data: T } | { ok: false; status: number; error: string; detail: string }

async function post<T>(path: string, body: unknown): Promise<ApiOutcome<T>> {
  let res: Response
  try {
    res = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    })
  } catch (e) {
    return { ok: false, status: 0, error: 'network_error', detail: e instanceof Error ? e.message : 'Could not reach the console API.' }
  }
  const json = await readJson(res)
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      error: typeof json.error === 'string' ? json.error : `http_${res.status}`,
      detail: (typeof json.detail === 'string' && json.detail) || (typeof json.error === 'string' && json.error) || `HTTP ${res.status}`,
    }
  }
  return { ok: true, data: json as T }
}

/** The token as people paste it: the bare token or the whole invite link. */
export function tokenFrom(input: string): string | null {
  const m = /adhinv_[A-Za-z0-9_-]{43}/.exec(input.trim())
  return m ? m[0] : null
}

export function inspectInvitation(token: string): Promise<ApiOutcome<InvitationPreview>> {
  return post<InvitationPreview>('/api/invitations/inspect', { token })
}

export interface JoinResult {
  organization: CreatedOrg & { role: 'admin' | 'member' }
  activeId: string
  joined: boolean
  team?: string
  gitea?: { status: string; detail: string }
}

/** Redeem a join invitation: you are added, and the session moves into the organisation. */
export function joinOrganization(token: string): Promise<ApiOutcome<JoinResult>> {
  return post<JoinResult>('/api/organizations/join', { invitation: token })
}

/** Run provisioning of the ACTIVE organisation again (its admins). */
export function retryProvisioning(contactEmail?: string): Promise<ApiOutcome<{ job: ProvisioningJob; alreadyRunning?: boolean }>> {
  return post('/api/organizations/provisioning/retry', contactEmail ? { contactEmail } : {})
}

/** The latest provisioning job of the active organisation, or null. */
export async function latestProvisioningJob(): Promise<ProvisioningJob | null> {
  try {
    const res = await fetch('/api/organizations/provisioning', { credentials: 'same-origin', headers: { accept: 'application/json' } })
    if (!res.ok) return null
    const body = await readJson(res)
    const jobs = Array.isArray(body.jobs) ? (body.jobs as ProvisioningJob[]) : []
    return jobs[0] ?? null
  } catch {
    return null
  }
}

/** Give back an organisation nobody else is in (a provisioning that never worked). */
export function abandonOrganization(id: string, confirm: string): Promise<ApiOutcome<{ ok: true; detail?: string }>> {
  return post(`/api/organizations/${encodeURIComponent(id)}/abandon`, { confirm })
}

/* ─────────── your email address ─────────── */

/** The signed-in person's own account, as Keycloak holds it now (GET /api/people/me). */
export interface MyEmailState {
  email: string
  /** Null when Keycloak could not be asked — say nothing then. */
  emailVerified: boolean | null
  /** Whether the platform can send mail (the adhar-smtp Secret); null when unknown. */
  mailConfigured: boolean | null
}

export async function myEmailState(): Promise<MyEmailState | null> {
  try {
    const res = await fetch('/api/people/me', { credentials: 'same-origin', headers: { accept: 'application/json' } })
    if (!res.ok) return null
    const body = await readJson(res)
    return {
      email: typeof body.email === 'string' ? body.email : '',
      emailVerified: typeof body.emailVerified === 'boolean' ? body.emailVerified : null,
      mailConfigured: typeof body.mailConfigured === 'boolean' ? body.mailConfigured : null,
    }
  } catch {
    return null
  }
}

/**
 * What someone whose email is unverified is told after signing in — once,
 * here, rather than by every app's sign-in failing on its own ("email in
 * id_token isn't verified"). Null when there is nothing to say.
 */
export function unverifiedEmailNotice(s: MyEmailState | null): { title: string; body: string } | null {
  if (!s || s.emailVerified !== false) return null
  const address = s.email ? ` (${s.email})` : ''
  return {
    title: 'Your email address is not verified yet; ask a platform admin, or check your inbox.',
    body: s.mailConfigured === false
      ? `This platform cannot send email yet, so no verification message will arrive: ask a platform admin to verify your address${address} in Settings → Members. Until then the platform's apps (Argo CD, Grafana, Gitea, Plane and the rest) will not let you in, and an invitation sent to your address cannot be used.`
      : `Open the verification email Keycloak sent to ${s.email || 'you'} and follow its link, then sign in again — or ask a platform admin to verify it. Until then the platform's apps (Argo CD, Grafana, Gitea, Plane and the rest) will not let you in, and an invitation sent to your address cannot be used.`,
  }
}
