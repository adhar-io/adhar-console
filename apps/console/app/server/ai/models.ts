import { env } from '@adhar/utils'

/**
 * Which models a person may pick for a conversation.
 *
 * The platform decides, not the browser: `AI_MODELS` is a comma-separated
 * allowlist (`claude-sonnet-4-5,claude-haiku-4-5,local/default`), and an
 * unset list means "the one model there is" — `AI_MODEL`, exactly as before
 * this existed. The first entry of the list is NOT assumed to be the default;
 * `AI_MODEL` is, so a list can be reordered for display without changing what
 * an unpinned conversation runs on. When `AI_MODEL` is not in the list it is
 * added in front, because a default nobody may select is a contradiction.
 *
 * Model names are agentgateway's routing keys (it routes on the `model` field
 * of the body), so an arbitrary string from a request would be an arbitrary
 * route. Everything a browser sends is checked against this list.
 */

const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/

/** Whether `name` may be sent to agentgateway as a model (a routing key). */
export function isModelName(name: unknown): name is string {
  return typeof name === 'string' && MODEL_NAME.test(name)
}

function listedModels(): string[] {
  const listed = (env('AI_MODELS') ?? '')
    .split(',')
    .map((m) => m.trim())
    .filter((m) => MODEL_NAME.test(m))
  return [...new Set(listed)]
}

/**
 * The model an unpinned conversation runs on: `AI_MODEL`, else the first entry
 * of `AI_MODELS`, else NONE.
 *
 * Never an invented name. This used to fall back to the literal `default`,
 * and on a platform that string is a routing key like any other: agentgateway
 * routed it to the external provider, which answered
 *     AI provider error 400: default is not a valid model ID
 * (GCP, 2026-12-06 — the console had started before ESO published
 * `adhar-ai-llm`, so its `AI_MODEL` was empty). `null` makes the console say
 * AI is not configured instead (provider.ts `aiNotConfiguredReason`).
 */
export function defaultModel(): string | null {
  const pinned = env('AI_MODEL')?.trim()
  if (pinned) return MODEL_NAME.test(pinned) ? pinned : null
  return listedModels()[0] ?? null
}

export function availableModels(): string[] {
  const fallback = defaultModel()
  const unique = listedModels()
  if (fallback === null) return unique
  if (!unique.length) return [fallback]
  return unique.includes(fallback) ? unique : [fallback, ...unique]
}

/**
 * The model a completion falls over to when `primary` does not answer:
 * `AI_SECONDARY_MODEL` (the platform's secondary, adhar-ai-llm SECONDARY_MODEL),
 * when it is set, a valid model name and not the primary itself.
 */
export function secondaryModel(primary: string | null | undefined): string | null {
  const s = env('AI_SECONDARY_MODEL')?.trim()
  if (!s || !MODEL_NAME.test(s) || s === primary) return null
  return s
}

/**
 * The model a run should use, given what the browser asked for.
 *
 * Unknown or malformed → the default, never a 400. The choice is remembered in
 * the browser, so a model the platform later withdraws would otherwise fail
 * every run from that browser until somebody cleared local storage; quietly
 * running on the default is the recoverable behaviour, and the picker
 * re-reads the list and corrects itself on the next load. `requested` is
 * reported back as `ignored` so a caller can tell the difference.
 *
 * `null` when there is no default to fall back to and the request did not name
 * an allowed model: AI is not configured, and nothing is sent.
 */
export function resolveModel(requested: unknown): { model: string; ignored?: string } | null {
  const fallback = defaultModel()
  const asked = typeof requested === 'string' ? requested.trim() : ''
  if (asked && availableModels().includes(asked)) return { model: asked }
  if (fallback === null) return null
  if (!asked) return { model: fallback }
  return { model: fallback, ignored: asked.slice(0, 128) }
}
