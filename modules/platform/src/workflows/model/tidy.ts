import { CARD_WIDTH, layoutGraph, type Positions } from './layout.ts'

/**
 * "Tidy (ELK layered)" (design 0029 §9 #5): the opt-in second layout, next to
 * the deterministic in-house one (`layout.ts`, still the default and the
 * fallback). This file is the PURE half — the graph handed to ELK and the
 * positions read back — so it is testable and carries no ELK code; the ELK
 * engine itself is loaded only when a person asks for a tidy
 * (`canvas/tidy.ts`, its own lazy chunk; `chunks_test.ts` holds that).
 *
 * Deterministic: children and edges are sorted, the options are fixed and
 * the seed is set, so the same graph tidies to the same picture.
 */

/** Edit-mode card size (§6.8). */
export const TIDY_CARD = { width: CARD_WIDTH, height: 72 }
export const TIDY_ROW_GAP = 28
export const TIDY_COL_GAP = 64
export const TIDY_LANE_GAP = 56

/** The ELK options: layered, left to right, seeded. */
export const ELK_OPTIONS: Readonly<Record<string, string>> = {
  'elk.algorithm': 'layered',
  'elk.direction': 'RIGHT',
  'elk.randomSeed': '1',
  'elk.spacing.nodeNode': String(TIDY_ROW_GAP),
  'elk.layered.spacing.nodeNodeBetweenLayers': String(TIDY_COL_GAP),
  'elk.layered.spacing.edgeNodeBetweenLayers': '24',
  'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
  'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
  'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
  'elk.layered.cycleBreaking.strategy': 'GREEDY_MODEL_ORDER',
  'elk.edgeRouting': 'ORTHOGONAL',
  'elk.padding': '[top=0,left=0,bottom=0,right=0]',
}

export interface TidyNode {
  id: string
  lane?: 'main' | 'exit'
}

export interface TidyEdge {
  source: string
  target: string
}

export interface ElkInput {
  id: string
  layoutOptions: Record<string, string>
  children: Array<{ id: string; width: number; height: number }>
  edges: Array<{ id: string; sources: string[]; targets: string[] }>
}

export interface ElkOutput {
  children?: Array<{ id: string; x?: number; y?: number }>
}

const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** The graph ELK lays out: the main lane's cards and the connections between them, in a fixed order. */
export function elkInput(nodes: readonly TidyNode[], edges: readonly TidyEdge[]): ElkInput {
  const main = nodes.filter((n) => n.lane !== 'exit').map((n) => n.id).sort(byId)
  const ids = new Set(main)
  const seen = new Set<string>()
  const es = edges
    .filter((e) => ids.has(e.source) && ids.has(e.target) && e.source !== e.target)
    .map((e) => ({ source: e.source, target: e.target }))
    .sort((a, b) => byId(a.source, b.source) || byId(a.target, b.target))
    .filter((e) => {
      const k = `${e.source}\u0000${e.target}`
      return !seen.has(k) && Boolean(seen.add(k))
    })
  return {
    id: 'root',
    layoutOptions: { ...ELK_OPTIONS },
    children: main.map((id) => ({ id, ...TIDY_CARD })),
    edges: es.map((e, i) => ({ id: `e${i}`, sources: [e.source], targets: [e.target] })),
  }
}

/**
 * Positions from ELK's answer: the main lane from its layout (moved so its
 * top-left card sits at the origin, snapped to whole pixels), the exit lane in
 * one row below it — as `layout.ts` places it.
 */
export function tidyPositions(nodes: readonly TidyNode[], out: ElkOutput): Positions {
  const got = new Map((out.children ?? []).map((c) => [c.id, { x: c.x ?? 0, y: c.y ?? 0 }]))
  const main = nodes.filter((n) => n.lane !== 'exit')
  const pts = main.map((n) => got.get(n.id)).filter((p): p is { x: number; y: number } =>
    Boolean(p)
  )
  const minX = pts.length ? Math.min(...pts.map((p) => p.x)) : 0
  const minY = pts.length ? Math.min(...pts.map((p) => p.y)) : 0
  const positions: Positions = {}
  let bottom = 0
  for (const n of main) {
    const p = got.get(n.id)
    if (!p) continue
    const at = { x: Math.round(p.x - minX), y: Math.round(p.y - minY) }
    positions[n.id] = at
    bottom = Math.max(bottom, at.y + TIDY_CARD.height)
  }
  const exit = nodes.filter((n) => n.lane === 'exit').map((n) => n.id).sort(byId)
  exit.forEach((
    id,
    i,
  ) => (positions[id] = { x: i * (TIDY_CARD.width + TIDY_COL_GAP), y: bottom + TIDY_LANE_GAP }))
  return positions
}

/** The in-house layout, for when ELK cannot be loaded or fails: tidy still does something sensible. */
export function fallbackPositions(
  nodes: readonly TidyNode[],
  edges: readonly TidyEdge[],
): Positions {
  return layoutGraph(nodes, edges, {
    colGap: TIDY_CARD.width + TIDY_COL_GAP,
    rowGap: TIDY_CARD.height + 44,
    laneGap: TIDY_LANE_GAP,
  })
}
