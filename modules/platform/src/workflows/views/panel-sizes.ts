/**
 * The designer's side panels (design 0029 §9 #13): how wide each may be, how
 * a splitter moves by keyboard, and how the widths a person chose are kept
 * between visits — in `localStorage`, a per-browser convenience: every read
 * and write is guarded, and a missing, blocked or garbled store simply means
 * the defaults.
 *
 * Pure apart from the storage it is handed: `panel-sizes_test.ts`.
 */

export type Panel = 'palette' | 'inspector' | 'yaml'
export type Sizes = Record<Panel, number>

export const LIMITS: Readonly<Record<Panel, { min: number; max: number; def: number }>> = {
  palette: { min: 184, max: 420, def: 240 },
  inspector: { min: 264, max: 560, def: 320 },
  yaml: { min: 280, max: 960, def: 480 },
}

/** Below this width the palette and inspector are sheets, not columns. */
export const WIDE_QUERY = '(min-width: 1024px)'
/** From this width the YAML panel sits beside the canvas rather than below it. */
export const YAML_BESIDE_QUERY = '(min-width: 1280px)'

export const STORAGE_KEY = 'adhar.workflows.designer.panels.v1'
export const STEP = 16
export const STEP_FAR = 64

export function defaults(): Sizes {
  return { palette: LIMITS.palette.def, inspector: LIMITS.inspector.def, yaml: LIMITS.yaml.def }
}

export function clamp(panel: Panel, px: number): number {
  const { min, max } = LIMITS[panel]
  if (!Number.isFinite(px)) return LIMITS[panel].def
  return Math.round(Math.min(max, Math.max(min, px)))
}

/**
 * A splitter's key: arrows move it by `STEP` (⇧: `STEP_FAR`), Home and End
 * go to the panel's narrowest and widest. `grows` is the arrow that makes the
 * panel wider (→ for a panel on the left, ← for one on the right). Null: not
 * a splitter key.
 */
export function keySize(
  panel: Panel,
  current: number,
  key: string,
  shift: boolean,
  grows: 'ArrowRight' | 'ArrowLeft',
): number | null {
  const step = shift ? STEP_FAR : STEP
  if (key === 'Home') return LIMITS[panel].min
  if (key === 'End') return LIMITS[panel].max
  if (key === 'ArrowRight' || key === 'ArrowLeft') {
    return clamp(panel, current + (key === grows ? step : -step))
  }
  return null
}

/** What a storage needs to offer; `globalThis.localStorage` is one. */
export interface StoreLike {
  getItem(k: string): string | null
  setItem(k: string, v: string): void
}

function storage(): StoreLike | undefined {
  try {
    return globalThis.localStorage ?? undefined
  } catch {
    return undefined
  }
}

/** The person's widths, each clamped; the defaults for anything missing or unreadable. */
export function loadSizes(store: StoreLike | undefined = storage()): Sizes {
  const out = defaults()
  try {
    const raw = store?.getItem(STORAGE_KEY)
    if (!raw) return out
    const v = JSON.parse(raw) as Partial<Record<Panel, unknown>>
    for (const p of Object.keys(LIMITS) as Panel[]) {
      if (typeof v?.[p] === 'number') out[p] = clamp(p, v[p] as number)
    }
  } catch { /* blocked or garbled: the defaults */ }
  return out
}

/** Keep the widths; a full or blocked storage is not an error a person needs to see. */
export function saveSizes(sizes: Sizes, store: StoreLike | undefined = storage()): void {
  try {
    store?.setItem(STORAGE_KEY, JSON.stringify(sizes))
  } catch { /* private window, quota: the widths last this visit only */ }
}
