/**
 * The agents' source tools read the CALLER's organisation's repositories, as
 * the caller (Gitea Sudo) — never the platform's `adhar` repositories for a
 * tenant, never with the console's admin identity, and nothing at all without
 * a caller, an organisation or a Gitea account.
 */
import { assert, assertEquals, assertFalse } from 'jsr:@std/assert@1'
import { executeGitTool, type GitCaller, sourceOrgFor } from './git-tools.ts'
import { invalidateGiteaIdentity } from '../gitea-sudo.ts'

function fakeGitea(opts: { account?: boolean } = {}) {
  const calls: Array<{ path: string; sudo?: string }> = []
  const api = (path: string, init?: RequestInit) => {
    const sudo = (init?.headers as Record<string, string> | undefined)?.Sudo
    calls.push({ path, ...(sudo ? { sudo } : {}) })
    if (path.startsWith('/admin/users?login_name=sub-ann')) {
      return Promise.resolve(Response.json(opts.account === false ? [] : [{ login: 'ann', email: 'ann@acme.test', login_name: 'sub-ann', source_id: 2 }]))
    }
    if (path.startsWith('/admin/emails/search')) return Promise.resolve(Response.json([]))
    if (path.startsWith('/users/')) return Promise.resolve(new Response('no', { status: 404 }))
    if (path.includes('/repos?')) return Promise.resolve(Response.json([{ name: 'shop' }]))
    return Promise.resolve(Response.json([]))
  }
  return { api, calls }
}

const tenant: GitCaller = { staff: false, orgSlug: 'acme', subject: 'sub-ann', email: 'ann@acme.test' }
/** The reads that are not the account lookup — the ones made for the model. */
const reads = (calls: Array<{ path: string; sudo?: string }>) => calls.filter((c) => !c.path.startsWith('/admin/') && !c.path.startsWith('/users/'))

Deno.test('a tenant\'s agent lists ITS organisation\'s repositories, as the tenant', async () => {
  invalidateGiteaIdentity()
  const g = fakeGitea()
  const out = JSON.parse((await executeGitTool('git_list_repos', {}, tenant, g.api))!)
  assertEquals(out.org, 'acme')
  assertEquals(reads(g.calls), [{ path: '/orgs/acme/repos?limit=100', sudo: 'ann' }])
  assertFalse(g.calls.some((c) => c.path.includes('/adhar/')), 'the platform org is never read for a tenant')
})

Deno.test('every source read goes out as the caller', async () => {
  invalidateGiteaIdentity()
  const g = fakeGitea()
  for (const [tool, args] of [['git_list_prs', { repo: 'shop' }], ['git_file', { repo: 'shop', path: 'README.md' }], ['git_commits', { repo: 'shop' }]] as const) {
    await executeGitTool(tool, args, tenant, g.api)
  }
  const r = reads(g.calls)
  assert(r.length >= 3)
  assert(r.every((c) => c.sudo === 'ann' && c.path.startsWith('/repos/acme/')), JSON.stringify(r))
})

Deno.test('the platform organisation reads the install org; a personal workspace and no caller read nothing', async () => {
  assertEquals(sourceOrgFor({ staff: false, orgSlug: 'adhar' }, 'adhar'), { org: 'adhar' })
  assertEquals(sourceOrgFor({ staff: true, orgSlug: 'beta' }, 'adhar'), { org: 'beta' })
  assertEquals(sourceOrgFor({ staff: true, orgSlug: null }, 'adhar'), { org: 'adhar' })
  invalidateGiteaIdentity()
  const g = fakeGitea()
  const personal = JSON.parse((await executeGitTool('git_list_repos', {}, { staff: false, orgSlug: null, email: 'ann@acme.test' }, g.api))!)
  assert(String(personal.error).includes('organisation'))
  const nobody = JSON.parse((await executeGitTool('git_list_repos', {}, undefined, g.api))!)
  assert(nobody.error)
  assertEquals(g.calls, [], 'nothing was read')
})

Deno.test('no Gitea account: a clear refusal, never an admin read instead', async () => {
  invalidateGiteaIdentity()
  const g = fakeGitea({ account: false })
  const out = JSON.parse((await executeGitTool('git_list_repos', {}, tenant, g.api))!)
  assert(String(out.error).includes('Gitea account'))
  assertEquals(reads(g.calls), [])
})

Deno.test('the agent run passes the caller\'s organisation to the source tools', async () => {
  const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  const run = strip(await Deno.readTextFile(new URL('./agui/run.ts', import.meta.url)))
  assert(/executeTool\(toolName, tc\.function\.arguments, opts\.identity, opts\.source\)/.test(run))
  const tools = strip(await Deno.readTextFile(new URL('./tools.ts', import.meta.url)))
  assert(/executeGitTool\(name, args, source\)/.test(tools))
  const handlers = strip(await Deno.readTextFile(new URL('./handlers.ts', import.meta.url)))
  assert(/orgSlug: ctx\.org\?\.slug \?\? null/.test(handlers) && /runAgent\(input, \{\s*identity,\s*source,/.test(handlers))
})
