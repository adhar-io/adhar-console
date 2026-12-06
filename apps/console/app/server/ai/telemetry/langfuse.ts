import { env } from '@adhar/utils'
import { redactText } from '../../support/redact.ts'
import {
  type Attrs,
  newSpanId,
  newTraceId,
  nowMs,
  OtlpExporter,
  SPAN_KIND_CLIENT,
  SPAN_KIND_INTERNAL,
  type SpanEvent,
  type SpanRecord,
  STATUS_ERROR,
  STATUS_OK,
} from './otlp.ts'

/**
 * Adhar AI run tracing — one trace per run, exported as OTLP to Langfuse.
 *
 * Configuration is env-only, and with none of it set every entry point
 * returns a shared no-op trace: no ids are minted, no strings serialized, no
 * timers armed.
 *
 *   LANGFUSE_HOST | LANGFUSE_BASE_URL   Langfuse origin the console can reach
 *                                       (in-cluster Service URL is fine);
 *                                       spans go to <host>/api/public/otel/v1/traces
 *   LANGFUSE_PUBLIC_KEY                 pk-lf-…   (Basic auth user)
 *   LANGFUSE_SECRET_KEY                 sk-lf-…   (Basic auth password)
 *   LANGFUSE_ENVIRONMENT                optional; Langfuse "environment" (lower-case, ≤40)
 *   LANGFUSE_SAMPLE_RATE                optional; 0..1, default 1
 *   LANGFUSE_PUBLIC_URL                 optional; browser-facing origin for deep links
 *   LANGFUSE_PROJECT_ID                 optional; without it no deep link is offered
 *
 * Without Langfuse keys, a generic OTLP collector is used when
 * OTEL_EXPORTER_OTLP_TRACES_ENDPOINT is set (the full …/v1/traces URL, per the
 * OTel spec), with headers from OTEL_EXPORTER_OTLP_TRACES_HEADERS or
 * OTEL_EXPORTER_OTLP_HEADERS (`k=v,k2=v2`). The same attributes are sent, so a
 * collector can still fan them out to Langfuse.
 *
 * Attribute names follow Langfuse's OTel mapping
 * (https://langfuse.com/integrations/native/opentelemetry) plus the OTel GenAI
 * semantic conventions, so other backends read the same spans sensibly.
 */

export interface TelemetryConfig {
  endpoint: string
  headers: Record<string, string>
  environment?: string
  sampleRate: number
  /** Browser-facing Langfuse origin + project, for the deep link. */
  linkBase?: string
  projectId?: string
}

type Getter = (key: string) => string | undefined

function cleanUrl(raw: string | undefined): string | undefined {
  const v = raw?.trim().replace(/\/+$/, '')
  if (!v) return undefined
  try {
    const u = new URL(v)
    return u.protocol === 'http:' || u.protocol === 'https:' ? v : undefined
  } catch {
    return undefined
  }
}

/** `k=v,k2=v2` (values URL-encoded), the OTEL_EXPORTER_OTLP_HEADERS format. */
export function parseOtelHeaders(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of (raw ?? '').split(',')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const k = part.slice(0, eq).trim()
    let v = part.slice(eq + 1).trim()
    try {
      v = decodeURIComponent(v)
    } catch { /* keep raw */ }
    if (k) out[k] = v
  }
  return out
}

export function telemetryConfigFromEnv(get: Getter = env): TelemetryConfig | null {
  const rate = Number(get('LANGFUSE_SAMPLE_RATE') ?? '1')
  const sampleRate = Number.isFinite(rate) ? Math.min(1, Math.max(0, rate)) : 1
  if (sampleRate === 0) return null
  const environment = get('LANGFUSE_ENVIRONMENT')?.trim() || undefined
  const projectId = get('LANGFUSE_PROJECT_ID')?.trim() || undefined

  const host = cleanUrl(get('LANGFUSE_HOST') ?? get('LANGFUSE_BASE_URL'))
  const pk = get('LANGFUSE_PUBLIC_KEY')?.trim()
  const sk = get('LANGFUSE_SECRET_KEY')?.trim()
  if (host && pk && sk) {
    return {
      endpoint: `${host}/api/public/otel/v1/traces`,
      headers: {
        authorization: `Basic ${btoa(`${pk}:${sk}`)}`,
        // Without it Langfuse 4 may hold OTel-ingested data back for up to ten
        // minutes before it shows; the operator opening the trace link from a
        // run that just finished would find nothing.
        'x-langfuse-ingestion-version': '4',
      },
      environment,
      sampleRate,
      linkBase: cleanUrl(get('LANGFUSE_PUBLIC_URL')) ?? host,
      projectId,
    }
  }

  const otel = cleanUrl(get('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT'))
  if (otel) {
    return {
      endpoint: otel,
      headers: parseOtelHeaders(get('OTEL_EXPORTER_OTLP_TRACES_HEADERS') ?? get('OTEL_EXPORTER_OTLP_HEADERS')),
      environment,
      sampleRate,
      linkBase: cleanUrl(get('LANGFUSE_PUBLIC_URL')),
      projectId,
    }
  }
  return null
}

/* ───────────── process-wide exporter ───────────── */

let active: { cfg: TelemetryConfig; exporter: OtlpExporter } | null | undefined

function telemetry(): { cfg: TelemetryConfig; exporter: OtlpExporter } | null {
  if (active !== undefined) return active
  try {
    const cfg = telemetryConfigFromEnv()
    active = cfg
      ? {
        cfg,
        exporter: new OtlpExporter({
          endpoint: cfg.endpoint,
          headers: cfg.headers,
          resource: {
            'service.name': 'adhar-console',
            ...(cfg.environment ? { 'deployment.environment.name': cfg.environment } : {}),
          },
        }),
      }
      : null
  } catch {
    active = null
  }
  return active
}

/**
 * Replace the process-wide exporter (tests only). `undefined` re-reads env on
 * next use; `null` disables.
 */
export function setTelemetryForTests(next: { cfg: TelemetryConfig; exporter: OtlpExporter } | null | undefined): void {
  active = next
}

/** Drain queued spans (tests, graceful shutdown). Never rejects. */
export async function flushTelemetry(): Promise<void> {
  await active?.exporter.flush().catch(() => {})
}

/* ───────────── bounding + redaction ───────────── */

/** Per-field ceiling for inputs/outputs. Langfuse stores these; a tool dump of a whole namespace is not worth keeping in full. */
export const MAX_FIELD_CHARS = 8000
/** Ceiling for one generation's input (the message list, serialized). */
const MAX_PROMPT_CHARS = 32_000
const MAX_MESSAGE_CHARS = 2000
const MAX_MESSAGES = 24

/**
 * Redact then bound. Pre-cut generously first so the regexes never walk a
 * megabyte, then redact BEFORE the final cut: cutting first could leave half
 * a token the patterns no longer recognise.
 */
export function scrub(value: unknown, max = MAX_FIELD_CHARS): string {
  let s: string
  try {
    s = typeof value === 'string' ? value : JSON.stringify(value) ?? ''
  } catch {
    s = String(value)
  }
  s = redactText(s.length > max * 4 ? s.slice(0, max * 4) : s)
  return s.length > max ? `${s.slice(0, max)}… [truncated ${s.length - max} chars]` : s
}

interface PromptMessage {
  role: string
  content: string | null
  tool_calls?: Array<{ function: { name: string; arguments: string } }>
  name?: string
}

/**
 * The prompt a generation saw, bounded: the first system message (the agent's
 * instructions) and the most recent turns, each cut, oldest dropped first
 * until the whole fits. The full prompt is re-sent every step, so without
 * this a long run stores the same tool dumps eight times over.
 */
export function boundedMessages(messages: PromptMessage[]): string {
  const cut = (m: PromptMessage) => ({
    role: m.role,
    ...(m.name ? { name: m.name } : {}),
    content: m.content == null ? null : scrub(m.content, MAX_MESSAGE_CHARS),
    ...(m.tool_calls?.length
      ? { tool_calls: m.tool_calls.map((t) => ({ name: t.function.name, arguments: scrub(t.function.arguments, MAX_MESSAGE_CHARS) })) }
      : {}),
  })
  const head = messages[0]?.role === 'system' ? [cut(messages[0])] : []
  let tail = messages.slice(head.length).slice(-MAX_MESSAGES).map(cut)
  let out = JSON.stringify([...head, ...tail])
  while (out.length > MAX_PROMPT_CHARS && tail.length > 1) {
    tail = tail.slice(1)
    out = JSON.stringify([...head, ...tail])
  }
  const dropped = messages.length - head.length - tail.length
  return dropped > 0 ? JSON.stringify([...head, { role: 'note', content: `${dropped} earlier message(s) omitted` }, ...tail]) : out
}

/**
 * A tool result of the form `{"error": "…"}` — how every console tool reports
 * failure — as a span error, so failed tool calls show red in Langfuse.
 */
export function toolResultError(content: string): string | undefined {
  if (!content.startsWith('{"error"')) return undefined
  try {
    const e = (JSON.parse(content) as { error?: unknown }).error
    return typeof e === 'string' && e ? e : undefined
  } catch {
    return undefined
  }
}

/* ───────────── run trace API ───────────── */

export interface Usage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
}

export interface Observation {
  end(o?: { output?: unknown; error?: string; attributes?: Attrs }): void
}

export interface GenerationObservation {
  /** First streamed token, for time-to-first-token. */
  firstToken(): void
  end(o: {
    output?: string
    toolCalls?: Array<{ id: string; function: { name: string; arguments: string } }>
    usage?: Usage
    finishReason?: string
    responseModel?: string
    error?: string
  }): void
}

export interface RunTrace {
  /** Undefined when tracing is off or this run was sampled out. */
  readonly traceId?: string
  /** Deep link into Langfuse; only when the project id is configured. */
  readonly url?: string
  generation(name: string, i: { model: string; messages: PromptMessage[]; temperature?: number; tools?: string[] }): GenerationObservation
  tool(name: string, i: { toolCallId: string; args: string; location: 'server' | 'browser' | 'agentic' }): Observation
  agent(name: string, i: { input: string; attributes?: Attrs }): Observation
  /** A zero-duration `event` observation: a pause, a proposal, a handoff. */
  event(name: string, i?: { input?: unknown; output?: unknown; level?: 'DEFAULT' | 'WARNING' | 'ERROR'; attributes?: Attrs }): void
  /** Close the trace (and any child left open by a throw). Idempotent. */
  end(o?: { output?: string; error?: string; aborted?: boolean; result?: Record<string, unknown> }): void
}

const NOOP_OBS: Observation & GenerationObservation = { end() {}, firstToken() {} }
export const NOOP_TRACE: RunTrace = {
  generation: () => NOOP_OBS,
  tool: () => NOOP_OBS,
  agent: () => NOOP_OBS,
  event() {},
  end() {},
}

export interface StartRunTrace {
  threadId: string
  runId: string
  agentId: string
  agentName: string
  user?: string
  /** The question being asked (last user message). */
  input?: string
  /** True when this run resumes after the browser ran a frontend tool. */
  resumedFrom?: { toolName?: string; content?: string }
}

/** Start a run trace. Never throws; returns NOOP_TRACE when off or sampled out. */
export function startRunTrace(init: StartRunTrace): RunTrace {
  const t = telemetry()
  if (!t) return NOOP_TRACE
  try {
    if (t.cfg.sampleRate < 1 && Math.random() >= t.cfg.sampleRate) return NOOP_TRACE
    return new LiveRunTrace(t.cfg, t.exporter, init)
  } catch {
    return NOOP_TRACE
  }
}

class LiveSpan {
  readonly record: SpanRecord
  ended = false
  constructor(traceId: string, parent: string | undefined, name: string, kind: number, attributes: Attrs) {
    this.record = { traceId, spanId: newSpanId(), parentSpanId: parent, name, kind, startMs: nowMs(), endMs: 0, attributes }
  }
}

class LiveRunTrace implements RunTrace {
  readonly traceId: string
  readonly url?: string
  private readonly root: LiveSpan
  private readonly open = new Set<LiveSpan>()
  private readonly sessionAttrs: Attrs

  constructor(private readonly cfg: TelemetryConfig, private readonly exporter: OtlpExporter, init: StartRunTrace) {
    this.traceId = newTraceId()
    if (cfg.linkBase && cfg.projectId) {
      this.url = `${cfg.linkBase}/project/${encodeURIComponent(cfg.projectId)}/traces/${this.traceId}`
    }
    // Repeated on every span: Langfuse reads session/user from any span of the
    // trace, but an exporter batch can land the children before the root.
    this.sessionAttrs = {
      'langfuse.session.id': init.threadId,
      'gen_ai.conversation.id': init.threadId,
      'langfuse.user.id': init.user,
      'langfuse.environment': cfg.environment,
    }
    this.root = new LiveSpan(this.traceId, undefined, `adhar-ai.run ${init.agentId}`, SPAN_KIND_INTERNAL, {
      ...this.sessionAttrs,
      'langfuse.trace.name': `Adhar AI · ${init.agentName}`,
      'langfuse.trace.tags': ['adhar-console', `agent:${init.agentId}`],
      'langfuse.trace.metadata.run_id': init.runId,
      'langfuse.trace.metadata.agent': init.agentId,
      'langfuse.observation.type': 'agent',
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.agent.name': init.agentId,
      'langfuse.observation.input': init.input === undefined ? undefined : scrub(init.input),
    })
    if (init.resumedFrom) {
      this.event('browser-tool.result', {
        input: { tool: init.resumedFrom.toolName },
        output: init.resumedFrom.content,
      })
    }
  }

  private child(name: string, kind: number, attributes: Attrs): LiveSpan {
    const s = new LiveSpan(this.traceId, this.root.record.spanId, name, kind, { ...this.sessionAttrs, ...attributes })
    this.open.add(s)
    return s
  }

  private finish(s: LiveSpan, attributes: Attrs, error?: string, events?: SpanEvent[]): void {
    if (s.ended) return
    s.ended = true
    this.open.delete(s)
    const r = s.record
    r.endMs = nowMs()
    Object.assign(r.attributes, attributes)
    if (events?.length) r.events = events
    r.status = error ? { code: STATUS_ERROR, message: scrub(error, 500) } : { code: STATUS_OK }
    if (error) {
      r.attributes['langfuse.observation.level'] = 'ERROR'
      r.attributes['langfuse.observation.status_message'] = scrub(error, 500)
    }
    this.exporter.enqueue(r)
  }

  generation(name: string, i: { model: string; messages: PromptMessage[]; temperature?: number; tools?: string[] }): GenerationObservation {
    try {
      const s = this.child(name, SPAN_KIND_CLIENT, {
        'langfuse.observation.type': 'generation',
        'gen_ai.operation.name': 'chat',
        'gen_ai.request.model': i.model,
        'langfuse.observation.model.name': i.model,
        'langfuse.observation.model.parameters': JSON.stringify({
          ...(i.temperature !== undefined ? { temperature: i.temperature } : {}),
          ...(i.tools?.length ? { tools: i.tools.length } : {}),
        }),
        'langfuse.observation.input': boundedMessages(i.messages),
        'langfuse.observation.metadata.tools': i.tools?.length ? i.tools.join(',').slice(0, 2000) : undefined,
      })
      let first: number | undefined
      return {
        firstToken: () => {
          first ??= nowMs()
        },
        end: (o) => {
          try {
            const usage = o.usage
            const output = o.toolCalls?.length
              ? { content: o.output || null, tool_calls: o.toolCalls.map((t) => ({ id: t.id, name: t.function.name, arguments: scrub(t.function.arguments, MAX_MESSAGE_CHARS) })) }
              : o.output ?? ''
            this.finish(s, {
              'langfuse.observation.output': scrub(output),
              'gen_ai.response.model': o.responseModel,
              'gen_ai.response.finish_reasons': o.finishReason ? [o.finishReason] : undefined,
              'langfuse.observation.completion_start_time': first ? new Date(first).toISOString() : undefined,
              ...(usage
                ? {
                  'gen_ai.usage.input_tokens': usage.prompt_tokens,
                  'gen_ai.usage.output_tokens': usage.completion_tokens,
                  // Explicit details win over gen_ai.usage.* in Langfuse, so
                  // the two never double-count.
                  'langfuse.observation.usage_details': JSON.stringify({
                    ...(usage.prompt_tokens !== undefined ? { input: usage.prompt_tokens } : {}),
                    ...(usage.completion_tokens !== undefined ? { output: usage.completion_tokens } : {}),
                    ...(usage.total_tokens !== undefined ? { total: usage.total_tokens } : {}),
                  }),
                }
                : {}),
            }, o.error)
          } catch { /* tracing never fails a run */ }
        },
      }
    } catch {
      return NOOP_OBS
    }
  }

  tool(name: string, i: { toolCallId: string; args: string; location: 'server' | 'browser' | 'agentic' }): Observation {
    try {
      const s = this.child(`tool ${name}`, SPAN_KIND_INTERNAL, {
        'langfuse.observation.type': 'tool',
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': name,
        'gen_ai.tool.call.id': i.toolCallId,
        'langfuse.observation.metadata.location': i.location,
        'langfuse.observation.input': scrub(i.args),
      })
      return this.observation(s)
    } catch {
      return NOOP_OBS
    }
  }

  agent(name: string, i: { input: string; attributes?: Attrs }): Observation {
    try {
      const s = this.child(`agent ${name}`, SPAN_KIND_CLIENT, {
        'langfuse.observation.type': 'agent',
        'gen_ai.operation.name': 'invoke_agent',
        'gen_ai.agent.name': name,
        'langfuse.observation.input': scrub(i.input),
        ...i.attributes,
      })
      return this.observation(s)
    } catch {
      return NOOP_OBS
    }
  }

  private observation(s: LiveSpan): Observation {
    return {
      end: (o) => {
        try {
          this.finish(s, {
            ...(o?.output !== undefined ? { 'langfuse.observation.output': scrub(o.output) } : {}),
            ...o?.attributes,
          }, o?.error)
        } catch { /* tracing never fails a run */ }
      },
    }
  }

  event(name: string, i: { input?: unknown; output?: unknown; level?: 'DEFAULT' | 'WARNING' | 'ERROR'; attributes?: Attrs } = {}): void {
    try {
      const s = this.child(name, SPAN_KIND_INTERNAL, {
        'langfuse.observation.type': 'event',
        'langfuse.observation.input': i.input === undefined ? undefined : scrub(i.input),
        'langfuse.observation.output': i.output === undefined ? undefined : scrub(i.output),
        'langfuse.observation.level': i.level && i.level !== 'DEFAULT' ? i.level : undefined,
        ...i.attributes,
      })
      this.finish(s, {})
      // Also on the root as a span event, for OTLP backends without Langfuse's
      // observation types.
      ;(this.root.record.events ??= []).push({ name, timeMs: s.record.endMs })
    } catch { /* tracing never fails a run */ }
  }

  end(o: { output?: string; error?: string; aborted?: boolean; result?: Record<string, unknown> } = {}): void {
    try {
      if (this.root.ended) return
      // Children a throw left open: close them as interrupted, or they would
      // never be exported and the trace would show a step that never ran.
      for (const s of [...this.open]) this.finish(s, {}, o.error ?? (o.aborted ? undefined : 'run ended before this step finished'))
      const attrs: Attrs = {
        'langfuse.observation.output': o.output !== undefined ? scrub(o.output) : undefined,
      }
      for (const [k, v] of Object.entries(o.result ?? {})) {
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') attrs[`langfuse.trace.metadata.${k}`] = v
      }
      if (o.aborted) {
        attrs['langfuse.observation.level'] = 'WARNING'
        attrs['langfuse.observation.status_message'] = 'aborted by the client'
      }
      this.finish(this.root, attrs, o.error)
    } catch { /* tracing never fails a run */ }
  }
}
