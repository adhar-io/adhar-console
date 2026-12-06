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

export function defaultModel(): string {
  return env('AI_MODEL')?.trim() || 'default'
}

export function availableModels(): string[] {
  const fallback = defaultModel()
  const listed = (env('AI_MODELS') ?? '')
    .split(',')
    .map((m) => m.trim())
    .filter((m) => MODEL_NAME.test(m))
  const unique = [...new Set(listed)]
  if (!unique.length) return [fallback]
  return unique.includes(fallback) ? unique : [fallback, ...unique]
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
 */
export function resolveModel(requested: unknown): { model: string; ignored?: string } {
  const fallback = defaultModel()
  if (typeof requested !== 'string' || !requested.trim()) return { model: fallback }
  const asked = requested.trim()
  if (availableModels().includes(asked)) return { model: asked }
  return { model: fallback, ignored: asked.slice(0, 128) }
}
