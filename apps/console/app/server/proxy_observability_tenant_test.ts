import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { withProxyHarness } from './proxy_harness_test_util.ts'
import type { ScopeContext } from './tool-scope.ts'

// adhar design 0030: Mimir and Loki keep one tenant per organisation, and the
// tenant a proxied query runs as is the backend's only organisation boundary.
// These pin what goes out on the wire.

const TOOLS: Record<string, string> = {
  MIMIR_URL: 'http://mimir.test',
  LOKI_URL: 'http://loki.test',
  TEMPO_URL: 'http://tempo.test',
  // The console Deployment still sets the legacy tenant as the static header;
  // the proxy must override it for every caller.
  MIMIR_TENANT: 'anonymous',
}

async function withTools(fn: () => Promise<void>): Promise<void> {
  const prev = Object.fromEntries(Object.keys(TOOLS).map((k) => [k, Deno.env.get(k)]))
  for (const [k, v] of Object.entries(TOOLS)) Deno.env.set(k, v)
  try {
    await fn()
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) Deno.env.delete(k)
      else Deno.env.set(k, v)
    }
  }
}

function member(org: string | null, namespaces: string[]): ScopeContext {
  return {
    org,
    namespaces: () => Promise.resolve(new Set(namespaces)),
    argoProjects: () => Promise.resolve(new Set()),
    argoAppProject: () => Promise.resolve(null),
    harborProjects: new Set(),
    harborProjectName: () => Promise.resolve(null),
    planeWorkspaces: new Set(),
    coderOwner: () => Promise.resolve(null),
    coderOwnerOf: () => Promise.resolve(null),
  }
}

const q = (s: string) => `?query=${encodeURIComponent(s)}`

Deno.test("proxy tenants: a member's Mimir and Loki queries run as their organisation, whatever they send", async () => {
  await withTools(() =>
    withProxyHarness(async (h) => {
      const acme = member('acme', ['acme-dev'])
      const spoof = { headers: { 'X-Scope-OrgID': 'globex|acme' } }
      const m = await h.call(
        'mimir',
        `prometheus/api/v1/query${q('up{namespace="acme-dev"}')}`,
        { groups: ['org-acme', 'ws-team-acme.web'] },
        acme,
        spoof,
      )
      assertEquals(m.status, 200)
      const l = await h.call(
        'loki',
        `loki/api/v1/query_range${q('{namespace="acme-dev"}')}`,
        { groups: ['org-acme'] },
        acme,
        spoof,
      )
      assertEquals(l.status, 200)
      assertEquals(h.upstreamCalls('mimir.test').map((c) => c.headers.get('x-scope-orgid')), [
        'acme',
      ])
      assertEquals(h.upstreamCalls('loki.test').map((c) => c.headers.get('x-scope-orgid')), [
        'acme',
      ])
    })
  )
})

Deno.test('proxy tenants: no organisation, no tenant — refused before the backend', async () => {
  await withTools(() =>
    withProxyHarness(async (h) => {
      const res = await h.call(
        'mimir',
        `prometheus/api/v1/query${q('up{namespace="mine"}')}`,
        { groups: ['base-user'] },
        member(null, ['mine']),
      )
      assertEquals(res.status, 403)
      assertEquals(((await res.json()) as { error: string }).error, 'no_organisation')
      assertEquals(h.upstreamCalls('mimir.test').length, 0)
    })
  )
})

Deno.test('proxy tenants: platform staff read every organisation and the legacy tenant', async () => {
  await withTools(() =>
    withProxyHarness(async (h) => {
      const staff = { groups: ['platform-admin'], organisations: ['globex', 'acme', 'acme'] }
      assertEquals((await h.call('mimir', `prometheus/api/v1/query${q('up')}`, staff)).status, 200)
      assertEquals(
        (await h.call('loki', `loki/api/v1/query_range${q('{job="x"}')}`, staff)).status,
        200,
      )
      assertEquals(
        h.upstreamCalls('mimir.test').map((c) => c.headers.get('x-scope-orgid')),
        ['adhar|anonymous|acme|globex'],
      )
      assertEquals(
        h.upstreamCalls('loki.test').map((c) => c.headers.get('x-scope-orgid')),
        ['adhar|fake|acme|globex'],
      )
      assertEquals((await h.call('tempo', 'api/search', staff)).status, 200)
      assertEquals(
        h.upstreamCalls('tempo.test').map((c) => c.headers.get('x-scope-orgid')),
        ['adhar|single-tenant|acme|globex'],
      )
    })
  )
})
