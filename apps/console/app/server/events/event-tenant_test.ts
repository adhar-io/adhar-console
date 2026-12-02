import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { setNamespaceOrgsForTest, tenantFor, tenantOfNamespace } from './platform-events.ts'
import { OrgDirectory } from '../tenancy/directory.ts'
import { tenantIdOfOrg } from '../tenancy/org-tenant.ts'

// Namespace labels name an organisation by SLUG; its notifications live under
// its TENANT ID. Opening the store by slug hid every tenant event, and a label
// carrying another organisation's tenant id wrote into theirs (2026-11-29).

function directory(): OrgDirectory {
  return new OrgDirectory({
    listStored: () =>
      Promise.resolve([
        {
          id: 'acme',
          data: {
            slug: 'acme',
            tenantId: 'acme-x1y2z',
            name: 'Acme',
            createdAt: '2026-01-01T00:00:00Z',
          },
        },
        {
          id: 'globex',
          data: {
            slug: 'globex',
            tenantId: 'globex-a9b8c',
            name: 'Globex',
            createdAt: '2026-01-02T00:00:00Z',
          },
        },
      ]),
    putStored: () => Promise.resolve(),
    listRegistries: () => Promise.resolve([]),
  })
}

const resolve = (slug: string) => tenantIdOfOrg(slug, directory())
const labels = new Map([['acme-dev', 'acme'], ['sneaky', 'globex-a9b8c'], ['ghost', 'nobody'], [
  'adhar-dev',
  'adhar',
]])

Deno.test("events: a tenant namespace's events go to the organisation's TENANT ID, not its slug", async () => {
  assertEquals(await tenantOfNamespace('acme-dev', (ns) => labels.get(ns), resolve), 'acme-x1y2z')
})

Deno.test("events: a label naming another organisation's tenant id never reaches that tenant", async () => {
  assertEquals(await tenantOfNamespace('sneaky', (ns) => labels.get(ns), resolve), 'default')
})

Deno.test('events: unknown organisations, unlabelled namespaces and a failing directory go to the platform tenant', async () => {
  assertEquals(await tenantOfNamespace('ghost', (ns) => labels.get(ns), resolve), 'default')
  assertEquals(await tenantOfNamespace('kube-system', (ns) => labels.get(ns), resolve), 'default')
  assertEquals(
    await tenantOfNamespace(
      'acme-dev',
      (ns) => labels.get(ns),
      () => Promise.reject(new Error('db down')),
    ),
    'default',
  )
})

Deno.test("events: the watcher's own lookup resolves through the directory", async () => {
  // No database: the directory holds only the platform organisation.
  setNamespaceOrgsForTest(new Map(labels))
  try {
    assertEquals(await tenantFor('adhar-dev'), 'default')
    assertEquals(await tenantFor('acme-dev'), 'default')
    assertEquals(await tenantFor('sneaky'), 'default')
  } finally {
    setNamespaceOrgsForTest(new Map())
  }
})
