/**
 * The designer canvas's stylesheet (design 0029 §9 #12, #15, #16): the static
 * rules — focus rings, handles, the drop ghost, motion — and the GESTURE
 * rules, rebuilt once per gesture (not per frame), that light up the cards a
 * connection may land on, dim the rest, follow a hovered card's lineage and
 * mark what a drop will join. They address cards by React Flow's `data-id`,
 * so no card object changes and no card re-renders for a highlight.
 *
 * Every transition is 200 ms or less and transform/opacity only (no layout
 * thrash), and `prefers-reduced-motion` turns all of it off. Pure: `canvas-css_test.ts`.
 */

export const SCOPE = 'adhar-flow-designer'

/** A `data-id` value as a CSS string (uids hold `/`; React Flow ids are free text). */
export function cssString(v: string): string {
  return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\a ')}"`
}

const node = (id: string) => `.${SCOPE} .react-flow__node[data-id=${cssString(id)}]`
const edge = (id: string) => `.${SCOPE} .react-flow__edge[data-id=${cssString(id)}]`

/** Rules that do not change: chrome, the card states, the ghost and the motion. */
export function staticRules(): string {
  const s = `.${SCOPE}`
  return `${s} .react-flow__handle{width:10px;height:10px;border:2px solid var(--color-surface-raised);background:var(--color-edge-strong);transition:transform 120ms ease-out}
${s} .react-flow__node:hover .react-flow__handle,${s} .react-flow__handle:focus-visible{transform:scale(1.35)}
${s} .react-flow__handle-connecting,${s} .react-flow__handle-valid{background:#6366f1}
${s} .react-flow__node:focus-visible{outline:none}
${s} .react-flow__node:focus-visible .wf-card{box-shadow:0 0 0 3px #6366f1}
${s} .react-flow__edge:focus-visible path.react-flow__edge-path,${s} .react-flow__edge.selected path.react-flow__edge-path{stroke:#6366f1 !important;stroke-width:2.5px !important}
${s} .react-flow__edge-path{transition:stroke 150ms ease-out,opacity 150ms ease-out}
${s} .react-flow__node{transition:opacity 150ms ease-out}
${s} .react-flow__node.dragging{z-index:10 !important}
${s} .react-flow__node.dragging .wf-card{box-shadow:0 10px 24px -8px rgb(15 23 42 / .35);transform:scale(1.02)}
${s} .wf-card{transition:box-shadow 150ms ease-out,transform 150ms ease-out,opacity 150ms ease-out;animation:wf-in 150ms ease-out}
${s} .wf-pulse .wf-card{animation:wf-pulse 600ms ease-out 1}
${s} .wf-ghost{pointer-events:none;width:248px;height:72px;border-radius:12px;border:2px dashed #6366f1;background:color-mix(in srgb,var(--color-surface-raised) 80%,transparent);animation:wf-in 120ms ease-out}
${s} .wf-guide{pointer-events:none;position:absolute;background:#ec4899}
${s}.wf-compact .wf-detail,${s}.wf-compact .wf-edge-label{display:none}
@keyframes wf-in{from{opacity:0;transform:scale(.96)}to{opacity:1;transform:none}}
@keyframes wf-pulse{0%{box-shadow:0 0 0 0 rgb(99 102 241 / .6)}100%{box-shadow:0 0 0 14px rgb(99 102 241 / 0)}}
@media (prefers-reduced-motion: reduce){${s} *{transition:none !important;animation:none !important}}
`
}

export interface GestureLook {
  /** A connection is being drawn: these cards may receive it (the rest dim). */
  validTargets?: ReadonlySet<string> | null
  /** The card the connection starts from. */
  connectFrom?: string | null
  /** A card is hovered: it, what it waits for and what waits for it stay lit. */
  lineage?: { uid: string; nodes: ReadonlySet<string>; edges: ReadonlySet<string> } | null
  /** A palette drop is aimed at this connection or card. */
  dropEdge?: string | null
  dropCard?: string | null
}

/** The rules for the gesture in progress; '' when there is none. */
export function gestureRules(look: GestureLook): string {
  const out: string[] = []
  const s = `.${SCOPE}`
  if (look.validTargets) {
    out.push(`${s} .react-flow__node{opacity:.4}`)
    const lit = [...look.validTargets].map(node)
    if (look.connectFrom) lit.push(node(look.connectFrom))
    if (lit.length) out.push(`${lit.join(',')}{opacity:1}`)
    const ring = [...look.validTargets].map((id) => `${node(id)} .wf-card`)
    if (ring.length) out.push(`${ring.join(',')}{box-shadow:0 0 0 2px #6366f1}`)
  } else if (look.lineage) {
    out.push(`${s} .react-flow__node{opacity:.45}`, `${s} .react-flow__edge{opacity:.3}`)
    const lit = [look.lineage.uid, ...look.lineage.nodes].map(node)
    out.push(`${lit.join(',')}{opacity:1}`)
    if (look.lineage.edges.size) {
      out.push(`${[...look.lineage.edges].map(edge).join(',')}{opacity:1}`)
    }
  }
  if (look.dropEdge) {
    out.push(
      `${
        edge(look.dropEdge)
      } path.react-flow__edge-path{stroke:#6366f1 !important;stroke-width:3px !important}`,
    )
  }
  if (look.dropCard) {
    out.push(`${node(look.dropCard)} .wf-card{box-shadow:0 0 0 3px #6366f1;transform:scale(1.02)}`)
  }
  return out.join('\n')
}
