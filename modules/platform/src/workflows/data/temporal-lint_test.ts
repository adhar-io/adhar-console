import { assert, assertEquals, assertMatch, assertRejects } from 'jsr:@std/assert@^1.0.0'
import { lintDurable } from './temporal.ts'

/**
 * Level C for a DurableWorkflow (design 0029 §7.7): the designer posts the draft
 * to the BFF, which authorises and forwards to adhar-interpreter-lint. A cluster
 * without that service is not a refusal; anything else the BFF refuses is.
 */
function answer(status: number, body: unknown) {
  const saved = globalThis.fetch
  const seen: Array<{ method: string; url: string; body: unknown }> = []
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ method: init?.method ?? 'GET', url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined })
    return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }))
  }) as typeof fetch
  return { seen, restore: () => (globalThis.fetch = saved) }
}

const manifest = { apiVersion: 'workflows.adhar.io/v1alpha1', kind: 'DurableWorkflow', spec: { contract: 1 } }

Deno.test('lintDurable posts the namespace and the manifest to the Temporal lint route', async () => {
  const f = answer(200, { valid: false, message: 'spec.entrypoint: entrypoint "nope" is not a template', specHash: '' })
  try {
    const r = await lintDurable({ namespace: 'shop-dev', manifest }, 'prod-eu')
    assertEquals(r, { valid: false, message: 'spec.entrypoint: entrypoint "nope" is not a template' })
    assertEquals(f.seen.length, 1)
    assertEquals(f.seen[0].method, 'POST')
    assertMatch(f.seen[0].url, /^\/api\/workflows\/temporal\/lint\?cluster=prod-eu$/)
    assertEquals(f.seen[0].body, { namespace: 'shop-dev', manifest })
  } finally {
    f.restore()
  }
})

Deno.test('an accepted definition is valid with no message', async () => {
  const f = answer(200, { valid: true, specHash: 'abc', activities: 2, events: 40 })
  try {
    assertEquals(await lintDurable({ namespace: 'shop-dev', manifest }), { valid: true })
  } finally {
    f.restore()
  }
})

Deno.test('a cluster without the lint service is unavailable, not a refusal', async () => {
  const f = answer(503, { error: 'lint_unavailable', detail: 'The interpreter lint service is not deployed on this cluster (TEMPORAL_LINT_URL).' })
  try {
    const r = await lintDurable({ namespace: 'shop-dev', manifest })
    assert(r.valid && r.unavailable === true, `got ${JSON.stringify(r)}`)
  } finally {
    f.restore()
  }
})

Deno.test('any other refusal from the BFF is thrown, so the designer shows it', async () => {
  for (const [status, error] of [[403, 'forbidden'], [503, 'temporal_not_configured'], [500, 'internal']] as const) {
    const f = answer(status, { error, detail: 'no' })
    try {
      await assertRejects(() => lintDurable({ namespace: 'shop-dev', manifest }))
    } finally {
      f.restore()
    }
  }
})

Deno.test('the durable adapter asks for level C and the designer sends DurableWorkflows to lintDurable', async () => {
  const { temporalAdapter } = await import('../model/temporal/adapter.ts')
  assert(temporalAdapter.remote.lint, 'the Temporal adapter must ask for level C now that adhar-interpreter-lint exists')
  const src = await Deno.readTextFile(new URL('../views/designer.tsx', import.meta.url))
  assertMatch(src, /lintKind === DURABLE_KIND\) \{[\s\S]{0,400}lintDurable\(\{ namespace: ns, manifest: toJS\(s\.doc\)/)
})

Deno.test('an answer that does not say valid is not valid', async () => {
  const f = answer(200, { message: 'garbled' })
  try {
    assertEquals((await lintDurable({ namespace: 'shop-dev', manifest })).valid, false)
  } finally {
    f.restore()
  }
})
