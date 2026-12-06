import { blockSummaryLines, type CanvasDoc, type CanvasNode, type NoteColor, type Severity, sizeOf } from './model.ts'
import { bounds } from './layout.ts'

/**
 * The canvas as a standalone SVG — a vector you can drop into a postmortem,
 * a wiki or a slide, that opens anywhere with no console behind it.
 *
 * It is drawn from the DOCUMENT, not the screen: live components (charts,
 * tables) cannot travel into a static file, so a pinned visual exports as its
 * titled frame with a plain-text summary of its content (`blockSummaryLines`).
 * The PNG export is the pixel-faithful one; this is the portable one. Colours
 * are literal (no CSS variables) for the same reason.
 */

interface Palette { bg: string; surface: string; sunken: string; edge: string; strong: string; text: string; muted: string; subtle: string }

const LIGHT: Palette = { bg: '#f8fafc', surface: '#ffffff', sunken: '#f1f5f9', edge: '#e2e8f0', strong: '#94a3b8', text: '#0f172a', muted: '#475569', subtle: '#64748b' }
const DARK: Palette = { bg: '#0b1120', surface: '#111827', sunken: '#0f172a', edge: '#1f2937', strong: '#475569', text: '#e5e7eb', muted: '#9ca3af', subtle: '#6b7280' }

export const SEVERITY_HEX: Record<Severity, string> = { critical: '#e11d48', warning: '#d97706', info: '#0284c7', ok: '#059669' }
export const NOTE_HEX: Record<NoteColor, { fill: string; stroke: string; text: string }> = {
  yellow: { fill: '#fef3c7', stroke: '#fcd34d', text: '#78350f' },
  blue: { fill: '#e0f2fe', stroke: '#7dd3fc', text: '#0c4a6e' },
  green: { fill: '#dcfce7', stroke: '#86efac', text: '#14532d' },
  pink: { fill: '#fce7f3', stroke: '#f9a8d4', text: '#831843' },
  slate: { fill: '#f1f5f9', stroke: '#cbd5e1', text: '#1e293b' },
}

const FONT = `font-family="ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif"`
const PAD = 40

export function escapeXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

/** Greedy word wrap by an average glyph width — good enough for an export, no DOM needed. */
export function wrap(text: string, width: number, size = 11, maxLines = 12): string[] {
  const perLine = Math.max(4, Math.floor(width / (size * 0.56)))
  const out: string[] = []
  for (const para of text.split('\n')) {
    let line = ''
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const w = word.length > perLine ? `${word.slice(0, perLine - 1)}…` : word
      if (!line) line = w
      else if (line.length + 1 + w.length <= perLine) line += ` ${w}`
      else { out.push(line); line = w }
    }
    out.push(line)
  }
  while (out.length && !out[out.length - 1]) out.pop()
  return out.length > maxLines ? [...out.slice(0, maxLines - 1), `${out[maxLines - 1].slice(0, perLine - 1)}…`] : out
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

function text(x: number, y: number, s: string, size: number, fill: string, extra = ''): string {
  return `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}" ${extra}>${escapeXml(s)}</text>`
}

type Sizes = ReadonlyMap<string, { w: number; h: number }>

function nodeSvg(n: CanvasNode, p: Palette, size: { w: number; h: number }): string {
  const { w, h } = size
  const { x, y } = n
  switch (n.kind) {
    case 'frame':
      return `<g><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="14" fill="${p.sunken}" fill-opacity="0.5" stroke="${p.strong}" stroke-dasharray="6 5"/>${text(x + 16, y + 24, n.label.toUpperCase(), 10.5, p.subtle, 'font-weight="600" letter-spacing="0.08em"')}</g>`
    case 'note': {
      const c = NOTE_HEX[n.color]
      const lines = wrap(n.text, w - 28, 12.5, Math.floor((h - 28) / 17))
      return `<g><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="6" fill="${c.fill}" stroke="${c.stroke}"/>${lines.map((l, i) => text(x + 14, y + 26 + i * 17, l, 12.5, c.text)).join('')}</g>`
    }
    case 'event': {
      const col = SEVERITY_HEX[n.severity]
      const detail = n.detail ? wrap(n.detail, w - 28, 10.5, 2) : []
      return `<g><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="${p.surface}" stroke="${p.edge}"/><rect x="${x}" y="${y + 8}" width="3" height="${h - 16}" rx="1.5" fill="${col}"/>` +
        text(x + 14, y + 20, `${n.severity.toUpperCase()}${n.at ? ` · ${n.at}` : ''}`, 9.5, col, 'font-weight="600"') +
        text(x + 14, y + 38, clip(n.label, Math.floor((w - 28) / 6.6)), 12, p.text, 'font-weight="600"') +
        detail.map((l, i) => text(x + 14, y + 56 + i * 14, l, 10.5, p.muted)).join('') + '</g>'
    }
    case 'entity': {
      const col = n.severity ? SEVERITY_HEX[n.severity] : p.strong
      return `<g><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="${p.surface}" stroke="${n.severity ? col : p.edge}" stroke-width="${n.severity ? 1.5 : 1}"/><circle cx="${x + 14}" cy="${y + h / 2}" r="3.5" fill="${col}"/>` +
        text(x + 26, y + (n.sub || n.status ? 22 : h / 2 + 4), clip(n.label, Math.floor((w - 36) / 6.6)), 12, p.text, 'font-weight="600"') +
        (n.sub || n.status ? text(x + 26, y + 38, clip([n.sub, n.status].filter(Boolean).join(' · '), Math.floor((w - 36) / 5.6)), 10, p.subtle) : '') + '</g>'
    }
    case 'block': {
      const title = (n.block.title ?? n.block.component).toUpperCase()
      const body = blockSummaryLines(n.block, Math.max(1, Math.floor((h - 46) / 16)))
      return `<g><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="${p.surface}" stroke="${p.edge}"/>` +
        `<path d="M${x + 12},${y} h${w - 24} a12,12 0 0 1 12,12 v18 h-${w} v-18 a12,12 0 0 1 12,-12 z" fill="${p.sunken}"/>` +
        `<line x1="${x}" y1="${y + 30}" x2="${x + w}" y2="${y + 30}" stroke="${p.edge}"/>` +
        text(x + 12, y + 19.5, clip(title, Math.floor((w - 24) / 6.4)), 10.5, p.subtle, 'font-weight="600" letter-spacing="0.06em"') +
        body.map((l, i) => text(x + 12, y + 50 + i * 16, clip(l, Math.floor((w - 24) / 6)), 11, i === 0 && n.block.component === 'table' ? p.subtle : p.text)).join('') +
        '</g>'
    }
  }
}

/** Where a line from the centre of `r` towards (tx,ty) leaves the rectangle. */
function exitPoint(r: { x: number; y: number; w: number; h: number }, tx: number, ty: number) {
  const cx = r.x + r.w / 2
  const cy = r.y + r.h / 2
  const dx = tx - cx
  const dy = ty - cy
  if (!dx && !dy) return { x: cx, y: cy }
  const sx = dx ? (r.w / 2) / Math.abs(dx) : Infinity
  const sy = dy ? (r.h / 2) / Math.abs(dy) : Infinity
  const s = Math.min(sx, sy)
  return { x: cx + dx * s, y: cy + dy * s }
}

/**
 * `sizes` are the sizes the board actually measured (content-sized nodes have
 * no stored height); without them the document's estimates are used.
 */
export function canvasToSvg(doc: CanvasDoc, opts: { dark?: boolean; title?: string; sizes?: Sizes } = {}): string {
  const p = opts.dark ? DARK : LIGHT
  const sz = (n: CanvasNode) => opts.sizes?.get(n.id) ?? sizeOf(n)
  const box = bounds(doc.nodes, sz) ?? { x: 0, y: 0, w: 400, h: 200 }
  const W = Math.ceil(box.w + PAD * 2)
  const H = Math.ceil(box.h + PAD * 2)
  const ox = box.x - PAD
  const oy = box.y - PAD
  const byId = new Map(doc.nodes.map((n) => [n.id, n]))
  const ordered = [...doc.nodes.filter((n) => n.kind === 'frame'), ...doc.nodes.filter((n) => n.kind !== 'frame')]

  const edges = doc.edges.map((e) => {
    const a = byId.get(e.from)
    const b = byId.get(e.to)
    if (!a || !b) return ''
    const ra = { ...sz(a), x: a.x, y: a.y }
    const rb = { ...sz(b), x: b.x, y: b.y }
    const s = exitPoint(ra, rb.x + rb.w / 2, rb.y + rb.h / 2)
    const t = exitPoint(rb, ra.x + ra.w / 2, ra.y + ra.h / 2)
    const label = e.label
      ? `<g><rect x="${(s.x + t.x) / 2 - e.label.length * 3.2 - 6}" y="${(s.y + t.y) / 2 - 9}" width="${e.label.length * 6.4 + 12}" height="18" rx="9" fill="${p.surface}" stroke="${p.edge}"/>${text((s.x + t.x) / 2, (s.y + t.y) / 2 + 3.5, e.label, 10, p.muted, 'text-anchor="middle"')}</g>`
      : ''
    return `<line x1="${s.x.toFixed(1)}" y1="${s.y.toFixed(1)}" x2="${t.x.toFixed(1)}" y2="${t.y.toFixed(1)}" stroke="${p.strong}" stroke-width="1.5"${e.dashed ? ' stroke-dasharray="5 4"' : ''} marker-end="url(#arrow)"/>${label}`
  }).join('')

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="${ox} ${oy} ${W} ${H}" ${FONT}>`,
    opts.title ? `<title>${escapeXml(opts.title)}</title>` : '',
    `<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="${p.strong}"/></marker></defs>`,
    `<rect x="${ox}" y="${oy}" width="${W}" height="${H}" fill="${p.bg}"/>`,
    ...ordered.filter((n) => n.kind === 'frame').map((n) => nodeSvg(n, p, sz(n))),
    edges,
    ...ordered.filter((n) => n.kind !== 'frame').map((n) => nodeSvg(n, p, sz(n))),
    '</svg>',
  ].join('')
}
