import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { statusAudience } from './status.ts'

// The service-account snapshot spans every tenant's namespaces; only platform
// staff (and a laptop with no sign-in) may see it unredacted (2026-11-29).

Deno.test('status: a signed-in member of an organisation gets the public subset of the service-account view', () => {
  assertEquals(
    statusAudience({
      authConfigured: true,
      readAs: 'service-account',
      groups: ['org-acme', 'org-acme-admin'],
    }),
    'public',
  )
  assertEquals(
    statusAudience({
      authConfigured: true,
      readAs: 'service-account',
      groups: ['platform-developer'],
    }),
    'public',
  )
})

Deno.test('status: platform staff get the whole service-account view', () => {
  for (const g of ['platform-admin', 'platform-engineer', 'super-admin']) {
    assertEquals(
      statusAudience({ authConfigured: true, readAs: 'service-account', groups: [g] }),
      'full',
    )
  }
})

Deno.test("status: anonymous is public, a viewer-read snapshot is the viewer's own, a laptop sees all", () => {
  assertEquals(
    statusAudience({ authConfigured: true, readAs: 'service-account', groups: null }),
    'public',
  )
  assertEquals(
    statusAudience({ authConfigured: true, readAs: 'viewer', groups: ['org-acme'] }),
    'full',
  )
  assertEquals(
    statusAudience({ authConfigured: false, readAs: 'service-account', groups: null }),
    'full',
  )
})
