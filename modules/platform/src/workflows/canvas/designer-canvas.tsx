import { createContext, type DragEvent, memo, type MutableRefObject, type ReactNode, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  type Connection,
  ConnectionLineType,
  Controls,
  type Edge,
  type EdgeChangeset,
  EdgeLabelRenderer,
  type EdgeProps,
  getSmoothStepPath,
  Handle,
  MarkerType,
  MiniMap,
  type Node,
  type NodeChangeset,
  type NodeProps,
  NodeToolbar,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  SelectionMode,
  useConnection,
  useReactFlow,
  useReactFlowStoreApi,
  useViewportStore,
  ViewportPortal,
} from '@xyflow/react'
import { cn } from '@adhar/utils'
import { chromeRules, ensureFlowCss } from '../../components/flow-css.ts'
import type { WfDoc } from '../model/doc.ts'
import type { EdgeProblem, QuickFix } from '../model/engine.ts'
import type { Diagnostic } from '../model/validate.ts'
import { CONDITIONS, type Condition } from '../model/depends.ts'
import type { DesignerGraph } from '../model/project.ts'
import { COL_GAP, ROW_GAP } from '../model/project.ts'
import { type AlignHow, type AlignIndex, alignRect, buildAlignIndex, type Guide } from './align.ts'
import { animate, movedBetween, prefersReducedMotion } from './animate.ts'
import { cssString, gestureRules, SCOPE, staticRules } from './canvas-css.ts'
import { type ConnectOptions, connectionRefusal, validSources, validTargets } from './connect-rules.ts'
import { type Action, dropCorner, GRID } from './designer-state.ts'
import { indexById, moveTogether, patchPositions, type Transient } from './drag.ts'
import { type DropAim, dropAim } from './drop.ts'
import { type CardData, FlowCache, type ProblemEdgeData, toFlow, withProblems } from './flow-model.ts'
import { KindTile } from './glyph.tsx'
import { KIND_LOOK } from './kind-look.ts'
import { COMPACT_BELOW, showMinimap, virtualise } from './lod.ts'
import { MIME, paletteDrag } from './mime.ts'
import { CARD_H, CARD_W, lineage, lineageEdges, type View, viewOf } from './selection.ts'

/**
 * The designer's canvas, EDIT mode (design 0026 §6.8, W2-C2; the builder
 * upgrade of design 0029 §9). The only file of the designer that imports
 * @xyflow; `views/designer.tsx` loads it with React.lazy, so the overview, the
 * lists and the designer's own shell carry no React Flow (W1 acceptance 5,
 * `chunks_test.ts`).
 *
 * Controlled: nodes and edges come from the projection through `toFlow`,
 * which hands back the same objects for every card that did not change — so a
 * pan re-renders nothing and an edit re-renders the cards it touched
 * (acceptance 7, `flow-model_test.ts`). While cards are dragged or animated
 * their positions live in a TRANSIENT map patched onto that array by index
 * (`drag.ts`): only the moving cards get new objects, the document hears about
 * a drag once, on drag END, and alignment against the other cards is a binary
 * search per frame (`align.ts`).
 *
 * Gestures the canvas turns into actions (`designer-state.ts`): drop (with a
 * ghost preview; onto a connection inserts, beside a card connects, onto a
 * sub-flow adds inside), drag with guides, draw / re-attach a connection
 * (valid cards lit, the reason for a refusal shown at the pointer), marquee
 * and ⇧-click selection, double-click to open a sub-flow, and the selection
 * toolbar (align, distribute, duplicate, group, remove).
 */

export { MIME }

export interface CanvasCommands {
  fit?(): void
  zoomIn?(): void
  zoomOut?(): void
  zoomReset?(): void
  /** Move keyboard focus past the canvas (Tab at the last card), forwards or backwards. */
  leave?(dir: 1 | -1): void
}

export interface DesignerCanvasProps {
  graph: DesignerGraph
  doc: WfDoc
  frozen: boolean
  /** The primary selected card. */
  selected: string | null
  /** Every selected card (primary included). */
  selection?: readonly string[]
  /** The selected connection's id. */
  edge?: string | null
  /** The sub-flow opened on the canvas. */
  scope?: string | null
  /** Keyboard connection in progress from this card. */
  connecting?: string | null
  reveal?: { uids: string[]; nonce: number }
  /** The person's minimap toggle. */
  minimap?: boolean
  /** The connection rules here (the engine's included, `designer-state.ts` `connectRules`); default: the DAG rules alone. */
  connectOptions?: ConnectOptions
  /** A card's problems with their quick fixes (`designer-state.ts` `cardProblems`), asked when its popover opens. */
  problemsOf?(uid: string): Array<{ diagnostic: Diagnostic; fixes: QuickFix[] }>
  /** Problems drawn on connections (`designer-state.ts` `connectionProblems`). */
  edgeProblems?: readonly EdgeProblem[]
  dispatch(a: Action): void
  commands: MutableRefObject<CanvasCommands>
  height?: number | string
  className?: string
}

type CardNode = Node<CardData, 'card'>
type DependsEdge = Edge<ProblemEdgeData & { onRemove?(source: string, target: string): void; onProblem?(id: string): void }, 'depends'>
type Point = { x: number; y: number }

const EMPTY: Transient = new Map()
const RULES = `${chromeRules(SCOPE)}${staticRules()}`

/* ─────────────────────────── the card ─────────────────────────── */

/** What a card may ask of the canvas without carrying a callback in its data (which would rebuild every card). */
const CardActions = createContext<{ showProblems(uid: string): void }>({ showProblems() {} })

function Chip({ children, title }: { children: ReactNode; title: string }) {
  return <span title={title} className="rounded bg-surface-sunken px-1 py-px font-mono text-[10px] leading-tight text-content-muted">{children}</span>
}

const Card = memo(function Card({ data }: NodeProps<CardNode>) {
  const { node, subtitle, errors, warnings, problem, selected, editable, openable } = data
  const look = KIND_LOOK[node.kind]
  const b = node.badges
  const actions = useContext(CardActions)
  const count = errors || warnings
  return (
    <div
      className={cn(
        'wf-card relative flex h-[72px] w-[248px] items-center gap-2.5 rounded-xl border bg-surface-raised px-3 text-left shadow-sm',
        selected ? 'border-brand-500 shadow-md ring-2 ring-brand-500/40' : 'border-edge-default hover:shadow-md',
        errors ? 'border-rose-500/70' : warnings ? 'border-amber-500/60' : '',
        node.lane === 'exit' && 'border-dashed',
      )}
      title={problem ?? (openable ? 'Double-click (or press o) to open this sub-flow' : undefined)}
    >
      <Handle type="target" position={Position.Left} isConnectable={editable} aria-label={`Connect into ${node.id}`} />
      <KindTile look={look} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] font-semibold text-content" title={node.id}>{node.id}</div>
        <div className="wf-detail truncate font-mono text-[11px] text-content-subtle" title={subtitle ?? node.title}>{subtitle ?? node.title ?? look.label}</div>
      </div>
      <div className="wf-detail flex shrink-0 flex-col items-end gap-0.5">
        {count
          ? (
            <button
              type="button"
              className={cn(
                'nodrag nopan rounded px-1 text-[10px] font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500',
                errors ? 'bg-rose-500/15 text-rose-700 hover:bg-rose-500/25 dark:text-rose-300' : 'bg-amber-500/15 text-amber-800 hover:bg-amber-500/25 dark:text-amber-300',
              )}
              title={problem}
              aria-label={`${count} ${errors ? 'error' : 'warning'}${count === 1 ? '' : 's'} on ${node.id}: show them and their fixes`}
              onClick={(e) => {
                e.stopPropagation()
                actions.showProblems(node.uid)
              }}
            >
              {count} {errors ? 'error' : 'warning'}{count === 1 ? '' : 's'}
            </button>
          )
          : null}
        {b.retry ? <Chip title={`retried up to ${b.retry} times`}>×{b.retry}</Chip> : null}
        {b.timeout ? <Chip title={`time limit ${b.timeout}`}>⏱</Chip> : null}
        {b.when ? <Chip title={`when: ${b.when}`}>when</Chip> : null}
        {b.fanOut ? <Chip title={`fan-out (${b.fanOut})`}>×N</Chip> : null}
        {b.hooks ? <Chip title={`${b.hooks} hook${b.hooks === 1 ? '' : 's'}`}>hooks</Chip> : null}
        {b.expression ? <Chip title="depends is an expression">ƒ</Chip> : null}
        {b.compensate ? <Chip title={`undone by "${b.compensate}" if a later step fails`}>↩ undo</Chip> : null}
        {node.group ? <Chip title={`${node.group.nodes.length} steps inside${openable ? ' — double-click to open' : ''}`}>{node.group.nodes.length} ↗</Chip> : null}
        {node.lane === 'exit' ? <Chip title="runs when the workflow ends">exit</Chip> : null}
      </div>
      <Handle type="source" position={Position.Right} isConnectable={editable} aria-label={`Connect from ${node.id}`} />
    </div>
  )
})

/* ─────────────────────────── the edge ─────────────────────────── */

function DependsLine({ id, source, target, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, markerEnd, deletable }: EdgeProps<DependsEdge>) {
  const [path, labelX, labelY] = getSmoothStepPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, borderRadius: 10 })
  const look = data?.look ?? { stroke: '#94a3b8' }
  const p = data?.problem
  return (
    <>
      <BaseEdge id={id} path={path} markerEnd={markerEnd} style={{ stroke: look.stroke, strokeWidth: p ? 2 : 1.5, strokeDasharray: look.dash }} />
      {p
        ? (
          <EdgeLabelRenderer>
            <button
              type="button"
              className={cn(
                'nodrag nopan absolute flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-[11px] font-bold text-white shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500',
                p.level === 'error' ? 'bg-rose-600' : 'bg-amber-500',
              )}
              style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY - (look.label || deletable ? 16 : 0)}px)`, pointerEvents: 'all' }}
              title={p.message}
              aria-label={`${p.missing ? 'Missing connection' : 'Problem on the connection'} from ${source.split('/').pop()} to ${target.split('/').pop()}: ${p.message} Show the fix.`}
              onClick={() => data?.onProblem?.(p.id)}
            >
              !
            </button>
          </EdgeLabelRenderer>
        )
        : null}
      {!p?.missing && (look.label || deletable) ? (
        <EdgeLabelRenderer>
          <div
            className="wf-edge-label nodrag nopan group absolute flex items-center gap-1 rounded bg-surface-raised px-1 font-mono text-[10px] text-content-muted ring-1 ring-edge-subtle"
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`, pointerEvents: 'all' }}
          >
            {look.label ? <span>{look.label}</span> : null}
            {deletable && data?.onRemove ? (
              <button
                type="button"
                className="rounded px-0.5 text-content-subtle opacity-40 hover:bg-rose-500/10 hover:text-rose-600 hover:opacity-100 focus-visible:opacity-100 group-hover:opacity-100"
                aria-label={`Remove the connection from ${source} to ${target}`}
                title="Remove this connection"
                onClick={() => data.onRemove?.(source, target)}
              >
                ×
              </button>
            ) : null}
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  )
}

const nodeTypes = { card: Card }
const edgeTypes = { depends: DependsLine }

/**
 * The margin "fit view" leaves around the graph. React Flow 12 took a bare 0.2 as
 * "the graph fills 1/1.2 of the view"; React Flow 13 reads a bare number as PIXELS,
 * so the same framing is now spelled as a share of the view per side: 0.2 / 2.4 ≈ 8%.
 */
export const FIT_PADDING = '8%'

/* ─────────────────────────── overlays ─────────────────────────── */

/** Alignment guides of the drag in progress (only this re-renders with the zoom). */
function Guides({ guides }: { guides: readonly Guide[] }) {
  const zoom = useViewportStore((s) => s.transform[2])
  if (!guides.length) return null
  const t = Math.max(1, 1 / zoom)
  return (
    <ViewportPortal>
      {guides.map((g, i) =>
        g.axis === 'x'
          ? <div key={i} className="wf-guide" style={{ left: g.at - t / 2, top: g.from, width: t, height: g.to - g.from, opacity: g.kind === 'gap' ? 0.5 : 1 }} />
          : <div key={i} className="wf-guide" style={{ top: g.at - t / 2, left: g.from, height: t, width: g.to - g.from, opacity: g.kind === 'gap' ? 0.5 : 1 }} />
      )}
    </ViewportPortal>
  )
}

/** Why the card under a connection being drawn refuses it, next to the pointer. */
function ConnectHint({ view, rules }: { view: View; rules: ConnectOptions }) {
  const c = useConnection()
  if (!c.inProgress || !c.toNode || !c.fromNode) return null
  const fromTarget = c.fromHandle?.type === 'target'
  const [s, t] = fromTarget ? [c.toNode.id, c.fromNode.id] : [c.fromNode.id, c.toNode.id]
  const why = connectionRefusal(view, s, t, rules)
  return (
    <ViewportPortal>
      <div
        role="status"
        className={cn(
          'pointer-events-none absolute max-w-xs rounded-md px-2 py-1 text-[11px] font-medium shadow-md',
          why ? 'bg-rose-600 text-white' : 'bg-brand-600 text-white',
        )}
        style={{ transform: `translate(${c.to.x + 14}px, ${c.to.y + 14}px)` }}
      >
        {why ? `Can't connect: ${why}` : `Release: "${t.split('/').pop()}" runs after "${s.split('/').pop()}"`}
      </div>
    </ViewportPortal>
  )
}

const TB = 'inline-flex h-7 min-w-7 items-center justify-center rounded-md px-1.5 text-[11px] font-medium text-content-muted hover:bg-surface-sunken hover:text-content focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500'

function ToolButton({ label, onClick, children, danger }: { label: string; onClick(): void; children: ReactNode; danger?: boolean }) {
  return (
    <button type="button" className={cn(TB, danger && 'hover:bg-rose-500/10 hover:text-rose-600')} aria-label={label} title={label} onClick={onClick}>
      {children}
    </button>
  )
}

const ALIGNS: Array<{ how: AlignHow; label: string; glyph: string }> = [
  { how: 'left', label: 'Align left edges', glyph: '⇤' },
  { how: 'center', label: 'Align centres', glyph: '↔' },
  { how: 'right', label: 'Align right edges', glyph: '⇥' },
  { how: 'top', label: 'Align tops', glyph: '⤒' },
  { how: 'middle', label: 'Align middles', glyph: '↕' },
  { how: 'bottom', label: 'Align bottoms', glyph: '⤓' },
]

/** A card's or a connection's problems, each with its one-click fixes (design 0029 §9 #11). */
function ProblemList({ title, items, editable, onClose, returnFocus }: { title: string; items: Array<{ level: Diagnostic['level']; message: string; fixes: QuickFix[]; apply(f: QuickFix): void }>; editable: boolean; onClose(): void; returnFocus(): void }) {
  const first = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    // Focus moves in; on closing it goes back to what opened it — or, when a fix removed that (a "!" on a repaired
    // connection), to the canvas, so the keyboard (⌘Z to undo the fix) keeps working.
    const opener = document.activeElement as HTMLElement | null
    first.current?.focus({ preventScroll: true })
    return () => {
      // After the browser has moved focus off the removed popover (it does so to <body>), not before.
      setTimeout(() => {
        const active = document.activeElement
        if (active && active !== document.body) return
        if (opener?.isConnected) opener.focus({ preventScroll: true })
        else returnFocus()
      }, 0)
    }
  }, [])
  return (
    <div
      role="dialog"
      aria-label={title}
      className="nodrag nopan w-80 max-w-[calc(100vw-2rem)] space-y-2 rounded-lg border border-edge-default bg-surface-raised p-2.5 text-xs shadow-lg"
      onKeyDown={(e) => {
        // Esc closes this, and only this: it must not also clear the selection behind it.
        if (e.key === 'Escape') {
          e.stopPropagation()
          onClose()
        }
      }}
    >
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-semibold text-content">{title}</span>
        <button ref={first} type="button" className={TB} aria-label="Close" onClick={onClose}>✕</button>
      </div>
      <ul className="space-y-2">
        {items.map((it, i) => (
          <li key={i} className="space-y-1">
            <div className="flex gap-1.5">
              <span className={cn('mt-px shrink-0 rounded px-1 text-[10px] font-semibold uppercase', it.level === 'error' ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300' : it.level === 'warning' ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300' : 'bg-surface-sunken text-content-muted')}>{it.level}</span>
              <span className="text-content">{it.message}</span>
            </div>
            {it.fixes.length && editable
              ? (
                <div className="flex flex-wrap gap-1 pl-1">
                  {it.fixes.map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      className="rounded-md border border-brand-500/40 bg-brand-500/5 px-2 py-0.5 text-[11px] font-medium text-brand-700 hover:bg-brand-500/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 dark:text-brand-300"
                      onClick={() => {
                        it.apply(f)
                        onClose()
                      }}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              )
              : it.fixes.length ? null : <p className="pl-1 text-[11px] text-content-subtle">No automatic fix: edit it in the inspector or the YAML.</p>}
          </li>
        ))}
      </ul>
    </div>
  )
}

/* ─────────────────────────── the canvas ─────────────────────────── */

export function DesignerCanvas(props: DesignerCanvasProps) {
  ensureFlowCss(SCOPE, RULES)
  return (
    <ReactFlowProvider>
      <Inner {...props} />
    </ReactFlowProvider>
  )
}

export default DesignerCanvas

/** The next focusable element after (or before) `root`, for leaving the canvas by keyboard. */
function focusPast(root: HTMLElement, dir: 1 | -1): void {
  const all = [...document.querySelectorAll<HTMLElement>('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])')]
    .filter((el) => !root.contains(el) && el.offsetParent !== null)
  const after = all.filter((el) => (root.compareDocumentPosition(el) & (dir === 1 ? Node.DOCUMENT_POSITION_FOLLOWING : Node.DOCUMENT_POSITION_PRECEDING)) !== 0)
  ;(dir === 1 ? after[0] : after[after.length - 1])?.focus()
}

function Inner({ graph, doc, frozen, selected, selection = [], edge = null, scope = null, connecting = null, reveal, minimap = true, connectOptions, problemsOf, edgeProblems, dispatch, commands, height = '100%', className }: DesignerCanvasProps) {
  const flow = useReactFlow<CardNode, DependsEdge>()
  const root = useRef<HTMLDivElement | null>(null)
  const view = useMemo(() => viewOf(graph, scope), [graph, scope])
  const selSet = useMemo(() => new Set(selection.length ? selection : selected ? [selected] : []), [selection, selected])
  const cache = useRef(new FlowCache())
  const base = useMemo(() => toFlow(graph, doc, selSet, cache.current, { frozen, scope: view.scope }), [graph, doc, selSet, frozen, view.scope])
  const index = useMemo(() => indexById(base.nodes), [base.nodes])
  const editable = view.editable && !frozen
  const rules = useMemo<ConnectOptions>(() => connectOptions ?? { frozen }, [connectOptions, frozen])

  // Positions of cards being dragged or animated, patched onto the projection's array by index.
  const [transient, setTransient] = useState<Transient>(EMPTY)
  const transientRef = useRef(transient)
  transientRef.current = transient
  const nodes = useMemo(() => patchPositions(base.nodes, index, transient).nodes as unknown as CardNode[], [base.nodes, index, transient])

  /* ── motion: an auto-layout, an undo, a YAML edit glide instead of jumping (animate.ts) ── */
  const drawn = useRef(new Map<string, Point>())
  const drag = useRef<{ primary: string; ids: string[]; origin: Map<string, Point>; index: AlignIndex } | null>(null)
  const cancelAnim = useRef<() => void>(() => {})
  useLayoutEffect(() => {
    if (drag.current || !drawn.current.size) return
    const { from, to } = movedBetween(drawn.current, base.nodes)
    if (!from.size) return
    cancelAnim.current()
    cancelAnim.current = animate(from, to, (p, done) => setTransient(done ? EMPTY : p), { reduced: prefersReducedMotion() })
  }, [base.nodes])
  useLayoutEffect(() => {
    if (drag.current) return
    const m = new Map<string, Point>()
    for (const n of nodes) m.set(n.id, n.position)
    drawn.current = m
  }, [nodes])
  useEffect(() => () => cancelAnim.current(), [])

  /* ── problems: a card's popover, a connection's fix (design 0029 §9 #11) ── */
  const [problemsFor, setProblemsFor] = useState<string | null>(null)
  const [edgeProblemOpen, setEdgeProblemOpen] = useState<string | null>(null)
  const focusCanvas = useCallback(() => root.current?.focus({ preventScroll: true }), [])
  const cardActions = useMemo(() => ({ showProblems: (uid: string) => setProblemsFor((p) => (p === uid ? null : uid)) }), [])
  const openProblems = problemsFor && problemsOf ? problemsOf(problemsFor) : []
  const openEdgeProblem = edgeProblemOpen ? edgeProblems?.find((p) => p.id === edgeProblemOpen) : undefined
  // A card that is no longer there (removed, renamed by a fix) closes its popover.
  useEffect(() => {
    if (problemsFor && !index.has(problemsFor)) setProblemsFor(null)
  }, [problemsFor, index])

  /* ── edges: stable wrappers; the selected connection marked ── */
  const onRemove = useCallback((source: string, target: string) => dispatch({ type: 'disconnect', source, target }), [dispatch])
  const wrapped = useRef(new WeakMap<object, DependsEdge>())
  const edges = useMemo(() => {
    const out = base.edges.map((e) => {
      let w = wrapped.current.get(e)
      if (!w) {
        w = { ...(e as unknown as DependsEdge), markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16, color: e.markerEnd.color }, data: { ...e.data, onRemove } }
        wrapped.current.set(e, w)
      }
      return w
    })
    const i = edge ? out.findIndex((e) => e.id === edge) : -1
    if (i >= 0) out[i] = { ...out[i], selected: true }
    if (!edgeProblems?.length) return out
    // Problems on connections: a coloured line with a "!" that opens the fix (flow-model.ts withProblems).
    return withProblems(out as unknown as Parameters<typeof withProblems>[0], edgeProblems).map((e) =>
      e.data.problem ? { ...(e as unknown as DependsEdge), markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16, color: e.markerEnd.color }, data: { ...e.data, onRemove, onProblem: setEdgeProblemOpen } } : (e as unknown as DependsEdge)
    )
  }, [base.edges, onRemove, edge, edgeProblems])

  /* ── commands the page's toolbar and keys call ── */
  useEffect(() => {
    const d = () => (prefersReducedMotion() ? 0 : 180)
    commands.current = {
      fit: () => void flow.fitView({ padding: FIT_PADDING, maxZoom: 1.1, duration: d() }),
      zoomIn: () => void flow.zoomIn({ duration: d() }),
      zoomOut: () => void flow.zoomOut({ duration: d() }),
      zoomReset: () => void flow.zoomTo(1, { duration: d() }),
      leave: (dir) => root.current && focusPast(root.current, dir),
    }
  }, [flow, commands])

  /** Pan (keeping the zoom) so these cards are on screen, when any is not. */
  const bringIntoView = useCallback((ids: readonly string[]) => {
    const el = root.current
    const pts = ids.map((id) => nodes[index.get(id) ?? -1]?.position).filter((p): p is Point => Boolean(p))
    if (!el || !pts.length) return
    const { x, y, zoom } = flow.getViewport()
    const w = el.clientWidth, h = el.clientHeight
    const off = pts.some((p) => p.x * zoom + x < 0 || p.y * zoom + y < 0 || (p.x + CARD_W) * zoom + x > w || (p.y + CARD_H) * zoom + y > h)
    if (!off) return
    const minX = Math.min(...pts.map((p) => p.x)), maxX = Math.max(...pts.map((p) => p.x + CARD_W))
    const minY = Math.min(...pts.map((p) => p.y)), maxY = Math.max(...pts.map((p) => p.y + CARD_H))
    void flow.setCenter((minX + maxX) / 2, (minY + maxY) / 2, { zoom, duration: prefersReducedMotion() ? 0 : 180 })
  }, [flow, nodes, index])

  // Undo and a diagnostic click: show the cards and pulse them once.
  useEffect(() => {
    if (!reveal || !root.current) return
    const ids = reveal.uids.filter((id) => index.has(id))
    bringIntoView(ids)
    const els: HTMLElement[] = []
    for (const id of ids.slice(0, 50)) {
      const el = root.current.querySelector<HTMLElement>(`.react-flow__node[data-id=${cssString(id)}]`)
      if (!el) continue
      el.classList.remove('wf-pulse')
      void el.offsetWidth
      el.classList.add('wf-pulse')
      els.push(el)
    }
    const t = setTimeout(() => els.forEach((el) => el.classList.remove('wf-pulse')), 700)
    return () => clearTimeout(t)
    // Only a new reveal request moves the view, not every edit.
  }, [reveal?.nonce])

  // Keyboard selection moves focus with it, so a screen reader reads the card and the next key acts on it.
  useEffect(() => {
    const el = root.current
    if (!selected || !el) return
    const active = document.activeElement
    if (!active || !el.contains(active)) return
    const card = el.querySelector<HTMLElement>(`.react-flow__node[data-id=${cssString(selected)}]`)
    if (card && card !== active) card.focus({ preventScroll: true })
    bringIntoView([selected])
  }, [selected])

  /* ── drag with guides and grid (align.ts) ── */
  const [guides, setGuides] = useState<Guide[]>([])
  const [dragging, setDragging] = useState(false)
  const onNodeDragStart = useCallback((_e: unknown, node: CardNode, dragged: CardNode[]) => {
    cancelAnim.current()
    const ids = (dragged.length ? dragged : [node]).map((n) => n.id)
    const moving = new Set(ids)
    const origin = new Map<string, Point>()
    const rects: Array<{ x: number; y: number; w: number; h: number }> = []
    for (const n of nodes) {
      if (moving.has(n.id)) origin.set(n.id, n.position)
      else rects.push({ x: n.position.x, y: n.position.y, w: CARD_W, h: CARD_H })
    }
    drag.current = { primary: node.id, ids, origin, index: buildAlignIndex(rects, { colGap: COL_GAP, rowGap: ROW_GAP }) }
    setHover(null)
    setDragging(true)
  }, [nodes])

  const onNodesChange = useCallback((changes: NodeChangeset<CardNode>) => {
    let primary: Point | undefined
    let selectionChanged = false
    let added: string | undefined
    const next = new Set(selSet)
    const d = drag.current
    for (const c of changes) {
      if (c.type === 'position' && c.dragging && c.position && d && c.id === d.primary) primary = c.position
      // Keyboard (Enter/Space on a focused card), a click and a marquee all arrive as select changes.
      if (c.type === 'select') {
        selectionChanged = true
        if (c.selected) {
          next.add(c.id)
          added = c.id
        } else next.delete(c.id)
      }
    }
    if (primary && d) {
      const o = d.origin.get(d.primary)!
      const a = alignRect(d.index, { x: primary.x, y: primary.y, w: CARD_W, h: CARD_H }, { grid: GRID })
      setTransient(moveTogether(d.ids, d.origin, a.x - o.x, a.y - o.y))
      setGuides((g) => (g.length === a.guides.length && g.every((x, i) => x.at === a.guides[i].at && x.axis === a.guides[i].axis && x.from === a.guides[i].from && x.to === a.guides[i].to) ? g : a.guides))
    }
    if (selectionChanged) dispatch({ type: 'select-set', nodes: [...next], primary: added })
  }, [dispatch, selSet])

  const onNodeDragStop = useCallback(() => {
    const d = drag.current
    drag.current = null
    setDragging(false)
    setGuides([])
    if (!d) return
    const positions: Record<string, Point> = {}
    for (const id of d.ids) {
      const p = transientRef.current.get(id)
      if (p) positions[id] = { x: Math.round(p.x), y: Math.round(p.y) }
    }
    // The cards are already where they will be: nothing should glide back.
    for (const [id, p] of Object.entries(positions)) drawn.current.set(id, p)
    setTransient(EMPTY)
    dispatch({ type: 'moved', positions })
  }, [dispatch])

  const onNodeClick = useCallback((e: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }, n: CardNode) => {
    // A plain click on a card that is part of a selection selects just that card (a drag would have moved them all).
    if (!e.shiftKey && !e.metaKey && !e.ctrlKey) dispatch({ type: 'select', node: n.id })
  }, [dispatch])

  const store = useReactFlowStoreApi()
  const onEdgesChange = useCallback((changes: EdgeChangeset<DependsEdge>) => {
    // A marquee also selects the connections of the cards inside it: the selection is the cards, not those.
    if (store.selectionStore.getState().userSelectionRect) return
    for (const c of changes) {
      if (c.type !== 'select') continue
      if (c.selected) dispatch({ type: 'select-edge', edge: c.id })
      else if (c.id === edge) dispatch({ type: 'select-edge', edge: null })
    }
  }, [dispatch, edge, store])

  /* ── connections: what may be drawn, lit while drawing (connect-rules.ts) ── */
  const [connectFrom, setConnectFrom] = useState<{ id: string; type: 'source' | 'target' } | null>(null)
  const valid = useMemo(() => {
    if (connectFrom) return connectFrom.type === 'source' ? validTargets(view, connectFrom.id, rules) : validSources(view, connectFrom.id, rules)
    if (connecting) return validTargets(view, connecting, rules)
    return null
  }, [connectFrom, connecting, view, rules])
  const isValidConnection = useCallback((c: Connection | Edge) => connectionRefusal(view, c.source, c.target, rules) === null, [view, rules])

  // Shift held when the connection was started: ask for the condition (§6.8).
  const shiftAtStart = useRef(false)
  const [asking, setAsking] = useState<{ source: string; target: string } | null>(null)
  const onConnect = useCallback((c: Connection) => {
    if (!c.source || !c.target) return
    if (shiftAtStart.current) setAsking({ source: c.source, target: c.target })
    else dispatch({ type: 'connect', source: c.source, target: c.target })
  }, [dispatch])
  const onReconnect = useCallback((old: DependsEdge, c: Connection) => {
    if (!c.source || !c.target) return
    dispatch({ type: 'reconnect', from: { source: old.source, target: old.target }, source: c.source, target: c.target })
  }, [dispatch])

  /* ── hover lineage (after a short pause, so crossing cards does not flicker) ── */
  const [hover, setHover] = useState<string | null>(null)
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const onNodeMouseEnter = useCallback((_e: unknown, n: CardNode) => {
    clearTimeout(hoverTimer.current)
    if (drag.current) return
    hoverTimer.current = setTimeout(() => setHover(n.id), 220)
  }, [])
  const onNodeMouseLeave = useCallback(() => {
    clearTimeout(hoverTimer.current)
    setHover(null)
  }, [])
  useEffect(() => () => clearTimeout(hoverTimer.current), [])

  /* ── drop from the palette: a ghost where it lands and what it joins (drop.ts) ── */
  const [ghost, setGhost] = useState<{ corner: Point; aim: DropAim; title: string } | null>(null)
  const pendingOver = useRef<{ x: number; y: number } | null>(null)
  const overFrame = useRef(0)
  const aimAt = useCallback((client: { x: number; y: number }) => {
    const pointer = flow.screenToFlowPosition(client)
    const corner = dropCorner(pointer)
    return { pointer, corner, aim: dropAim(view, pointer, corner, { scale: flow.getZoom(), positions: transientRef.current.size ? transientRef.current : undefined }) }
  }, [flow, view])
  const onDragOver = useCallback((e: DragEvent) => {
    if (!e.dataTransfer.types.includes(MIME)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    if (!editable) return
    pendingOver.current = { x: e.clientX, y: e.clientY }
    if (overFrame.current) return
    // One aim per animation frame, however often the browser fires dragover.
    overFrame.current = requestAnimationFrame(() => {
      overFrame.current = 0
      const p = pendingOver.current
      if (!p) return
      const { corner, aim } = aimAt(p)
      const title = paletteDrag.current?.title ?? 'New step'
      setGhost((g) => (g && g.corner.x === corner.x && g.corner.y === corner.y && g.aim.dag === aim.dag && g.aim.after === aim.after && g.aim.into?.edge === aim.into?.edge && g.title === title ? g : { corner, aim, title }))
    })
  }, [aimAt, editable])
  const clearGhost = useCallback(() => {
    pendingOver.current = null
    cancelAnimationFrame(overFrame.current)
    overFrame.current = 0
    setGhost(null)
  }, [])
  const onDragLeave = useCallback((e: DragEvent) => {
    if (root.current && e.relatedTarget instanceof globalThis.Node && root.current.contains(e.relatedTarget)) return
    clearGhost()
  }, [clearGhost])
  const onDrop = useCallback((e: DragEvent) => {
    const id = e.dataTransfer.getData(MIME)
    clearGhost()
    paletteDrag.current = null
    if (!id) return
    e.preventDefault()
    const { pointer, aim } = aimAt({ x: e.clientX, y: e.clientY })
    dispatch({ type: 'drop', entry: id, at: pointer, dag: aim.dag, after: aim.after, into: aim.into ? { source: aim.into.source, target: aim.into.target } : undefined })
  }, [aimAt, clearGhost, dispatch])
  useEffect(() => () => cancelAnimationFrame(overFrame.current), [])

  /* ── level of detail (lod.ts): one boolean from the zoom, one class on the canvas ── */
  const compact = useViewportStore((s) => s.transform[2] < COMPACT_BELOW)

  /* ── the gesture stylesheet (canvas-css.ts) ── */
  const look = useMemo(() => {
    // The selection stays lit too: dimming a card the person picked reads as "deselected".
    const lin = hover && !valid && !dragging ? { uid: hover, nodes: new Set([...lineage(view, hover).up, ...lineage(view, hover).down, ...selSet]), edges: lineageEdges(view, hover) } : null
    return gestureRules({
      validTargets: valid,
      connectFrom: connectFrom?.id ?? connecting,
      lineage: lin,
      dropEdge: ghost?.aim.into?.edge ?? null,
      dropCard: ghost?.aim.card ?? ghost?.aim.after ?? null,
    })
  }, [valid, connectFrom, connecting, hover, dragging, view, ghost, selSet])

  const single = selSet.size === 1 ? nodes[index.get([...selSet][0]) ?? -1] : undefined
  const connectingName = connecting?.split('/').pop()
  const aimText = ghost ? ghost.aim.into ? `between "${ghost.aim.into.source.split('/').pop()}" and "${ghost.aim.into.target.split('/').pop()}"` : ghost.aim.dag ? `inside "${ghost.aim.dag}"` : ghost.aim.after ? `after "${ghost.aim.after.split('/').pop()}"` : '' : ''

  return (
    <div
      ref={root}
      // Focusable by script only: where focus lands when the control that had it goes away.
      tabIndex={-1}
      data-designer-canvas=""
      className={cn(SCOPE, 'relative h-full overflow-hidden bg-surface-app outline-none', compact && 'wf-compact', className)}
      style={{ height }}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {look ? <style>{look}</style> : null}
      <CardActions.Provider value={cardActions}>
      <ReactFlow<CardNode, DependsEdge>
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        nodesDraggable={editable}
        nodesConnectable={editable}
        edgesReconnectable={editable}
        nodesFocusable
        edgesFocusable
        elementsSelectable
        // Delete is the page's key (it knows the selection and announces the result).
        deleteKeyCode={null}
        // ⇧ or ⌘/Ctrl + click adds a card; dragging on the empty canvas draws a marquee; Space + drag (or the middle button) pans.
        multiSelectionKeyCode={['Shift', 'Meta', 'Control']}
        selectionOnDrag
        selectionMode={SelectionMode.Partial}
        panOnDrag={[1, 2]}
        panOnScroll
        nodeDragThreshold={3}
        // The canvas snaps (grid and guides) itself, once per frame: React Flow's own grid would snap twice.
        snapToGrid={false}
        connectionLineType={ConnectionLineType.SmoothStep}
        connectionRadius={30}
        connectOnClick
        isValidConnection={isValidConnection}
        onlyRenderVisibleElements={virtualise(nodes.length)}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onNodeDragStart={onNodeDragStart}
        onNodeDragStop={onNodeDragStop}
        onNodeClick={onNodeClick}
        onNodeDoubleClick={(_, n) => n.data.openable && n.data.node.group ? dispatch({ type: 'open', scope: n.data.node.group.template }) : undefined}
        onNodeMouseEnter={onNodeMouseEnter}
        onNodeMouseLeave={onNodeMouseLeave}
        onConnectStart={(e, p) => {
          shiftAtStart.current = Boolean((e as MouseEvent).shiftKey)
          if (p.nodeId) setConnectFrom({ id: p.nodeId, type: p.handleType === 'target' ? 'target' : 'source' })
        }}
        onConnectEnd={() => setConnectFrom(null)}
        onConnect={onConnect}
        onReconnect={onReconnect}
        onPaneClick={() => dispatch({ type: 'select', node: null })}
        fitView
        fitViewOptions={{ padding: FIT_PADDING, maxZoom: 1.1 }}
        // React Flow 13 follows the OS colour scheme by default; the canvas has always drawn React Flow's light
        // variables and themed its own cards from the console's tokens.
        forceColorMode="light"
        minZoom={0.1}
        maxZoom={2}
        proOptions={{ hideAttribution: true }}
        aria-label={view.scope ? `Sub-flow ${view.scope}` : 'Workflow canvas'}
      >
        <Background variant={BackgroundVariant.Dots} gap={24} color="var(--color-edge-strong)" />
        <Controls position="bottom-left" showInteractive={false} />
        {showMinimap(nodes.length, minimap)
          ? (
            <MiniMap
              pannable
              zoomable
              ariaLabel="Minimap of the workflow: drag to move around"
              maskColor="color-mix(in srgb, var(--color-surface-app) 65%, transparent)"
              nodeColor={(n) => KIND_LOOK[(n.data as CardData).node.kind].hex}
              nodeStrokeWidth={2}
            />
          )
          : null}
        <Guides guides={guides} />
        <ConnectHint view={view} rules={rules} />
        {ghost
          ? (
            <ViewportPortal>
              <div className="wf-ghost absolute flex items-center gap-2 px-3 text-[12px] font-medium text-content" style={{ transform: `translate(${ghost.corner.x}px, ${ghost.corner.y}px)` }}>
                <span className="truncate">{ghost.title}</span>
                {aimText ? <span className="truncate text-[11px] font-normal text-brand-700 dark:text-brand-300">{aimText}</span> : null}
              </div>
            </ViewportPortal>
          )
          : null}
        {view.trail.length
          ? (
            <Panel position="top-left">
              <nav aria-label="Where you are" className="flex items-center gap-1 rounded-lg border border-edge-default bg-surface-raised px-2 py-1 text-xs shadow-sm">
                <button type="button" className="text-brand-700 hover:underline dark:text-brand-300" onClick={() => dispatch({ type: 'open', scope: null })}>Workflow</button>
                {view.trail.map((t, i) => (
                  <span key={t.uid} className="flex items-center gap-1">
                    <span aria-hidden className="text-content-subtle">›</span>
                    {i === view.trail.length - 1
                      ? <span aria-current="page" className="font-mono font-semibold text-content">{t.id}</span>
                      : <button type="button" className="font-mono text-brand-700 hover:underline dark:text-brand-300" onClick={() => dispatch({ type: 'open', scope: t.template })}>{t.id}</button>}
                  </span>
                ))}
                <span className="ml-1 text-content-subtle">Esc to go back</span>
              </nav>
            </Panel>
          )
          : null}
        {connecting
          ? (
            <Panel position="top-center">
              <div role="status" className="rounded-lg border border-brand-500/40 bg-surface-raised px-3 py-1.5 text-xs text-content shadow-md">
                Connecting from <span className="font-mono font-semibold">{connectingName}</span>: move to the next step (Tab, ⌥+arrows) and press Enter · Esc cancels
              </div>
            </Panel>
          )
          : null}
        {selSet.size && editable && !dragging && !connectFrom && !ghost
          ? (
            <NodeToolbar nodeId={[...selSet]} isVisible position={Position.Top} offset={10}>
              <div role="toolbar" aria-label={selSet.size === 1 ? 'Selected step' : `${selSet.size} selected steps`} className="flex items-center gap-0.5 rounded-lg border border-edge-default bg-surface-raised p-0.5 shadow-md">
                {selSet.size === 1
                  ? (
                    <>
                      <ToolButton label="Connect from this step (c)" onClick={() => dispatch({ type: 'connect-start' })}>→</ToolButton>
                      {single?.data.openable && single.data.node.group ? <ToolButton label="Open this sub-flow (o)" onClick={() => dispatch({ type: 'open', scope: single.data.node.group!.template })}>Open</ToolButton> : null}
                    </>
                  )
                  : (
                    <>
                      {ALIGNS.map((a) => <ToolButton key={a.how} label={a.label} onClick={() => dispatch({ type: 'align', how: a.how })}>{a.glyph}</ToolButton>)}
                      {selSet.size >= 3
                        ? (
                          <>
                            <ToolButton label="Space evenly across" onClick={() => dispatch({ type: 'distribute', axis: 'x' })}>⋯</ToolButton>
                            <ToolButton label="Space evenly down" onClick={() => dispatch({ type: 'distribute', axis: 'y' })}>⋮</ToolButton>
                          </>
                        )
                        : null}
                      <ToolButton label="Group into a sub-flow (g)" onClick={() => dispatch({ type: 'group' })}>Group</ToolButton>
                    </>
                  )}
                <ToolButton label="Duplicate (⌘D)" onClick={() => dispatch({ type: 'duplicate' })}>⧉</ToolButton>
                <ToolButton label="Remove (Delete)" danger onClick={() => dispatch({ type: 'remove' })}>✕</ToolButton>
              </div>
            </NodeToolbar>
          )
          : null}
        {asking
          ? (
            <Panel position="top-center">
              <div role="dialog" aria-label="When does it run?" className="flex flex-wrap items-center gap-1 rounded-lg border border-edge-default bg-surface-raised p-2 text-xs shadow-lg">
                <span className="mr-1 text-content-muted">"{asking.target}" runs when "{asking.source}"</span>
                {CONDITIONS.map((c: Condition) => (
                  <button
                    key={c}
                    type="button"
                    className="rounded-md border border-edge-default px-2 py-0.5 hover:bg-surface-sunken"
                    onClick={() => {
                      dispatch({ type: 'connect', source: asking.source, target: asking.target, condition: c })
                      setAsking(null)
                    }}
                  >
                    {c}
                  </button>
                ))}
                <button type="button" className="ml-1 text-content-subtle hover:underline" onClick={() => setAsking(null)}>Cancel</button>
              </div>
            </Panel>
          )
          : null}
        {problemsFor && openProblems.length
          ? (
            <NodeToolbar nodeId={problemsFor} isVisible position={Position.Bottom} offset={8}>
              <ProblemList
                title={`Problems with ${problemsFor.split('/').pop()}`}
                items={openProblems.map((p) => ({ level: p.diagnostic.level, message: p.diagnostic.message, fixes: p.fixes, apply: (f: QuickFix) => dispatch({ type: 'quick-fix', diagnostic: p.diagnostic, fix: f.id }) }))}
                editable={editable}
                onClose={() => setProblemsFor(null)}
                returnFocus={focusCanvas}
              />
            </NodeToolbar>
          )
          : null}
        {openEdgeProblem
          ? (
            <Panel position="top-center">
              <ProblemList
                title={`${openEdgeProblem.missing ? 'Missing connection' : 'Connection'}: ${openEdgeProblem.source.split('/').pop()} → ${openEdgeProblem.target.split('/').pop()}`}
                items={[{ level: openEdgeProblem.level, message: openEdgeProblem.message, fixes: openEdgeProblem.fixes, apply: (f: QuickFix) => dispatch({ type: 'edge-fix', edge: openEdgeProblem.id, fix: f.id }) }]}
                editable={editable}
                onClose={() => setEdgeProblemOpen(null)}
                returnFocus={focusCanvas}
              />
            </Panel>
          )
          : null}
      </ReactFlow>
      </CardActions.Provider>
      {!view.nodes.length && editable
        ? (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6 text-center">
            <div className="max-w-sm rounded-xl border border-dashed border-edge-strong bg-surface-raised/80 px-5 py-4 text-sm text-content-muted">
              {view.scope ? 'This sub-flow is empty: drag a step here, or select one in the palette and press Enter.' : 'Drag a step from the palette, or select one and press Enter.'}
            </div>
          </div>
        )
        : null}
    </div>
  )
}
