import type { WfDoc } from './doc.ts'
import { parse, print, sameContent } from './doc.ts'
import type { EngineAdapter } from './engine.ts'
import { adapterFor } from './engines.ts'
import type { ApplyOptions, Op, OpResult } from './ops.ts'
import type { DesignerGraph, ProjectOptions } from './project.ts'

/**
 * One open document in the designer (design 0026 §6.5): the current snapshot,
 * the graph the canvas shows, and undo.
 *
 * The YAML panel and the canvas share the one document. A canvas edit is an
 * `Op`; typing in the panel is `editText`. When the text stops parsing the
 * canvas FREEZES on the last graph that did (`frozen`) and nothing is fixed
 * for the user; the text they typed is still what `text()` returns and what a
 * save would write.
 *
 * Undo keeps snapshots (at most `MAX_UNDO`), so it is exact for every edit,
 * including the ones with no semantic inverse. A plain immutable value: every
 * function returns a new session. Pure: `session_test.ts`.
 */

export const MAX_UNDO = 100
/** Edits of the same kind this close together (keyboard nudges) are one undo step (design 0029 §9 #9). */
export const COALESCE_MS = 600

/** Tags an edit so a run of the same edit merges into one undo step: same `key`, each within `COALESCE_MS` of the last. */
export interface Coalesce {
  key: string
  /** When the edit happened (ms; the caller's clock, so the session stays pure). */
  at: number
}

export interface Session {
  /** The current snapshot; it may not parse (after a text edit). */
  readonly doc: WfDoc
  /** The projection of the last snapshot that parsed. */
  readonly graph: DesignerGraph
  /** The current text does not parse: the canvas shows `graph` under a "YAML has errors" banner and refuses edits. */
  readonly frozen: boolean
  /** The text at open or at the last save. */
  readonly baseline: WfDoc
  readonly undo: readonly WfDoc[]
  readonly redo: readonly WfDoc[]
  /** What the last operation changed, in words. */
  readonly changes: readonly string[]
  /** The last entry was typed text: more typing extends the same undo step. */
  readonly typing: boolean
  /** The last edit's coalescing tag, when it had one. */
  readonly last?: Coalesce
}

export type SessionOptions = ProjectOptions & ApplyOptions & {
  /**
   * The engine the document targets (design 0029 §8.4). Unset, it is the
   * engine that recognises the current text (`engines.ts`), Argo when none does.
   */
  adapter?: EngineAdapter
}

/** The adapter that draws and edits this document. */
export function engineOf(doc: WfDoc, opts: SessionOptions = {}): EngineAdapter {
  return opts.adapter ?? adapterFor(doc)
}

function view(prev: Session | undefined, doc: WfDoc, opts: SessionOptions): Pick<Session, 'doc' | 'graph' | 'frozen'> {
  const g = engineOf(doc, opts).project(doc, opts)
  if (doc.errors.length && prev) {
    // Keep the last good graph; show the new text's diagnostics on it.
    return { doc, graph: { ...prev.graph, editable: false, readOnly: 'yaml-errors', diagnostics: g.diagnostics }, frozen: true }
  }
  return { doc, graph: g, frozen: doc.errors.length > 0 }
}

export function open(text: string, opts: SessionOptions = {}): Session {
  const doc = parse(text)
  return { ...view(undefined, doc, opts), baseline: doc, undo: [], redo: [], changes: [], typing: false }
}

/** Whether an edit tagged `c` continues the run the session's last edit started. */
export function continues(s: Session, c: Coalesce | undefined): boolean {
  return Boolean(c && s.last && s.last.key === c.key && c.at >= s.last.at && c.at - s.last.at <= COALESCE_MS && s.undo.length > 0)
}

function push(s: Session, doc: WfDoc, opts: SessionOptions, changes: readonly string[], typing: boolean, coalesce?: Coalesce): Session {
  if (doc.source === s.doc.source) return { ...s, changes }
  const extend = (typing && s.typing && s.undo.length > 0) || continues(s, coalesce)
  const undo = extend ? s.undo : [...s.undo, s.doc].slice(-MAX_UNDO)
  return { ...s, ...view(s, doc, opts), undo, redo: [], changes, typing, last: coalesce }
}

/**
 * A canvas edit. Throws `OpError` (and leaves the session as it was) when the
 * operation cannot apply. With `coalesce`, an edit that continues the last
 * one's run (same key, within `COALESCE_MS`) joins its undo step.
 */
export function apply(s: Session, op: Op, opts: SessionOptions = {}, coalesce?: Coalesce): { session: Session; result: OpResult } {
  const result = engineOf(s.doc, opts).applyOp(s.doc, op, opts)
  return { session: push(s, result.doc, opts, result.changes, false, coalesce), result }
}

/** The YAML panel changed (call after the debounce). Consecutive calls are one undo step. */
export function editText(s: Session, text: string, opts: SessionOptions = {}): Session {
  return push(s, parse(text), opts, [], true)
}

export function undo(s: Session, opts: SessionOptions = {}): Session {
  if (!s.undo.length) return s
  const doc = s.undo[s.undo.length - 1]
  return { ...s, ...view(s, doc, opts), undo: s.undo.slice(0, -1), redo: [...s.redo, s.doc], changes: [], typing: false, last: undefined }
}

export function redo(s: Session, opts: SessionOptions = {}): Session {
  if (!s.redo.length) return s
  const doc = s.redo[s.redo.length - 1]
  return { ...s, ...view(s, doc, opts), undo: [...s.undo, s.doc].slice(-MAX_UNDO), redo: s.redo.slice(0, -1), changes: [], typing: false, last: undefined }
}

/** The text a save writes: exactly the current snapshot's. Send THIS to the cluster, never JSON made from `toJS` (see `doc.ts` `toJS`). */
export function text(s: Session): string {
  return print(s.doc)
}

/** The text differs from the baseline (the Save button). */
export function isDirty(s: Session): boolean {
  return s.doc.source !== s.baseline.source
}

/** The CONTENT differs from the baseline: false for a change of formatting only, which publishing drops (no commit). */
export function hasChanges(s: Session): boolean {
  return !sameContent(s.doc, s.baseline)
}

export function markSaved(s: Session): Session {
  return { ...s, baseline: s.doc }
}
