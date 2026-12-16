/**
 * Project covers the console offers, and the checks around choosing one
 * (pure; tested in `cover-gallery_test.ts`).
 *
 * A cover is written to Plane's `cover_image` text field, so Plane's own UI
 * shows the same picture. Three sources:
 *   • the gallery — small generated SVGs carried as `data:` URLs, so they
 *     need no hosting and load without a request;
 *   • an uploaded picture, cropped and compressed in the browser to a `data:`
 *     URL (Plane's public API has no cover upload);
 *   • a link to an image on the web.
 */

export type CoverPattern = 'plain' | 'dots' | 'grid' | 'rings' | 'waves' | 'stripes' | 'peaks'

export interface GalleryCover {
  id: string
  name: string
  from: string
  to: string
  pattern: CoverPattern
}

/** Wide enough for a card header and the drawer banner. */
export const COVER_W = 1200
export const COVER_H = 450
/** Ceiling for an uploaded cover's `data:` URL — it rides along in every project list. */
export const MAX_COVER_CHARS = 120_000

export const GALLERY: GalleryCover[] = [
  { id: 'indigo-dusk', name: 'Indigo dusk', from: '#4338ca', to: '#7c3aed', pattern: 'rings' },
  { id: 'ocean', name: 'Ocean', from: '#0369a1', to: '#0d9488', pattern: 'waves' },
  { id: 'forest', name: 'Forest', from: '#166534', to: '#3f6212', pattern: 'peaks' },
  { id: 'sunrise', name: 'Sunrise', from: '#ea580c', to: '#db2777', pattern: 'rings' },
  { id: 'ember', name: 'Ember', from: '#991b1b', to: '#c2410c', pattern: 'stripes' },
  { id: 'orchid', name: 'Orchid', from: '#a21caf', to: '#6d28d9', pattern: 'dots' },
  { id: 'slate', name: 'Slate', from: '#334155', to: '#0f172a', pattern: 'grid' },
  { id: 'mint', name: 'Mint', from: '#0f766e', to: '#15803d', pattern: 'dots' },
  { id: 'sand', name: 'Sand', from: '#b45309', to: '#a16207', pattern: 'waves' },
  { id: 'midnight', name: 'Midnight', from: '#1e1b4b', to: '#0c4a6e', pattern: 'peaks' },
  { id: 'berry', name: 'Berry', from: '#be123c', to: '#86198f', pattern: 'grid' },
  { id: 'sky', name: 'Sky', from: '#0284c7', to: '#4f46e5', pattern: 'stripes' },
  { id: 'graphite', name: 'Graphite', from: '#3f3f46', to: '#18181b', pattern: 'plain' },
  { id: 'lagoon', name: 'Lagoon', from: '#0e7490', to: '#1d4ed8', pattern: 'plain' },
]

const W = 'fill="none" stroke="#fff"'

function patternMarkup(p: CoverPattern): string {
  switch (p) {
    case 'plain':
      return ''
    case 'dots':
      return '<pattern id="p" width="28" height="28" patternUnits="userSpaceOnUse"><circle cx="3" cy="3" r="2" fill="#fff" opacity=".18"/></pattern><rect width="1200" height="450" fill="url(#p)"/>'
    case 'grid':
      return `<pattern id="p" width="48" height="48" patternUnits="userSpaceOnUse"><path d="M48 0H0V48" ${W} opacity=".12"/></pattern><rect width="1200" height="450" fill="url(#p)"/>`
    case 'stripes':
      return `<pattern id="p" width="40" height="40" patternUnits="userSpaceOnUse" patternTransform="rotate(35)"><path d="M0 0V40" ${W} stroke-width="14" opacity=".08"/></pattern><rect width="1200" height="450" fill="url(#p)"/>`
    case 'rings':
      return `<g ${W} opacity=".16" stroke-width="2"><circle cx="980" cy="90" r="90"/><circle cx="980" cy="90" r="170"/><circle cx="980" cy="90" r="250"/><circle cx="980" cy="90" r="330"/><circle cx="980" cy="90" r="410"/></g>`
    case 'waves':
      return `<g ${W} opacity=".18" stroke-width="2"><path d="M0 250C200 190 400 310 600 250S1000 190 1200 250"/><path d="M0 310C200 250 400 370 600 310S1000 250 1200 310"/><path d="M0 370C200 310 400 430 600 370S1000 310 1200 370"/><path d="M0 190C200 130 400 250 600 190S1000 130 1200 190"/></g>`
    case 'peaks':
      return '<g fill="#fff"><path d="M0 450L260 210L470 450Z" opacity=".10"/><path d="M300 450L620 150L940 450Z" opacity=".08"/><path d="M760 450L1010 240L1200 400V450Z" opacity=".12"/></g>'
  }
}

/** The SVG of a gallery cover. */
export function coverSvg(c: Pick<GalleryCover, 'from' | 'to' | 'pattern'>): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 450" preserveAspectRatio="xMidYMid slice"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${c.from}"/><stop offset="1" stop-color="${c.to}"/></linearGradient></defs><rect width="1200" height="450" fill="url(#g)"/>${patternMarkup(c.pattern)}</svg>`
}

/** `data:` URL of a gallery cover — the value stored in Plane. */
export function galleryUrl(c: Pick<GalleryCover, 'from' | 'to' | 'pattern'>): string {
  // Percent-encode only what a data URL needs; keeps the stored text short.
  return `data:image/svg+xml,${coverSvg(c).replace(/%/g, '%25').replace(/#/g, '%23').replace(/</g, '%3C').replace(/>/g, '%3E').replace(/"/g, "'")}`
}

export type CoverSource = 'none' | 'gallery' | 'upload' | 'link' | 'plane'

/** Where a stored cover came from, and which gallery entry when it is one. */
export function coverSource(cover: string | null | undefined, hasAsset = false): { source: CoverSource; galleryId?: string } {
  const v = (cover ?? '').trim()
  if (!v) return { source: hasAsset ? 'plane' : 'none' }
  if (v.startsWith('data:image/svg+xml')) {
    const hit = GALLERY.find((g) => galleryUrl(g) === v)
    return hit ? { source: 'gallery', galleryId: hit.id } : { source: 'upload' }
  }
  if (v.startsWith('data:image/')) return { source: 'upload' }
  if (/^https?:\/\//i.test(v)) return { source: 'link' }
  return { source: 'plane' }
}

/** Why a pasted link cannot be a cover, or null when it can. */
export function linkProblem(raw: string): string | null {
  const v = raw.trim()
  if (!v) return 'Paste the address of an image.'
  let u: URL
  try {
    u = new URL(v)
  } catch {
    return 'That is not a web address.'
  }
  if (u.protocol !== 'https:') return 'Use an https:// address — browsers block pictures from plain http on a secure page.'
  if (v.length > 2000) return 'That address is too long.'
  return null
}

/** The part of a `sw`×`sh` picture to draw so it fills `tw`×`th` without stretching (centre crop). */
export function cropRect(sw: number, sh: number, tw: number, th: number): { sx: number; sy: number; sw: number; sh: number } {
  const target = tw / th
  if (sw / sh > target) {
    const w = sh * target
    return { sx: (sw - w) / 2, sy: 0, sw: w, sh }
  }
  const h = sw / target
  return { sx: 0, sy: (sh - h) / 2, sw, sh: h }
}

/** Output size for an upload: never enlarge a small picture. */
export function coverSize(sw: number, sh: number): { w: number; h: number } {
  const c = cropRect(sw, sh, COVER_W, COVER_H)
  const scale = Math.min(1, COVER_W / c.sw)
  return { w: Math.max(1, Math.round(c.sw * scale)), h: Math.max(1, Math.round(c.sh * scale)) }
}
