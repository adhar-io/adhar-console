import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { catalogFallbackAllowed, handleListTeams, type TeamsDeps } from './teams.ts'

// The templates repo's Group descriptors are the PLATFORM organisation's
// teams. Before 2026-11-29 every organisation without Gitea teams of its own
// was offered them in the Owner picker.

const CATALOG =
  'apiVersion: backstage.io/v1alpha1\nkind: Group\nmetadata:\n  name: platform-team\n  title: Platform Team\n'

async function listFor(
  org: string | null,
): Promise<{ teams: Array<{ name: string }>; source: string }> {
  const prev = { url: Deno.env.get('GITEA_URL'), token: Deno.env.get('GITEA_TOKEN') }
  Deno.env.set('GITEA_URL', 'http://gitea.test')
  Deno.env.set('GITEA_TOKEN', 'tok')
  const real = globalThis.fetch
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input)
    // The organisation has no Gitea teams; the catalog has one Group.
    if (url.endsWith('/contents/teams.yaml')) {
      return Promise.resolve(Response.json({ content: btoa(CATALOG), encoding: 'base64' }))
    }
    if (url.endsWith('/teams')) return Promise.resolve(Response.json([]))
    return Promise.resolve(new Response('', { status: 404 }))
  }) as typeof fetch
  const deps: TeamsDeps = {
    getContext: () =>
      Promise.resolve({
        org: org === null ? null : { slug: org },
        activeTenant: org ? `${org}-x1y2z` : '_u1',
      }),
    workspaceTeams: () => Promise.resolve([]),
  }
  try {
    return await (await handleListTeams(new Request('http://console/api/teams'), deps)).json()
  } finally {
    globalThis.fetch = real
    if (prev.url === undefined) Deno.env.delete('GITEA_URL')
    else Deno.env.set('GITEA_URL', prev.url)
    if (prev.token === undefined) Deno.env.delete('GITEA_TOKEN')
    else Deno.env.set('GITEA_TOKEN', prev.token)
  }
}

Deno.test("teams: another organisation is never offered the platform's catalog Groups", async () => {
  const out = await listFor('acme')
  assertEquals(out.teams, [])
  assertEquals(out.source, 'none')
})

Deno.test("teams: a personal tenant is never offered the platform's catalog Groups", async () => {
  const out = await listFor(null)
  assertEquals(out.teams, [])
})

Deno.test('teams: the platform organisation still falls back to its catalog', async () => {
  const out = await listFor('adhar')
  assertEquals(out.teams.map((t) => t.name), ['platform-team'])
  assertEquals(out.source, 'catalog')
})

Deno.test('teams: the fallback belongs only to the repo owner', () => {
  assertEquals(catalogFallbackAllowed('adhar', 'adhar'), true)
  assertEquals(catalogFallbackAllowed('acme', 'adhar'), false)
  assertEquals(catalogFallbackAllowed('', 'adhar'), false)
})
