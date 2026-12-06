import { useCallback, useSyncExternalStore } from 'react'
import { applyOp, type CanvasDoc, type CanvasOp, emptyCanvas } from './model.ts'
import { canvasStorage, canvasSync, type CanvasStorage, type CanvasSync } from './storage.ts'

/**
 * The canvas store: one document per conversation, with undo, debounced
 * persistence and (when a transport is registered) op sync.
 *
 * Every change — a drag on the board, a note the agent adds, a layout — goes
 * through `dispatch`, as one or more ops. A dispatch is one undo step, is saved
 * shortly after, and is published to `CanvasSync` if one exists. Remote ops are
 * applied without being re-published or entering the local undo history.
 */

export interface CanvasSnapshot {
  doc: CanvasDoc
  canUndo: boolean
  canRedo: boolean
  /** False until the saved canvas (if any) has been read. */
  loaded: boolean
}

interface Entry {
  doc: CanvasDoc
  past: CanvasDoc[]
  future: CanvasDoc[]
  loaded: boolean
  /** Changed locally since the last save / before the load landed. */
  dirty: boolean
  snap: CanvasSnapshot
  leave?: () => void
}

export interface DispatchOptions {
  /** Default true. False for changes that should not be an undo step. */
  undoable?: boolean
  /** Ops that arrived from another participant: not re-published, not undoable. */
  remote?: boolean
}

const HISTORY = 100

export function createCanvasStore(opts: {
  storage?: () => CanvasStorage
  sync?: () => CanvasSync | null
  debounceMs?: number
} = {}) {
  const storage = opts.storage ?? canvasStorage
  const sync = opts.sync ?? canvasSync
  const debounceMs = opts.debounceMs ?? 400
  const entries = new Map<string, Entry>()
  const listeners = new Set<() => void>()
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const inflight = new Set<Promise<unknown>>()

  const notify = () => { for (const l of listeners) l() }
  const snapOf = (e: Omit<Entry, 'snap'>): CanvasSnapshot => ({ doc: e.doc, canUndo: e.past.length > 0, canRedo: e.future.length > 0, loaded: e.loaded })
  const put = (threadId: string, next: Omit<Entry, 'snap'>) => {
    entries.set(threadId, { ...next, snap: snapOf(next) })
    notify()
  }

  const track = <T>(p: Promise<T>) => {
    inflight.add(p)
    p.finally(() => inflight.delete(p)).catch(() => {})
    return p
  }

  const saveNow = (threadId: string) => {
    timers.delete(threadId)
    const e = entries.get(threadId)
    if (!e || !e.loaded || !e.dirty) return
    entries.set(threadId, { ...e, dirty: false })
    track(storage().save(e.doc).catch((err) => console.warn('[adhar-ai] canvas save failed', err)))
  }
  const scheduleSave = (threadId: string) => {
    const t = timers.get(threadId)
    if (t) clearTimeout(t)
    if (debounceMs <= 0) { saveNow(threadId); return }
    timers.set(threadId, setTimeout(() => saveNow(threadId), debounceMs))
  }

  function ensure(threadId: string): Entry {
    const have = entries.get(threadId)
    if (have) return have
    const base = { doc: emptyCanvas(threadId), past: [], future: [], loaded: false, dirty: false }
    const e: Entry = { ...base, snap: snapOf(base) }
    entries.set(threadId, e)
    track(storage().load(threadId).then(
      (saved) => land(threadId, saved),
      () => land(threadId, null),
    ))
    const s = sync()
    if (s) e.leave = s.join(threadId, (ops) => dispatch(threadId, ops, { remote: true }))
    return e
  }

  /** The saved canvas arrived. Anything done before it landed is kept on top of it. */
  function land(threadId: string, saved: CanvasDoc | null) {
    const e = entries.get(threadId)
    if (!e) return
    let doc = saved ?? e.doc
    if (saved && e.dirty) doc = applyOp(saved, { op: 'add', nodes: e.doc.nodes, edges: e.doc.edges })
    // History made before the load was relative to an empty canvas; undoing
    // into it would wipe the saved one.
    put(threadId, { ...e, doc, loaded: true, ...(saved && e.dirty ? { past: [], future: [] } : {}) })
    if (e.dirty) scheduleSave(threadId)
  }

  function dispatch(threadId: string, ops: CanvasOp | CanvasOp[], o: DispatchOptions = {}): CanvasDoc {
    const e = ensure(threadId)
    const list = Array.isArray(ops) ? ops : [ops]
    let doc = e.doc
    for (const op of list) doc = applyOp(doc, op)
    if (doc === e.doc) return doc
    const undoable = !o.remote && o.undoable !== false
    put(threadId, {
      ...e,
      doc,
      past: undoable ? [...e.past, e.doc].slice(-HISTORY) : e.past,
      future: undoable ? [] : e.future,
      dirty: true,
    })
    scheduleSave(threadId)
    if (!o.remote) sync()?.publish(threadId, list)
    return doc
  }

  /** Undo/redo publish the resulting state as one `replace`, so peers converge on it. */
  function step(threadId: string, dir: 'undo' | 'redo') {
    const e = entries.get(threadId)
    if (!e) return
    const from = dir === 'undo' ? e.past : e.future
    if (!from.length) return
    const target = from[from.length - 1]
    const doc = { ...target, updatedAt: new Date().toISOString() }
    put(threadId, dir === 'undo'
      ? { ...e, doc, past: e.past.slice(0, -1), future: [...e.future, e.doc], dirty: true }
      : { ...e, doc, future: e.future.slice(0, -1), past: [...e.past, e.doc], dirty: true })
    scheduleSave(threadId)
    sync()?.publish(threadId, [{ op: 'replace', nodes: doc.nodes, edges: doc.edges }])
  }

  return {
    get(threadId: string): CanvasSnapshot {
      return ensure(threadId).snap
    },
    dispatch,
    undo: (threadId: string) => step(threadId, 'undo'),
    redo: (threadId: string) => step(threadId, 'redo'),
    subscribe(fn: () => void): () => void {
      listeners.add(fn)
      return () => void listeners.delete(fn)
    },
    /** Resolve once the pending loads and saves have finished (saves are forced now). */
    async flush(): Promise<void> {
      for (const id of [...timers.keys()]) {
        clearTimeout(timers.get(id)!)
        saveNow(id)
      }
      while (inflight.size) await Promise.all([...inflight])
    },
    /** Drop a thread's canvas from memory and storage. */
    async forget(threadId: string): Promise<void> {
      const t = timers.get(threadId)
      if (t) clearTimeout(t)
      timers.delete(threadId)
      entries.get(threadId)?.leave?.()
      entries.delete(threadId)
      notify()
      await storage().remove(threadId)
    },
  }
}

export type CanvasStore = ReturnType<typeof createCanvasStore>

const KEY = '__adharCanvasStore__'
/** The console's canvas store (on globalThis for the same reason as the page-action registry). */
export const canvasStore: CanvasStore = ((globalThis as unknown as Record<string, CanvasStore>)[KEY] ??= createCanvasStore())

/** A thread's canvas, live, plus its mutators. */
export function useCanvas(threadId: string) {
  const snap = useSyncExternalStore(
    canvasStore.subscribe,
    () => canvasStore.get(threadId),
    () => canvasStore.get(threadId),
  )
  const dispatch = useCallback((ops: CanvasOp | CanvasOp[], o?: DispatchOptions) => canvasStore.dispatch(threadId, ops, o), [threadId])
  const undo = useCallback(() => canvasStore.undo(threadId), [threadId])
  const redo = useCallback(() => canvasStore.redo(threadId), [threadId])
  return { ...snap, dispatch, undo, redo }
}
