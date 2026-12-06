import { assertEquals, assertStringIncludes } from 'jsr:@std/assert@^1.0.0'
import { handleAi } from './handlers.ts'

/*
 * What the browser is told when the platform has not published a model yet
 * (the console started before ESO wrote adhar-ai-llm): configured:false with
 * the reason, and /run refuses with that reason. It used to say configured:true
 * with model `default`, and every chat failed at the provider with a 400.
 */

const KEYS = ['AI_BASE_URL', 'AI_MODEL', 'AI_MODELS', 'AI_SECONDARY_MODEL']

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
  const prev = Object.fromEntries(KEYS.map((k) => [k, Deno.env.get(k)]))
  for (const k of KEYS) Deno.env.delete(k)
  for (const [k, v] of Object.entries(vars)) if (v !== undefined) Deno.env.set(k, v)
  try {
    await fn()
  } finally {
    for (const [k, v] of Object.entries(prev)) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v)
  }
}

Deno.test('/api/ai/config with no model: not configured, with a reason naming adhar-ai-llm PRIMARY_MODEL', async () => {
  await withEnv({ AI_BASE_URL: 'http://gw/v1' }, async () => {
    const body = await (await handleAi(new Request('http://c/api/ai/config'), 'config')).json()
    assertEquals(body.configured, false)
    assertEquals(body.model, undefined)
    assertEquals(body.models, [])
    assertStringIncludes(body.reason, 'PRIMARY_MODEL')
  })
})

Deno.test('/api/ai/run with no model: 503 ai_not_configured before anything else', async () => {
  await withEnv({ AI_BASE_URL: 'http://gw/v1' }, async () => {
    const res = await handleAi(new Request('http://c/api/ai/run', { method: 'POST', body: '{}' }), 'run')
    assertEquals(res.status, 503)
    const body = await res.json()
    assertEquals(body.error, 'ai_not_configured')
    assertStringIncludes(body.hint, 'adhar-ai-llm')
  })
})

Deno.test('/api/ai/config when configured: the model, the secondary, and no reason', async () => {
  await withEnv({ AI_BASE_URL: 'http://gw/v1', AI_MODEL: 'local/default', AI_SECONDARY_MODEL: 'openai/gpt-4o-mini' }, async () => {
    const body = await (await handleAi(new Request('http://c/api/ai/config'), 'config')).json()
    assertEquals([body.configured, body.model, body.secondaryModel, body.reason], [true, 'local/default', 'openai/gpt-4o-mini', undefined])
  })
})
