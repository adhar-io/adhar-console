import { env } from '@adhar/utils'
import { defaultModel } from './models.ts'

/**
 * LLM provider — OpenAI-compatible chat completions. Self-hosted / air-gapped
 * friendly: point `AI_BASE_URL` at any OpenAI-compatible endpoint (vLLM, Ollama
 * `/v1`, LiteLLM, LocalAI, …). No external Anthropic calls.
 *
 *   AI_BASE_URL         e.g. http://litellm.adhar-system.svc.cluster.local/v1
 *   AI_API_KEY          bearer token for that endpoint (optional for some)
 *   AI_MODEL            model id. REQUIRED (or AI_MODELS): there is no
 *                       built-in default, see models.ts `defaultModel`.
 *   AI_SECONDARY_MODEL  model a failed completion falls over to (optional)
 */
export interface AiConfig {
  baseUrl: string
  apiKey?: string
  model: string
}

/**
 * Why the console's AI is off, in words an operator can act on — or `null`
 * when it is configured. Shared by `/api/ai/config` and the 503 from `/run`.
 */
export function aiNotConfiguredReason(): string | null {
  if (!env('AI_BASE_URL')?.trim()) return 'AI_BASE_URL is not set: the console has no AI endpoint.'
  if (defaultModel() === null) {
    return 'No AI model has been published yet (AI_MODEL is empty). On a new install the platform publishes it a few minutes ' +
      'after it comes up (Secret adhar-system/adhar-ai-llm, key PRIMARY_MODEL), and the console connects on ' +
      "its own when it does, without a restart. If this stays, AI has no key: run `adhar ai key set` or turn on the platform's own models."
  }
  return null
}

export function getAiConfig(bearer?: string): AiConfig | null {
  const baseUrl = env('AI_BASE_URL')?.replace(/\/$/, '')
  if (!baseUrl) return null
  const model = defaultModel()
  if (model === null) return null
  // The SIGNED-IN USER's access token takes precedence over a static AI_API_KEY.
  //
  // On an Adhar platform AI_BASE_URL points at agentgateway, whose
  // jwtAuthentication is Strict: a request with no bearer is refused outright and
  // the browser shows
  //     AI provider error 401: authentication failure: no bearer token found
  // A static key cannot satisfy it either — the gateway validates a Keycloak JWT
  // and authorizes on its `groups` claim. Forwarding the caller's token is also
  // what ADR-0025 specifies: the bearer is preserved so the request is metered and
  // authorized as the person who made it, not as the console.
  //
  // AI_API_KEY remains the fallback for a plain OpenAI-compatible endpoint (vLLM,
  // Ollama, LiteLLM) that wants a shared key and has no notion of users.
  return { baseUrl, apiKey: bearer ?? env('AI_API_KEY'), model }
}

export function isAiConfigured(): boolean {
  return getAiConfig() !== null
}

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool'
export interface ToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}
export interface ChatMessage {
  role: ChatRole
  content: string | null
  tool_calls?: ToolCall[]
  tool_call_id?: string
  name?: string
}
export interface ToolDef {
  type: 'function'
  function: { name: string; description: string; parameters: Record<string, unknown> }
}

export interface StreamUsage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
}

export interface StreamDelta {
  content?: string
  toolCalls?: ToolCall[]
  finishReason?: string
  /** Token counts, on the final delta, when the endpoint reported them. */
  usage?: StreamUsage
  /** The model the endpoint says answered (a router may resolve an alias). */
  model?: string
}

/**
 * Streaming chat completion. Yields deltas as they arrive (content tokens and,
 * at the end of a tool round, the accumulated tool_calls + finish_reason).
 */
export async function* streamChat(
  cfg: AiConfig,
  messages: ChatMessage[],
  opts: {
    tools?: ToolDef[]
    temperature?: number
    signal?: AbortSignal
    /**
     * Ask for a trailing usage chunk (`stream_options.include_usage`). Opt-in,
     * set only while tracing: it is OpenAI-standard, but an older
     * OpenAI-compatible server may reject the unknown field, and nothing else
     * needs the counts.
     */
    includeUsage?: boolean
  } = {},
): AsyncGenerator<StreamDelta> {
  const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
    },
    signal: opts.signal,
    body: JSON.stringify({
      model: cfg.model,
      messages,
      stream: true,
      temperature: opts.temperature ?? 0.2,
      ...(opts.tools?.length ? { tools: opts.tools, tool_choice: 'auto' } : {}),
      ...(opts.includeUsage ? { stream_options: { include_usage: true } } : {}),
    }),
  })
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '')
    throw new AiProviderError(res.status, text)
  }

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buf = ''
  // Accumulate streamed tool_calls by index (OpenAI streams them piecemeal).
  const toolAcc: Record<number, { id: string; name: string; args: string }> = {}
  let finishReason: string | undefined
  let usage: StreamUsage | undefined
  let model: string | undefined

  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buf += value
    let nl: number
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (payload === '[DONE]') continue
      let json: {
        model?: string
        usage?: StreamUsage | null
        choices?: Array<{
          delta?: { content?: string; tool_calls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }> }
          finish_reason?: string
        }>
      }
      try {
        json = JSON.parse(payload)
      } catch {
        continue
      }
      // Before the choice check: the usage chunk arrives with `choices: []`.
      if (json.usage && typeof json.usage === 'object') usage = json.usage
      if (typeof json.model === 'string' && json.model) model = json.model
      const choice = json.choices?.[0]
      if (!choice) continue
      if (choice.delta?.content) yield { content: choice.delta.content }
      for (const tc of choice.delta?.tool_calls ?? []) {
        const slot = (toolAcc[tc.index] ??= { id: '', name: '', args: '' })
        if (tc.id) slot.id = tc.id
        if (tc.function?.name) slot.name = tc.function.name
        if (tc.function?.arguments) slot.args += tc.function.arguments
      }
      if (choice.finish_reason) finishReason = choice.finish_reason
    }
  }

  const toolCalls = Object.values(toolAcc)
    .filter((t) => t.name)
    .map((t) => ({ id: t.id || cryptoId(), type: 'function' as const, function: { name: t.name, arguments: t.args || '{}' } }))
  yield { toolCalls: toolCalls.length ? toolCalls : undefined, finishReason, usage, model }
}

/** A non-2xx answer from the completion endpoint. The message format is unchanged. */
export class AiProviderError extends Error {
  constructor(readonly status: number, body: string) {
    super(`AI provider error ${status}: ${body.slice(0, 300)}`)
    this.name = 'AiProviderError'
  }
}

/**
 * Whether a completion that failed this way should be retried on the secondary
 * model. Yes for the model not being there: a transport failure, a timeout, or
 * a 5xx (agentgateway answers 503 when a self-hosted model has no ready pod).
 * No for a decision about the caller or the request — 400, 401, 403, 404, 429
 * — which a second model would only repeat, or bill for. No when the CALLER
 * aborted (the panel was closed).
 */
export function shouldFailOver(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false
  if (err instanceof AiProviderError) return err.status >= 500 || err.status === 408
  if (err instanceof TypeError) return true // fetch: connection refused / reset / DNS
  if (err instanceof DOMException) return err.name === 'TimeoutError' || err.name === 'AbortError'
  return false
}

export interface FailoverNote {
  from: string
  to: string
  /** The primary's failure, one line, for the user and the trace. */
  reason: string
}

/**
 * `streamChat` on `cfg.model`, and once on `secondary` when the primary fails
 * BEFORE it streamed anything (see `shouldFailOver`). A failure after the first
 * content or tool-call delta is never retried: the user has already seen part
 * of an answer, and a second model would start a different one. The final
 * delta names the model that answered (`model`), falling back to the one asked
 * when the endpoint did not say.
 */
export async function* streamChatWithFailover(
  cfg: AiConfig,
  messages: ChatMessage[],
  opts: Parameters<typeof streamChat>[2] & { secondary?: string | null; onFailover?(note: FailoverNote): void } = {},
  stream: typeof streamChat = streamChat,
): AsyncGenerator<StreamDelta> {
  const { secondary, onFailover, ...chatOpts } = opts
  // streamChat yields content deltas, then ONE closing delta without content
  // (tool calls, finish reason, usage, model): that one is stamped.
  const stamp = (d: StreamDelta, model: string): StreamDelta => d.content ? d : { ...d, model: d.model ?? model }
  let streamed = false
  try {
    for await (const delta of stream(cfg, messages, chatOpts)) {
      if (delta.content || delta.toolCalls?.length) streamed = true
      yield stamp(delta, cfg.model)
    }
    return
  } catch (err) {
    if (streamed || !secondary || secondary === cfg.model || !shouldFailOver(err, chatOpts.signal)) throw err
    const reason = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 200)
    onFailover?.({ from: cfg.model, to: secondary, reason })
  }
  for await (const delta of stream({ ...cfg, model: secondary }, messages, chatOpts)) yield stamp(delta, secondary)
}

function cryptoId(): string {
  const a = new Uint8Array(8)
  crypto.getRandomValues(a)
  return 'call_' + [...a].map((b) => b.toString(16).padStart(2, '0')).join('')
}
