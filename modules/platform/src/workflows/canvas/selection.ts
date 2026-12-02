import { layers } from '../model/layout.ts'
import type { DesignerEdge, DesignerGraph, DesignerNode } from '../model/project.ts'
import { allNodes } from '../model/project.ts'

/**
 * What the canvas is showing and how a person moves around it (design 0029
 * §9 #8, #10, #15): the VIEW (the main graph with its exit lane, or one
 * sub-flow opened on its own), the order Tab walks it in, the card an
 * ⌥+arrow lands on, and a card's lineage for hover highlighting.
 *
 * Everything here works on a view computed once per projection; the lookups a
 * gesture makes per event are maps, not scans of every edge per card.
 *
 * Pure: `selection_test.ts`.
 */

/** Designer card size in edit mode (§6.8: 248 × 72). */
export const CARD_W = 248
export const CARD_H = 72

export interface View {
  /** The sub-flow template opened, or null for the main graph. */
  scope: string | null
  /** The DAG template a drop lands in (the entry, or the opened sub-flow). */
  dag: string
  nodes: DesignerNode[]
  edges: DesignerEdge[]
  editable: boolean
  /** The way back up: the sub-flow cards that lead here, outermost first. */
  trail: Array<{ uid: string; id: string; template: string }>
}

const views = new WeakMap<DesignerGraph, Map<string, View>>()

function findGroup(
  nodes: readonly DesignerNode[],
  template: string,
  trail: View['trail'],
): { node: DesignerNode; trail: View['trail'] } | undefined {
  for (const n of nodes) {
    if (!n.group) continue
    const here = [...trail, { uid: n.uid, id: n.id, template: n.group.template }]
    if (n.group.template === template) return { node: n, trail: here }
    const deeper = findGroup(n.group.nodes, template, here)
    if (deeper) return deeper
  }
  return undefined
}

/** The view of a graph: the main graph (and exit lane), or the opened sub-flow when it still exists. */
export function viewOf(g: DesignerGraph, scope: string | null = null): View {
  let byScope = views.get(g)
  if (!byScope) views.set(g, byScope = new Map())
  const key = scope ?? ''
  const hit = byScope.get(key)
  if (hit) return hit
  let v: View | undefined
  if (scope) {
    const found = findGroup(allNodes(g, false), scope, [])
    if (found && !found.node.group!.recursive) {
      const laneEditable = found.node.lane === 'main' ? g.editable : Boolean(g.exitLane?.editable)
      v = {
        scope,
        dag: scope,
        nodes: found.node.group!.nodes,
        edges: found.node.group!.edges,
        editable: laneEditable,
        trail: found.trail,
      }
    }
  }
  v ??= {
    scope: null,
    dag: g.entry,
    nodes: allNodes(g, false),
    edges: [...g.edges, ...(g.exitLane?.edges ?? [])],
    editable: g.editable,
    trail: [],
  }
  byScope.set(key, v)
  return v
}

/* ─────────────────────────── adjacency ─────────────────────────── */

export interface Adjacency {
  byUid: Map<string, DesignerNode>
  preds: Map<string, string[]>
  succs: Map<string, string[]>
  edgeKeys: Set<string>
}

const adjacencies = new WeakMap<View, Adjacency>()

export const edgeKey = (source: string, target: string) => `${source}\u0000${target}`

export function adjacency(v: View): Adjacency {
  const hit = adjacencies.get(v)
  if (hit) return hit
  const a: Adjacency = { byUid: new Map(), preds: new Map(), succs: new Map(), edgeKeys: new Set() }
  for (const n of v.nodes) a.byUid.set(n.uid, n)
  for (const e of v.edges) {
    ;(a.preds.get(e.target) ?? a.preds.set(e.target, []).get(e.target)!).push(e.source)
    ;(a.succs.get(e.source) ?? a.succs.set(e.source, []).get(e.source)!).push(e.target)
    a.edgeKeys.add(edgeKey(e.source, e.target))
  }
  adjacencies.set(v, a)
  return a
}

function reach(start: string, next: Map<string, string[]>): Set<string> {
  const seen = new Set<string>()
  const stack = [start]
  while (stack.length) {
    const n = stack.pop()!
    for (const m of next.get(n) ?? []) {
      if (seen.has(m)) continue
      seen.add(m)
      stack.push(m)
    }
  }
  return seen
}

const lineages = new WeakMap<View, Map<string, { up: Set<string>; down: Set<string> }>>()

/** Everything a card waits for (up) and everything that waits for it (down), transitively. Computed once per card per view. */
export function lineage(v: View, uid: string): { up: Set<string>; down: Set<string> } {
  let byUid = lineages.get(v)
  if (!byUid) lineages.set(v, byUid = new Map())
  const hit = byUid.get(uid)
  if (hit) return hit
  const a = adjacency(v)
  const out = { up: reach(uid, a.preds), down: reach(uid, a.succs) }
  byUid.set(uid, out)
  return out
}

/* ─────────────────────────── keyboard order ─────────────────────────── */

const orders = new WeakMap<View, string[]>()

/**
 * The order Tab walks the cards in: the main graph before the exit lane, then
 * by column (the layout's longest-path layer), then top to bottom, then name.
 */
export function topoOrder(v: View): string[] {
  const hit = orders.get(v)
  if (hit) return hit
  const layer = layers(v.nodes.map((n) => ({ id: n.uid })), v.edges)
  const out = [...v.nodes].sort((a, b) =>
    (a.lane === b.lane ? 0 : a.lane === 'main' ? -1 : 1) ||
    (layer.get(a.uid) ?? 0) - (layer.get(b.uid) ?? 0) ||
    a.position.y - b.position.y ||
    a.position.x - b.position.x ||
    (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0)
  ).map((n) => n.uid)
  orders.set(v, out)
  return out
}

/** The next card in Tab order (`dir` 1) or the previous (-1); null past either end, so focus can leave the canvas. */
export function stepFrom(v: View, current: string | null, dir: 1 | -1): string | null {
  const order = topoOrder(v)
  if (!order.length) return null
  if (!current) return dir === 1 ? order[0] : order[order.length - 1]
  const i = order.indexOf(current)
  if (i < 0) return order[0]
  const j = i + dir
  return j >= 0 && j < order.length ? order[j] : null
}

export type Direction = 'left' | 'right' | 'up' | 'down'

/**
 * The card an ⌥+arrow moves to. Left and right follow the connections (the
 * step it waits for, the step that waits for it — the nearest one by height),
 * falling back to the nearest card on that side; up and down go to the nearest
 * card above or below, preferring the same column.
 */
export function neighbour(v: View, uid: string, dir: Direction): string | null {
  const a = adjacency(v)
  const from = a.byUid.get(uid)
  if (!from) return null
  const nearestBy = (ids: readonly string[], score: (n: DesignerNode) => number) => {
    let best: DesignerNode | undefined
    let bestScore = Infinity
    for (const id of ids) {
      const n = a.byUid.get(id)
      if (!n || n.uid === uid) continue
      const s = score(n)
      if (s < bestScore || (s === bestScore && best && n.uid < best.uid)) {
        best = n
        bestScore = s
      }
    }
    return best?.uid ?? null
  }
  const dy = (n: DesignerNode) => Math.abs(n.position.y - from.position.y)
  const dx = (n: DesignerNode) => Math.abs(n.position.x - from.position.x)
  const all = v.nodes.map((n) => n.uid)
  switch (dir) {
    case 'left':
      return nearestBy(a.preds.get(uid) ?? [], dy) ??
        nearestBy(
          all.filter((id) => a.byUid.get(id)!.position.x < from.position.x),
          (n) => dx(n) + 2 * dy(n),
        )
    case 'right':
      return nearestBy(a.succs.get(uid) ?? [], dy) ??
        nearestBy(
          all.filter((id) => a.byUid.get(id)!.position.x > from.position.x),
          (n) => dx(n) + 2 * dy(n),
        )
    case 'up':
      return nearestBy(
        all.filter((id) => a.byUid.get(id)!.position.y < from.position.y),
        (n) => dy(n) + 2 * dx(n),
      )
    case 'down':
      return nearestBy(
        all.filter((id) => a.byUid.get(id)!.position.y > from.position.y),
        (n) => dy(n) + 2 * dx(n),
      )
  }
}

/* ─────────────────────────── selection sets ─────────────────────────── */

/** A selection after a click: replace it, or (⇧/⌘) toggle the card in or out. Order is kept; the primary is the last. */
export function toggleIn(selection: readonly string[], uid: string, additive: boolean): string[] {
  if (!additive) return [uid]
  return selection.includes(uid) ? selection.filter((x) => x !== uid) : [...selection, uid]
}

/** The cards of a selection that still exist in the view, in the selection's order. */
export function present(v: View, selection: readonly string[]): string[] {
  const a = adjacency(v)
  return selection.filter((id) => a.byUid.has(id))
}

export function rectOf(
  n: DesignerNode,
): { id: string; x: number; y: number; w: number; h: number } {
  return { id: n.uid, x: n.position.x, y: n.position.y, w: CARD_W, h: CARD_H }
}

/** The connections on a card's lineage: those between what it (transitively) waits for, and between what waits for it. */
export function lineageEdges(v: View, uid: string): Set<string> {
  const { up, down } = lineage(v, uid)
  const out = new Set<string>()
  for (const e of v.edges) {
    const upstream = (e.source === uid || up.has(e.source)) &&
      (e.target === uid || up.has(e.target))
    const downstream = (e.source === uid || down.has(e.source)) &&
      (e.target === uid || down.has(e.target))
    if (upstream || downstream) out.add(e.id)
  }
  return out
}
