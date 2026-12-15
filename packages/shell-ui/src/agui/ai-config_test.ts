import { assert, assertEquals } from 'jsr:@std/assert@1'
import { getAiConfig, resetAiConfigCache } from './client.ts'

// DigitalOcean, 2026-12-15: the console's server answered `configured: true`
// while the page said "AI isn't configured on this cluster yet (set
// AI_BASE_URL / AI_MODEL)" — one failed read had been cached for the life of
// the page. Only a configured answer may stick.

type Answer = () => Response | Promise<Response>

async function withFetch(answers: Answer[], fn: (calls: () => number) => Promise<void>) {
  const real = globalThis.fetch
  let n = 0
  globalThis.fetch = (() => {
    const a = answers[Math.min(n, answers.length - 1)]
    n++
    return Promise.resolve(a())
  }) as typeof fetch
  resetAiConfigCache()
  try {
    await fn(() => n)
  } finally {
    globalThis.fetch = real
    resetAiConfigCache()
  }
}

const configured = () => Response.json({ configured: true, model: 'openai/gpt-4o-mini' })

const failures: Array<[string, Answer]> = [
  ['an HTTP error', () => new Response('bad gateway', { status: 502 })],
  ['an SSO page served as HTML', () => new Response('<!doctype html><title>Sign in</title>', { status: 200, headers: { 'content-type': 'text/html' } })],
  ['a network failure', () => Promise.reject(new TypeError('Failed to fetch'))],
  ['JSON that is not the settings', () => Response.json({ error: 'nope' })],
]

for (const [what, answer] of failures) {
  Deno.test(`a failed read (${what}) is not cached: the next read sees the configured server`, async () => {
    await withFetch([answer, configured], async (calls) => {
      const first = await getAiConfig()
      assertEquals(first.configured, false)
      assert(first.reason && /could not read its AI settings/.test(first.reason), `a failed read names itself, not AI_BASE_URL: ${first.reason}`)
      const second = await getAiConfig()
      assertEquals(second.configured, true)
      assertEquals(second.model, 'openai/gpt-4o-mini')
      assertEquals(calls(), 2)
    })
  })
}

Deno.test('a server "not configured" is asked again, and keeps the server reason', async () => {
  const off = () => Response.json({ configured: false, reason: 'No AI model is set (AI_MODEL is empty).' })
  await withFetch([off, configured], async (calls) => {
    const first = await getAiConfig()
    assertEquals(first.reason, 'No AI model is set (AI_MODEL is empty).')
    assertEquals((await getAiConfig()).configured, true)
    assertEquals(calls(), 2)
  })
})

Deno.test('a configured answer is cached', async () => {
  await withFetch([configured, () => new Response('down', { status: 503 })], async (calls) => {
    assertEquals((await getAiConfig()).configured, true)
    assertEquals((await getAiConfig()).configured, true)
    assertEquals(calls(), 1)
  })
})
