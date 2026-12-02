import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { CONSOLE_PERMISSIONS, type ConsolePermission } from '@adhar/auth/server'
import type { User } from '@adhar/auth'
import { type DocumentDeps, handleDocuments, writeGuard } from './api-handlers.ts'

// Organisation settings kept in /api/store (`workspace.*`) were admin pages in
// the UI only; any member could write them directly (2026-11-29).

const member = {
  id: 'u1',
  name: 'M',
  email: 'm@acme.io',
  tenants: [],
  roles: [],
  groups: ['org-acme'],
} as unknown as User

function depsFor(
  personal: boolean,
  allowed: (p: ConsolePermission) => boolean,
): { deps: DocumentDeps; asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    deps: {
      context: () =>
        Promise.resolve({ activeTenant: personal ? '_u1' : 'acme-x1y2z', personal, user: member }),
      requirePermission: (_req, perm) => {
        asked.push(`${perm.verb} ${perm.resource}`)
        return Promise.resolve(
          allowed(perm) ? null : Response.json({ error: 'forbidden' }, { status: 403 }),
        )
      },
    },
  }
}

const put = (kind: string) =>
  new Request(`http://console/api/store/${kind}/default`, {
    method: 'PUT',
    body: JSON.stringify({ data: { routes: [] } }),
  })

Deno.test('store: a member who is not an organisation admin cannot write organisation settings', async () => {
  for (
    const kind of [
      'workspace.notification-routing',
      'workspace.webhook',
      'workspace.sso-connection',
      'workspace.ip-allow',
      'workspace.general',
    ]
  ) {
    const { deps, asked } = depsFor(false, () => false)
    const res = await handleDocuments(put(kind), kind, 'default', deps)
    assertEquals(res.status, 403, kind)
    assertEquals(asked, ['update organizations'], kind)
  }
  const { deps } = depsFor(false, () => false)
  const del = await handleDocuments(
    new Request('http://console/api/store/workspace.webhook/w1', { method: 'DELETE' }),
    'workspace.webhook',
    'w1',
    deps,
  )
  assertEquals(del.status, 403)
})

Deno.test('store: settings writes need orgUpdate; reads and collaborative kinds need nothing', () => {
  assertEquals(
    writeGuard('workspace.notification-routing', 'PUT', false),
    CONSOLE_PERMISSIONS.orgUpdate,
  )
  assertEquals(writeGuard('workspace.webhook', 'POST', false), CONSOLE_PERMISSIONS.orgUpdate)
  assertEquals(writeGuard('workspace.notification-routing', 'GET', false), undefined)
  assertEquals(writeGuard('okr.objective', 'PUT', false), undefined)
  assertEquals(writeGuard('define.page', 'DELETE', false), undefined)
  // The explicit guards keep their own permission.
  assertEquals(writeGuard('workspace.role', 'POST', false), CONSOLE_PERMISSIONS.rolesCreate)
})

Deno.test('store: the owner of a personal tenant still writes their own settings', () => {
  assertEquals(writeGuard('workspace.theme', 'PUT', true), undefined)
})
