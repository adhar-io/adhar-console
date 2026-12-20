import { type ApplyOutcome, type DeclaredXr, projectManifest, teamManifest, type XrManifest } from '../control-plane.ts'
import type { IdentityDirectory } from '../workspace/keycloak-admin.ts'
import { KIND, type ProjectDoc, type Store, type StoredDoc, type TeamDoc, writeSystemAudit } from '../workspace/store.ts'
import { DEFAULT_TEAM_NAME, DEFAULT_TEAM_SLUG, FORMER_DEFAULT_TEAM_SLUG, isUntouchedFirstTeam } from './defaults.ts'
import { PLATFORM_ORG_SLUG, teamGroup } from './org-access.ts'

/**
 * A tenant's first team was "Core Team", slug `core`, until 2026-12-20; it is
 * "Platform Team", slug `platform`, now. This moves an organisation that still
 * has the old one.
 *
 * A slug is not a label: the Keycloak group, the Gitea team, the Team XR and
 * every Project that names the team hang off it. So the new team is made
 * first, then its people, then the projects change hands, and only then does
 * the old team go — its console record LAST, because that record is what a
 * later call finds to finish an interrupted move. Every step can be repeated.
 *
 * Left alone, whole: a first team anybody has renamed or described (it is
 * theirs), an organisation that already has a team called `platform` of its
 * own, one whose Projects the console did not declare (it cannot move them,
 * and a Project whose team is gone is held unready), and the platform's own
 * organisation, whose team the stack declares.
 */
export interface FirstTeamDeps {
  kc: IdentityDirectory | null
  /** Every Project XR; null when the cluster cannot say. */
  projectXrs(): Promise<DeclaredXr[] | null>
  applyXr(m: XrManifest): Promise<ApplyOutcome>
  deleteConsoleXr(m: XrManifest): Promise<ApplyOutcome>
  /** The old team in the organisation's Gitea: the Team composition never deletes one. */
  deleteGiteaTeam(org: string, team: string): Promise<void>
  /** Forget a person's cached groups. */
  invalidate(userId: string): void
}

/** Written when a move starts: a `platform` team found later is this move's, not somebody's own. */
export const FIRST_TEAM_MARKER = 'first-team-platform-v1'
const RETRY_MS = 60_000

const running = new Map<string, Promise<void>>()
const failedAt = new Map<string, number>()

/** Move `org`'s first team if it is still the old one. Never throws; a failure is tried again later. */
export async function moveFormerFirstTeam(
  org: string,
  store: Store,
  deps: FirstTeamDeps,
  now = Date.now(),
): Promise<void> {
  if (org === PLATFORM_ORG_SLUG) return
  const inFlight = running.get(org)
  if (inFlight) return await inFlight
  if (now - (failedAt.get(org) ?? -RETRY_MS) < RETRY_MS) return
  const run = move(org, store, deps)
    .then(() => void failedAt.delete(org))
    .catch((e) => {
      failedAt.set(org, now)
      console.warn(`[first-team] ${org}: ${e instanceof Error ? e.message : String(e)}; will be tried again`)
    })
    .finally(() => running.delete(org))
  running.set(org, run)
  await run
}

/** Test seam: forget earlier failures. */
export function resetFirstTeamMemo(): void {
  failedAt.clear()
}

async function move(org: string, store: Store, deps: FirstTeamDeps): Promise<void> {
  const teams = await store.list<TeamDoc>(KIND.team)
  const old = teams.find((t) => isUntouchedFirstTeam(t.data))
  if (!old) return
  const started = await store.get(KIND.migration, FIRST_TEAM_MARKER)
  const platform = teams.find((t) => t.data.slug === DEFAULT_TEAM_SLUG)
  if (platform && !started) return
  const { kc } = deps
  if (!kc) return

  const xrs = await deps.projectXrs()
  if (!xrs) throw new Error('the Projects could not be read')
  const held = xrs.filter((x) => x.parameters.organisation === org && x.parameters.team === FORMER_DEFAULT_TEAM_SLUG)
  const docs = await store.list<ProjectDoc>(KIND.project)
  const docOf = (x: DeclaredXr) => docs.find((d) => d.data.xrName === x.name)
  const stuck = held.filter((x) => !x.byConsole || x.deleting || !docOf(x))
  if (stuck.length) throw new Error(`the console does not own Project ${stuck.map((x) => x.name).join(', ')}, so its team stays`)

  if (!started) await store.put(KIND.migration, FIRST_TEAM_MARKER, { at: new Date().toISOString() }, 'system')

  const from = teamGroup(org, FORMER_DEFAULT_TEAM_SLUG)
  const to = teamGroup(org, DEFAULT_TEAM_SLUG)
  await kc.ensureGroup(to)
  const people = (await kc.findGroup(from)) ? (await kc.listGroupMembers(from, { fresh: true })).members : []
  for (const p of people) await kc.addUserToGroup(p.id, to)

  const next: TeamDoc = { ...old.data, slug: DEFAULT_TEAM_SLUG, name: DEFAULT_TEAM_NAME }
  const must = (out: ApplyOutcome, what: string) => {
    if (!out.ok) throw new Error(`${what}: ${out.detail}`)
  }
  must(await deps.applyXr(teamManifest({ slug: next.slug, name: next.name, description: next.description }, org)), 'creating the new Team')

  for (const x of held) must(await deps.applyXr(reowned(org, x, docOf(x)!)), `moving Project ${x.name}`)
  for (const d of docs) {
    if (!(d.data.teams ?? []).includes(FORMER_DEFAULT_TEAM_SLUG)) continue
    const owners = d.data.teams.map((t) => (t === FORMER_DEFAULT_TEAM_SLUG ? DEFAULT_TEAM_SLUG : t))
    await store.put(KIND.project, d.id, { ...d.data, teams: [...new Set(owners)] }, 'system')
  }

  must(await deps.deleteConsoleXr(teamManifest({ slug: FORMER_DEFAULT_TEAM_SLUG, name: old.data.name }, org)), 'removing the old Team')
  await deps.deleteGiteaTeam(org, FORMER_DEFAULT_TEAM_SLUG)
  await kc.deleteGroup(from)
  for (const p of people) deps.invalidate(p.id)

  // The same record under the new slug, so whoever has the team selected keeps
  // it. The sweep that adopts declared teams may have recorded the new one
  // already, in a move that was interrupted: then the old record just goes.
  if (platform) await store.remove(KIND.team, old.id)
  else await store.put(KIND.team, old.id, next, 'system')
  await writeSystemAudit(store, 'team.update', { type: 'team', id: old.id, label: next.name }, {
    from: FORMER_DEFAULT_TEAM_SLUG,
    to: DEFAULT_TEAM_SLUG,
    members: people.length,
    projects: held.map((x) => x.name),
  })
}

/**
 * The Project as the console declared it, owned by the new team. Server-side
 * apply drops a field this leaves out, so it says what its creator said: the
 * default project (tenant-provisioner.ts) names neither environments nor a
 * display name, any other (Settings → Projects) names both.
 */
function reowned(org: string, x: DeclaredXr, doc: StoredDoc<ProjectDoc>): XrManifest {
  const { slug, name, description, environments } = doc.data
  const isDefault = slug === org
  return projectManifest({
    name: x.name,
    organisation: org,
    team: DEFAULT_TEAM_SLUG,
    description,
    ...(isDefault ? {} : { displayName: name, environments: environments as Array<'dev' | 'test' | 'prod'> }),
  })
}
