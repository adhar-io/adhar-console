import { giteaConn, giteaFetcher } from '../gitea-auth.ts'
import { resolveGiteaUsername, type SessionIdentity } from '../gitea-sudo.ts'
import type { OrgRole } from './org-access.ts'

/**
 * An organisation's people in ITS Gitea organisation.
 *
 * The platform maps Keycloak groups to Gitea teams every five minutes
 * (org-<org>-admin → Owners, org-<org> → `members`, ws-team-<org>.<team> →
 * that team), and Gitea applies the map at the person's NEXT Gitea sign-in.
 * Someone already signed in to Gitea would wait for that; the console adds
 * them straight away through the admin API, as a fallback:
 *
 *   admin  → the organisation's `Owners` team (Gitea creates it with the org)
 *   member → the organisation's `members` team (composed by the Organisation:
 *            every member, read, no repositories of its own) — never Owners
 *
 * A Gitea account exists only after its person's first Gitea sign-in (the
 * OAuth source auto-registers it), so this answers `pending` until then and
 * is retried whenever that person lists their organisations
 * (organizations.ts), throttled. Removing someone from the organisation takes
 * them out of the Gitea organisation too — a person who left must not keep
 * write access to its code.
 *
 * Admin credentials, server-side only: who is added is decided by the
 * organisation's Keycloak groups, which the caller has already checked.
 */

export type GiteaMembershipStatus = 'done' | 'pending' | 'skipped' | 'failed'

export interface GiteaMembershipResult {
  status: GiteaMembershipStatus
  detail: string
}

export const MEMBERS_TEAM = 'members'
export const OWNERS_TEAM = 'Owners'

/** A fetch against Gitea's `/api/v1` (path relative to it), or null when Gitea is not wired. */
export type GiteaApi = (path: string, init?: RequestInit) => Promise<Response>

export function defaultGiteaApi(): GiteaApi | null {
  const conn = giteaConn()
  return conn ? giteaFetcher(conn) : null
}

interface Team {
  id: number
  name: string
}

async function teams(api: GiteaApi, org: string): Promise<Team[] | null> {
  const res = await api(`/orgs/${encodeURIComponent(org)}/teams?limit=50`)
  if (res.status === 404) {
    await res.body?.cancel()
    return null
  }
  if (!res.ok) throw new Error(`listing the teams of ${org} answered HTTP ${res.status}`)
  return ((await res.json().catch(() => [])) as Team[]) ?? []
}


/** Resolve the Gitea account of `who`: its username, or null when there is none yet. */
async function giteaUser(api: GiteaApi, who: SessionIdentity): Promise<string | null | { error: string }> {
  const r = await resolveGiteaUsername(who, (path) => api(path.replace(/^\/api\/v1/, '')))
  if (r.ok) return r.username
  if (r.reason === 'lookup_failed') return { error: r.detail }
  return null
}

/** Put `who` in the Gitea organisation with the access their role gives. Never throws. */
export async function ensureGiteaOrgMembership(
  input: { org: string; role: OrgRole } & SessionIdentity,
  api: GiteaApi | null = defaultGiteaApi(),
): Promise<GiteaMembershipResult> {
  if (!api) return { status: 'skipped', detail: 'Gitea admin is not configured on this console' }
  try {
    const user = await giteaUser(api, input)
    if (user && typeof user === 'object') return { status: 'failed', detail: user.error }
    if (!user) {
      return {
        status: 'pending',
        detail: 'Your Gitea account is created the first time you open Gitea; you are added to the organisation right after.',
      }
    }
    const list = await teams(api, input.org)
    if (!list) return { status: 'pending', detail: `The Gitea organisation ${input.org} is still being created.` }
    // Both teams are the organisation's set-up Job's to make (Owners comes with
    // the Gitea org; `members` — every member, read, no repositories of its own
    // — is composed by the Organisation). The console only ever ADDS people:
    // creating `members` itself would define it differently from the platform.
    const wanted = input.role === 'admin' ? OWNERS_TEAM : MEMBERS_TEAM
    const team = list.find((t) => t.name.toLowerCase() === wanted.toLowerCase())
    if (!team) return { status: 'pending', detail: `The Gitea organisation ${input.org} has no ${wanted} team yet; its set-up job creates it.` }
    const res = await api(`/teams/${team.id}/members/${encodeURIComponent(user)}`, { method: 'PUT' })
    await res.body?.cancel()
    if (res.status === 204 || res.status === 200) {
      return { status: 'done', detail: `${user} is in ${input.org}/${team.name}` }
    }
    return { status: 'failed', detail: `adding ${user} to ${input.org}/${team.name} answered HTTP ${res.status}` }
  } catch (e) {
    return { status: 'failed', detail: e instanceof Error ? e.message : String(e) }
  }
}

/** Take `who` out of the Gitea organisation (every team of it). Never throws. */
export async function removeGiteaOrgMembership(
  input: { org: string } & SessionIdentity,
  api: GiteaApi | null = defaultGiteaApi(),
): Promise<GiteaMembershipResult> {
  if (!api) return { status: 'skipped', detail: 'Gitea admin is not configured on this console' }
  try {
    const user = await giteaUser(api, input)
    if (user && typeof user === 'object') return { status: 'failed', detail: user.error }
    if (!user) return { status: 'done', detail: 'no Gitea account' }
    const res = await api(`/orgs/${encodeURIComponent(input.org)}/members/${encodeURIComponent(user)}`, { method: 'DELETE' })
    await res.body?.cancel()
    if (res.status === 204 || res.status === 404) return { status: 'done', detail: `${user} removed from ${input.org}` }
    return { status: 'failed', detail: `removing ${user} from ${input.org} answered HTTP ${res.status}` }
  } catch (e) {
    return { status: 'failed', detail: e instanceof Error ? e.message : String(e) }
  }
}

/** Delete team `name` of a Gitea organisation. An absent team or organisation is the end state. */
export async function deleteGiteaTeam(org: string, name: string, api: GiteaApi | null = defaultGiteaApi()): Promise<void> {
  if (!api) return
  const team = (await teams(api, org))?.find((t) => t.name === name)
  if (!team) return
  const res = await api(`/teams/${team.id}`, { method: 'DELETE' })
  await res.body?.cancel()
  if (!res.ok && res.status !== 404) throw new Error(`deleting the Gitea team ${org}/${name} answered HTTP ${res.status}`)
}

/* ── retry on read: a membership that was pending is tried again later ── */

const RETRY_GAP_MS = 10 * 60_000
const settled = new Map<string, number>()

/**
 * Re-try Gitea membership for `who` in each organisation, at most once per ten
 * minutes per (person, organisation), in the background. A membership that
 * succeeded is not asked again in this process.
 */
export function reconcileGiteaMemberships(
  who: { userId: string; email?: string; username?: string },
  orgs: Array<{ slug: string; role: OrgRole }>,
  ensure: typeof ensureGiteaOrgMembership = ensureGiteaOrgMembership,
  now = Date.now(),
): Promise<void> {
  const due = orgs.filter((o) => {
    const at = settled.get(`${who.userId}\u0000${o.slug}`)
    return at === undefined || (at > 0 && now - at > RETRY_GAP_MS)
  })
  if (due.length === 0) return Promise.resolve()
  for (const o of due) settled.set(`${who.userId}\u0000${o.slug}`, now)
  return (async () => {
    for (const o of due) {
      const r = await ensure({ org: o.slug, role: o.role, subject: who.userId, email: who.email, username: who.username })
      // 0 = done for good; otherwise retried after the gap.
      if (r.status === 'done' || r.status === 'skipped') settled.set(`${who.userId}\u0000${o.slug}`, 0)
    }
  })()
}

/** Test seam. */
export function resetGiteaMembershipMemo(): void {
  settled.clear()
}
