/** The drag payload of a palette entry (§6.8): its id, under a type only the designer canvas accepts. */
export const MIME = 'application/x-adhar-step'

/**
 * The palette entry being dragged right now. A drag-over event cannot read
 * the payload (browsers expose only its types until the drop), so the palette
 * says here what it is carrying and the canvas's drop preview reads it.
 */
export const paletteDrag: { current: { id: string; title: string } | null } = { current: null }
