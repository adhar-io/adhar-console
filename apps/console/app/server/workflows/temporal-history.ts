import type { K8sIdentity } from '../k8s/gateway.ts'
import { TemporalError } from './temporal.ts'

/**
 * Live run history, shared (design 0029 §8.7).
 *
 * However many people have a run open, the BFF keeps ONE upstream
 * `GetWorkflowExecutionHistory(waitNewEvent=true)` long-poll for it and fans the
 * new events out to every subscriber at most twice a second. The poll runs as
 * one of the subscribers (their own exchanged token, never a service one); when
 * that person leaves, or Temporal refuses them, the next subscriber's identity
 * carries on.
 *
 * Every subscriber passed the route's SSAR and a `DescribeWorkflowExecution`
 * with THEIR OWN exchanged token before joining, and is re-checked the same way
 * every 60 s; one who fails is dropped, the others are not affected. A viewer
 * therefore never receives an event their own token could not read.
 */

export const FLUSH_INTERVAL_MS = 500 // 2 Hz
export const REAUTH_INTERVAL_MS = 60_000
export const MAX_RETAINED_EVENTS = 50_000
const MAX_UPSTREAM_FAILURES = 5
const UPSTREAM_BACKOFF_MS = 2_000

export interface HistoryPage {
  events: unknown[]
  nextPageToken?: string
}

export interface Viewer {
  id: K8sIdentity
  /** The route's SSAR + a DescribeWorkflowExecution, both as this viewer. */
  authorize(): Promise<boolean>
  /** Deliver events (a snapshot on join, then deltas). */
  send(events: unknown[], meta: { snapshot: boolean; truncated: boolean }): void
  /** The stream is over: `closed` (the run finished), `forbidden`, `error`. */
  end(reason: 'closed' | 'forbidden' | 'error', detail?: string): void
}

export interface StreamDeps {
  /** One page of history as `id`, long-polling when `wait`. */
  page(id: K8sIdentity, pageToken: string | undefined, signal: AbortSignal): Promise<HistoryPage>
  now(): number
  /** setInterval; returns a cancel. */
  every(fn: () => void, ms: number): () => void
  sleep(ms: number, signal: AbortSignal): Promise<void>
}

/** Read a history page out of Temporal's JSON (`history.events`, `nextPageToken`). */
export function readHistoryPage(raw: unknown): HistoryPage {
  const r = (raw && typeof raw === 'object' ? raw : {}) as { history?: { events?: unknown[] }; nextPageToken?: string }
  const events = Array.isArray(r.history?.events) ? r.history.events : []
  return { events, ...(typeof r.nextPageToken === 'string' && r.nextPageToken ? { nextPageToken: r.nextPageToken } : {}) }
}

interface Sub {
  viewer: Viewer
  lastAuth: number
  checking: boolean
}

class RunStream {
  readonly subs = new Set<Sub>()
  readonly events: unknown[] = []
  private pending: unknown[] = []
  private truncated = false
  private closed = false
  private finished: { reason: 'closed' | 'error'; detail?: string } | null = null
  private readonly abort = new AbortController()
  private cancelTick: (() => void) | null = null
  private poller: Sub | null = null
  /** Upstream calls made (the tests' "one poll per run" counter). */
  upstreamCalls = 0

  constructor(private readonly deps: StreamDeps, private readonly onEmpty: () => void) {}

  add(viewer: Viewer): Sub {
    const sub: Sub = { viewer, lastAuth: this.deps.now(), checking: false }
    this.subs.add(sub)
    viewer.send([...this.events], { snapshot: true, truncated: this.truncated })
    if (this.finished) {
      viewer.end(this.finished.reason, this.finished.detail)
      this.subs.delete(sub)
      return sub
    }
    if (!this.cancelTick) {
      this.cancelTick = this.deps.every(() => this.tick(), FLUSH_INTERVAL_MS)
      void this.run()
    }
    return sub
  }

  remove(sub: Sub): void {
    this.subs.delete(sub)
    if (this.poller === sub) this.poller = null
    if (!this.subs.size) this.close()
  }

  private close(): void {
    if (this.closed) return
    this.closed = true
    this.abort.abort()
    this.cancelTick?.()
    this.onEmpty()
  }

  private drop(sub: Sub, reason: 'forbidden' | 'error', detail?: string) {
    sub.viewer.end(reason, detail)
    this.remove(sub)
  }

  /** The upstream loop: one long-poll at a time, as one subscriber. */
  private async run(): Promise<void> {
    let token: string | undefined
    let failures = 0
    while (!this.closed && this.subs.size) {
      const sub = this.poller && this.subs.has(this.poller) ? this.poller : this.subs.values().next().value as Sub
      this.poller = sub
      try {
        this.upstreamCalls++
        const page = await this.deps.page(sub.viewer.id, token, this.abort.signal)
        failures = 0
        this.push(page.events)
        if (!page.nextPageToken) {
          // No continuation: the run has closed and its history is complete.
          this.finish({ reason: 'closed' })
          return
        }
        token = page.nextPageToken
      } catch (e) {
        if (this.closed) return
        if (e instanceof TemporalError && e.status === 403) {
          // Temporal refused THIS viewer; the others may still read.
          this.drop(sub, 'forbidden', e.message)
          continue
        }
        if (++failures >= MAX_UPSTREAM_FAILURES) {
          this.finish({ reason: 'error', detail: (e as Error)?.message ?? String(e) })
          return
        }
        await this.deps.sleep(UPSTREAM_BACKOFF_MS * failures, this.abort.signal).catch(() => {})
      }
    }
  }

  private push(events: unknown[]) {
    for (const ev of events) {
      if (this.events.length >= MAX_RETAINED_EVENTS) {
        this.truncated = true
      } else {
        this.events.push(ev)
      }
      this.pending.push(ev)
    }
  }

  private finish(f: { reason: 'closed' | 'error'; detail?: string }) {
    this.finished = f
    this.tick()
  }

  /** Flush (≤ 2 Hz), re-authorise stale viewers, end streams when finished. */
  tick(): void {
    if (this.closed) return
    const batch = this.pending
    this.pending = []
    for (const sub of [...this.subs]) {
      if (batch.length) sub.viewer.send(batch, { snapshot: false, truncated: this.truncated })
      if (!sub.checking && this.deps.now() - sub.lastAuth >= REAUTH_INTERVAL_MS) {
        sub.checking = true
        void sub.viewer.authorize().then((ok) => ok, () => false).then((ok) => {
          sub.checking = false
          if (!this.subs.has(sub)) return
          if (ok) sub.lastAuth = this.deps.now()
          else this.drop(sub, 'forbidden', 'Your access to this run was re-checked and refused.')
        })
      }
    }
    if (this.finished) {
      for (const sub of [...this.subs]) sub.viewer.end(this.finished.reason, this.finished.detail)
      this.subs.clear()
      this.close()
    }
  }
}

/**
 * All live run streams of this process, keyed by Temporal namespace, workflow
 * id and run id (always a concrete run id: the handler resolves "latest" first).
 */
export class HistoryHub {
  private readonly streams = new Map<string, RunStream>()
  constructor(private readonly deps: (key: { tns: string; workflowId: string; runId: string }) => StreamDeps) {}

  /** Join a run's stream; the returned function leaves it. */
  subscribe(key: { tns: string; workflowId: string; runId: string }, viewer: Viewer): () => void {
    const k = `${key.tns}\n${key.workflowId}\n${key.runId}`
    let s = this.streams.get(k)
    if (!s) {
      const stream = new RunStream(this.deps(key), () => {
        if (this.streams.get(k) === stream) this.streams.delete(k)
      })
      this.streams.set(k, stream)
      s = stream
    }
    const sub = s.add(viewer)
    const stream = s
    return () => stream.remove(sub)
  }

  /** Test seams. */
  size(): number {
    return this.streams.size
  }
  stream(key: { tns: string; workflowId: string; runId: string }): { upstreamCalls: number; subscribers: number; tick(): void } | undefined {
    const s = this.streams.get(`${key.tns}\n${key.workflowId}\n${key.runId}`)
    return s ? { upstreamCalls: s.upstreamCalls, subscribers: s.subs.size, tick: () => s.tick() } : undefined
  }
}

/* ─────────────────────────── SSE ─────────────────────────── */

const KEEPALIVE_MS = 15_000

/**
 * A `text/event-stream` Response bound to one viewer. Framing `batch` (the
 * browser's EventSource):
 *   event: events  data: {"events":[…],"snapshot":bool,"truncated":bool}
 *   event: end     data: {"reason":"closed"|"forbidden"|"error","detail"?}
 * Framing `event` (the CLI's readSSE, adhar platform/workflows/bff.go): one
 * `data: <HistoryEvent>` per event, then `event: end` + `data: {"reason":"closed"}`
 * when the run closes, or `event: error` + `data: {"error","detail"}`.
 */
export function sseViewer(o: { id: K8sIdentity; authorize(): Promise<boolean>; signal: AbortSignal; join(v: Viewer): () => void; framing?: 'batch' | 'event' }): Response {
  const encoder = new TextEncoder()
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let done = false
  let leave: (() => void) | null = null
  let keepalive: ReturnType<typeof setInterval> | undefined
  const write = (s: string) => {
    if (done) return
    try {
      controller.enqueue(encoder.encode(s))
    } catch {
      finish()
    }
  }
  const finish = () => {
    if (done) return
    done = true
    if (keepalive !== undefined) clearInterval(keepalive)
    leave?.()
    try {
      controller.close()
    } catch {
      // already closed
    }
  }
  const viewer: Viewer = {
    id: o.id,
    authorize: o.authorize,
    send: (events, meta) => {
      if (o.framing === 'event') write(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''))
      else write(`event: events\ndata: ${JSON.stringify({ events, ...meta })}\n\n`)
    },
    end: (reason, detail) => {
      if (o.framing === 'event' && reason !== 'closed') write(`event: error\ndata: ${JSON.stringify({ error: reason, detail: detail ?? (reason === 'forbidden' ? 'Your access to this run was withdrawn.' : 'The history stream failed.') })}\n\n`)
      else write(`event: end\ndata: ${JSON.stringify({ reason, ...(detail ? { detail } : {}) })}\n\n`)
      finish()
    },
  }
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
      write(': connected\n\n')
      leave = o.join(viewer)
      if (done) leave()
      keepalive = setInterval(() => write(': keepalive\n\n'), KEEPALIVE_MS)
      o.signal.addEventListener('abort', finish, { once: true })
    },
    cancel() {
      finish()
    },
  })
  return new Response(body, {
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' },
  })
}
