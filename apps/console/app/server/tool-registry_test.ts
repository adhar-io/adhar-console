import { assertEquals } from 'jsr:@std/assert@1'
import { proxyToolRequest } from './proxy.ts'
import { getTool, getToolRegistry } from './tool-registry.ts'

/**
 * Design 0029 §8.9 / T2-C5 (the `TestTemporalIsNotAToolProxyEntry`
 * equivalent): Temporal is NOT a tool. The generic tool proxy forwards with
 * whatever credential a tool is configured for, and a Temporal frontend
 * reached that way would answer with a service identity or none — Temporal is
 * read only through `/api/workflows/temporal/*`, as the user, with an
 * exchanged token. Its UI is linked for platform staff, never proxied.
 */

const NAMES = ['temporal', 'temporal-ui', 'temporal-frontend', 'temporal-web']

Deno.test('Temporal is not in the tool registry, whatever the environment says', () => {
  const saved = new Map(['TEMPORAL_URL', 'TEMPORAL_UI_URL', 'TEMPORAL_HTTP_URL'].map((k) => [k, Deno.env.get(k)]))
  try {
    for (const k of saved.keys()) Deno.env.set(k, 'https://temporal-frontend.adhar-system.svc.cluster.local:7243')
    for (const n of NAMES) assertEquals(getTool(n), undefined, n)
    for (const key of Object.keys(getToolRegistry())) assertEquals(/temporal/i.test(key), false, key)
  } finally {
    for (const [k, v] of saved) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v)
  }
})

Deno.test('/api/svc/temporal/* is a 404, not a proxy', async () => {
  for (const n of NAMES) {
    const res = await proxyToolRequest(new Request(`https://c.test/api/svc/${n}/api/v1/namespaces/x.adhar/workflows/w/terminate`, { method: 'POST' }), n, 'api/v1/namespaces/x.adhar/workflows/w/terminate')
    assertEquals(res.status, 404, n)
    await res.body?.cancel()
  }
})
