import { type DeclaredXr, listDeclaredXrs, projectXrName } from '../control-plane.ts'
import { getKeycloakAdmin, type IdentityDirectory } from '../workspace/keycloak-admin.ts'
import { KIND, openStore, type ProjectDoc, type Store, type TeamDoc, writeSystemAudit } from '../workspace/store.ts'
import { DEFAULT_ENVIRONMENTS, isStackOwnedTeam } from './defaults.ts'
import { type DirectoryEntry, entryProblem, getOrgDirectory, type OrgDirectory } from './directory.ts'
import { isNewOrgSlug, isNewTeamSlug, PLATFORM_TENANT_ID, teamGroup } from './org-access.ts'

/**
 * Tenancy declared on the CLUSTER, taken into the console.
 *
 * The console writes every organisation, team and project it creates to the
 * control plane as an XR, but it never read one back. An Organisation made any
 * other way — `kubectl apply`, GitOps, `adhar project create` — got its
 * namespace, quota, Gitea organisation and role bindings, and yet nobody could
 * open it: the switcher lists the directory (directory.ts), the directory is
 * the console's own database, and it had no entry there. Not even a platform
 * admin, who administers every organisation, saw it (2026-12-18).
 *
 * So every minute, with the console's ServiceAccount:
 *
 *   Organisation → its two Keycloak groups, and a directory entry;
 *   Team         → its Keycloak group, and a `workspace.team` document;
 *   Project      → a `workspace.project` document.
 *
 * Nobody is put in any group: who belongs to the organisation is still decided
 * in Keycloak, and until then only platform admins see it.
 *
 * What is NOT adopted:
 *   - anything the console declared itself (`adhar.io/managed-by:
 *     adhar-console`): it had its record first;
 *   - an XR the control plane has not accepted (`Synced` is not True) — its
 *     composition may be refusing a name someone else holds — or one being
 *     deleted;
 *   - anything that was deleted in the console. Deleting an organisation, team
 *     or project there KEEPS an XR the console did not declare, so "the XR
 *     exists and the record does not" also describes a deliberate delete. An
 *     organisation's tombstone wins unless the XR was created after it; a team
 *     or project is adopted once per XR (by uid, `workspace.migration/
 *     declared-<uid>`), so only declaring it anew brings it back;
 *   - a name the directory or the XRDs would refuse.
 *
 * Every id is derived from the XR's uid, so two replicas adopting the same
 * object write the same records instead of two tenants for one organisation.
 */

const INTERVAL_MS = 60_000
const FIRST_RUN_DELAY_MS = 5_000
const ACTOR = 'system'

export interface AdoptDeps {
  kc: IdentityDirectory | null
  directory: OrgDirectory
  openStore(tenant: string): Promise<Store | null>
  /** Every XR of a tenancy kind; null when the cluster cannot say. */
  listXrs(kind: 'Organisation' | 'Team' | 'Project'): Promise<DeclaredXr[] | null>
  log(line: string): void
  /** `<tenant>/<uid>` of teams and projects this replica knows are settled. */
  settled: Set<string>
  /** Refusals already logged — a sweep a minute must not repeat them. */
  reported: Set<string>
}

const settled = new Set<string>()
const reported = new Set<string>()

function defaultDeps(): AdoptDeps {
  return {
    kc: getKeycloakAdmin(),
    directory: getOrgDirectory(),
    openStore,
    listXrs: (kind) => listDeclaredXrs(kind),
    log: (l) => console.log(l),
    settled,
    reported,
  }
}

export interface AdoptResult {
  organisations: string[]
  teams: string[]
  projects: string[]
  /** Something could not be read or written; the next sweep tries again. */
  failed: number
}

const text = (v: unknown, max: number): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined

const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

const adoptable = (x: DeclaredXr) => !x.byConsole && !x.deleting && x.synced

/** `<slug>-<5 characters of the uid's hash>` — the shape organizations.ts mints, but repeatable. */
export async function declaredTenantId(slug: string, uid: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(uid)))
  const suffix = Array.from(digest.slice(0, 5), (b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('')
  return `${slug.slice(0, 40).replace(/-+$/, '')}-${suffix}`
}

function logOnce(deps: AdoptDeps, line: string): void {
  if (deps.reported.has(line)) return
  if (deps.reported.size > 1_000) deps.reported.clear()
  deps.reported.add(line)
  deps.log(line)
}

/** The directory entry an Organisation XR should have, or null when it must not get one. */
async function newEntry(x: DeclaredXr, slug: string, deps: AdoptDeps): Promise<DirectoryEntry | null> {
  const refuse = (why: string) => {
    logOnce(deps, `[declared-tenancy] Organisation/${x.name} is not adopted: ${why}`)
    return null
  }
  if (!isNewOrgSlug(slug)) return refuse(`"${slug}" cannot be an organisation's name`)
  // `<slug>-admin`'s member group is this organisation's admin group: the
  // directory keeps one of the two, and it would drop the one already in use.
  if (await deps.directory.bySlug(`${slug}-admin`)) return refuse(`an organisation called ${slug}-admin exists`)
  const entry: DirectoryEntry = {
    slug,
    tenantId: await declaredTenantId(slug, x.uid),
    name: text(x.parameters.displayName, 60) ?? slug,
    ...(text(x.parameters.description, 280) ? { description: text(x.parameters.description, 280) } : {}),
    createdAt: x.createdAt,
  }
  const why = entryProblem(entry)
  if (why) return refuse(why)
  // Read past the cache: another replica may have adopted (and someone then
  // renamed) it, or it was deleted here and its XR kept.
  const stored = await deps.directory.stored(slug)
  if (stored && !stored.deletedAt) {
    deps.directory.invalidate()
    return null
  }
  if (stored?.deletedAt && Date.parse(x.createdAt) <= Date.parse(stored.deletedAt)) return null
  return entry
}

/** Teams and projects of one organisation that were declared on the cluster. */
async function adoptMembers(
  org: DirectoryEntry,
  teams: DeclaredXr[],
  projects: DeclaredXr[],
  deps: AdoptDeps,
  result: AdoptResult,
): Promise<void> {
  const open = [...teams, ...projects].filter((x) => !deps.settled.has(`${org.tenantId}/${x.uid}`))
  if (open.length === 0) return
  const store = await deps.openStore(org.tenantId)
  if (!store) return

  /** Once per XR: `write` runs only for one with no record and no marker. */
  const once = async (x: DeclaredXr, label: string, recorded: () => Promise<boolean>, write: () => Promise<void>) => {
    const key = `${org.tenantId}/${x.uid}`
    if (deps.settled.has(key)) return false
    const marker = `declared-${x.uid}`
    let wrote = false
    if (!(await store.get(KIND.migration, marker))) {
      if (!(await recorded())) {
        await write()
        wrote = true
      }
      await store.put(KIND.migration, marker, { kind: label, at: new Date().toISOString() }, ACTOR)
    }
    deps.settled.add(key)
    return wrote
  }

  for (const x of teams) {
    const slug = String(x.parameters.name)
    // Reserved names, and the platform's own team, which the Teams page seeds.
    if (!isNewTeamSlug(slug) || isStackOwnedTeam(org.slug, slug)) continue
    try {
      const name = text(x.parameters.displayName, 100) ?? slug
      const wrote = await once(
        x,
        `Team/${x.name}`,
        async () => (await store.list<TeamDoc>(KIND.team)).some((d) => d.data?.slug === slug),
        async () => {
          // The group first, as when a team is created here: a team must not
          // be listed without the group its members will be put in.
          await deps.kc?.ensureGroup(teamGroup(org.slug, slug))
          const description = text(x.parameters.description, 280)
          const doc: TeamDoc = { slug, name, ...(description ? { description } : {}), createdAt: x.createdAt }
          await store.put(KIND.team, x.uid, doc, ACTOR)
          await writeSystemAudit(store, 'team.adopt', { type: 'team', id: x.uid, label: name }, { slug, xr: x.name })
        },
      )
      if (wrote) result.teams.push(`${org.slug}/${slug}`)
    } catch (e) {
      result.failed++
      logOnce(deps, `[declared-tenancy] Team/${x.name} of ${org.slug} could not be adopted, will retry: ${message(e)}`)
    }
  }

  for (const x of projects) {
    const slug = String(x.parameters.name)
    try {
      const wrote = await once(
        x,
        `Project/${x.name}`,
        async () =>
          (await store.list<ProjectDoc>(KIND.project)).some((d) =>
            d.data?.xrName === slug || (typeof d.data?.slug === 'string' && projectXrName(org.slug, d.data.slug) === slug) ||
            d.data?.slug === slug
          ),
        async () => {
          const envs = Array.isArray(x.parameters.environments)
            ? (x.parameters.environments as Array<{ name?: unknown }>).map((e) => e?.name).filter((n): n is string => typeof n === 'string' && n !== '')
            : []
          const description = text(x.parameters.description, 280)
          const name = text(x.parameters.displayName, 100) ?? slug
          const doc: ProjectDoc = {
            slug,
            name,
            ...(description ? { description } : {}),
            tenantId: org.tenantId,
            teams: typeof x.parameters.team === 'string' && x.parameters.team ? [x.parameters.team] : [],
            giteaOrg: org.slug,
            argoProject: slug,
            harborProject: org.slug,
            xrName: slug,
            environments: envs.length ? envs : [...DEFAULT_ENVIRONMENTS],
            createdAt: x.createdAt,
          }
          await store.put(KIND.project, x.uid, doc, ACTOR)
          await writeSystemAudit(store, 'project.adopt', { type: 'project', id: x.uid, label: name }, { slug, xr: x.name })
        },
      )
      if (wrote) result.projects.push(`${org.slug}/${slug}`)
    } catch (e) {
      result.failed++
      logOnce(deps, `[declared-tenancy] Project/${x.name} of ${org.slug} could not be adopted, will retry: ${message(e)}`)
    }
  }
}

/** One sweep. Adopts what is missing; changes nothing that has a record. */
export async function adoptDeclaredTenancy(deps: AdoptDeps = defaultDeps()): Promise<AdoptResult> {
  const result: AdoptResult = { organisations: [], teams: [], projects: [], failed: 0 }
  // Without a database there is nowhere to record anything — and no reason to
  // make Keycloak groups for organisations nobody could open.
  if (!(await deps.openStore(PLATFORM_TENANT_ID))) return result
  const [orgs, teams, projects] = await Promise.all([
    deps.listXrs('Organisation'),
    deps.listXrs('Team'),
    deps.listXrs('Project'),
  ])
  if (!orgs) return result
  const of = (xrs: DeclaredXr[] | null, slug: string) =>
    (xrs ?? []).filter((x) => adoptable(x) && x.parameters.organisation === slug && typeof x.parameters.name === 'string' && x.parameters.name)

  const known = new Set<string>()
  for (const x of orgs) {
    const slug = typeof x.parameters.name === 'string' && x.parameters.name ? x.parameters.name : x.name
    if (known.has(slug)) continue
    try {
      // The platform's own organisation is always in the directory.
      let entry = await deps.directory.bySlug(slug)
      const fresh = !entry
      if (!entry && adoptable(x)) entry = await newEntry(x, slug, deps)
      if (!entry) continue
      known.add(slug)
      if (fresh) await deps.kc?.ensureOrgGroups(slug)
      // Its teams and projects before the organisation itself: once it can be
      // opened, a Teams page that finds none seeds a `core` team nobody declared.
      await adoptMembers(entry, of(teams, slug), of(projects, slug), deps, result)
      if (!fresh) continue
      await deps.directory.put(entry, ACTOR)
      result.organisations.push(slug)
      const store = await deps.openStore(entry.tenantId)
      if (store) await writeSystemAudit(store, 'org.adopt', { type: 'organization', id: slug, label: entry.name }, { xr: x.name })
    } catch (e) {
      result.failed++
      logOnce(deps, `[declared-tenancy] Organisation/${x.name} could not be adopted, will retry: ${message(e)}`)
    }
  }
  const added = [...result.organisations, ...result.teams, ...result.projects]
  if (added.length) {
    deps.log(
      `[declared-tenancy] adopted organisations=${result.organisations.join(',') || '-'} teams=${result.teams.join(',') || '-'} projects=${
        result.projects.join(',') || '-'
      }`,
    )
  }
  return result
}

/** Sweep from server start, then every minute. Returns the stop function for shutdown. */
export function startDeclaredTenancy(opts: { deps?: () => AdoptDeps; intervalMs?: number; delayMs?: number } = {}): () => void {
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const tick = async () => {
    if (stopped) return
    try {
      await adoptDeclaredTenancy((opts.deps ?? defaultDeps)())
    } catch (e) {
      console.warn('[declared-tenancy] sweep failed, will retry:', message(e))
    }
    if (!stopped) timer = setTimeout(tick, opts.intervalMs ?? INTERVAL_MS)
  }
  timer = setTimeout(tick, opts.delayMs ?? FIRST_RUN_DELAY_MS)
  return () => {
    stopped = true
    if (timer !== undefined) clearTimeout(timer)
  }
}
