import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { availableModels, resolveModel } from './models.ts'

function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
  const prev: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = Deno.env.get(k)
    if (v === undefined) Deno.env.delete(k)
    else Deno.env.set(k, v)
  }
  try {
    fn()
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) Deno.env.delete(k)
      else Deno.env.set(k, v)
    }
  }
}

Deno.test('with no AI_MODELS the only choice is AI_MODEL', () => {
  withEnv({ AI_MODELS: undefined, AI_MODEL: 'claude-sonnet-4-5' }, () => {
    assertEquals(availableModels(), ['claude-sonnet-4-5'])
  })
})

Deno.test('AI_MODELS is the allowlist, and the default is always in it', () => {
  withEnv({ AI_MODELS: 'claude-haiku-4-5, local/default,,claude-haiku-4-5', AI_MODEL: 'claude-sonnet-4-5' }, () => {
    assertEquals(availableModels(), ['claude-sonnet-4-5', 'claude-haiku-4-5', 'local/default'])
  })
})

Deno.test('malformed entries never become routable model names', () => {
  withEnv({ AI_MODELS: 'ok-model,has space,"quoted",../x', AI_MODEL: 'ok-model' }, () => {
    assertEquals(availableModels(), ['ok-model'])
  })
})

Deno.test('an allowed model is used; anything else runs on the default and says so', () => {
  withEnv({ AI_MODELS: 'a,b', AI_MODEL: 'a' }, () => {
    assertEquals(resolveModel('b'), { model: 'b' })
    assertEquals(resolveModel(undefined), { model: 'a' })
    assertEquals(resolveModel(''), { model: 'a' })
    assertEquals(resolveModel(42), { model: 'a' })
    assertEquals(resolveModel('gpt-expensive'), { model: 'a', ignored: 'gpt-expensive' })
  })
})
