/**
 * Repository addresses across Gitea organisations.
 *
 * The console used to keep every repository in ONE Gitea organisation (the
 * tenancy one, `/api/config.giteaOrg`), so a repository was identified by its
 * bare name everywhere: in URLs (`?repo=cart`), query keys and every client
 * call (`listBranches(org, 'cart')`). Since 2026-12-31 a Project keeps its
 * repositories in a Gitea organisation of its own (`status.giteaOrganisation`),
 * and those were invisible.
 *
 * Rather than thread an owner through every hook and link, a repository outside
 * the tenancy ("home") organisation is ADDRESSED as `owner/name` in the same
 * string that used to hold the bare name — a Gitea repository name can never
 * contain `/`, so the two cannot be confused:
 *
 *   - `listReposAcross` returns rows whose `name` is the address (`cart` at
 *     home, `shop/cart` elsewhere), so lists, pickers and links carry it;
 *   - the real `GiteaClient` resolves it (`addressed`, applied in index.ts):
 *     `listBranches('adhar', 'shop/cart')` asks `/repos/shop/cart/branches`.
 *
 * Pure — no React, no fetch of its own.
 */

/** The fields of a repository row read here (a `gitea.Repo` satisfies it). */
export interface RepoRow {
  name: string
  full_name?: string
  owner?: { login?: string }
}

const lower = (v: string | undefined | null) => (v ?? '').trim().toLowerCase()

/** The Gitea organisation (or user) a repository row belongs to, lower-cased; '' when it does not say. */
export function repoOwner(r: RepoRow): string {
  return lower(r.owner?.login ?? (r.full_name?.includes('/') ? r.full_name.split('/')[0] : ''))
}

/** Is `addr` an `owner/name` address (rather than a bare name in the home organisation)? */
export function isRepoAddress(addr: string | undefined | null): boolean {
  return !!addr && addr.includes('/')
}

/** `owner` + `name` → the address: the bare name at home, `owner/name` elsewhere. */
export function repoAddress(owner: string | undefined | null, name: string, home: string): string {
  const o = lower(owner)
  return !o || o === lower(home) ? name : `${o}/${name}`
}

/** An address → where it is: `cart` → `{ owner: home, name: 'cart' }`, `shop/cart` → `{ owner: 'shop', name: 'cart' }`. */
export function parseRepoAddress(addr: string, home: string): { owner: string; name: string } {
  const i = addr.indexOf('/')
  if (i <= 0) return { owner: home, name: i === 0 ? addr.slice(1) : addr }
  return { owner: addr.slice(0, i), name: addr.slice(i + 1) }
}

/** The repository's own name, whatever organisation it is in (`shop/cart` → `cart`). */
export function repoShortName(addr: string): string {
  const i = addr.lastIndexOf('/')
  return i < 0 ? addr : addr.slice(i + 1)
}

/** `owner/name` in full, for display and for URLs into Gitea. */
export function repoFullName(addr: string, home: string): string {
  const { owner, name } = parseRepoAddress(addr, home)
  return `${owner}/${name}`
}

/**
 * Resolve what a deep link or a stored value names against a list of
 * addressed rows: the exact address, else `owner/name` written out for a home
 * repository, else a bare name that exactly one repository elsewhere carries.
 */
export function findRepo<R extends RepoRow>(rows: readonly R[], wanted: string | undefined | null, home: string): R | undefined {
  const w = lower(wanted)
  if (!w) return undefined
  const exact = rows.find((r) => lower(r.name) === w)
  if (exact) return exact
  if (w.includes('/')) {
    const { owner, name } = parseRepoAddress(w, home)
    return lower(owner) === lower(home) ? rows.find((r) => lower(r.name) === name) : undefined
  }
  const same = rows.filter((r) => lower(repoShortName(r.name)) === w)
  return same.length === 1 ? same[0] : undefined
}

/** A valid Gitea owner name — nothing that could be read as a path. */
export function isGiteaOwnerName(v: string | undefined | null): boolean {
  return /^[a-z0-9][a-z0-9._-]*$/i.test((v ?? '').trim())
}

/** The organisations to read, home first, de-duplicated, invalid names dropped. */
export function giteaOrgList(home: string, others: readonly (string | undefined | null)[] = [], max = 40): string[] {
  const out = new Set<string>()
  for (const o of [home, ...others]) {
    const v = lower(o)
    if (v && isGiteaOwnerName(v)) out.add(v)
  }
  return [...out].slice(0, max)
}

export interface ReposAcross<R> {
  /** Every repository, `name` holding its address relative to the home organisation. */
  repos: R[]
  /** Organisations whose list failed (a missing organisation is not a failure — it holds nothing). */
  unread: Array<{ owner: string; status?: number; message?: string }>
}

/**
 * The repositories of several organisations in one list. A 404 means the
 * organisation does not exist (the project shares its organisation's, or the
 * owner is a user) and counts as empty; any other failure is reported in
 * `unread`; when NOTHING could be read the first error is thrown, because that
 * is Gitea's state, not a set of empty organisations.
 */
export async function listReposAcross<R extends RepoRow>(
  list: (org: string) => Promise<R[]>,
  orgs: readonly string[],
  home: string,
): Promise<ReposAcross<R>> {
  const settled = await Promise.allSettled(orgs.map((o) => list(o)))
  const out: ReposAcross<R> = { repos: [], unread: [] }
  let firstError: unknown
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      for (const row of r.value) {
        const address = repoAddress(repoOwner(row) || orgs[i], row.name, home)
        out.repos.push(address === row.name ? row : { ...row, name: address })
      }
      return
    }
    const status = (r.reason as { status?: number } | null)?.status
    if (status === 404 && orgs[i] !== lower(home)) return
    firstError ??= r.reason
    out.unread.push({ owner: orgs[i], status, message: r.reason instanceof Error ? r.reason.message : undefined })
  })
  if (orgs.length && out.unread.length === orgs.length) throw firstError
  return out
}

/**
 * Make a Gitea client understand addresses: any call whose first two arguments
 * are `(org, repo)` with `repo` an `owner/name` address goes to that owner.
 * Every repository method of the client has that shape; the ones that do not
 * (`listRepos(org)`, `createRepo(org, body)`, `searchUsers(q, limit)`,
 * `searchIssues(opts)`) never carry a `/`-bearing string second.
 */
export function addressed<T extends object>(client: T): T {
  const out = {} as Record<string, unknown>
  for (const [key, fn] of Object.entries(client)) {
    out[key] = typeof fn !== 'function' ? fn : (...args: unknown[]) => {
      if (typeof args[0] === 'string' && typeof args[1] === 'string' && args[1].includes('/')) {
        const { owner, name } = parseRepoAddress(args[1], args[0])
        args = [owner, name, ...args.slice(2)]
      }
      return (fn as (...a: unknown[]) => unknown)(...args)
    }
  }
  return out as T
}
