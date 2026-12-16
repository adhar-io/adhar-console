import { getAiConfig, runAguiAgent } from '@adhar/shell-ui'
import { useEffect, useState } from 'react'
import type { AiContextEntry } from './ai-text.ts'

/**
 * Adhar AI for Define — the console's own agent endpoint (`POST /api/ai/run`,
 * AG-UI over SSE, same-origin cookie auth). The model, key and policy live on
 * the platform; this sends one prompt plus grounding and reads the streamed
 * text back. Callers show "not configured" instead of a button that cannot work.
 */

const uid = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `d-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`)

export async function askAdharAi(opts: { prompt: string; context?: AiContextEntry[]; signal?: AbortSignal; onDelta?(textSoFar: string): void }): Promise<string> {
  let text = ''
  for await (const ev of runAguiAgent({
    threadId: uid(),
    runId: uid(),
    messages: [{ id: uid(), role: 'user', content: opts.prompt }],
    context: opts.context ?? [],
    forwardedProps: { surface: 'define' },
    signal: opts.signal,
  })) {
    const e = ev as { type: string; delta?: string; message?: string }
    if (e.type === 'TEXT_MESSAGE_CONTENT' && e.delta) {
      text += e.delta
      opts.onDelta?.(text)
    } else if (e.type === 'RUN_ERROR') {
      throw new Error(e.message || 'Adhar AI run failed')
    }
  }
  return text
}

/** `null` while loading, then whether Adhar AI is configured on this cluster. */
export function useAiConfigured(): boolean | null {
  const [ok, setOk] = useState<boolean | null>(null)
  useEffect(() => {
    let alive = true
    getAiConfig().then((c) => alive && setOk(c.configured === true)).catch(() => alive && setOk(false))
    return () => {
      alive = false
    }
  }, [])
  return ok
}
