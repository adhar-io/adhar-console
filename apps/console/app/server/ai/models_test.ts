import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { availableModels, defaultModel, resolveModel, secondaryModel } from './models.ts'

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

// The console used to fall back to the literal model `default` when AI_MODEL
// was empty, and agentgateway routed that name to the external provider:
//   AI provider error 400: default is not a valid model ID   (GCP, 2026-12-06)
Deno.test('no AI_MODEL and no AI_MODELS: there is no default model, never a made-up one', () => {
  withEnv({ AI_MODELS: undefined, AI_MODEL: undefined }, () => {
    assertEquals(defaultModel(), null)
    assertEquals(availableModels(), [])
    assertEquals(resolveModel(undefined), null)
    assertEquals(resolveModel('default'), null)
  })
  withEnv({ AI_MODELS: undefined, AI_MODEL: '   ' }, () => assertEquals(defaultModel(), null))
})

Deno.test('with AI_MODEL unset the first AI_MODELS entry is the platform default', () => {
  withEnv({ AI_MODELS: 'local/default, openai/gpt-4o-mini', AI_MODEL: undefined }, () => {
    assertEquals(defaultModel(), 'local/default')
    assertEquals(resolveModel(undefined), { model: 'local/default' })
    assertEquals(resolveModel('openai/gpt-4o-mini'), { model: 'openai/gpt-4o-mini' })
  })
})

Deno.test('a malformed AI_MODEL is not sent as a model', () => {
  withEnv({ AI_MODELS: undefined, AI_MODEL: '../x y' }, () => assertEquals(defaultModel(), null))
})

Deno.test('the secondary model is AI_SECONDARY_MODEL, only when valid and not the primary', () => {
  withEnv({ AI_SECONDARY_MODEL: undefined }, () => assertEquals(secondaryModel('local/default'), null))
  withEnv({ AI_SECONDARY_MODEL: 'local/default' }, () => assertEquals(secondaryModel('local/default'), null))
  withEnv({ AI_SECONDARY_MODEL: 'has space' }, () => assertEquals(secondaryModel('local/default'), null))
  withEnv({ AI_SECONDARY_MODEL: ' openai/gpt-4o-mini ' }, () => assertEquals(secondaryModel('local/default'), 'openai/gpt-4o-mini'))
})
