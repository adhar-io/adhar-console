import ELKModule from 'elkjs/lib/elk.bundled.js'
import type { Positions } from '../model/layout.ts'
import {
  type ElkInput,
  elkInput,
  type ElkOutput,
  fallbackPositions,
  type TidyEdge,
  type TidyNode,
  tidyPositions,
} from '../model/tidy.ts'

/** elkjs is CommonJS: its default export is the constructor, whatever its typings say about the module. */
const ELK = ELKModule as unknown as new () => { layout(g: unknown): Promise<unknown> }

/**
 * "Tidy (ELK layered)" — the ELK half (design 0029 §9 #5). This module is
 * the ONLY one that imports elkjs, and the designer loads it with `import()`
 * when a person asks for a tidy, so ELK is in a chunk of its own
 * (`chunks_test.ts`).
 *
 * A large graph is laid out in a Web Worker (`tidy.worker.ts`) so the canvas
 * keeps answering while ELK works; a small one, or a browser without
 * workers, runs in the page. Whatever goes wrong — the worker cannot start,
 * ELK throws, it takes too long — tidy falls back to the in-house layout and
 * says so: it never leaves the person with nothing.
 */

/** Above this many cards ELK runs off the main thread. */
export const WORKER_ABOVE = 150
/** A tidy that has not answered by then is abandoned for the in-house layout. */
export const TIDY_TIMEOUT_MS = 10_000

export interface TidyResult {
  positions: Positions
  engine: 'elk' | 'fallback'
  ms: number
  /** Why ELK's answer was not used, when it was not. */
  reason?: string
}

type Layout = (input: ElkInput) => Promise<ElkOutput>

let inPage: { layout(g: unknown): Promise<unknown> } | undefined

const pageLayout: Layout = (input) => {
  inPage ??= new ELK()
  return inPage.layout(input) as Promise<ElkOutput>
}

function workerLayout(input: ElkInput): Promise<ElkOutput> {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./tidy.worker.ts', import.meta.url), { type: 'module' })
    const done = () => w.terminate()
    w.onmessage = (
      e: MessageEvent<{ ok: true; out: ElkOutput } | { ok: false; error: string }>,
    ) => {
      done()
      if (e.data.ok) resolve(e.data.out)
      else reject(new Error(e.data.error))
    }
    w.onerror = (e) => {
      done()
      reject(new Error(e.message || 'the layout worker failed'))
    }
    w.postMessage(input)
  })
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`ELK took longer than ${ms / 1000} s`)), ms)
    p.then((v) => {
      clearTimeout(t)
      resolve(v)
    }, (e) => {
      clearTimeout(t)
      reject(e)
    })
  })
}

/**
 * Tidy these cards. `layout` replaces ELK (tests inject a failing one);
 * `worker` forces the choice of thread.
 */
export async function tidy(
  nodes: readonly TidyNode[],
  edges: readonly TidyEdge[],
  opts: { layout?: Layout; worker?: boolean; timeoutMs?: number } = {},
): Promise<TidyResult> {
  const t0 = performance.now()
  const useWorker = opts.worker ?? (nodes.length > WORKER_ABOVE && typeof Worker !== 'undefined')
  const layout = opts.layout ?? (useWorker ? workerLayout : pageLayout)
  try {
    const out = await withTimeout(layout(elkInput(nodes, edges)), opts.timeoutMs ?? TIDY_TIMEOUT_MS)
    return { positions: tidyPositions(nodes, out), engine: 'elk', ms: performance.now() - t0 }
  } catch (e) {
    return {
      positions: fallbackPositions(nodes, edges),
      engine: 'fallback',
      ms: performance.now() - t0,
      reason: e instanceof Error ? e.message : String(e),
    }
  }
}
