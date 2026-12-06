import { useRef } from 'react'
import type { Finding, UiBlock } from '../agui/store.ts'
import { useAssistAction, useAssistReadable } from '../agui/page-actions.ts'
import { arrangeLayout, incidentLayout, placeNew } from './layout.ts'
import {
  type Author,
  type BlockNode,
  canvasId,
  type CanvasDoc,
  type CanvasOp,
  defaultWidth,
  describeCanvas,
  estimatedHeight,
  LIMITS,
  NOTE_COLORS,
  type NoteColor,
  type NoteNode,
  pinId,
} from './model.ts'
import { canvasStore, useCanvas } from './store.ts'

/**
 * Canvas operations shared by the board's buttons and the agent's page
 * actions — one implementation, so "Pin all" and `canvas_pin_block` cannot
 * disagree about where a pin lands.
 */

/** Ops that pin `blocks` (skipping ones already pinned), each placed after the last. */
export function pinOps(doc: CanvasDoc, blocks: UiBlock[], by: Author, nearId?: string): { ops: CanvasOp[]; pinned: string[]; already: string[] } {
  const ops: CanvasOp[] = []
  const pinned: string[] = []
  const already: string[] = []
  let work = doc
  let near = nearId
  for (const block of blocks) {
    const id = pinId(block.id)
    if (work.nodes.some((n) => n.id === id)) { already.push(id); continue }
    const draft: BlockNode = { id, kind: 'block', block, x: 0, y: 0, by }
    const at = placeNew(work, { w: defaultWidth(draft), h: estimatedHeight(draft) }, near)
    const op: CanvasOp = { op: 'add', nodes: [{ ...draft, ...at }] }
    work = { ...work, nodes: [...work.nodes, { ...draft, ...at }] }
    ops.push(op)
    pinned.push(id)
    near = id
  }
  return { ops, pinned, already }
}

/** The op that adds a note (and, optionally, an arrow from it to `connectTo`). */
export function noteOps(doc: CanvasDoc, text: string, opts: { by: Author; color?: NoteColor; near?: string; connectTo?: string; at?: { x: number; y: number } }): { ops: CanvasOp[]; id: string } {
  const id = canvasId('note')
  const draft: NoteNode = { id, kind: 'note', text: text.slice(0, LIMITS.text), color: opts.color ?? (opts.by === 'agent' ? 'blue' : 'yellow'), x: 0, y: 0, by: opts.by }
  const at = opts.at ?? placeNew(doc, { w: defaultWidth(draft), h: estimatedHeight(draft) }, opts.near ?? opts.connectTo)
  const ops: CanvasOp[] = [{ op: 'add', nodes: [{ ...draft, ...at }] }]
  if (opts.connectTo && doc.nodes.some((n) => n.id === opts.connectTo)) {
    ops.push({ op: 'connect', edge: { id: canvasId('edge'), from: id, to: opts.connectTo, by: opts.by } })
  }
  return { ops, id }
}

export interface CanvasAssistOptions {
  threadId: string
  /** Every generative block in the conversation, oldest first. */
  blocks: UiBlock[]
  /** The agent's findings from the latest run. */
  findings: Finding[]
  /** Called after the agent changed the canvas (the surface tells the operator). */
  onAgentEdit?(what: string): void
}

/**
 * Make the canvas agent-addressable while the Adhar AI surface is mounted.
 *
 * Every action is `risk: 'read'` — it runs without an approval card. That is
 * deliberate and narrow: these actions change nothing outside this browser
 * tab's board (no cluster, no repo, no service), every change is one undo step
 * the operator can take back with ⌘Z, and the agent may only remove what the
 * agent itself added. An approval card per sticky note would make the canvas
 * unusable as a scratchpad for an investigation, which is its whole point.
 */
export function useCanvasAssist({ threadId, blocks, findings, onAgentEdit }: CanvasAssistOptions): void {
  const { doc } = useCanvas(threadId)
  const latest = useRef({ threadId, blocks, findings, onAgentEdit })
  latest.current = { threadId, blocks, findings, onAgentEdit }

  const now = () => canvasStore.get(latest.current.threadId).doc
  const apply = (ops: CanvasOp[], what: string) => {
    if (!ops.length) return
    canvasStore.dispatch(latest.current.threadId, ops)
    latest.current.onAgentEdit?.(what)
  }
  const nodeIds = () => now().nodes.filter((n) => n.kind !== 'frame').map((n) => n.id)

  useAssistReadable(
    'The Adhar AI canvas for this conversation: a board you and the operator share (they see it via the Canvas button). ' +
      '`nodes` are on it (ids work with canvas_connect, canvas_add_note.near/connect_to and canvas_remove); ' +
      '`unpinnedVisuals` are visuals from this conversation you can pin with canvas_pin_block.',
    doc.nodes.length || blocks.length ? describeCanvas(doc, blocks) : undefined,
  )

  useAssistAction<{ text: string; color?: string; near?: string; connect_to?: string }>({
    name: 'canvas_add_note',
    title: 'Add a note to the canvas',
    description: 'Add a sticky note to the conversation canvas — a hypothesis, a decision, a next step, an annotation on a visual. ' +
      'Optionally place it beside a node (`near`) or draw an arrow from it to a node (`connect_to`). Returns the note id.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The note, plain text, up to a few sentences.' },
        color: { type: 'string', enum: [...NOTE_COLORS], description: 'Optional. Default blue for your notes; rose-like `pink` for risks, `green` for resolved.' },
        near: { type: 'string', description: 'Optional node id to place the note beside.' },
        connect_to: { type: 'string', description: 'Optional node id to draw an arrow to from the note.' },
      },
      required: ['text'],
    },
    risk: 'read',
    handler: ({ text, color, near, connect_to }) => {
      const t = typeof text === 'string' ? text.trim() : ''
      if (!t) return { error: 'text is required' }
      const ids = nodeIds()
      for (const ref of [near, connect_to]) if (ref && !ids.includes(ref)) return { error: `no node "${ref}" on the canvas`, nodes: ids.slice(0, 40) }
      const { ops, id } = noteOps(now(), t, { by: 'agent', color: NOTE_COLORS.includes(color as NoteColor) ? color as NoteColor : undefined, near, connectTo: connect_to })
      apply(ops, 'added a note')
      return { ok: true, id }
    },
  })

  useAssistAction<{ block_ids?: string[]; all?: boolean; near?: string }>({
    name: 'canvas_pin_block',
    title: 'Pin visuals to the canvas',
    description: 'Pin visuals (charts, tables, findings, proposals…) you rendered in this conversation onto the canvas as live nodes. ' +
      'Pass `block_ids` from the canvas readable\'s `unpinnedVisuals`, or `all: true`. Returns the canvas node ids.',
    parameters: {
      type: 'object',
      properties: {
        block_ids: { type: 'array', items: { type: 'string' }, description: 'Block ids to pin.' },
        all: { type: 'boolean', description: 'Pin every visual from this conversation that is not pinned yet.' },
        near: { type: 'string', description: 'Optional node id to place the first pin beside.' },
      },
    },
    risk: 'read',
    handler: ({ block_ids, all, near }) => {
      const pool = latest.current.blocks
      const wanted = all ? pool : pool.filter((b) => Array.isArray(block_ids) && block_ids.includes(b.id))
      const unknown = Array.isArray(block_ids) ? block_ids.filter((id) => !pool.some((b) => b.id === id)) : []
      if (!wanted.length) {
        return { error: unknown.length ? `no visual with id ${unknown.join(', ')} in this conversation` : 'pass block_ids or all: true', available: pool.map((b) => ({ block_id: b.id, component: b.component, title: b.title })).slice(0, 30) }
      }
      const { ops, pinned, already } = pinOps(now(), wanted, 'agent', near && nodeIds().includes(near) ? near : undefined)
      apply(ops, `pinned ${pinned.length} visual${pinned.length === 1 ? '' : 's'}`)
      return { ok: true, pinned, alreadyPinned: already, ...(unknown.length ? { unknown } : {}) }
    },
  })

  useAssistAction<{ from: string; to: string; label?: string }>({
    name: 'canvas_connect',
    title: 'Draw an arrow on the canvas',
    description: 'Draw an arrow between two canvas nodes (cause → effect, depends on, led to). Connecting the same pair again relabels the arrow.',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Source node id.' },
        to: { type: 'string', description: 'Target node id.' },
        label: { type: 'string', description: 'Optional short label, e.g. "caused", "depends on".' },
      },
      required: ['from', 'to'],
    },
    risk: 'read',
    handler: ({ from, to, label }) => {
      const ids = nodeIds()
      const missing = [from, to].filter((id) => !ids.includes(id))
      if (missing.length) return { error: `no node ${missing.join(', ')} on the canvas`, nodes: ids.slice(0, 40) }
      if (from === to) return { error: 'from and to must differ' }
      const id = canvasId('edge')
      apply([{ op: 'connect', edge: { id, from, to, by: 'agent', ...(typeof label === 'string' && label.trim() ? { label: label.trim().slice(0, LIMITS.label) } : {}) } }], 'drew an arrow')
      const edge = now().edges.find((e) => e.from === from && e.to === to)
      return { ok: true, id: edge?.id ?? id }
    },
  })

  useAssistAction<{ mode: 'incident' | 'arrange' }>({
    name: 'canvas_layout',
    title: 'Lay out the canvas',
    description: 'Lay out the conversation canvas. `incident` builds an incident map from your findings, timeline and warning-event visuals ' +
      '(a time-ordered timeline lane) and topology visuals plus the resources your findings name (a topology lane), linking each finding ' +
      'to what it affects; re-running replaces the previous map and never moves the operator\'s own nodes. `arrange` tidies the pinned visuals and notes into rows.',
    parameters: {
      type: 'object',
      properties: { mode: { type: 'string', enum: ['incident', 'arrange'] } },
      required: ['mode'],
    },
    risk: 'read',
    handler: ({ mode }) => {
      if (mode === 'arrange') {
        const moves = arrangeLayout(now())
        apply([{ op: 'move', moves }], 'arranged the canvas')
        return { ok: true, arranged: moves.length }
      }
      const r = incidentLayout(now(), { findings: latest.current.findings, blocks: latest.current.blocks })
      if (!r.events && !r.entities) return { error: 'nothing to map yet — the incident map is built from findings, timeline, events-scan and topology visuals in this conversation' }
      apply([{ op: 'replace', nodes: r.nodes, edges: r.edges }], 'mapped the incident')
      return { ok: true, timelineEvents: r.events, topologyNodes: r.entities }
    },
  })

  useAssistAction<{ ids: string[] }>({
    name: 'canvas_remove',
    title: 'Remove from the canvas',
    description: 'Remove canvas nodes or arrows that YOU added (the operator\'s own notes and pins are theirs to remove). Their arrows go with them.',
    parameters: {
      type: 'object',
      properties: { ids: { type: 'array', items: { type: 'string' }, description: 'Node or arrow ids.' } },
      required: ['ids'],
    },
    risk: 'read',
    handler: ({ ids }) => {
      const d = now()
      const asked = Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : []
      const mine = (id: string) => d.nodes.find((n) => n.id === id)?.by === 'agent' || d.edges.find((e) => e.id === id)?.by === 'agent' || d.edges.find((e) => e.id === id)?.gen === 'incident'
      const removable = asked.filter(mine)
      const refused = asked.filter((id) => !removable.includes(id))
      apply(removable.length ? [{ op: 'remove', ids: removable }] : [], `removed ${removable.length} item${removable.length === 1 ? '' : 's'}`)
      return { ok: removable.length > 0, removed: removable, ...(refused.length ? { refused, why: 'not found, or added by the operator' } : {}) }
    },
  })
}
