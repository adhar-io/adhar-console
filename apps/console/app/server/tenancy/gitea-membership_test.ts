/**
 * The console's Gitea fallback (the platform maps groups to teams at the next
 * Gitea sign-in): admins into Owners, plain members into `members` — never
 * Owners — and the console never creates the `members` team itself (the
 * Organisation's setup Job defines it: read, no repositories).
 */
import { assertEquals } from 'jsr:@std/assert@1'
import { ensureGiteaOrgMembership, type GiteaApi } from './gitea-membership.ts'
import { invalidateGiteaIdentity } from '../gitea-sudo.ts'

function fakeGitea(teams: Array<{ id: number; name: string }> | null) {
  const calls: string[] = []
  const api: GiteaApi = (path, init) => {
    const method = (init?.method ?? 'GET').toUpperCase()
    calls.push(`${method} ${path}`)
    if (path.startsWith('/admin/users?login_name=sub-ann')) {
      return Promise.resolve(Response.json([{ login: 'ann', email: 'ann@acme.test', login_name: 'sub-ann', source_id: 2 }]))
    }
    if (path.startsWith('/orgs/acme/teams') && method === 'GET') {
      return Promise.resolve(teams ? Response.json(teams) : new Response('not found', { status: 404 }))
    }
    if (method === 'PUT' && path.startsWith('/teams/')) return Promise.resolve(new Response(null, { status: 204 }))
    return Promise.resolve(new Response('unexpected', { status: 500 }))
  }
  return { api, calls }
}

Deno.test('a member goes into `members`, an admin into Owners', async () => {
  invalidateGiteaIdentity()
  const g = fakeGitea([{ id: 1, name: 'Owners' }, { id: 2, name: 'members' }, { id: 3, name: 'delivery' }])
  assertEquals((await ensureGiteaOrgMembership({ org: 'acme', role: 'member', subject: 'sub-ann', email: 'ann@acme.test' }, g.api)).status, 'done')
  assertEquals(g.calls.filter((c) => c.startsWith('PUT')), ['PUT /teams/2/members/ann'])
  assertEquals((await ensureGiteaOrgMembership({ org: 'acme', role: 'admin', subject: 'sub-ann', email: 'ann@acme.test' }, g.api)).status, 'done')
  assertEquals(g.calls.filter((c) => c.startsWith('PUT')).at(-1), 'PUT /teams/1/members/ann')
})

Deno.test('a missing `members` team is waited for, never created by the console', async () => {
  invalidateGiteaIdentity()
  const g = fakeGitea([{ id: 1, name: 'Owners' }])
  const r = await ensureGiteaOrgMembership({ org: 'acme', role: 'member', subject: 'sub-ann', email: 'ann@acme.test' }, g.api)
  assertEquals(r.status, 'pending')
  assertEquals(g.calls.filter((c) => c.startsWith('POST') || c.startsWith('PUT')), [], 'no team created, nobody put in Owners')
})
