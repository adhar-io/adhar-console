import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { tenantBackendIds } from './public-config.ts'
import { defaultProjectOf } from './tenancy/org-projects.ts'

// /api/config handed every organisation the PLATFORM's Gitea org, Argo CD
// project, Harbor project and Plane workspace (2026-11-29).

const install = {
  giteaOrg: 'adhar',
  argocdProject: 'default',
  harborProject: 'library',
  planeWorkspace: 'adhar',
}

Deno.test('config: an organisation gets its own Gitea org, Harbor project, Plane workspace and Argo CD project', () => {
  assertEquals(tenantBackendIds('acme', ['acme', 'payments'], install), {
    giteaOrg: 'acme',
    argocdProject: 'acme',
    harborProject: 'acme',
    planeWorkspace: 'acme',
  })
})

Deno.test("config: an organisation never gets the platform's identifiers, even with no projects known", () => {
  const ids = tenantBackendIds('acme', null, install)
  assertEquals(ids.giteaOrg, 'acme')
  assertEquals(ids.harborProject, 'acme')
  assertEquals(ids.argocdProject, 'acme')
  assertEquals(tenantBackendIds('acme', ['payments', 'search'], install).argocdProject, 'payments')
})

Deno.test("config: the platform organisation, a personal tenant and anonymous keep the install's values", () => {
  assertEquals(tenantBackendIds('adhar', ['adhar'], install), install)
  assertEquals(tenantBackendIds(null, null, install), install)
})

Deno.test("config: an organisation's default project is the one named after it, else its only one", () => {
  assertEquals(defaultProjectOf('acme', ['acme', 'web']), 'acme')
  assertEquals(defaultProjectOf('acme', ['web']), 'web')
  assertEquals(defaultProjectOf('acme', ['web', 'api']), null)
  assertEquals(defaultProjectOf('acme', []), null)
})

Deno.test("config: /api/config answers with the caller's organisation's identifiers", async () => {
  const { buildPublicConfig } = await import('./public-config.ts')
  const cfg = await buildPublicConfig(new Request('http://console/api/config'), {
    callerOrg: () => Promise.resolve('acme'),
    projectsOfOrg: () => Promise.resolve(['acme']),
  })
  assertEquals([cfg.giteaOrg, cfg.argocdProject, cfg.harborProject, cfg.planeWorkspace], [
    'acme',
    'acme',
    'acme',
    'acme',
  ])
})
