import type { Finding, UiBlock } from '../agui/store.ts'

/**
 * The Adhar AI canvas — its document model.
 *
 * One canvas per conversation. Everything on it is a plain, serialisable node:
 *   • `block`  — a generative block the agent rendered (chart, table, finding,
 *                proposal…), pinned. The node keeps a SNAPSHOT of the block so
 *                the canvas survives the thread being trimmed, and the board
 *                renders the live block from the thread whenever it still exists;
 *   • `note`   — a sticky note, written by the operator or the agent;
 *   • `event`  — one moment on an incident timeline (a finding, a timeline item,
 *                a warning-event group);
 *   • `entity` — one thing in the incident's topology (a service, a pod…);
 *   • `frame`  — a labelled lane the incident layout draws around its parts.
 * Edges are arrows between any two nodes.
 *
 * Every change is an `op` applied by `applyOp`. That single funnel is what
 * gives the canvas undo, persistence and — once a transport exists — sync: an
 * op is small, JSON, and idempotent on node ids (see storage.ts `CanvasSync`).
 *
 * This file is pure: no React, no DOM, no storage. It is what the tests cover.
 */

export type NoteColor = 'yellow' | 'blue' | 'green' | 'pink' | 'slate'
export const NOTE_COLORS: readonly NoteColor[] = ['yellow', 'blue', 'green', 'pink', 'slate']

export type Severity = Finding['severity']
const SEVERITIES: readonly Severity[] = ['critical', 'warning', 'info', 'ok']

/** Who put a node there. The agent may only remove what it added. */
export type Author = 'operator' | 'agent'

interface NodeBase {
  id: string
  x: number
  y: number
  /** Width; omitted = the kind's default. */
  w?: number
  /** Height; omitted = sized by its content. */
  h?: number
  by?: Author
  /** Set on nodes a layout generated, so re-running it replaces them instead of piling up. */
  gen?: 'incident'
}

export interface BlockNode extends NodeBase {
  kind: 'block'
  block: UiBlock
}
export interface NoteNode extends NodeBase {
  kind: 'note'
  text: string
  color: NoteColor
}
export interface EventNode extends NodeBase {
  kind: 'event'
  label: string
  at?: string
  detail?: string
  severity: Severity
  source?: 'finding' | 'timeline' | 'events'
}
export interface EntityNode extends NodeBase {
  kind: 'entity'
  label: string
  sub?: string
  status?: string
  severity?: Severity
}
export interface FrameNode extends NodeBase {
  kind: 'frame'
  label: string
  w: number
  h: number
}

export type CanvasNode = BlockNode | NoteNode | EventNode | EntityNode | FrameNode
export type CanvasNodeKind = CanvasNode['kind']

export interface CanvasEdge {
  id: string
  from: string
  to: string
  label?: string
  dashed?: boolean
  by?: Author
  gen?: 'incident'
}

export interface CanvasDoc {
  v: 1
  threadId: string
  nodes: CanvasNode[]
  edges: CanvasEdge[]
  updatedAt: string
}

export type CanvasOp =
  | { op: 'add'; nodes: CanvasNode[]; edges?: CanvasEdge[] }
  | { op: 'update'; id: string; patch: Record<string, unknown> }
  | { op: 'move'; moves: Array<{ id: string; x: number; y: number }> }
  | { op: 'remove'; ids: string[] }
  | { op: 'connect'; edge: CanvasEdge }
  | { op: 'replace'; nodes: CanvasNode[]; edges: CanvasEdge[] }
  | { op: 'clear' }

/** Hard caps — a canvas is a working board, and every byte of it is persisted. */
export const LIMITS = { nodes: 400, edges: 800, text: 4000, label: 200 } as const

/** Components wide enough that half a board is too narrow for them. */
export const WIDE_COMPONENTS: ReadonlySet<string> = new Set(['topology', 'diff', 'time-series', 'table', 'log-viewer', 'heatmap', 'events-scan', 'resource-list'])

/** Default width per kind (block width depends on its component). */
export function defaultWidth(n: Pick<CanvasNode, 'kind'> & { block?: UiBlock }): number {
  switch (n.kind) {
    case 'block': return n.block && WIDE_COMPONENTS.has(n.block.component) ? 640 : 420
    case 'note': return 220
    case 'event': return 210
    case 'entity': return 180
    case 'frame': return 600
  }
}

/** Estimated height for layout and export, when the board has not measured the node. */
export function estimatedHeight(n: CanvasNode): number {
  if (n.h) return n.h
  switch (n.kind) {
    case 'block': return WIDE_COMPONENTS.has(n.block.component) ? 320 : 260
    case 'note': return Math.min(320, 96 + Math.ceil(n.text.length / 28) * 16)
    case 'event': return n.detail ? 92 : 64
    case 'entity': return 52
    case 'frame': return n.h
  }
}

export function sizeOf(n: CanvasNode): { w: number; h: number } {
  return { w: n.w ?? defaultWidth(n), h: estimatedHeight(n) }
}

export function emptyCanvas(threadId: string, now = new Date().toISOString()): CanvasDoc {
  return { v: 1, threadId, nodes: [], edges: [], updatedAt: now }
}

let seq = 0
/** A short unique id. `prefix` keeps ids readable for the agent (`note-…`, `pin-…`). */
export function canvasId(prefix: string): string {
  seq = (seq + 1) % 1_000_000
  return `${prefix}-${Date.now().toString(36)}${seq.toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

/** The node id a pinned block gets — stable, so pinning twice is a no-op. */
export const pinId = (blockId: string) => `pin-${blockId}`

/* ─────────────────────────────── reducer ─────────────────────────────── */

const finite = (v: unknown, fallback = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback)

/** Apply one op. Never throws and never mutates `doc`; an op that cannot apply returns `doc` unchanged. */
export function applyOp(doc: CanvasDoc, op: CanvasOp, now = new Date().toISOString()): CanvasDoc {
  const touch = (nodes: CanvasNode[], edges: CanvasEdge[]): CanvasDoc => ({ ...doc, nodes, edges: pruneEdges(nodes, edges), updatedAt: now })
  switch (op.op) {
    case 'add': {
      const incoming = new Map(op.nodes.map((n) => [n.id, n]))
      // Same id = replace in place: adding is idempotent, which is what lets a
      // remote replay of the same op (or a second pin of the same block) land once.
      const nodes = doc.nodes.map((n) => incoming.get(n.id) ?? n)
      for (const n of op.nodes) if (!doc.nodes.some((m) => m.id === n.id)) nodes.push(n)
      const edgeIn = new Map((op.edges ?? []).map((e) => [e.id, e]))
      const edges = doc.edges.map((e) => edgeIn.get(e.id) ?? e)
      for (const e of op.edges ?? []) if (!doc.edges.some((m) => m.id === e.id)) edges.push(e)
      return touch(nodes.slice(0, LIMITS.nodes), edges.slice(0, LIMITS.edges))
    }
    case 'update': {
      const i = doc.nodes.findIndex((n) => n.id === op.id)
      if (i < 0) {
        const j = doc.edges.findIndex((e) => e.id === op.id)
        if (j < 0) return doc
        const edges = doc.edges.slice()
        const { id: _i, from: _f, to: _t, ...patch } = op.patch as Partial<CanvasEdge>
        edges[j] = { ...edges[j], ...patch }
        return touch(doc.nodes, edges)
      }
      const nodes = doc.nodes.slice()
      // id and kind are identity, never patchable.
      const { id: _id, kind: _kind, ...patch } = op.patch as Partial<CanvasNode>
      nodes[i] = { ...nodes[i], ...patch } as CanvasNode
      return touch(nodes, doc.edges)
    }
    case 'move': {
      const at = new Map(op.moves.map((m) => [m.id, m]))
      let changed = false
      const nodes = doc.nodes.map((n) => {
        const m = at.get(n.id)
        if (!m) return n
        const x = Math.round(finite(m.x, n.x))
        const y = Math.round(finite(m.y, n.y))
        if (x === n.x && y === n.y) return n
        changed = true
        return { ...n, x, y }
      })
      return changed ? touch(nodes, doc.edges) : doc
    }
    case 'remove': {
      const gone = new Set(op.ids)
      const nodes = doc.nodes.filter((n) => !gone.has(n.id))
      const edges = doc.edges.filter((e) => !gone.has(e.id))
      if (nodes.length === doc.nodes.length && edges.length === doc.edges.length) return doc
      return touch(nodes, edges)
    }
    case 'connect': {
      const e = op.edge
      if (e.from === e.to) return doc
      if (!doc.nodes.some((n) => n.id === e.from) || !doc.nodes.some((n) => n.id === e.to)) return doc
      // One arrow per direction between two nodes: connecting again relabels it.
      const same = doc.edges.findIndex((x) => x.from === e.from && x.to === e.to)
      const edges = doc.edges.slice()
      if (same >= 0) edges[same] = { ...edges[same], ...e, id: edges[same].id }
      else if (edges.length < LIMITS.edges) edges.push(e)
      else return doc
      return touch(doc.nodes, edges)
    }
    case 'replace':
      return touch(op.nodes.slice(0, LIMITS.nodes), op.edges.slice(0, LIMITS.edges))
    case 'clear':
      return doc.nodes.length || doc.edges.length ? touch([], []) : doc
  }
}

/** An arrow whose end was removed goes with it. */
function pruneEdges(nodes: CanvasNode[], edges: CanvasEdge[]): CanvasEdge[] {
  const ids = new Set(nodes.map((n) => n.id))
  const kept = edges.filter((e) => ids.has(e.from) && ids.has(e.to))
  return kept.length === edges.length ? edges : kept
}

/* ───────────────────────────── serialisation ───────────────────────────── */

const FORMAT = 'adhar.canvas'

/** The canvas as a portable JSON document (what "Export JSON" downloads and storage keeps). */
export function serializeCanvas(doc: CanvasDoc): string {
  return JSON.stringify({ format: FORMAT, ...doc })
}

const s = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v ? v.slice(0, max) : undefined)
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null)
const sev = (v: unknown): Severity => (SEVERITIES.includes(v as Severity) ? v as Severity : 'info')
const author = (v: unknown): Author | undefined => (v === 'agent' || v === 'operator' ? v : undefined)

function parseNode(raw: unknown): CanvasNode | null {
  const r = obj(raw)
  if (!r) return null
  const id = s(r.id, 120)
  if (!id) return null
  const base: NodeBase = {
    id,
    x: Math.round(finite(r.x)),
    y: Math.round(finite(r.y)),
    ...(typeof r.w === 'number' && r.w > 0 ? { w: Math.min(4000, Math.round(r.w)) } : {}),
    ...(typeof r.h === 'number' && r.h > 0 ? { h: Math.min(4000, Math.round(r.h)) } : {}),
    ...(author(r.by) ? { by: author(r.by) } : {}),
    ...(r.gen === 'incident' ? { gen: 'incident' as const } : {}),
  }
  switch (r.kind) {
    case 'block': {
      const b = obj(r.block)
      const bid = s(b?.id, 200)
      const component = s(b?.component, 80)
      if (!b || !bid || !component) return null
      const block: UiBlock = { id: bid, component, props: obj(b.props) ?? {}, ...(s(b.title, LIMITS.label) ? { title: s(b.title, LIMITS.label) } : {}) }
      return { ...base, kind: 'block', block }
    }
    case 'note':
      return { ...base, kind: 'note', text: s(r.text, LIMITS.text) ?? '', color: NOTE_COLORS.includes(r.color as NoteColor) ? r.color as NoteColor : 'yellow' }
    case 'event': {
      const label = s(r.label, LIMITS.label)
      if (!label) return null
      return {
        ...base,
        kind: 'event',
        label,
        severity: sev(r.severity),
        ...(s(r.at, 64) ? { at: s(r.at, 64) } : {}),
        ...(s(r.detail, 600) ? { detail: s(r.detail, 600) } : {}),
        ...(r.source === 'finding' || r.source === 'timeline' || r.source === 'events' ? { source: r.source } : {}),
      }
    }
    case 'entity': {
      const label = s(r.label, LIMITS.label)
      if (!label) return null
      return {
        ...base,
        kind: 'entity',
        label,
        ...(s(r.sub, LIMITS.label) ? { sub: s(r.sub, LIMITS.label) } : {}),
        ...(s(r.status, 64) ? { status: s(r.status, 64) } : {}),
        ...(SEVERITIES.includes(r.severity as Severity) ? { severity: r.severity as Severity } : {}),
      }
    }
    case 'frame': {
      const label = s(r.label, LIMITS.label) ?? ''
      return { ...base, kind: 'frame', label, w: base.w ?? 600, h: base.h ?? 200 }
    }
    default:
      return null
  }
}

function parseEdge(raw: unknown): CanvasEdge | null {
  const r = obj(raw)
  const id = s(r?.id, 120)
  const from = s(r?.from, 120)
  const to = s(r?.to, 120)
  if (!r || !id || !from || !to || from === to) return null
  return {
    id,
    from,
    to,
    ...(s(r.label, LIMITS.label) ? { label: s(r.label, LIMITS.label) } : {}),
    ...(r.dashed === true ? { dashed: true } : {}),
    ...(author(r.by) ? { by: author(r.by) } : {}),
    ...(r.gen === 'incident' ? { gen: 'incident' as const } : {}),
  }
}

/**
 * Read a canvas back — from storage, a server, or a file the operator imported.
 * Anything malformed is dropped rather than trusted: nodes without an id or a
 * known kind, edges to nodes that do not exist, oversized text. `threadId`
 * rebinds an imported canvas to the conversation it is being opened in.
 */
export function parseCanvas(input: unknown, threadId?: string): CanvasDoc | null {
  let raw: unknown = input
  if (typeof input === 'string') {
    try { raw = JSON.parse(input) } catch { return null }
  }
  const r = obj(raw)
  if (!r || (r.format !== undefined && r.format !== FORMAT)) return null
  if (!Array.isArray(r.nodes)) return null
  const nodes: CanvasNode[] = []
  const seen = new Set<string>()
  for (const n of r.nodes) {
    const node = parseNode(n)
    if (!node || seen.has(node.id)) continue
    seen.add(node.id)
    nodes.push(node)
    if (nodes.length >= LIMITS.nodes) break
  }
  const edges: CanvasEdge[] = []
  for (const e of Array.isArray(r.edges) ? r.edges : []) {
    const edge = parseEdge(e)
    if (!edge || !seen.has(edge.from) || !seen.has(edge.to) || edges.some((x) => x.id === edge.id)) continue
    edges.push(edge)
    if (edges.length >= LIMITS.edges) break
  }
  const tid = threadId ?? s(r.threadId, 200)
  if (!tid) return null
  return { v: 1, threadId: tid, nodes, edges, updatedAt: s(r.updatedAt, 40) ?? new Date(0).toISOString() }
}

/* ───────────────────────────── description ───────────────────────────── */

/** A one-line, human/agent-readable gist of a node. */
export function nodeGist(n: CanvasNode): string {
  switch (n.kind) {
    case 'block': return `${n.block.component}${n.block.title ? `: ${n.block.title}` : ''}`
    case 'note': return n.text.length > 120 ? `${n.text.slice(0, 119)}…` : n.text
    case 'event': return `${n.severity}${n.at ? ` @ ${n.at}` : ''}: ${n.label}`
    case 'entity': return `${n.label}${n.sub ? ` (${n.sub})` : ''}${n.status ? ` — ${n.status}` : ''}`
    case 'frame': return n.label
  }
}

/**
 * What the agent is told about the canvas on every turn: what is on it (ids,
 * so it can connect and annotate them), and which of this conversation's
 * visuals are not pinned yet (ids it can pass to `canvas_pin_block`).
 */
export function describeCanvas(doc: CanvasDoc, available: UiBlock[]) {
  const pinned = new Set(doc.nodes.flatMap((n) => (n.kind === 'block' ? [n.block.id] : [])))
  const nodes = doc.nodes.filter((n) => n.kind !== 'frame')
  return {
    nodes: nodes.slice(0, 60).map((n) => ({ id: n.id, kind: n.kind, by: n.by ?? 'operator', text: nodeGist(n) })),
    ...(nodes.length > 60 ? { moreNodes: nodes.length - 60 } : {}),
    arrows: doc.edges.slice(0, 60).map((e) => `${e.from} -> ${e.to}${e.label ? ` (${e.label})` : ''}`),
    unpinnedVisuals: available.filter((b) => !pinned.has(b.id)).slice(0, 30).map((b) => ({ block_id: b.id, component: b.component, title: b.title })),
  }
}

/** Plain-text lines summarising a block's content — for the SVG export, where live components cannot go. */
export function blockSummaryLines(block: UiBlock, max = 8): string[] {
  const p = block.props ?? {}
  const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x) => obj(x)) as Record<string, unknown>[] : [])
  const txt = (v: unknown) => (v == null ? '' : typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v))
  let lines: string[] = []
  switch (block.component) {
    case 'metrics': case 'stat-grid': case 'gauge': {
      const items = arr(p.items).length ? arr(p.items) : block.component === 'gauge' ? [p] : []
      lines = items.map((it) => `${txt(it.label ?? it.name)}: ${txt(it.value)}${(it.unit ?? p.unit) ? ` ${txt(it.unit ?? p.unit)}` : ''}`)
      break
    }
    case 'timeline':
      lines = arr(p.items).map((it) => `${it.at ? `${txt(it.at)}  ` : ''}${txt(it.label)}`)
      break
    case 'time-series': {
      const nums = (v: unknown) => (Array.isArray(v) ? v.map((x) => (typeof x === 'number' ? x : Number(obj(x)?.v ?? obj(x)?.value ?? x))).filter(Number.isFinite) : [])
      const unit = p.unit ? ` ${txt(p.unit)}` : ''
      const series = arr(p.series).length ? arr(p.series) : [p]
      lines = series.map((s) => {
        const pts = nums(s.points ?? s.values ?? s.data)
        if (!pts.length) return ''
        return `${txt(s.label ?? s.name) || 'series'}: last ${pts[pts.length - 1]}${unit} · min ${Math.min(...pts)} · max ${Math.max(...pts)}${unit} (${pts.length} pts)`
      })
      break
    }
    case 'bar-chart':
      lines = arr(p.items).map((it) => `${txt(it.label)}: ${txt(it.value)}${p.unit ? ` ${txt(p.unit)}` : ''}`)
      break
    case 'checklist':
      lines = arr(p.items).map((it) => `[${txt(it.status) || ' '}] ${txt(it.label ?? it.text)}`)
      break
    case 'events-scan':
      lines = arr(p.groups).map((g) => `${txt(g.reason)} ×${txt(g.count ?? 1)}  ${txt(g.object)}`)
      break
    case 'table': {
      const rows = arr(p.rows)
      const cols = arr(p.columns).length
        ? arr(p.columns).map((c) => ({ key: txt(c.key), label: txt(c.label ?? c.key) }))
        : Object.keys(rows[0] ?? {}).map((k) => ({ key: k, label: k }))
      if (cols.length) lines.push(cols.map((c) => c.label).join(' · '))
      for (const row of rows) lines.push(cols.map((c) => txt(row[c.key]) || '—').join(' · '))
      break
    }
    case 'resource-list':
      lines = arr(p.items).map((r) => `${r.kind ? `${txt(r.kind)}/` : ''}${txt(r.name)}${r.status ? ` — ${txt(r.status)}` : ''}`)
      break
    case 'topology':
      lines = arr(p.edges).map((e) => `${txt(e.from ?? e.source)} → ${txt(e.to ?? e.target)}`)
      if (!lines.length) lines = arr(p.nodes).map((n) => txt(n.label ?? n.name ?? n.id))
      break
    case 'callout': case 'proposal':
      lines = [txt(p.title), txt(p.text ?? p.summary ?? p.description ?? p.body), txt(p.href)].filter(Boolean)
      break
    case 'log-viewer':
      lines = (Array.isArray(p.lines) ? p.lines.map(txt) : txt(p.lines).split('\n')).slice(-max)
      break
    default: {
      // Unknown shape: its scalar props are the best honest summary.
      lines = Object.entries(p).filter(([, v]) => v != null && typeof v !== 'object').map(([k, v]) => `${k}: ${txt(v)}`)
    }
  }
  lines = lines.map((l) => l.trim()).filter(Boolean)
  if (lines.length > max) lines = [...lines.slice(0, max - 1), `+${lines.length - max + 1} more`]
  return lines
}
