/**
 * Deleting an application (and its repository) is scoped to the caller's
 * organisation: the Application XR must be theirs, the repository is
 * `<their org>/<name>` (the install org only for the platform organisation),
 * and the repository is deleted AS them through Gitea's Sudo. The same rules
 * hold for the catalog teardown and scorecard fixes, which write repositories
 * named by the request with the console's admin credentials.
 */
import { assert, assertEquals, assertFalse } from 'jsr:@std/assert@1'
import { type AppDeleteDeps, handleAppDelete } from './app-delete.ts'
import { type ApplicationOrg, giteaAsUser, mayChangeRepoOf, repoOrgFor } from './tenancy/repo-scope.ts'
import { invalidateGiteaIdentity } from './gitea-sudo.ts'
import { NO_ACCESS, orgAccess } from './tenancy/org-access.ts'
import type { RequestContext } from './request-user.ts'
import type { DirectoryEntry } from './tenancy/directory.ts'

const entry = (slug: string): DirectoryEntry => ({ slug, tenantId: `${slug}-x1y2z`, name: slug, createdAt: '2026-01-01T00:00:00Z' })

function setup(opts: { org: string | null; groups?: string[]; appOrg: ApplicationOrg; repo?: 'exists' | 'gone'; giteaUser?: boolean }) {
  invalidateGiteaIdentity()
  const groups = opts.groups ?? (opts.org ? [`org-${opts.org}`] : [])
  const ctx: RequestContext = {
    user: { id: 'u1', email: 'ann@acme.test', name: 'ann', roles: [], groups, tenants: [] } as RequestContext['user'],
    activeTenant: opts.org ? `${opts.org}-x1y2z` : '_u_ann',
    org: opts.org ? entry(opts.org) : null,
    access: opts.org ? orgAccess(groups, opts.org) : NO_ACCESS,
    personal: !opts.org,
    degraded: false,
  }
  const gitea: Array<{ method: string; path: string; sudo?: string }> = []
  const xr: string[] = []
  const deps: Partial<AppDeleteDeps> = {
    context: () => Promise.resolve(ctx),
    permit: () => Promise.resolve(null),
    liveGroups: { get: () => Promise.resolve(groups), invalidate: () => {} },
    appOrg: () => Promise.resolve(opts.appOrg),
    installOrg: () => 'adhar',
    identity: () => Promise.resolve({ token: 'user-token' } as never),
    apiServer: ((_id: unknown, path: string, init?: { method?: string }) => {
      xr.push(`${init?.method ?? 'GET'} ${path}`)
      return Promise.resolve(new Response(JSON.stringify({ kind: 'Status' }), { status: 200 }))
    }) as AppDeleteDeps['apiServer'],
    gitea: () => (path, init) => {
      const method = (init?.method ?? 'GET').toUpperCase()
      const sudo = (init?.headers as Record<string, string> | undefined)?.Sudo
      gitea.push({ method, path, ...(sudo ? { sudo } : {}) })
      // Ann's account of Gitea's Keycloak source, found by her subject (u1).
      if (path.startsWith('/admin/users?login_name=u1')) {
        return Promise.resolve(Response.json(opts.giteaUser === false ? [] : [{ login: 'ann', email: 'ann@acme.test', login_name: 'u1', source_id: 2 }]))
      }
      if (path.startsWith('/admin/emails/search')) return Promise.resolve(Response.json([]))
      if (path.startsWith('/users/')) return Promise.resolve(new Response('nope', { status: 404 }))
      if (method === 'GET') {
        return Promise.resolve(opts.repo === 'gone' ? new Response('no', { status: 404 }) : Response.json({ name: 'shop', mirror: false, archived: false }))
      }
      return Promise.resolve(new Response(null, { status: 204 }))
    },
  }
  const call = async (body: Record<string, unknown> = { name: 'shop', confirm: 'shop', deleteRepo: true }) => {
    const res = await handleAppDelete(
      new Request('http://console.test/api/apps/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      deps,
    )
    return { status: res.status, body: await res.json() }
  }
  return { call, gitea, xr, deps }
}

const deletes = (h: ReturnType<typeof setup>) => h.gitea.filter((c) => c.method === 'DELETE')

Deno.test('a tenant deletes ITS repository, <org>/<name>, as itself — never adhar/<name>', async () => {
  const h = setup({ org: 'acme', appOrg: { exists: true, org: 'acme' } })
  const r = await h.call()
  assertEquals(r.status, 200)
  assertEquals(deletes(h), [{ method: 'DELETE', path: '/repos/acme/shop', sudo: 'ann' }])
  assertFalse(h.gitea.some((c) => c.path.startsWith('/repos/adhar/')), 'the platform org is not touched')
})

Deno.test('another organisation\'s application is "not found" and nothing is touched', async () => {
  const h = setup({ org: 'acme', appOrg: { exists: true, org: 'beta' } })
  const r = await h.call()
  assertEquals([r.status, r.body.error], [404, 'not_found'])
  assertEquals(h.xr, [], 'the Application XR was not deleted')
  assertEquals(deletes(h), [])
})

Deno.test('an application whose organisation cannot be told is refused, or waited for', async () => {
  const unknown = setup({ org: 'acme', appOrg: { exists: true, org: null } })
  assertEquals((await unknown.call()).body.error, 'ownership_unknown')
  const down = setup({ org: 'acme', appOrg: null })
  assertEquals((await down.call()).status, 503)
  assertEquals([...unknown.xr, ...down.xr], [])
})

Deno.test('the platform organisation\'s repositories are in the install org; platform staff act on the app\'s own org', async () => {
  const platform = setup({ org: 'adhar', appOrg: { exists: true, org: 'adhar' } })
  assertEquals((await platform.call()).status, 200)
  assertEquals(deletes(platform).map((c) => c.path), ['/repos/adhar/shop'])
  const staff = setup({ org: 'adhar', groups: ['platform-admin'], appOrg: { exists: true, org: 'beta' } })
  assertEquals((await staff.call()).status, 200)
  assertEquals(deletes(staff).map((c) => c.path), ['/repos/beta/shop'])
})

Deno.test('no Gitea account: nothing is deleted, never an admin delete instead', async () => {
  const h = setup({ org: 'acme', appOrg: { exists: true, org: 'acme' }, giteaUser: false })
  const r = await h.call()
  assertEquals([r.status, r.body.error], [409, 'gitea_account_missing'])
  assertEquals(h.xr, [])
  assertEquals(deletes(h), [])
})

Deno.test('a personal workspace deletes nothing', async () => {
  const h = setup({ org: null, appOrg: { exists: true, org: 'acme' } })
  assertEquals((await h.call()).body.error, 'no_organisation')
  assertEquals(h.xr, [])
})

Deno.test('repo scope: a tenant only its org, the platform org the install org, staff anywhere', () => {
  assertEquals(repoOrgFor({ staff: false, orgSlug: 'acme' }, 'adhar'), { org: 'acme' })
  assertEquals(repoOrgFor({ staff: false, orgSlug: 'adhar' }, 'adhar'), { org: 'adhar' })
  assert('refuse' in repoOrgFor({ staff: false, orgSlug: null }, 'adhar'))
  assert(mayChangeRepoOf({ staff: false, orgSlug: 'acme' }, 'ACME', 'adhar'))
  assertFalse(mayChangeRepoOf({ staff: false, orgSlug: 'acme' }, 'adhar', 'adhar'))
  assertFalse(mayChangeRepoOf({ staff: false, orgSlug: 'acme' }, 'beta', 'adhar'))
  assert(mayChangeRepoOf({ staff: true, orgSlug: null }, 'beta', 'adhar'))
})

Deno.test('giteaAsUser sends every request with Sudo: <the caller\'s Gitea username>', async () => {
  invalidateGiteaIdentity()
  const seen: Array<string | undefined> = []
  const api = (path: string, init?: RequestInit) => {
    if (path.startsWith('/admin/users?login_name=u-ann')) {
      return Promise.resolve(Response.json([{ login: 'ann', email: 'ann@acme.test', login_name: 'u-ann', source_id: 2 }]))
    }
    seen.push((init?.headers as Record<string, string> | undefined)?.Sudo)
    return Promise.resolve(new Response(null, { status: 204 }))
  }
  const as = await giteaAsUser(api, { subject: 'u-ann', email: 'ann@acme.test' })
  assert(as.ok)
  await as.fetch('/repos/acme/shop', { method: 'DELETE' })
  assertEquals(seen, ['ann'])
})

/**
 * The catalog teardown and scorecard fixes write repositories named by the
 * REQUEST with the console's admin credentials. Their handlers read the
 * session and the cluster, so the wiring is pinned at the source: each holds
 * the target to the caller's organisation and writes through giteaAsUser.
 */
Deno.test('teardown and scorecard fixes scope the repository to the caller and write as them', async () => {
  const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  const teardown = strip(await Deno.readTextFile(new URL('./teardown.ts', import.meta.url)))
  assert(/mayChangeRepoOf\(scope, target\.owner/.test(teardown), 'teardown holds the repo to the caller\'s org')
  assert(/\.fetch\(repoPath, \{ method: 'DELETE' \}\)/.test(teardown), 'teardown deletes as the caller')
  assertFalse(/\bapi\(repoPath, \{ method: 'DELETE' \}\)/.test(teardown), 'no admin delete')
  const fix = strip(await Deno.readTextFile(new URL('./scorecard-fix.ts', import.meta.url)))
  assert(/mayChangeRepoOf\(scope, fix\.org/.test(fix), 'fixes are held to the caller\'s org')
  assertFalse(/\bgitea\(`\$\{repoPath\}\/(contents|pulls)`, \{/.test(fix), 'no admin commit or pull request')
  assert(/as\.fetch\(`\$\{repoPath\}\/contents`/.test(fix) && /as\.fetch\(`\$\{repoPath\}\/pulls`/.test(fix))
})
