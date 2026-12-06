import { createContext, type KeyboardEvent as ReactKeyboardEvent, memo, type MouseEvent as ReactMouseEvent, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import {
  applyEdgeChanges,
  applyNodeChanges,
  Background,
  BackgroundVariant,
  BaseEdge,
  type ColorMode,
  type Connection,
  ConnectionMode,
  Controls,
  type Edge,
  EdgeLabelRenderer,
  type EdgeProps,
  getNodesBounds,
  getStraightPath,
  getViewportForBounds,
  Handle,
  type InternalNode,
  MarkerType,
  MiniMap,
  type Node as FlowNode,
  type NodeChange,
  type NodeProps,
  NodeResizer,
  NodeToolbar,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useInternalNode,
  useReactFlow,
} from '@xyflow/react'
import flowCss from '@xyflow/react/dist/style.css?inline'
import { cn } from '@adhar/utils'
import type { Finding, UiBlock } from '../agui/store.ts'
import { GenerativeBlock } from '../agui/generative.tsx'
import { EmptyState } from '../empty-state.tsx'
import { useToast } from '../toast.tsx'
import { I, IconCanvas, IconCheck, IconPin, IconTrash } from '../assist/icons.tsx'
import { noteOps, pinOps } from './assist.ts'
import { arrangeLayout, collectIncident, incidentLayout } from './layout.ts'
import {
  canvasId,
  type CanvasEdge,
  type CanvasNode,
  type CanvasOp,
  defaultWidth,
  NOTE_COLORS,
  type NoteColor,
  parseCanvas,
  pinId,
  serializeCanvas,
  type Severity,
} from './model.ts'
import { useCanvas } from './store.ts'
import { canvasToSvg } from './svg.ts'

/**
 * The Adhar AI canvas — a board per conversation, drawn with React Flow.
 *
 * Pinned visuals are the REAL generative components (the live block from the
 * thread when it still exists, the pinned snapshot otherwise), so a chart on
 * the board is the chart, not a picture of it. Around them: sticky notes
 * (double-click the board), arrows (drag from any node's edge dot), and the
 * incident map the layout builds from the agent's findings.
 *
 * The board holds no document state of its own. React Flow keeps transient
 * interaction state (a drag in progress, selection, measured sizes); the
 * document lives in the canvas store and every committed change — drag end,
 * resize end, delete, connect, edit — is dispatched there as an op, which is
 * what makes it undoable, persisted, and agent-visible.
 *
 * Loaded lazily by the surface: React Flow stays out of the main bundle until
 * someone opens a canvas.
 */

export interface CanvasBoardProps {
  threadId: string
  /** The conversation's title — names exported files. */
  title: string
  /** Every generative block in the conversation, oldest first. */
  blocks: UiBlock[]
  findings: Finding[]
  /** Fill the composer with a question about a visual. */
  onAsk?(prompt: string): void
  /** Back to the conversation. */
  onClose(): void
}

/* ─────────────────────────────── styles ─────────────────────────────── */

const SCOPE = 'adhar-canvas'
const CHROME = `.${SCOPE} .react-flow{--xy-background-color:var(--color-surface-app)}
.${SCOPE} .react-flow__attribution{display:none}
.${SCOPE} .react-flow__controls{box-shadow:none;border:1px solid var(--color-edge-default);border-radius:10px;overflow:hidden}
.${SCOPE} .react-flow__controls-button{background:var(--color-surface-raised);border-bottom:1px solid var(--color-edge-subtle);color:var(--color-content-muted)}
.${SCOPE} .react-flow__controls-button:hover{background:var(--color-surface-sunken)}
.${SCOPE} .react-flow__controls-button svg{fill:currentColor}
.${SCOPE} .react-flow__minimap{border:1px solid var(--color-edge-default);border-radius:10px;overflow:hidden;background:var(--color-surface-raised)}
.${SCOPE} .react-flow__handle{width:10px;height:10px;background:var(--color-surface-raised);border:1.5px solid var(--color-brand-500);opacity:0;transition:opacity .12s}
.${SCOPE} .react-flow__node:hover .react-flow__handle,.${SCOPE} .react-flow__node.selected .react-flow__handle,.${SCOPE} .react-flow__handle.connectingfrom{opacity:1}
.${SCOPE} .react-flow__node-frame{pointer-events:none}
.${SCOPE} .react-flow__edge.selected .react-flow__edge-path,.${SCOPE} .react-flow__edge:focus .react-flow__edge-path{stroke:var(--color-brand-500)}
.${SCOPE} .react-flow__resize-control.handle{width:8px;height:8px;border-radius:2px;background:var(--color-brand-500);border-color:var(--color-surface-raised)}
.${SCOPE} .react-flow__resize-control.line{border-color:var(--color-brand-500)}
`

/** React Flow's sheet once per document (same id the Platform canvases use — same text), plus the board's chrome. */
function ensureCss() {
  if (typeof document === 'undefined') return
  for (const [id, text] of [['adhar-xyflow-css', flowCss], [`adhar-xyflow-css-${SCOPE}`, CHROME]] as const) {
    if (document.getElementById(id)) continue
    const el = document.createElement('style')
    el.id = id
    el.textContent = text
    document.head.appendChild(el)
  }
}

/** The console paints dark mode with a `.dark` class on <html>; follow it live. */
function useColorMode(): ColorMode {
  const read = () => (typeof document !== 'undefined' && document.documentElement.classList.contains('dark') ? 'dark' : 'light')
  const [mode, setMode] = useState<ColorMode>(read)
  useEffect(() => {
    const mo = new MutationObserver(() => setMode(read()))
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    return () => mo.disconnect()
  }, [])
  return mode
}

/* ─────────────────────────────── context ─────────────────────────────── */

interface BoardCtx {
  live: Map<string, UiBlock>
  onAsk?(prompt: string): void
  editing: string | null
  setEditing(id: string | null): void
  dispatch(ops: CanvasOp | CanvasOp[]): void
}
const Ctx = createContext<BoardCtx | null>(null)
const useBoard = () => useContext(Ctx)!

type RFData = { node: CanvasNode }
type RFNode = FlowNode<RFData>

/* ─────────────────────────────── icons ─────────────────────────────── */

const IconNote = () => <I size={13}><path d="M15.5 3H5a2 2 0 0 0-2 2v14c0 1.1.9 2 2 2h14a2 2 0 0 0 2-2V8.5L15.5 3Z" /><path d="M15 3v6h6" /></I>
const IconMap = () => <I size={13}><circle cx="5" cy="6" r="2" /><circle cx="12" cy="6" r="2" /><circle cx="19" cy="6" r="2" /><path d="M7 6h3M14 6h3M12 8v5M8 18h8" /><rect x="8" y="15" width="8" height="6" rx="1.5" /></I>
const IconGrid = () => <I size={13}><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></I>
const IconUndo = () => <I size={13}><path d="M9 14 4 9l5-5" /><path d="M4 9h11a5 5 0 0 1 0 10h-3" /></I>
const IconRedo = () => <I size={13}><path d="m15 14 5-5-5-5" /><path d="M20 9H9a5 5 0 0 0 0 10h3" /></I>
const IconMore = () => <I size={14}><circle cx="5" cy="12" r="1" /><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /></I>
const IconBack = () => <I size={13}><path d="m15 18-6-6 6-6" /></I>

/* ─────────────────────────────── nodes ─────────────────────────────── */

const SIDES = [Position.Top, Position.Right, Position.Bottom, Position.Left] as const

/** Four connection dots. Edges float (see FloatingEdge), so these are only grab points. */
function Dots() {
  return <>{SIDES.map((p) => <Handle key={p} id={p} type="source" position={p} />)}</>
}

function Remove({ id, label = 'Remove' }: { id: string; label?: string }) {
  const { dispatch } = useBoard()
  return (
    <button type="button" onClick={() => dispatch({ op: 'remove', ids: [id] })} title={label} aria-label={label} className="flex h-7 w-7 items-center justify-center rounded-md text-content-muted hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-500/10 dark:hover:text-rose-300">
      <IconTrash size={13} />
    </button>
  )
}

function Toolbar({ children }: { children: ReactNode }) {
  return (
    <NodeToolbar position={Position.Top} offset={8}>
      <div className="flex items-center gap-0.5 rounded-lg border border-edge-default bg-surface-raised p-0.5 shadow-md">{children}</div>
    </NodeToolbar>
  )
}

function useResizeEnd(id: string, withHeight: boolean) {
  const { dispatch } = useBoard()
  return useCallback((_: unknown, p: { x: number; y: number; width: number; height: number }) => {
    dispatch([
      { op: 'move', moves: [{ id, x: p.x, y: p.y }] },
      { op: 'update', id, patch: withHeight ? { w: Math.round(p.width), h: Math.round(p.height) } : { w: Math.round(p.width) } },
    ])
  }, [dispatch, id, withHeight])
}

const BlockNodeView = memo(function BlockNodeView({ data, selected, id }: NodeProps<RFNode>) {
  const n = data.node as Extract<CanvasNode, { kind: 'block' }>
  const { live, onAsk } = useBoard()
  const block = live.get(n.block.id) ?? n.block
  const onResizeEnd = useResizeEnd(id, true)
  return (
    <>
      <NodeResizer isVisible={selected} minWidth={280} minHeight={120} onResizeEnd={onResizeEnd} />
      <Toolbar><Remove id={id} label="Unpin from the canvas" /></Toolbar>
      <div className={cn('h-full rounded-xl', selected && 'ring-2 ring-brand-500/60 ring-offset-2 ring-offset-surface-app', n.h && 'nowheel overflow-auto')}>
        <GenerativeBlock block={block} onAsk={onAsk} />
      </div>
      <Dots />
    </>
  )
})

const NOTE_CLASS: Record<NoteColor, string> = {
  yellow: 'bg-amber-100 border-amber-300/80 text-amber-950 dark:bg-amber-300/15 dark:border-amber-300/30 dark:text-amber-50',
  blue: 'bg-sky-100 border-sky-300/80 text-sky-950 dark:bg-sky-300/15 dark:border-sky-300/30 dark:text-sky-50',
  green: 'bg-emerald-100 border-emerald-300/80 text-emerald-950 dark:bg-emerald-300/15 dark:border-emerald-300/30 dark:text-emerald-50',
  pink: 'bg-pink-100 border-pink-300/80 text-pink-950 dark:bg-pink-300/15 dark:border-pink-300/30 dark:text-pink-50',
  slate: 'bg-slate-100 border-slate-300 text-slate-900 dark:bg-slate-300/10 dark:border-slate-300/25 dark:text-slate-100',
}
const SWATCH: Record<NoteColor, string> = { yellow: 'bg-amber-300', blue: 'bg-sky-300', green: 'bg-emerald-300', pink: 'bg-pink-300', slate: 'bg-slate-300' }

const NoteNodeView = memo(function NoteNodeView({ data, selected, id }: NodeProps<RFNode>) {
  const n = data.node as Extract<CanvasNode, { kind: 'note' }>
  const { editing, setEditing, dispatch } = useBoard()
  const isEditing = editing === id
  const [draft, setDraft] = useState(n.text)
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (!isEditing) setDraft(n.text) }, [n.text, isEditing])
  // React Flow keeps a new node `visibility: hidden` until it has measured it,
  // and a hidden textarea cannot take focus — so keep trying for a few frames.
  useEffect(() => {
    if (!isEditing) return
    let frame = 0
    let raf = 0
    const tryFocus = () => {
      const el = ref.current
      if (el && document.activeElement !== el) { el.focus(); el.select() }
      if (document.activeElement !== el && ++frame < 20) raf = requestAnimationFrame(tryFocus)
    }
    raf = requestAnimationFrame(tryFocus)
    return () => cancelAnimationFrame(raf)
  }, [isEditing])
  const commit = () => {
    setEditing(null)
    const text = draft.trim()
    if (!text && !n.text) dispatch({ op: 'remove', ids: [id] })
    else if (text !== n.text) dispatch({ op: 'update', id, patch: { text } })
  }
  const onResizeEnd = useResizeEnd(id, true)
  return (
    <>
      <NodeResizer isVisible={selected && !isEditing} minWidth={140} minHeight={80} onResizeEnd={onResizeEnd} />
      <Toolbar>
        {NOTE_COLORS.map((c) => (
          <button key={c} type="button" title={c} aria-label={`Colour ${c}`} aria-pressed={n.color === c} onClick={() => dispatch({ op: 'update', id, patch: { color: c } })} className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-surface-sunken">
            <span className={cn('h-3.5 w-3.5 rounded-full ring-1 ring-black/10', SWATCH[c], n.color === c && 'ring-2 ring-brand-500')} />
          </button>
        ))}
        <span className="mx-0.5 h-4 w-px bg-edge-default" aria-hidden />
        <Remove id={id} label="Delete note" />
      </Toolbar>
      <div
        onDoubleClick={(e) => { e.stopPropagation(); setEditing(id) }}
        style={{ minHeight: n.h ? undefined : 96 }}
        className={cn('flex h-full flex-col rounded-md border px-3 py-2.5 shadow-[0_6px_16px_-8px_rgba(15,23,42,0.35)]', NOTE_CLASS[n.color], selected && 'ring-2 ring-brand-500/60')}
      >
        {isEditing ? (
          <textarea
            ref={ref}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Escape' || (e.key === 'Enter' && (e.metaKey || e.ctrlKey))) { e.preventDefault(); e.stopPropagation(); commit() }
            }}
            placeholder="Write a note…"
            aria-label="Note text"
            className="nodrag nowheel min-h-[72px] w-full flex-1 resize-none bg-transparent text-[13px] leading-snug outline-none placeholder:opacity-50"
          />
        ) : (
          <p className={cn('flex-1 whitespace-pre-wrap break-words text-[13px] leading-snug', !n.text && 'opacity-50')}>{n.text || 'Double-click to write'}</p>
        )}
        {n.by === 'agent' ? <span className="mt-1.5 self-end text-[9px] font-semibold uppercase tracking-wider opacity-60">Adhar AI</span> : null}
      </div>
      <Dots />
    </>
  )
})

const SEV_TEXT: Record<Severity, string> = {
  critical: 'text-rose-600 dark:text-rose-300',
  warning: 'text-amber-600 dark:text-amber-300',
  info: 'text-sky-600 dark:text-sky-300',
  ok: 'text-emerald-600 dark:text-emerald-300',
}
/** ISO stamps read as "Dec 6, 11:40"; anything else the agent wrote is shown as written. */
function when(at: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T/.test(at)) return at
  const t = new Date(at)
  return Number.isNaN(t.getTime()) ? at : t.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

const SEV_BG: Record<Severity, string> = { critical: 'bg-rose-500', warning: 'bg-amber-500', info: 'bg-sky-500', ok: 'bg-emerald-500' }

const EventNodeView = memo(function EventNodeView({ data, selected, id }: NodeProps<RFNode>) {
  const n = data.node as Extract<CanvasNode, { kind: 'event' }>
  return (
    <>
      <Toolbar><Remove id={id} /></Toolbar>
      <div className={cn('relative overflow-hidden rounded-lg border border-edge-default bg-surface-raised py-2 pl-3.5 pr-3 shadow-sm', selected && 'ring-2 ring-brand-500/60')} title={n.detail}>
        <span className={cn('absolute inset-y-2 left-0 w-[3px] rounded-r', SEV_BG[n.severity])} aria-hidden />
        <div className={cn('flex items-center gap-1.5 text-[9.5px] font-semibold uppercase tracking-wider', SEV_TEXT[n.severity])}>
          <span>{n.source === 'finding' ? 'Finding' : n.source === 'events' ? 'Events' : n.severity}</span>
          {n.at ? <span className="truncate normal-case tracking-normal text-content-subtle" title={n.at}>{when(n.at)}</span> : null}
        </div>
        <div className="mt-0.5 line-clamp-2 text-[12px] font-medium leading-snug text-content">{n.label}</div>
        {n.detail ? <div className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-content-muted">{n.detail}</div> : null}
      </div>
      <Dots />
    </>
  )
})

const EntityNodeView = memo(function EntityNodeView({ data, selected, id }: NodeProps<RFNode>) {
  const n = data.node as Extract<CanvasNode, { kind: 'entity' }>
  return (
    <>
      <Toolbar><Remove id={id} /></Toolbar>
      <div className={cn('flex items-center gap-2 rounded-lg border bg-surface-raised px-3 py-2 shadow-sm', n.severity === 'critical' ? 'border-rose-300 dark:border-rose-500/40' : n.severity === 'warning' ? 'border-amber-300 dark:border-amber-500/40' : 'border-edge-default', selected && 'ring-2 ring-brand-500/60')}>
        <span className={cn('h-2 w-2 shrink-0 rounded-full', n.severity ? SEV_BG[n.severity] : 'bg-edge-strong')} aria-hidden />
        <div className="min-w-0">
          <div className="truncate text-[12px] font-medium text-content">{n.label}</div>
          {n.sub || n.status ? <div className="truncate text-[10.5px] text-content-subtle">{[n.sub, n.status].filter(Boolean).join(' · ')}</div> : null}
        </div>
      </div>
      <Dots />
    </>
  )
})

const FrameNodeView = memo(function FrameNodeView({ data }: NodeProps<RFNode>) {
  const n = data.node as Extract<CanvasNode, { kind: 'frame' }>
  return (
    <div className="h-full w-full rounded-2xl border border-dashed border-edge-strong bg-surface-sunken/40">
      <div className="px-4 pt-3 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-content-subtle">{n.label}</div>
    </div>
  )
})

const nodeTypes = { block: BlockNodeView, note: NoteNodeView, event: EventNodeView, entity: EntityNodeView, frame: FrameNodeView }

/* ─────────────────────────────── edges ─────────────────────────────── */

/** Where the line between two node centres leaves `n`'s box. */
function edgePoint(n: InternalNode, toward: { x: number; y: number }) {
  const w = n.measured.width ?? 0
  const h = n.measured.height ?? 0
  const cx = n.internals.positionAbsolute.x + w / 2
  const cy = n.internals.positionAbsolute.y + h / 2
  const dx = toward.x - cx
  const dy = toward.y - cy
  if (!dx && !dy) return { x: cx, y: cy }
  const s = Math.min(dx ? (w / 2 + 4) / Math.abs(dx) : Infinity, dy ? (h / 2 + 4) / Math.abs(dy) : Infinity)
  return { x: cx + dx * s, y: cy + dy * s }
}
const centre = (n: InternalNode) => ({ x: n.internals.positionAbsolute.x + (n.measured.width ?? 0) / 2, y: n.internals.positionAbsolute.y + (n.measured.height ?? 0) / 2 })

type RFEdgeData = { edge: CanvasEdge }
type RFEdge = Edge<RFEdgeData>

/**
 * Arrows float: they run centre to centre, clipped at each node's box, so they
 * stay readable however the nodes are moved — no handle bookkeeping.
 * Double-click an arrow to label it.
 */
function FloatingEdge({ id, source, target, markerEnd, style, data, selected }: EdgeProps<RFEdge>) {
  const s = useInternalNode(source)
  const t = useInternalNode(target)
  const { dispatch } = useBoard()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(data?.edge.label ?? '')
  if (!s || !t) return null
  const a = edgePoint(s, centre(t))
  const b = edgePoint(t, centre(s))
  const [path, lx, ly] = getStraightPath({ sourceX: a.x, sourceY: a.y, targetX: b.x, targetY: b.y })
  const label = data?.edge.label
  const commit = () => {
    setEditing(false)
    const v = draft.trim()
    if (v !== (label ?? '')) dispatch({ op: 'update', id, patch: { label: v || undefined } })
  }
  return (
    <>
      <BaseEdge id={id} path={path} markerEnd={markerEnd} style={style} interactionWidth={16} />
      <EdgeLabelRenderer>
        <div
          className="nodrag nopan absolute"
          style={{ transform: `translate(-50%, -50%) translate(${lx}px, ${ly}px)`, pointerEvents: 'all' }}
          onDoubleClick={() => { setDraft(label ?? ''); setEditing(true) }}
        >
          {editing ? (
            <input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commit}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); commit() } }}
              aria-label="Arrow label"
              className="h-6 w-32 rounded-full border border-brand-400 bg-surface-raised px-2 text-center text-[10.5px] text-content outline-none"
            />
          ) : label ? (
            <span className={cn('rounded-full border bg-surface-raised px-2 py-0.5 text-[10.5px] text-content-muted', selected ? 'border-brand-400' : 'border-edge-default')}>{label}</span>
          ) : selected ? (
            <span className="rounded-full border border-dashed border-edge-strong bg-surface-raised px-2 py-0.5 text-[10px] text-content-subtle">double-click to label</span>
          ) : null}
        </div>
      </EdgeLabelRenderer>
    </>
  )
}
const edgeTypes = { floating: FloatingEdge }

/* ─────────────────────────────── mapping ─────────────────────────────── */

function toRfNode(n: CanvasNode, prev?: RFNode): RFNode {
  const frame = n.kind === 'frame'
  return {
    id: n.id,
    type: n.kind,
    position: { x: n.x, y: n.y },
    data: { node: n },
    width: n.w ?? defaultWidth(n),
    ...(n.h ? { height: n.h } : {}),
    ...(frame ? { draggable: false, selectable: false, connectable: false, zIndex: -1, focusable: false } : {}),
    // Keep what React Flow learnt about the node, or it re-measures and flickers.
    ...(prev ? { selected: prev.selected, measured: prev.measured } : {}),
  }
}

function toRfEdge(e: CanvasEdge, prev?: RFEdge): RFEdge {
  return {
    id: e.id,
    source: e.from,
    target: e.to,
    type: 'floating',
    data: { edge: e },
    markerEnd: { type: MarkerType.ArrowClosed, width: 18, height: 18, color: 'var(--color-edge-strong)' },
    style: { stroke: 'var(--color-edge-strong)', strokeWidth: 1.5, ...(e.dashed ? { strokeDasharray: '5 4' } : {}) },
    ...(prev ? { selected: prev.selected } : {}),
  }
}

/* ─────────────────────────────── files ─────────────────────────────── */

function download(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const fileStem = (title: string) => `canvas-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'adhar-ai'}`

/* ─────────────────────────────── board ─────────────────────────────── */

export default function CanvasBoard(props: CanvasBoardProps) {
  ensureCss()
  return (
    <ReactFlowProvider>
      <Board {...props} />
    </ReactFlowProvider>
  )
}

function Board({ threadId, title, blocks, findings, onAsk, onClose }: CanvasBoardProps) {
  const { doc, loaded, canUndo, canRedo, dispatch, undo, redo } = useCanvas(threadId)
  const flow = useReactFlow<RFNode, RFEdge>()
  const toast = useToast()
  const colorMode = useColorMode()
  const wrapRef = useRef<HTMLDivElement>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [fitTick, setFitTick] = useState(0)

  const live = useMemo(() => new Map(blocks.map((b) => [b.id, b])), [blocks])
  const run = useCallback((ops: CanvasOp | CanvasOp[]) => { dispatch(ops) }, [dispatch])

  /* Document → React Flow, keeping selection and measurements. */
  const [nodes, setNodes] = useState<RFNode[]>(() => doc.nodes.map((n) => toRfNode(n)))
  const [edges, setEdges] = useState<RFEdge[]>(() => doc.edges.map((e) => toRfEdge(e)))
  useEffect(() => {
    setNodes((prev) => {
      const byId = new Map(prev.map((n) => [n.id, n]))
      return doc.nodes.map((n) => toRfNode(n, byId.get(n.id)))
    })
    setEdges((prev) => {
      const byId = new Map(prev.map((e) => [e.id, e]))
      return doc.edges.map((e) => toRfEdge(e, byId.get(e.id)))
    })
  }, [doc])

  // Refresh pinned snapshots from the live thread, so what persists is what is shown.
  useEffect(() => {
    const stale = doc.nodes.filter((n): n is Extract<CanvasNode, { kind: 'block' }> => n.kind === 'block' && live.has(n.block.id) && live.get(n.block.id) !== n.block && JSON.stringify(live.get(n.block.id)) !== JSON.stringify(n.block))
    if (stale.length) dispatch(stale.map((n) => ({ op: 'update', id: n.id, patch: { block: live.get(n.block.id) } })), { undoable: false })
  }, [live]) // eslint-disable-line react-hooks/exhaustive-deps

  // Frame the content when it first loads and after a layout.
  const firstFit = useRef(false)
  useEffect(() => {
    if (!loaded || (!fitTick && firstFit.current) || !doc.nodes.length) return
    firstFit.current = true
    const t = setTimeout(() => flow.fitView({ padding: 0.12, duration: fitTick ? 300 : 0, maxZoom: 1 }), 60)
    return () => clearTimeout(t)
  }, [loaded, fitTick]) // eslint-disable-line react-hooks/exhaustive-deps

  const onNodesChange = useCallback((changes: NodeChange<RFNode>[]) => setNodes((ns) => applyNodeChanges(changes, ns)), [])
  const onEdgesChange = useCallback((changes: Parameters<typeof applyEdgeChanges<RFEdge>>[0]) => setEdges((es) => applyEdgeChanges(changes, es)), [])

  const onNodeDragStop = useCallback((_: unknown, __: RFNode, dragged: RFNode[]) => {
    run({ op: 'move', moves: dragged.map((n) => ({ id: n.id, x: n.position.x, y: n.position.y })) })
  }, [run])
  const onDelete = useCallback(({ nodes: ns, edges: es }: { nodes: RFNode[]; edges: RFEdge[] }) => {
    const ids = [...ns.map((n) => n.id), ...es.map((e) => e.id)]
    if (ids.length) run({ op: 'remove', ids })
  }, [run])
  const onConnect = useCallback((c: Connection) => {
    if (c.source && c.target && c.source !== c.target) run({ op: 'connect', edge: { id: canvasId('edge'), from: c.source, to: c.target, by: 'operator' } })
  }, [run])

  /* Actions */
  const pinned = useMemo(() => new Set(doc.nodes.flatMap((n) => (n.kind === 'block' ? [n.block.id] : []))), [doc.nodes])
  const unpinned = blocks.filter((b) => !pinned.has(b.id))
  const incident = useMemo(() => collectIncident({ findings, blocks }), [findings, blocks])
  const canMap = incident.events.length + incident.entities.length > 0

  const addNoteAt = (at?: { x: number; y: number }) => {
    const { ops, id } = noteOps(doc, '', { by: 'operator', at })
    run(ops)
    setEditing(id)
    if (!at) setTimeout(() => {
      const n = flow.getNode(id)
      if (n) flow.setCenter(n.position.x + 110, n.position.y + 60, { zoom: Math.max(flow.getZoom(), 0.8), duration: 250 })
    }, 30)
  }
  const pin = (list: UiBlock[]) => {
    const { ops, pinned: ids } = pinOps(doc, list, 'operator')
    if (!ops.length) return
    run(ops)
    setFitTick((t) => t + 1)
    toast.success(`Pinned ${ids.length} visual${ids.length === 1 ? '' : 's'}`)
  }
  const unpin = (blockId: string) => run({ op: 'remove', ids: [pinId(blockId)] })
  const mapIncident = () => {
    const r = incidentLayout(doc, { findings, blocks })
    if (!r.events && !r.entities) return
    run({ op: 'replace', nodes: r.nodes, edges: r.edges })
    setFitTick((t) => t + 1)
    toast.success('Incident mapped', { description: `${r.events} on the timeline · ${r.entities} in the topology` })
  }
  const arrange = () => {
    run({ op: 'move', moves: arrangeLayout(doc) })
    setFitTick((t) => t + 1)
  }
  const clear = () => {
    run({ op: 'clear' })
    toast.info('Canvas cleared', { action: { label: 'Undo', onClick: undo } })
  }

  const exportJson = () => {
    download(`${fileStem(title)}.json`, new Blob([serializeCanvas(doc)], { type: 'application/json' }))
  }
  const exportSvg = () => {
    const sizes = new Map(flow.getNodes().flatMap((n) => (n.measured?.width && n.measured?.height ? [[n.id, { w: n.measured.width, h: n.measured.height }] as const] : [])))
    download(`${fileStem(title)}.svg`, new Blob([canvasToSvg(doc, { dark: colorMode === 'dark', title, sizes })], { type: 'image/svg+xml' }))
  }
  const exportPng = () => {
    const viewport = wrapRef.current?.querySelector<HTMLElement>('.react-flow__viewport')
    if (!viewport || !nodes.length) return
    void toast.promise((async () => {
      const { toPng } = await import('html-to-image')
      const b = getNodesBounds(nodes)
      const pad = 48
      // Native size up to 4000px on the long side; the PNG is rendered at 2x.
      const scale = Math.min(1, 4000 / Math.max(b.width + pad * 2, b.height + pad * 2))
      const W = Math.round((b.width + pad * 2) * scale)
      const H = Math.round((b.height + pad * 2) * scale)
      const vp = getViewportForBounds(b, W, H, 0.05, 2, 0.04)
      const bg = getComputedStyle(document.documentElement).getPropertyValue('--color-surface-app').trim() || (colorMode === 'dark' ? '#0b1120' : '#f8fafc')
      const url = await toPng(viewport, {
        backgroundColor: bg,
        width: W,
        height: H,
        pixelRatio: 2,
        style: { width: `${W}px`, height: `${H}px`, transform: `translate(${vp.x}px, ${vp.y}px) scale(${vp.zoom})` },
        filter: (el) => !(el instanceof HTMLElement && (el.classList?.contains('react-flow__handle') || el.classList?.contains('react-flow__resize-control'))),
      })
      const blob = await (await fetch(url)).blob()
      download(`${fileStem(title)}.png`, blob)
    })(), { loading: 'Rendering PNG…', success: 'PNG exported', error: (e) => `PNG export failed: ${e instanceof Error ? e.message : String(e)}` })
  }
  const importJson = (file: File) => {
    void file.text().then((text) => {
      const parsed = parseCanvas(text, threadId)
      if (!parsed) { toast.error('Not a canvas file', { description: 'Pick a .json exported from an Adhar AI canvas.' }); return }
      run({ op: 'replace', nodes: parsed.nodes, edges: parsed.edges })
      setFitTick((t) => t + 1)
      toast.success(`Imported ${parsed.nodes.length} item${parsed.nodes.length === 1 ? '' : 's'}`)
    })
  }

  const onKeyDown = (e: ReactKeyboardEvent) => {
    const tag = (e.target as HTMLElement).tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA') return
    const mod = e.metaKey || e.ctrlKey
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo() }
    else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo() }
  }

  const onPaneDoubleClick = (e: ReactMouseEvent) => {
    if (!(e.target as HTMLElement).classList.contains('react-flow__pane')) return
    const p = flow.screenToFlowPosition({ x: e.clientX, y: e.clientY })
    addNoteAt({ x: Math.round(p.x - 110), y: Math.round(p.y - 48) })
  }

  const ctx = useMemo<BoardCtx>(() => ({ live, onAsk, editing, setEditing, dispatch: run }), [live, onAsk, editing, run])
  const empty = loaded && !doc.nodes.length

  return (
    <Ctx.Provider value={ctx}>
      <div className={cn(SCOPE, 'flex min-h-0 flex-1 flex-col')} onKeyDown={onKeyDown}>
        {/* One row: where you are on the left, everything you can do on the right. */}
        <div className="flex h-12 shrink-0 items-center gap-2 border-b border-edge-subtle px-2 sm:px-3">
          <button type="button" onClick={onClose} title="Back to the conversation" className="flex h-8 items-center gap-1 rounded-lg pl-1 pr-2 text-[12px] font-medium text-content-muted hover:bg-surface-sunken hover:text-content">
            <IconBack /> <span className="hidden sm:inline">Conversation</span>
          </button>
          <span className="h-4 w-px bg-edge-default" aria-hidden />
          <h2 className="truncate text-[13px] font-semibold text-content">Canvas</h2>
          <div className="ml-auto flex items-center gap-1">
            <ToolBtn onClick={() => addNoteAt()} title="Add a sticky note (or double-click the board)"><IconNote /><span className="hidden md:inline">Note</span></ToolBtn>
            <PinMenu blocks={blocks} pinned={pinned} onPin={(b) => pin([b])} onUnpin={unpin} onPinAll={() => pin(unpinned)} />
            <ToolBtn onClick={mapIncident} disabled={!canMap} title={canMap ? `Map the incident: ${incident.events.length} events on a timeline, ${incident.entities.length} things in a topology` : 'Nothing to map yet: the map is built from findings, timeline, events and topology visuals in this conversation'}>
              <IconMap /><span className="hidden md:inline">Incident map</span>
            </ToolBtn>
            <ToolBtn onClick={arrange} disabled={doc.nodes.every((n) => n.gen === 'incident' || n.kind === 'frame')} title="Tidy the visuals and notes into rows"><IconGrid /><span className="hidden lg:inline">Arrange</span></ToolBtn>
            <span className="mx-0.5 hidden h-4 w-px bg-edge-default sm:block" aria-hidden />
            <ToolBtn onClick={undo} disabled={!canUndo} title="Undo (⌘Z)" icon><IconUndo /></ToolBtn>
            <ToolBtn onClick={redo} disabled={!canRedo} title="Redo (⌘⇧Z)" icon><IconRedo /></ToolBtn>
            <MoreMenu empty={!doc.nodes.length} onPng={exportPng} onSvg={exportSvg} onJson={exportJson} onImport={importJson} onClear={clear} />
          </div>
        </div>

        <div ref={wrapRef} className="relative min-h-0 flex-1" onDoubleClick={onPaneDoubleClick}>
          <ReactFlow<RFNode, RFEdge>
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onNodeDragStop={onNodeDragStop}
            onDelete={onDelete}
            onConnect={onConnect}
            connectionMode={ConnectionMode.Loose}
            colorMode={colorMode}
            zoomOnDoubleClick={false}
            nodeDragThreshold={4}
            minZoom={0.1}
            maxZoom={2}
            deleteKeyCode={['Backspace', 'Delete']}
            proOptions={{ hideAttribution: true }}
            connectionLineStyle={{ stroke: 'var(--color-brand-500)', strokeWidth: 1.5 }}
          >
            <Background variant={BackgroundVariant.Dots} gap={22} size={1.2} color="var(--color-edge-strong)" />
            <Controls showInteractive={false} position="bottom-left" />
            {doc.nodes.length > 6 ? <MiniMap position="bottom-right" pannable zoomable nodeColor={() => 'var(--color-edge-default)'} maskColor="color-mix(in oklab, var(--color-surface-app) 70%, transparent)" /> : null}
          </ReactFlow>

          {empty ? (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
              <div className="pointer-events-auto max-w-lg">
                <EmptyState
                  bare
                  icon={<IconCanvas size={28} />}
                  title="Nothing on the canvas yet"
                  description="Pin the visuals from this conversation, map the incident from the agent's findings, or double-click anywhere to add a note. You can also ask Adhar AI to put things here."
                  action={
                    <>
                      {unpinned.length ? <EmptyBtn primary onClick={() => pin(unpinned)}><IconPin size={13} /> Pin {unpinned.length} visual{unpinned.length === 1 ? '' : 's'}</EmptyBtn> : null}
                      {canMap ? <EmptyBtn primary={!unpinned.length} onClick={mapIncident}><IconMap /> Map the incident</EmptyBtn> : null}
                      <EmptyBtn primary={!unpinned.length && !canMap} onClick={() => addNoteAt()}><IconNote /> Add a note</EmptyBtn>
                    </>
                  }
                />
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </Ctx.Provider>
  )
}

/* ─────────────────────────────── controls ─────────────────────────────── */

function ToolBtn({ children, onClick, title, disabled = false, icon = false, active = false }: { children: ReactNode; onClick(): void; title: string; disabled?: boolean; icon?: boolean; active?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-label={title}
      disabled={disabled}
      aria-pressed={active || undefined}
      className={cn(
        'inline-flex h-8 items-center justify-center gap-1.5 rounded-lg text-[12px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40',
        icon ? 'w-8' : 'px-2 sm:px-2.5',
        active ? 'bg-surface-sunken text-content' : 'text-content-muted hover:bg-surface-sunken hover:text-content disabled:hover:bg-transparent',
      )}
    >
      {children}
    </button>
  )
}

function EmptyBtn({ children, onClick, primary = false }: { children: ReactNode; onClick(): void; primary?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'inline-flex h-9 items-center gap-1.5 rounded-lg px-3.5 text-[13px] font-medium transition-colors',
        primary ? 'bg-brand-600 text-white hover:bg-brand-700' : 'border border-edge-default bg-surface-raised text-content hover:border-edge-strong',
      )}
    >
      {children}
    </button>
  )
}

/** A popover anchored under its trigger; closes on outside click and Esc (without closing the surface). */
function Popover({ trigger, children, width = 'w-72' }: { trigger(open: boolean, toggle: () => void): ReactNode; children(close: () => void): ReactNode; width?: string }) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false) }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false) } }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey, true)
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey, true) }
  }, [open])
  return (
    <div ref={ref} className="relative">
      {trigger(open, () => setOpen((o) => !o))}
      {open ? (
        <div className={cn('pop-in absolute right-0 top-full z-30 mt-1.5 overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-xl', width)}>
          {children(() => setOpen(false))}
        </div>
      ) : null}
    </div>
  )
}

function PinMenu({ blocks, pinned, onPin, onUnpin, onPinAll }: { blocks: UiBlock[]; pinned: Set<string>; onPin(b: UiBlock): void; onUnpin(id: string): void; onPinAll(): void }) {
  const left = blocks.filter((b) => !pinned.has(b.id)).length
  return (
    <Popover
      trigger={(open, toggle) => (
        <ToolBtn onClick={toggle} active={open} disabled={!blocks.length} title={blocks.length ? 'Pin visuals from this conversation' : 'No visuals in this conversation yet'}>
          <IconPin size={13} /><span className="hidden md:inline">Visuals</span>
          {left ? <span className="rounded-full bg-brand-50 px-1.5 text-[10px] tabular-nums text-brand-700 dark:bg-brand-500/15 dark:text-brand-300">{left}</span> : null}
        </ToolBtn>
      )}
    >
      {(close) => (
        <>
          <div className="flex items-center justify-between border-b border-edge-subtle px-3 py-1.5">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">This conversation · {blocks.length}</span>
            {left ? <button type="button" onClick={() => { onPinAll(); close() }} className="rounded px-1.5 py-0.5 text-[11px] font-medium text-brand-700 hover:bg-brand-50 dark:text-brand-300 dark:hover:bg-brand-500/10">Pin all</button> : null}
          </div>
          <ul className="max-h-72 overflow-y-auto p-1">
            {blocks.slice().reverse().map((b) => {
              const on = pinned.has(b.id)
              return (
                <li key={b.id}>
                  <button type="button" onClick={() => (on ? onUnpin(b.id) : onPin(b))} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] hover:bg-surface-sunken">
                    <span className={cn('flex h-4 w-4 shrink-0 items-center justify-center rounded border', on ? 'border-brand-500 bg-brand-500 text-white' : 'border-edge-strong')}>{on ? <IconCheck size={10} /> : null}</span>
                    <span className="min-w-0 flex-1 truncate text-content">{b.title ?? b.component}</span>
                    <span className="shrink-0 font-mono text-[10px] text-content-subtle">{b.component}</span>
                  </button>
                </li>
              )
            })}
          </ul>
        </>
      )}
    </Popover>
  )
}

function MoreMenu({ empty, onPng, onSvg, onJson, onImport, onClear }: { empty: boolean; onPng(): void; onSvg(): void; onJson(): void; onImport(f: File): void; onClear(): void }) {
  const file = useRef<HTMLInputElement>(null)
  const Item = ({ children, onClick, disabled, danger }: { children: ReactNode; onClick(): void; disabled?: boolean; danger?: boolean }) => (
    <button type="button" disabled={disabled} onClick={onClick} className={cn('flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-[12px] disabled:opacity-40', danger ? 'text-rose-600 hover:bg-rose-50 dark:text-rose-300 dark:hover:bg-rose-500/10' : 'text-content hover:bg-surface-sunken')}>
      {children}
    </button>
  )
  return (
    <>
      <input ref={file} type="file" accept="application/json,.json" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) onImport(f); e.target.value = '' }} />
      <Popover width="w-52" trigger={(open, toggle) => <ToolBtn onClick={toggle} active={open} title="Export, import, clear" icon><IconMore /></ToolBtn>}>
        {(close) => (
          <div className="p-1">
            <div className="px-2.5 pb-0.5 pt-1 text-[10px] font-semibold uppercase tracking-wider text-content-subtle">Export</div>
            <Item disabled={empty} onClick={() => { close(); onPng() }}>PNG image</Item>
            <Item disabled={empty} onClick={() => { close(); onSvg() }}>SVG (portable vector)</Item>
            <Item disabled={empty} onClick={() => { close(); onJson() }}>JSON (re-importable)</Item>
            <div className="my-1 h-px bg-edge-subtle" />
            <Item onClick={() => { close(); file.current?.click() }}>Import JSON…</Item>
            <Item danger disabled={empty} onClick={() => { close(); onClear() }}>Clear canvas</Item>
          </div>
        )}
      </Popover>
    </>
  )
}
