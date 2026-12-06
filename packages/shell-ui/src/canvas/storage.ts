import { type CanvasDoc, type CanvasOp, parseCanvas, serializeCanvas } from './model.ts'

/**
 * Where a conversation's canvas lives, and (later) how it is shared.
 *
 * PERSISTENCE — `CanvasStorage`. Today the default is this browser's
 * localStorage, one key per thread plus a small index so the oldest canvases
 * are evicted first. The interface is async on purpose: a server-side thread
 * store plugs in by implementing it and calling `setCanvasStorage(...)` once at
 * boot (the host's `main.tsx`, next to where the assist store is configured).
 * Nothing else changes — the canvas store only ever talks to `canvasStorage()`.
 *
 * SYNC — `CanvasSync`. Real-time multi-user editing needs a transport this
 * product does not have yet (React Flow, the renderer, has no networking of its
 * own). Every canvas change is already an op (model.ts), applied through one
 * funnel, so a transport only has to carry ops: `setCanvasSync(...)` with an
 * implementation and the store publishes every local op and applies every
 * remote one. Nothing is registered by default, and the board shows no
 * presence it does not have.
 *
 * Both registrations live on `globalThis`, not in module state: `@adhar/shell-ui`
 * is not a Module Federation singleton (see agui/page-actions.ts).
 */

export interface CanvasStorage {
  /** The saved canvas for a thread, or null when it has none. */
  load(threadId: string): Promise<CanvasDoc | null>
  /** Persist the whole canvas (it is small: capped by model.ts `LIMITS`). */
  save(doc: CanvasDoc): Promise<void>
  /** Forget a thread's canvas (the thread was deleted). */
  remove(threadId: string): Promise<void>
}

/**
 * A real-time transport for canvas ops. Not implemented yet — see the module
 * comment. Conflict model when one is: ops are idempotent on node/edge ids and
 * last-writer-wins per node, which is enough for a handful of people on one
 * incident; a CRDT (e.g. Yjs) would replace `publish`/`join` wholesale if
 * concurrent edits of the SAME note ever matter.
 */
export interface CanvasSync {
  /** Start receiving a thread's remote ops; returns leave(). `origin` identifies the sender. */
  join(threadId: string, onRemote: (ops: CanvasOp[], origin: string) => void): () => void
  /** Send ops made locally on a thread. */
  publish(threadId: string, ops: CanvasOp[]): void
}

type KV = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

const PREFIX = 'adhar.assist.canvas.v1.'
const INDEX = 'adhar.assist.canvas.v1:index'

/**
 * The browser-local store. `limit` canvases are kept, least recently saved
 * evicted first — each is bounded, but threads are not. A quota error evicts
 * the oldest and retries once rather than losing the save.
 */
export function localCanvasStorage(kv: KV | undefined = safeLocalStorage(), limit = 40): CanvasStorage {
  const readIndex = (): string[] => {
    try {
      const raw = kv?.getItem(INDEX)
      const v = raw ? JSON.parse(raw) : []
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
    } catch {
      return []
    }
  }
  const writeIndex = (ids: string[]) => {
    try { kv?.setItem(INDEX, JSON.stringify(ids)) } catch { /* best effort */ }
  }
  return {
    load(threadId) {
      try {
        const raw = kv?.getItem(PREFIX + threadId)
        return Promise.resolve(raw ? parseCanvas(raw, threadId) : null)
      } catch {
        return Promise.resolve(null)
      }
    },
    save(doc) {
      if (!kv) return Promise.resolve()
      const ids = readIndex().filter((id) => id !== doc.threadId)
      // An empty canvas is not worth a slot.
      if (!doc.nodes.length) {
        try { kv.removeItem(PREFIX + doc.threadId) } catch { /* ignore */ }
        writeIndex(ids)
        return Promise.resolve()
      }
      ids.push(doc.threadId)
      while (ids.length > limit) {
        const old = ids.shift()!
        try { kv.removeItem(PREFIX + old) } catch { /* ignore */ }
      }
      const body = serializeCanvas(doc)
      try {
        kv.setItem(PREFIX + doc.threadId, body)
      } catch {
        const old = ids.length > 1 ? ids.shift() : undefined
        if (old) {
          try { kv.removeItem(PREFIX + old) } catch { /* ignore */ }
          try { kv.setItem(PREFIX + doc.threadId, body) } catch { /* give up quietly */ }
        }
      }
      writeIndex(ids)
      return Promise.resolve()
    },
    remove(threadId) {
      try { kv?.removeItem(PREFIX + threadId) } catch { /* ignore */ }
      writeIndex(readIndex().filter((id) => id !== threadId))
      return Promise.resolve()
    },
  }
}

function safeLocalStorage(): KV | undefined {
  try {
    return globalThis.localStorage ?? undefined
  } catch {
    return undefined
  }
}

interface Registry { storage?: CanvasStorage; sync?: CanvasSync | null }
const KEY = '__adharCanvasBackends__'
const reg = (): Registry => ((globalThis as unknown as Record<string, Registry>)[KEY] ??= {})

/** Replace where canvases persist (null restores the browser-local default). */
export function setCanvasStorage(storage: CanvasStorage | null): void {
  reg().storage = storage ?? undefined
}

export function canvasStorage(): CanvasStorage {
  return (reg().storage ??= localCanvasStorage())
}

/** Register (or clear) the real-time transport. */
export function setCanvasSync(sync: CanvasSync | null): void {
  reg().sync = sync
}

export function canvasSync(): CanvasSync | null {
  return reg().sync ?? null
}
