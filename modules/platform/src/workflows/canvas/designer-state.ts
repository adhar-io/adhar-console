import { getIn } from '../model/doc.ts'
import type { Condition } from '../model/depends.ts'
import type { EdgeProblem, EngineAdapter, EngineCaps, QuickFix } from '../model/engine.ts'
import type { InspectorField, PaletteEntry, TemplateRef } from '../model/kinds.ts'
import { CARD_WIDTH } from '../model/layout.ts'
import type { Op, OpResult } from '../model/ops.ts'
import { OpError } from '../model/ops.ts'
import type { DesignerGraph, DesignerNode } from '../model/project.ts'
import { findNode } from '../model/project.ts'
import * as S from '../model/session.ts'
import type { Diagnostic } from '../model/validate.ts'
import { type AlignHow, alignSelection, distributeSelection } from './align.ts'
import { PASTE_OFFSET, uniqueName as freeName } from '../model/argo/clipboard.ts'
import { designerPalette, EMPTY_WORKFLOW, emptyWorkflow, FAN_OUT_ID } from '../model/argo/adapter.ts'
import { connectionRefusal, type ConnectOptions } from './connect-rules.ts'
import { fieldOp } from './field-ops.ts'
import { type Direction, neighbour, present, rectOf, stepFrom, toggleIn, type View, viewOf } from './selection.ts'

/**
 * The designer's state machine (design 0026 §6.8, W2-C2; the builder upgrade
 * of design 0029 §9). Every gesture the page offers — a drop from the palette
 * (onto empty canvas, onto a connection, beside a card, onto a sub-flow),
 * Enter on a palette entry, a drawn or re-attached connection, a drag that
 * ends, a marquee, an inspector edit, a key — is an `Action` reduced here
 * into the one `Session` (model/session.ts). The React files only translate
 * events into actions, so what a person can do on the canvas is exactly what
 * `designer-state_test.ts` exercises, mouse or keyboard.
 *
 * A refused edit (`OpError`) never changes the document: the state keeps its
 * session and carries the refusal as `status`, which the page shows and the
 * `aria-live` region reads out (an inspector field's refusal also sits under
 * that field, `fieldError`).
 *
 * Every gesture is ONE undo step, however many operations it takes (a drop
 * onto a connection is an add, a disconnect and two connects), and a run of
 * keyboard nudges within `S.COALESCE_MS` is one step too. Undo and redo select
 * what they changed and ask the canvas to show it (`reveal`).
 *
 * Pure: no React, no fetch, no @xyflow.
 */

export const GRID = 8
export const NUDGE = GRID
export const NUDGE_FAR = GRID * 10

export interface Status {
  tone: 'info' | 'error'
  text: string
}

/** Where a new step goes and what it is wired to (a drop, or a `pick-ref` drop waiting for the picker). */
export interface Placement {
  at?: { x: number; y: number }
  lane?: 'exit'
  /** The DAG template that receives it (a sub-flow it was dropped onto, or the one opened). */
  dag?: string
  /** Proximity connect: the card it was dropped beside runs first. */
  after?: string
  /** Dropped onto a connection: it goes between the two cards. */
  into?: { source: string; target: string }
}

export interface DesignerState {
  session: S.Session
  opts: S.SessionOptions
  /** The PRIMARY selected card (the one the inspector shows), by `uid`. */
  selected: string | null
  /** Every selected card, primary last; empty when none is. */
  selection: readonly string[]
  /** The selected connection (its edge id), when a connection rather than a card is selected. */
  edge: string | null
  /** The sub-flow opened on the canvas (its template name), or null for the main graph. */
  scope: string | null
  /** Keyboard connection in progress: the card it starts from (`c`, then pick a target and Enter). */
  connecting: string | null
  /** What the last action did or why it was refused (status line + aria-live). */
  status: Status | null
  /** A `pick-ref` drop waiting for the template to call (the picker is open). */
  picking?: Placement
  /** An inspector edit that was refused, shown under its field. */
  fieldError?: { node: string | null; field: string; text: string }
  /** Cards the canvas should bring into view and pulse (undo, a diagnostic click). */
  reveal?: { uids: string[]; nonce: number }
}

export type Action =
  /** A palette entry dropped on the canvas (`at` in flow coordinates) or activated with Enter (no `at`). */
  | ({ type: 'drop'; entry: string } & Placement)
  /** The template picker answered a `pick-ref` drop. */
  | { type: 'pick'; ref: TemplateRef; arguments?: Array<{ name: string; value: string }> }
  | { type: 'cancel-pick' }
  | { type: 'connect'; source: string; target: string; condition?: Condition }
  | { type: 'disconnect'; source: string; target: string }
  /** An existing connection's end dragged to another card: one undo step. */
  | { type: 'reconnect'; from: { source: string; target: string }; source: string; target: string }
  /** Remove `node`, or the whole selection, or the selected connection. */
  | { type: 'remove'; node?: string }
  | { type: 'rename'; node: string; to: string }
  /** An inspector field changed (`raw` is what the control holds). */
  | { type: 'field'; node: string | null; field: InspectorField; raw: unknown }
  /** Drag END: the nodes' new top-left corners. */
  | { type: 'moved'; positions: Record<string, { x: number; y: number }> }
  /** Move the selection; `at` (ms) lets a run of nudges coalesce into one undo step. */
  | { type: 'nudge'; dx: number; dy: number; at?: number }
  /** Click: replace the selection, or (⇧/⌘) toggle the card in or out of it. */
  | { type: 'select'; node: string | null; additive?: boolean }
  /** The canvas's own selection changed (a marquee): exactly these cards. */
  | { type: 'select-set'; nodes: string[]; primary?: string }
  | { type: 'select-all' }
  | { type: 'select-edge'; edge: string | null }
  /** Tab / ⇧Tab: the next card in topological order. */
  | { type: 'step'; dir: 1 | -1 }
  /** ⌥+arrow: the card in that direction. */
  | { type: 'go'; dir: Direction }
  | { type: 'connect-start' }
  | { type: 'connect-finish' }
  | { type: 'connect-cancel' }
  | { type: 'duplicate' }
  | { type: 'align'; how: AlignHow }
  | { type: 'distribute'; axis: 'x' | 'y' }
  | { type: 'group'; name?: string }
  /** Open a sub-flow on the canvas (its template), or go back to the main graph (null). */
  | { type: 'open'; scope: string | null }
  | { type: 'reveal'; uids: string[] }
  /** A one-click repair of a card's problem (design 0029 §9 #11): one undo step. */
  | { type: 'quick-fix'; diagnostic: Diagnostic; fix: string }
  /** A one-click repair of a connection's problem. */
  | { type: 'edge-fix'; edge: string; fix: string }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'layout' }
  /** "Tidy (ELK layered)" answered (design 0029 §9 #5): its positions, as one undo step. */
  | { type: 'tidy'; positions: Record<string, { x: number; y: number }>; engine: 'elk' | 'fallback'; reason?: string }
  /** The YAML panel, after its 400 ms debounce. */
  | { type: 'text'; text: string }
  | { type: 'convert' }
  | { type: 'wrap' }
  | { type: 'paste'; text: string }
  /** The cluster's step libraries arrived (or changed): re-project with them. */
  | { type: 'catalogue'; opts: S.SessionOptions }
  | { type: 'saved' }
  | { type: 'status'; status: Status | null }

// Argo's empty document and palette live with the Argo adapter (`model/argo/adapter.ts`); re-exported for the page and the tests.
export { designerPalette, EMPTY_WORKFLOW, emptyWorkflow, FAN_OUT_ID }

export function init(text: string, opts: S.SessionOptions = {}): DesignerState {
  return { session: S.open(text, opts), opts, selected: null, selection: [], edge: null, scope: null, connecting: null, status: null }
}

/* ─────────────────────────── the engine (design 0029 §8.4) ─────────────────────────── */

/** The adapter of the document being designed: the one pinned in the options, else the one that recognises the text. */
export function engine(state: Pick<DesignerState, 'session' | 'opts'>): EngineAdapter {
  return S.engineOf(state.session.doc, state.opts)
}

/** What the palette offers for this document on this cluster. */
export function statePalette(state: Pick<DesignerState, 'session' | 'opts'>, caps: EngineCaps = {}): PaletteEntry[] {
  return engine(state).palette(state.opts.catalogue ?? [], caps)
}

/** The rules a connection must pass here: those of any DAG, and the engine's own. */
export function connectRules(state: Pick<DesignerState, 'session' | 'opts'>): ConnectOptions {
  const e = engine(state)
  const rule = e.connectionRule
  return { frozen: state.session.frozen, rule: rule ? (source, target) => rule(state.session, source, target) : undefined }
}

/* ─────────────────────────── helpers ─────────────────────────── */

const snap = (v: number) => Math.round(v / GRID) * GRID

/** A drop point is where the pointer is; the card is centred on it and snapped to the grid. */
export function dropCorner(at: { x: number; y: number }): { x: number; y: number } {
  return { x: snap(at.x - CARD_WIDTH / 2), y: snap(at.y - 36) }
}

export function uniqueName(base: string, taken: ReadonlySet<string>): string {
  return freeName(base, taken)
}

function refused(state: DesignerState, e: unknown): DesignerState {
  if (e instanceof OpError) return { ...state, status: { tone: 'error', text: e.message } }
  throw e
}

function said(changes: readonly string[]): Status | null {
  return changes.length ? { tone: 'info', text: changes.join('. ') } : null
}

/** The view the state's canvas shows (the opened sub-flow, or the main graph). */
export function currentView(state: Pick<DesignerState, 'session' | 'scope'>): View {
  return viewOf(state.session.graph, state.scope)
}

/** A state whose selection is `uids` (primary: `primary`, else the last); a connection selection is cleared. */
function selecting(state: DesignerState, uids: readonly string[], primary?: string | null): DesignerState {
  const sel = [...new Set(uids)]
  const p = primary !== undefined && primary !== null && sel.includes(primary) ? primary : sel[sel.length - 1] ?? null
  // Keep the primary last: that is how the order says which one the inspector shows.
  const ordered = p ? [...sel.filter((x) => x !== p), p] : sel
  if (state.selected === p && state.edge === null && ordered.length === state.selection.length && ordered.every((x, i) => x === state.selection[i])) return state
  return { ...state, selected: p, selection: ordered, edge: null }
}

/**
 * Several operations as ONE undo step: each is computed from the session the
 * previous one left (so it may use what that one created), and the undo stack
 * is that of the first. Any refusal leaves the state as it was.
 */
export function applySteps(state: DesignerState, steps: ReadonlyArray<(s: S.Session, prev: OpResult | undefined) => Op | null>): { session: S.Session; results: OpResult[] } {
  let s = state.session
  let prev: OpResult | undefined
  const results: OpResult[] = []
  for (const step of steps) {
    const op = step(s, prev)
    if (!op) continue
    const r = S.apply(s, op, state.opts)
    s = r.session
    prev = r.result
    results.push(r.result)
  }
  if (s === state.session) return { session: s, results }
  const undo = [...state.session.undo, state.session.doc].slice(-S.MAX_UNDO)
  return { session: { ...s, undo, redo: [], changes: results.flatMap((r) => r.changes), last: undefined }, results }
}

/** The uid a node will have after its task is renamed. */
export function renamedUid(g: DesignerGraph, node: DesignerNode, to: string): string {
  return node.lane === 'main' && node.dag === g.entry ? to : `${node.dag}/${to}`
}

/** A selection survives an edit only while its cards exist in the view. */
function keepIn(v: View, uids: readonly string[]): string[] {
  return present(v, uids)
}

/** The cards that differ between two snapshots (added, moved, or with a changed task, template or incoming connection). */
export function changedCards(before: { graph: DesignerGraph; doc: S.Session['doc'] }, after: { graph: DesignerGraph; doc: S.Session['doc'] }, scope: string | null): string[] {
  const sig = (d: S.Session['doc'], n: DesignerNode) => JSON.stringify([n.position.x, n.position.y, getIn(d, n.path), n.templatePath ? getIn(d, n.templatePath) : null])
  const vb = viewOf(before.graph, scope)
  const va = viewOf(after.graph, scope)
  const old = new Map(vb.nodes.map((n) => [n.uid, sig(before.doc, n)]))
  const inEdges = (v: View) => {
    const m = new Map<string, string[]>()
    for (const e of v.edges) m.set(e.target, [...(m.get(e.target) ?? []), `${e.source}:${e.condition}`])
    return m
  }
  const eb = inEdges(vb)
  const ea = inEdges(va)
  const out: string[] = []
  for (const n of va.nodes) {
    const was = old.get(n.uid)
    if (was === undefined || was !== sig(after.doc, n) || (eb.get(n.uid) ?? []).join() !== (ea.get(n.uid) ?? []).join()) out.push(n.uid)
  }
  return out
}

/* ─────────────────────────── copy / paste (⌘C / ⌘V, §6.8; several at once, 0029 §9 #8) ─────────────────────────── */

/** The selected tasks as YAML: the tasks, the local templates they run, where they sat and the connections between them. */
export function copyText(state: DesignerState): string | null {
  const uids = state.selection.length ? state.selection : state.selected ? [state.selected] : []
  const clip = engine(state).clipboard
  if (!uids.length || !clip) return null
  // In the order the canvas lists them, so a paste reads the same as the original.
  const order = new Map(currentView(state).nodes.map((n, i) => [n.uid, i]))
  const sorted = [...uids].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))
  return clip.copy(state.session.doc, state.session.graph, sorted)
}

function pasteInto(state: DesignerState, text: string, offset: number): DesignerState {
  const v = currentView(state)
  const e = engine(state)
  if (!e.clipboard) throw new OpError('not-editable', `Copy and paste are not available for ${e.label} documents yet.`)
  const plan = e.clipboard.paste(state.session.graph, v.dag, text, offset)
  const { session } = applySteps(state, plan.ops.map((op) => () => op))
  const uids = plan.uids.filter((u) => findNode(session.graph, u))
  const what = uids.length === 1 ? `"${uids[0].split('/').pop()}"` : `${uids.length} steps`
  const note = plan.dropped ? ` (${plan.dropped} connection${plan.dropped === 1 ? '' : 's'} to steps that were not copied left out)` : ''
  return selecting({ ...state, session, status: uids.length ? { tone: 'info', text: `Pasted ${what}${note}` } : null }, uids)
}

/* ─────────────────────────── adding a step ─────────────────────────── */

/** The operations that wire a new card in: after a card, or between the two ends of a connection. */
function wiring(state: DesignerState, place: Placement, uid: () => string | null): Array<(s: S.Session) => Op | null> {
  const steps: Array<(s: S.Session) => Op | null> = []
  if (place.into) {
    const { source, target } = place.into
    const e = currentView(state).edges.find((x) => x.source === source && x.target === target)
    if (!e) throw new OpError('not-found', 'That connection is no longer there.')
    if (e.condition === 'Expression') throw new OpError('expression', `"${target.split('/').pop()}" waits on an expression: a step cannot be dropped into it.`)
    const condition = e.condition === 'Succeeded' && e.bare ? undefined : e.condition
    steps.push(
      () => ({ op: 'disconnect', source, target }),
      () => (uid() ? { op: 'connect', source, target: uid()!, condition, explicit: e.condition === 'Succeeded' && !e.bare } : null),
      () => (uid() ? { op: 'connect', source: uid()!, target } : null),
    )
  } else if (place.after) {
    const after = place.after
    steps.push(() => (uid() ? { op: 'connect', source: after, target: uid()! } : null))
  }
  return steps
}

/** Where a drop lands: the explicit DAG, else the opened sub-flow, else the main graph (or the exit lane). */
function target(state: DesignerState, place: Placement): Placement {
  const dag = place.dag ?? state.scope ?? undefined
  return { ...place, dag: dag && dag !== state.session.graph.entry ? dag : undefined, lane: dag && dag !== state.session.graph.entry ? undefined : place.lane }
}

function placed(state: DesignerState, place: Placement, first: Array<(s: S.Session, prev: OpResult | undefined) => Op | null>, label: (uid: string) => string, getUid: () => string | null, seen?: (prev: OpResult | undefined) => void): DesignerState {
  // The wiring runs after the add: let it see what the last add step created.
  const wire = wiring(state, place, getUid).map((w) => (s: S.Session, prev: OpResult | undefined) => {
    seen?.(prev)
    return w(s)
  })
  const { session, results } = applySteps(state, [...first, ...wire])
  seen?.(results[results.length - 1])
  const uid = getUid() ?? results.find((r) => r.created)?.created?.uid ?? null
  const where = place.into ? ` between "${place.into.source.split('/').pop()}" and "${place.into.target.split('/').pop()}"` : place.after ? ` after "${place.after.split('/').pop()}"` : ''
  const changes = results.flatMap((r) => r.changes).filter((c) => !c.startsWith('Added') && !/now waits for|no longer waits for/.test(c))
  const base = { ...state, session, picking: undefined, status: uid ? { tone: 'info' as const, text: [`${label(uid)}${where}`, ...changes].join('. ') } : said(results.flatMap((r) => r.changes)) }
  return uid ? selecting(base, [uid]) : base
}

function add(state: DesignerState, entry: PaletteEntry, place: Placement): DesignerState {
  const plan = engine(state).add(entry, { at: place.at, lane: place.lane, dag: place.dag }, state.session, state.opts)
  // The new card is the first one an operation reports creating; the wiring after it reads it lazily.
  let uid: string | null = null
  const seen = (prev: OpResult | undefined) => {
    if (!uid && prev?.created) uid = prev.created.uid
  }
  return placed(state, place, plan.steps.map((step) => (s: S.Session, prev: OpResult | undefined) => {
    seen(prev)
    return step(s, prev)
  }), plan.label, () => uid, seen)
}

/* ─────────────────────────── the reducer ─────────────────────────── */

export function reduce(state: DesignerState, action: Action): DesignerState {
  const { opts } = state
  const g = state.session.graph
  try {
    switch (action.type) {
      case 'drop': {
        const entry = statePalette(state, { batch: true, gamedays: true }).find((e) => e.id === action.entry)
        if (!entry) return { ...state, status: { tone: 'error', text: `The palette has no "${action.entry}".` } }
        const place = target(state, { at: action.at ? dropCorner(action.at) : undefined, lane: action.lane, dag: action.dag, after: action.after, into: action.into })
        if (entry.action === 'pick-ref') return { ...state, picking: place, status: { tone: 'info', text: 'Pick the template this step calls.' } }
        return add(state, entry, place)
      }
      case 'pick': {
        const place = state.picking ?? {}
        let uid: string | null = null
        return placed(state, place, [
          () => ({ op: 'addRef', ref: action.ref, at: place.at, lane: place.lane, dag: place.dag, arguments: action.arguments }),
          (_s, prev) => {
            uid = prev?.created?.uid ?? null
            return null
          },
        ], (u) => `Added "${u.split('/').pop()}" (${action.ref.name}/${action.ref.template})`, () => uid)
      }
      case 'cancel-pick':
        return { ...state, picking: undefined, status: null }
      case 'connect': {
        const why = connectionRefusal(currentView(state), action.source, action.target, connectRules(state))
        // The same rules the canvas showed while the edge was drawn; changing the condition of an existing edge is allowed.
        if (why && !(action.condition && /already runs after/.test(why))) return { ...state, status: { tone: 'error', text: why } }
        const r = S.apply(state.session, { op: 'connect', source: action.source, target: action.target, condition: action.condition }, opts)
        return { ...state, session: r.session, connecting: null, status: said(r.result.changes) ?? { tone: 'info', text: `"${action.target}" now runs after "${action.source}"` } }
      }
      case 'disconnect': {
        const r = S.apply(state.session, { op: 'disconnect', source: action.source, target: action.target }, opts)
        const edge = state.edge && state.edge === `${action.source}->${action.target}` ? null : state.edge
        return { ...state, session: r.session, edge, status: said(r.result.changes) ?? { tone: 'info', text: `"${action.target}" no longer waits for "${action.source}"` } }
      }
      case 'reconnect': {
        const { from } = action
        if (from.source === action.source && from.target === action.target) return state
        const e = currentView(state).edges.find((x) => x.source === from.source && x.target === from.target)
        if (!e) return { ...state, status: { tone: 'error', text: 'That connection is no longer there.' } }
        if (e.condition === 'Expression') return { ...state, status: { tone: 'error', text: `"${from.target}" waits on an expression: edit its Depends on as text.` } }
        // Judged against the graph WITHOUT the connection being moved: it is not in the way of its own new place.
        const v = currentView(state)
        const without: View = { ...v, edges: v.edges.filter((x) => x !== e) }
        const why = connectionRefusal(without, action.source, action.target, connectRules(state))
        if (why) return { ...state, status: { tone: 'error', text: why } }
        const condition = e.condition === 'Succeeded' && e.bare ? undefined : e.condition
        const { session } = applySteps(state, [
          () => ({ op: 'disconnect', source: from.source, target: from.target }),
          () => ({ op: 'connect', source: action.source, target: action.target, condition, explicit: e.condition === 'Succeeded' && !e.bare }),
        ])
        return { ...state, session, edge: null, status: { tone: 'info', text: `"${action.target.split('/').pop()}" now runs after "${action.source.split('/').pop()}" instead` } }
      }
      case 'remove': {
        if (action.node) {
          const r = S.apply(state.session, { op: 'removeNode', node: action.node }, opts)
          const v = viewOf(r.session.graph, state.scope)
          const rest = keepIn(v, state.selection)
          return { ...selecting({ ...state, session: r.session }, rest, state.selected === action.node ? null : state.selected), status: said(r.result.changes) }
        }
        const v = currentView(state)
        const uids = state.selection.filter((u) => v.nodes.some((n) => n.uid === u && n.dag))
        if (!uids.length) {
          const e = state.edge ? v.edges.find((x) => x.id === state.edge) : undefined
          if (!e) return state
          if (e.condition === 'Expression') return { ...state, status: { tone: 'error', text: `"${e.target}" waits on an expression: edit its Depends on as text.` } }
          return reduce(state, { type: 'disconnect', source: e.source, target: e.target })
        }
        const { session } = applySteps(state, uids.map((node) => () => ({ op: 'removeNode', node })))
        const text = uids.length === 1 ? `Removed "${uids[0].split('/').pop()}"` : `Removed ${uids.length} steps`
        return { ...state, session, selected: null, selection: [], edge: null, connecting: null, status: { tone: 'info', text } }
      }
      case 'rename': {
        const node = findNode(g, action.node)
        if (!node || node.id === action.to) return state
        const r = S.apply(state.session, { op: 'rename', node: action.node, to: action.to }, opts)
        const to = renamedUid(g, node, action.to)
        const selection = state.selection.map((u) => (u === action.node ? to : u))
        return { ...state, session: r.session, selected: state.selected === action.node ? to : state.selected, selection, status: said(r.result.changes) }
      }
      case 'field': {
        const node = action.node ? findNode(g, action.node) : undefined
        let op: Op | null
        try {
          op = fieldOp(state.session.doc, g, node, action.field, action.raw)
          if (!op) return state.fieldError?.field === action.field.id ? { ...state, fieldError: undefined } : state
          const r = S.apply(state.session, op, opts)
          return { ...state, session: r.session, status: null, fieldError: undefined }
        } catch (e) {
          if (!(e instanceof OpError)) throw e
          return { ...state, status: { tone: 'error', text: e.message }, fieldError: { node: action.node, field: action.field.id, text: e.message } }
        }
      }
      case 'moved': {
        if (!Object.keys(action.positions).length) return state
        const r = S.apply(state.session, { op: 'setPositions', positions: action.positions }, opts)
        return { ...state, session: r.session }
      }
      case 'nudge': {
        const v = currentView(state)
        const uids = state.selection.length ? state.selection : state.selected ? [state.selected] : []
        const positions: Record<string, { x: number; y: number }> = {}
        for (const u of uids) {
          const n = v.nodes.find((x) => x.uid === u)
          if (n) positions[n.uid] = { x: n.position.x + action.dx, y: n.position.y + action.dy }
        }
        if (!Object.keys(positions).length) return state
        const coalesce = action.at === undefined ? undefined : { key: `nudge:${Object.keys(positions).sort().join(',')}`, at: action.at }
        const r = S.apply(state.session, { op: 'setPositions', positions }, opts, coalesce)
        return { ...state, session: r.session }
      }
      case 'select': {
        if (action.node === null) {
          if (!state.selection.length && state.selected === null && state.edge === null && !state.connecting) return state
          return { ...state, selected: null, selection: [], edge: null, connecting: null }
        }
        return selecting(state, toggleIn(state.selection, action.node, Boolean(action.additive)), action.additive ? undefined : action.node)
      }
      case 'select-set':
        return selecting(state, keepIn(currentView(state), action.nodes), action.primary ?? state.selected)
      case 'select-all': {
        const v = currentView(state)
        return { ...selecting(state, v.nodes.map((n) => n.uid), state.selected), status: { tone: 'info', text: `Selected ${v.nodes.length} step${v.nodes.length === 1 ? '' : 's'}` } }
      }
      case 'select-edge':
        // Letting go of a connection leaves the cards as they are (a card click deselects edges AFTER it selects the card).
        if (action.edge === null) return state.edge === null ? state : { ...state, edge: null }
        if (state.edge === action.edge && !state.selection.length) return state
        return { ...state, edge: action.edge, selected: null, selection: [] }
      case 'step': {
        const next = stepFrom(currentView(state), state.selected, action.dir)
        return next ? selecting(state, [next]) : state
      }
      case 'go': {
        if (!state.selected) return reduce(state, { type: 'step', dir: 1 })
        const next = neighbour(currentView(state), state.selected, action.dir)
        return next ? selecting(state, [next]) : state
      }
      case 'connect-start': {
        if (!state.selected) return { ...state, status: { tone: 'error', text: 'Select the step the connection starts from, then press c.' } }
        const from = state.selected.split('/').pop()
        return { ...state, connecting: state.selected, status: { tone: 'info', text: `Connecting from "${from}": move to the step that runs after it (Tab or ⌥+arrows), then press Enter. Esc cancels.` } }
      }
      case 'connect-finish': {
        const source = state.connecting
        if (!source) return state
        if (!state.selected) return { ...state, status: { tone: 'error', text: 'Move to the step that should run after it first.' } }
        const why = connectionRefusal(currentView(state), source, state.selected, connectRules(state))
        if (why) return { ...state, status: { tone: 'error', text: why } }
        return { ...reduce({ ...state, connecting: null }, { type: 'connect', source, target: state.selected }), connecting: null }
      }
      case 'connect-cancel':
        return state.connecting ? { ...state, connecting: null, status: { tone: 'info', text: 'Connection cancelled' } } : state
      case 'duplicate': {
        const clip = copyText(state)
        if (!clip) return { ...state, status: { tone: 'error', text: 'Select a step to duplicate.' } }
        return pasteInto(state, clip, PASTE_OFFSET)
      }
      case 'align':
      case 'distribute': {
        const v = currentView(state)
        const rects = v.nodes.filter((n) => state.selection.includes(n.uid)).map(rectOf)
        const positions = action.type === 'align' ? alignSelection(rects, action.how) : distributeSelection(rects, action.axis)
        if (!Object.keys(positions).length) {
          return { ...state, status: { tone: 'error', text: action.type === 'align' ? 'Select two or more steps to align.' : 'Select three or more steps to distribute.' } }
        }
        const r = S.apply(state.session, { op: 'setPositions', positions }, opts)
        return { ...state, session: r.session, status: { tone: 'info', text: action.type === 'align' ? `Aligned ${rects.length} steps (${action.how})` : `Spaced ${rects.length} steps evenly` } }
      }
      case 'group': {
        const uids = state.selection.length ? state.selection : state.selected ? [state.selected] : []
        if (!uids.length) return { ...state, status: { tone: 'error', text: 'Select the steps to group first.' } }
        const r = S.apply(state.session, { op: 'groupNodes', nodes: [...uids], name: action.name }, opts)
        const uid = r.result.created?.uid
        return selecting({ ...state, session: r.session, status: said(r.result.changes) }, uid ? [uid] : [])
      }
      case 'open': {
        const v = viewOf(g, action.scope)
        if (action.scope && v.scope !== action.scope) return { ...state, status: { tone: 'error', text: `There is no sub-flow "${action.scope}" to open.` } }
        // Backing out selects the sub-flow card that was open, so focus lands where the person was.
        const back = state.scope ? v.nodes.find((n) => n.group?.template === state.scope) : undefined
        const selection = back ? [back.uid] : []
        const parent = action.scope && v.trail.length ? v.trail[v.trail.length - 1] : undefined
        return {
          ...state,
          scope: v.scope,
          selected: selection[0] ?? null,
          selection,
          edge: null,
          connecting: null,
          status: { tone: 'info', text: v.scope ? `Opened the sub-flow "${parent?.id ?? v.scope}"` : 'Back to the whole workflow' },
        }
      }
      case 'reveal':
        return { ...state, reveal: { uids: action.uids, nonce: (state.reveal?.nonce ?? 0) + 1 } }
      case 'quick-fix':
      case 'edge-fix': {
        const fix = action.type === 'quick-fix'
          ? engine(state).quickFixes(state.session, action.diagnostic, opts).find((f) => f.id === action.fix)
          : connectionProblems(state).find((p) => p.id === action.edge)?.fixes.find((f) => f.id === action.fix)
        if (!fix) return { ...state, status: { tone: 'error', text: 'That fix no longer applies: the document has changed.' } }
        const { session } = applySteps(state, fix.ops.map((op) => () => op))
        const scope = viewOf(session.graph, state.scope).scope
        return { ...selecting({ ...state, session, scope }, keepIn(viewOf(session.graph, scope), state.selection), state.selected), status: { tone: 'info', text: `Fixed: ${fix.label}` } }
      }
      case 'undo':
      case 'redo': {
        const session = action.type === 'undo' ? S.undo(state.session, opts) : S.redo(state.session, opts)
        if (session === state.session) return { ...state, status: null }
        const scope = viewOf(session.graph, state.scope).scope
        const changed = changedCards(state.session, session, scope)
        const base = { ...state, session, scope, status: { tone: 'info' as const, text: action.type === 'undo' ? 'Undone' : 'Redone' } }
        if (changed.length) return { ...selecting(base, changed), reveal: { uids: changed, nonce: (state.reveal?.nonce ?? 0) + 1 } }
        return selecting(base, keepIn(viewOf(session.graph, scope), state.selection), state.selected)
      }
      case 'tidy': {
        const v = currentView(state)
        const known = new Set(v.nodes.map((n) => n.uid))
        // Only cards still on the canvas: the person may have edited while the layout ran.
        const positions = Object.fromEntries(Object.entries(action.positions).filter(([uid]) => known.has(uid)))
        if (!Object.keys(positions).length) return state
        const r = S.apply(state.session, { op: 'setPositions', positions }, opts)
        const n = Object.keys(positions).length
        const how = action.engine === 'elk' ? 'ELK layered' : `the built-in layout${action.reason ? `: ELK was not available (${action.reason})` : ''}`
        return { ...state, session: r.session, status: { tone: 'info', text: `Tidied ${n} step${n === 1 ? '' : 's'} (${how})` } }
      }
      case 'layout': {
        const r = S.apply(state.session, { op: 'autoLayout' }, opts)
        return { ...state, session: r.session, status: said(r.result.changes) }
      }
      case 'text': {
        if (action.text === S.text(state.session)) return state
        const session = S.editText(state.session, action.text, opts)
        const scope = viewOf(session.graph, state.scope).scope
        return { ...selecting({ ...state, session, scope }, keepIn(viewOf(session.graph, scope), state.selection), state.selected), status: null }
      }
      case 'convert': {
        const r = S.apply(state.session, { op: 'convertStepsToDag' }, opts)
        return { ...state, session: r.session, status: said(r.result.changes) }
      }
      case 'wrap': {
        const r = S.apply(state.session, { op: 'wrapEntry' }, opts)
        return { ...state, session: r.session, status: said(r.result.changes) }
      }
      case 'paste':
        return pasteInto(state, action.text, PASTE_OFFSET)
      case 'catalogue': {
        // Re-open the same text with the new catalogue, keeping undo and the baseline.
        const fresh = S.open(S.text(state.session), action.opts)
        return { ...state, opts: action.opts, session: { ...state.session, graph: fresh.graph, frozen: fresh.frozen } }
      }
      case 'saved':
        return { ...state, session: S.markSaved(state.session) }
      case 'status':
        return { ...state, status: action.status }
    }
  } catch (e) {
    return refused(state, e)
  }
}

/* ─────────────────────────── what the page may offer ─────────────────────────── */

/**
 * Level A plus what only the designer can see — the engine's
 * (`EngineAdapter.validateLocal`; for Argo, a catalogue step whose REQUIRED
 * input was left empty).
 */
export function designerDiagnostics(state: DesignerState): Diagnostic[] {
  return engine(state).validateLocal(state.session, state.opts, state.session.frozen)
}

/** Why test run is not offered right now, or null when it is (§6.7: no errors; the engine's rule). */
export function testRunBlocker(state: DesignerState): string | null {
  return engine(state).testRun.blocker({ ...state.session, frozen: state.session.frozen }, designerDiagnostics(state))
}

/* ─────────────────────────── problems on cards and connections (design 0029 §9 #11) ─────────────────────────── */

/** A card's problems, each with the repairs that apply to it now. */
export function cardProblems(state: DesignerState, uid: string, diagnostics: readonly Diagnostic[] = designerDiagnostics(state)): Array<{ diagnostic: Diagnostic; fixes: QuickFix[] }> {
  const node = findNode(state.session.graph, uid)
  if (!node) return []
  const e = engine(state)
  return diagnostics
    .filter((d) => (d.task ? d.task.uid === uid : node.template.local !== undefined && d.template === node.template.local))
    .map((diagnostic) => ({ diagnostic, fixes: state.session.frozen ? [] : e.quickFixes(state.session, diagnostic, state.opts) }))
}

/** Problems drawn on the connections of the view: wrong ones that exist, and needed ones that do not. */
export function connectionProblems(state: DesignerState, diagnostics: readonly Diagnostic[] = designerDiagnostics(state)): EdgeProblem[] {
  if (state.session.frozen) return []
  return engine(state).edgeProblems(state.session, diagnostics, currentView(state).nodes)
}
