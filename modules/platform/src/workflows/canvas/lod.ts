/**
 * Level of detail (design 0029 §9 #7, #14): what the canvas leaves out when
 * there is too much to draw or too little room to read it.
 *
 * - Below zoom `COMPACT_BELOW` a card shows its tile and name only, and edges
 *   lose their labels: at that size the subtitle and chips are noise.
 * - Above `VIRTUALISE_ABOVE` cards only the ones in view are rendered.
 * - The minimap appears from `MINIMAP_FROM` cards (a small graph fits on screen).
 *
 * The canvas reads the zoom through a boolean selector, so crossing the
 * threshold toggles one class on the canvas — no card is rebuilt. Pure.
 */

export const COMPACT_BELOW = 0.5
export const VIRTUALISE_ABOVE = 150
export const MINIMAP_FROM = 8

export type Detail = 'full' | 'compact'

export function detailFor(zoom: number): Detail {
  return zoom < COMPACT_BELOW ? 'compact' : 'full'
}

export function virtualise(nodes: number): boolean {
  return nodes > VIRTUALISE_ABOVE
}

/** The minimap is shown when the person has not turned it off and the graph is big enough to need it. */
export function showMinimap(nodes: number, wanted: boolean): boolean {
  return wanted && nodes >= MINIMAP_FROM
}
