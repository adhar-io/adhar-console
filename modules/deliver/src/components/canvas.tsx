import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { cn } from '@adhar/utils'
import type { StatusKind } from '@adhar/shell-ui'

/**
 * Canvas shell for the Deliver module's graph views.
 *
 * The Delivery Flow and the Kargo promotion pipeline are both graphs, and both
 * were previously drawn as a horizontally-scrolling row of cards: readable for
 * four nodes, unusable for twenty, and with no way to step back and see the
 * shape of the thing. This provides the chrome those views were missing —
 * dotted ground, pan, zoom, fit-to-view, full-page — so each view only has to
 * describe its own nodes and edges.
 *
 * Kept local to `modules/deliver` on purpose. `packages/shell-ui` is
 * source-aliased into all nine remotes, so anything added there is bundled nine
 * times; this is used by two views in one module and belongs here.
 */

/** Margin kept between the graph and the canvas edge. */
const PAD = 32
/** Height of the control cluster plus its offset. */
const TOP = 48

export const ZOOM_STEPS = [0.5, 0.65, 0.8, 0.9, 1, 1.15, 1.35, 1.6, 2] as const
const DEFAULT_ZOOM_INDEX = 4

/** Status colour for edges, node accents and the legend. */
export function statusHex(kind: StatusKind): string {
  switch (kind) {
    case 'healthy':
      return 'var(--color-emerald-500)'
    case 'failed':
    case 'degraded':
      return 'var(--color-rose-500)'
    case 'progressing':
      return 'var(--color-indigo-500)'
    case 'paused':
      return 'var(--color-amber-500)'
    case 'info':
      return 'var(--color-sky-500)'
    default:
      return 'var(--color-slate-400)'
  }
}

export interface CanvasEdge {
  from: { x: number; y: number }
  to: { x: number; y: number }
  kind: StatusKind
  /** Animate the dash, for an edge whose upstream is actively running. */
  flowing?: boolean
}

export interface GraphCanvasProps {
  /** Intrinsic size of the laid-out graph, before zoom. */
  width: number
  height: number
  edges?: CanvasEdge[]
  /** Absolutely-positioned nodes, in graph coordinates. */
  children: React.ReactNode
  /** Legend entries, rendered bottom-left. */
  legend?: Array<{ kind: StatusKind; label: string }>
  /** Height when not full-page. */
  className?: string
  /** Extra controls placed left of the zoom cluster. */
  toolbar?: React.ReactNode
  /** Announced to screen readers in place of the visual graph. */
  ariaLabel?: string
  /** White ground (dots only) instead of the faint grey tint. */
  plain?: boolean
  /** Inline size, for a height worked out from the graph (wins over `className`'s). */
  style?: React.CSSProperties
  /**
   * The smallest zoom "fit to view" may pick. Below it a node's text is too
   * small to read, so a graph wider than that starts at its left edge and is
   * panned instead. Defaults to the smallest zoom step (always fit).
   */
  minFitZoom?: number
  /** Graph-space height drawn above y = 0 (column captions), kept clear of the controls. */
  headroom?: number
}

/**
 * Pan/zoom canvas with a dotted ground.
 *
 * Panning is drag-to-move on the background rather than scrollbars, because a
 * graph is a plane and not a document. Nodes keep their own pointer events, so
 * dragging from a node never starts a pan and clicking one still selects it.
 */
export function GraphCanvas({
  width,
  height,
  edges = [],
  children,
  legend,
  className,
  toolbar,
  ariaLabel = 'Pipeline graph',
  plain = false,
  style,
  minFitZoom = ZOOM_STEPS[0],
  headroom = 0,
}: GraphCanvasProps) {
  const [zoomIdx, setZoomIdx] = useState(DEFAULT_ZOOM_INDEX)
  const [full, setFull] = useState(false)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  /** Viewport size, to know which sides the graph runs off. */
  const [view, setView] = useState({ w: 0, h: 0 })
  const [dragging, setDragging] = useState(false)
  const viewportRef = useRef<HTMLDivElement>(null)
  const drag = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null)
  // Whether the viewer has moved the camera themselves. Re-fitting on resize is
  // right for a canvas nobody has touched and rude for one somebody is reading.
  const touched = useRef(false)
  /** A pointer is down inside the canvas — focus that arrives now came from it, not the keyboard. */
  const pointerHeld = useRef(false)
  const zoom = ZOOM_STEPS[zoomIdx]
  // The wheel listener is attached once; it reads the camera from here.
  const cam = useRef({ zoomIdx, pan })
  cam.current = { zoomIdx, pan }
  const wheelZoom = useRef(0)

  /**
   * Where the camera may sit on one axis. A graph smaller than the viewport
   * can be moved anywhere inside it; a larger one stops when its far edge
   * reaches the margin, so it can never be dragged out of sight.
   */
  const bounds = useCallback((z: number) => {
    const el = viewportRef.current
    const vw = el?.clientWidth ?? 0
    const vh = el?.clientHeight ?? 0
    const axis = (v: number, size: number, near: number): [number, number] => {
      const far = v - size - PAD
      return far < near ? [far, near] : [near, far]
    }
    // The controls sit over the top edge; the graph (and its captions) start below them.
    const top = TOP + headroom * z
    return { x: axis(vw, width * z, PAD), y: axis(vh, height * z, top), overX: width * z + PAD * 2 > vw, overY: height * z + top + PAD > vh }
  }, [width, height, headroom])
  const clampPan = useCallback((p: { x: number; y: number }, z: number) => {
    const b = bounds(z)
    return { x: Math.min(b.x[1], Math.max(b.x[0], p.x)), y: Math.min(b.y[1], Math.max(b.y[0], p.y)) }
  }, [bounds])

  /** Change zoom keeping one viewport point still (the pointer, or the centre). */
  const zoomTo = useCallback((nextIdx: number, at?: { x: number; y: number }) => {
    const el = viewportRef.current
    const { zoomIdx: from, pan: p } = cam.current
    const idx = Math.max(0, Math.min(ZOOM_STEPS.length - 1, nextIdx))
    if (idx === from || !el) return
    const a = at ?? { x: el.clientWidth / 2, y: el.clientHeight / 2 }
    const k = ZOOM_STEPS[idx] / ZOOM_STEPS[from]
    touched.current = true
    setZoomIdx(idx)
    setPan(clampPan({ x: a.x - (a.x - p.x) * k, y: a.y - (a.y - p.y) * k }, ZOOM_STEPS[idx]))
  }, [clampPan])

  useEffect(() => {
    if (!full) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setFull(false)
    }
    globalThis.addEventListener('keydown', onKey)
    return () => globalThis.removeEventListener('keydown', onKey)
  }, [full])

  /** Scale the graph to fit the viewport, and centre it. */
  const fit = useCallback(() => {
    const el = viewportRef.current
    if (!el || !width || !height) return
    const pad = PAD
    const sx = (el.clientWidth - pad * 2) / width
    const sy = (el.clientHeight - pad - TOP) / (height + headroom)
    const target = Math.min(sx, sy, ZOOM_STEPS[ZOOM_STEPS.length - 1])
    // Snap to the nearest step at or below the ideal scale, so the zoom
    // readout stays one of the values the buttons can return to.
    let idx = 0
    for (let i = 0; i < ZOOM_STEPS.length; i++) if (ZOOM_STEPS[i] <= target) idx = i
    // Never below the readable floor, and never enlarged past 100%: a short
    // chain blown up to fill the width reads as a different page.
    while (idx < DEFAULT_ZOOM_INDEX && ZOOM_STEPS[idx] < minFitZoom) idx++
    idx = Math.min(idx, DEFAULT_ZOOM_INDEX)
    const z = ZOOM_STEPS[idx]
    setZoomIdx(idx)
    setPan({
      x: Math.max(pad, (el.clientWidth - width * z) / 2),
      y: Math.max(TOP + headroom * z, (el.clientHeight - height * z + headroom * z) / 2),
    })
    setView({ w: el.clientWidth, h: el.clientHeight })
    touched.current = false
  }, [width, height, minFitZoom, headroom])

  // Fit once the graph has a size, and again whenever it changes shape.
  useEffect(() => {
    const t = setTimeout(fit, 0)
    return () => clearTimeout(t)
  }, [fit])

  /**
   * Re-fit when the viewport changes size.
   *
   * The fit is computed from the viewport, so without this a canvas that was
   * fitted on a desktop stayed at desktop zoom on a phone: the graph was wider
   * than the screen and all but the first node sat outside it, with no
   * indication that panning was required. Rotating a phone, opening full page
   * and collapsing the sidebar all resize the viewport too.
   */
  useEffect(() => {
    const el = viewportRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      setView({ w: el.clientWidth, h: el.clientHeight })
      if (!touched.current) fit()
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [fit])

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // Anything that is not a control pans: the ground, and the gaps between
    // nodes too. A node (a button or link) keeps its own pointer events.
    if (e.button !== 0 || (e.target as HTMLElement).closest(INTERACTIVE)) return
    drag.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y }
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // no such pointer (already lifted)
    }
    setDragging(true)
  }
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d) return
    touched.current = true
    setPan(clampPan({ x: d.panX + (e.clientX - d.x), y: d.panY + (e.clientY - d.y) }, zoom))
  }
  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return
    drag.current = null
    setDragging(false)
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      // pointer already gone
    }
  }

  /**
   * Wheel and trackpad.
   *
   * Pinch (or Ctrl/⌘ + wheel) zooms about the pointer. A plain scroll moves
   * the graph only along an axis where it does not fit, and only until its
   * edge arrives — after that, and whenever the graph fits, the wheel belongs
   * to the page, so the canvas is never a trap on the way down the page.
   * Attached by hand because React's wheel listener is passive and cannot
   * stop the page from scrolling as well.
   */
  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      const { zoomIdx: zi, pan: p } = cam.current
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        wheelZoom.current += e.deltaY
        if (Math.abs(wheelZoom.current) < 40) return
        const dir = wheelZoom.current < 0 ? 1 : -1
        wheelZoom.current = 0
        const r = el.getBoundingClientRect()
        zoomTo(zi + dir, { x: e.clientX - r.left, y: e.clientY - r.top })
        return
      }
      const unit = e.deltaMode === 1 ? 16 : 1
      let dx = e.deltaX * unit
      let dy = e.deltaY * unit
      if (e.shiftKey && !dx) {
        dx = dy
        dy = 0
      }
      const z = ZOOM_STEPS[zi]
      const b = bounds(z)
      const next = clampPan({ x: b.overX ? p.x - dx : p.x, y: b.overY ? p.y - dy : p.y }, z)
      if (next.x === p.x && next.y === p.y) return
      e.preventDefault()
      touched.current = true
      setPan(next)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [bounds, clampPan, zoomTo])

  /**
   * A node reached with the keyboard is brought into view. The camera is a
   * transform, so the browser's own scroll-into-view cannot do it — and when
   * it tries, it scrolls the clipped box instead, which is undone here.
   */
  const onFocus = (e: React.FocusEvent<HTMLDivElement>) => {
    const el = viewportRef.current
    const t = e.target as HTMLElement
    if (!el || t === el) return
    el.scrollLeft = 0
    el.scrollTop = 0
    if (el.parentElement) {
      el.parentElement.scrollLeft = 0
      el.parentElement.scrollTop = 0
    }
    // A click focuses too, and the node under the pointer is already in view.
    if (pointerHeld.current) return
    const v = el.getBoundingClientRect()
    const r = t.getBoundingClientRect()
    const m = 24
    const dx = r.left < v.left + m ? v.left + m - r.left : r.right > v.right - m ? v.right - m - r.right : 0
    const dy = r.top < v.top + m ? v.top + m - r.top : r.bottom > v.bottom - m ? v.bottom - m - r.bottom : 0
    if (!dx && !dy) return
    touched.current = true
    setPan((p) => ({ x: p.x + dx, y: p.y + dy }))
  }

  // Which sides the graph continues past — each gets a button that pans there.
  const off = {
    left: view.w > 0 && pan.x < -8,
    right: view.w > 0 && pan.x + width * zoom > view.w + 8,
    up: view.h > 0 && pan.y < -8,
    down: view.h > 0 && pan.y + height * zoom > view.h + 8,
  }
  const nudge = (dx: number, dy: number) => {
    touched.current = true
    setPan((p) => clampPan({ x: p.x - dx * Math.max(160, view.w * 0.6), y: p.y - dy * Math.max(120, view.h * 0.6) }, zoom))
  }
  const overflowing = off.left || off.right || off.up || off.down

  const paths = useMemo(
    () =>
      edges.map((e, i) => {
        const mx = (e.from.x + e.to.x) / 2
        // The arrow points along the curve's final tangent — the last control
        // point to the end point — so it lands flush against the node it feeds
        // whether the edge arrives horizontally, on a slant, or straight down.
        // A vertical edge has its control point on top of the end point, which
        // gives no tangent; there, the overall direction is the answer.
        const tangent = mx === e.to.x
          ? { x: e.to.x - e.from.x, y: e.to.y - e.from.y }
          : { x: e.to.x - mx, y: 0 }
        return {
          i,
          kind: e.kind,
          flowing: e.flowing,
          d: `M${e.from.x},${e.from.y} C${mx},${e.from.y} ${mx},${e.to.y} ${e.to.x},${e.to.y}`,
          arrow: {
            x: e.to.x,
            y: e.to.y,
            deg: (Math.atan2(tangent.y, tangent.x) * 180) / Math.PI,
          },
        }
      }),
    [edges],
  )

  return (
    <div
      className={cn(
        // `clip`, not `hidden`: a hidden box can still be scrolled by focus, which slid the whole canvas sideways.
        'relative overflow-clip rounded-xl bg-surface-raised ring-1 ring-inset ring-edge-default',
        full ? 'fixed inset-3 z-50 shadow-2xl' : className ?? 'h-[460px]',
      )}
      style={full ? undefined : style}
    >
      {/* Canvas ground. */}
      <div
        aria-hidden
        className={cn(
          'pointer-events-none absolute inset-0 [--dot:rgb(100_116_139_/_0.35)] dark:[--dot:rgb(148_163_184_/_0.20)]',
          !plain && 'bg-surface-sunken/70',
        )}
        style={{
          backgroundImage: 'radial-gradient(circle, var(--dot) 1px, transparent 1px)',
          backgroundSize: '16px 16px',
          backgroundPosition: `${pan.x}px ${pan.y}px`,
        }}
      />

      {/* Controls. */}
      <div className='absolute right-2 top-2 z-20 flex items-center gap-0.5 rounded-lg bg-surface-raised/95 p-0.5 ring-1 ring-edge-default backdrop-blur'>
        {toolbar}
        {toolbar ? <span className='mx-0.5 h-4 w-px bg-edge-subtle' /> : null}
        <CanvasBtn
          label='Zoom out'
          disabled={zoomIdx === 0}
          onClick={() => zoomTo(zoomIdx - 1)}
        >
          <CanvasGlyph d='M5 12h14' />
        </CanvasBtn>
        <button
          type='button'
          onClick={fit}
          title='Fit to view'
          className='min-w-9 rounded px-1 text-center text-[11px] font-medium tabular-nums text-content-muted hover:bg-surface-sunken hover:text-content focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40'
        >
          {Math.round(zoom * 100)}%
        </button>
        <CanvasBtn
          label='Zoom in'
          disabled={zoomIdx === ZOOM_STEPS.length - 1}
          onClick={() => zoomTo(zoomIdx + 1)}
        >
          <CanvasGlyph d='M12 5v14M5 12h14' />
        </CanvasBtn>
        <span className='mx-0.5 h-4 w-px bg-edge-subtle' />
        <CanvasBtn label='Fit to view' onClick={fit}>
          <CanvasGlyph d='M4 9V5a1 1 0 0 1 1-1h4M15 4h4a1 1 0 0 1 1 1v4M20 15v4a1 1 0 0 1-1 1h-4M9 20H5a1 1 0 0 1-1-1v-4' />
        </CanvasBtn>
        <CanvasBtn label={full ? 'Exit full page (Esc)' : 'Full page'} onClick={() => setFull((f) => !f)}>
          <CanvasGlyph d={full ? 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5' : 'M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7'} />
        </CanvasBtn>
      </div>

      {legend?.length ? (
        <div className='absolute bottom-2 left-2 z-20 flex max-w-[calc(100%-1rem)] flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-surface-raised/95 px-2.5 py-1.5 text-[11px] text-content-muted ring-1 ring-edge-default backdrop-blur'>
          {legend.map((l) => (
            <span key={l.label} className='inline-flex items-center gap-1.5'>
              <span className='h-2 w-2 rounded-full' style={{ background: statusHex(l.kind) }} />
              {l.label}
            </span>
          ))}
          {overflowing ? <span className='border-l border-edge-subtle pl-3 text-content-subtle'>{MOVE_HINT}</span> : null}
        </div>
      ) : null}

      {/* The graph runs on past this edge: one press pans to it. */}
      {([
        [off.left, -1, 0, 'left-2 top-1/2 -translate-y-1/2', 'm15 6-6 6 6 6', 'Show what is to the left'],
        [off.right, 1, 0, 'right-2 top-1/2 -translate-y-1/2', 'm9 6 6 6-6 6', 'Show what is to the right'],
        [off.up, 0, -1, 'top-12 left-1/2 -translate-x-1/2', 'm6 15 6-6 6 6', 'Show what is above'],
        [off.down, 0, 1, 'bottom-2 left-1/2 -translate-x-1/2', 'm6 9 6 6 6-6', 'Show what is below'],
      ] as const).map(([show, dx, dy, side, d, label]) =>
        show
          ? (
            <button
              key={label}
              type='button'
              onClick={() => nudge(dx, dy)}
              title={label}
              aria-label={label}
              className={cn(
                'absolute z-20 flex h-8 w-8 items-center justify-center rounded-full bg-surface-raised text-content-muted ring-1 ring-edge-default hover:text-content hover:ring-edge-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/50',
                side,
              )}
            >
              <CanvasGlyph d={d} size={15} />
            </button>
          )
          : null
      )}

      {/* How to move around, shown only while part of the graph is out of view. */}
      {overflowing && !legend?.length
        ? <div className='pointer-events-none absolute bottom-2 left-2 z-20 rounded-lg bg-surface-raised px-2.5 py-1.5 text-[11px] text-content-subtle ring-1 ring-edge-default'>{MOVE_HINT}</div>
        : null}

      {/* Viewport — drag the background to pan. */}
      <div
        ref={viewportRef}
        role='group'
        aria-label={ariaLabel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onFocus={onFocus}
        onPointerDownCapture={() => {
          pointerHeld.current = true
        }}
        onPointerUpCapture={() => {
          pointerHeld.current = false
        }}
        onPointerCancelCapture={() => {
          pointerHeld.current = false
        }}
        className={cn('absolute inset-0 select-none', dragging ? 'cursor-grabbing' : 'cursor-grab')}
        // Touch: a graph that fits its height leaves vertical swipes to the page.
        style={{ touchAction: view.h > 0 && height * zoom + TOP + headroom * zoom + PAD > view.h ? 'none' : 'pan-y' }}
      >
        <div
          className='absolute origin-top-left'
          style={{
            width,
            height,
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
          }}
        >
          <svg
            className='pointer-events-none absolute inset-0 overflow-visible'
            width={width}
            height={height}
            aria-hidden
          >
            {paths.map((p) => {
              const stroke = statusHex(p.kind)
              return (
                <g key={p.i}>
                  <path
                    d={p.d}
                    fill='none'
                    stroke={stroke}
                    strokeWidth={p.flowing ? 6 : 0}
                    strokeOpacity={p.flowing ? 0.16 : 0}
                    strokeLinecap='round'
                  />
                  <path
                    d={p.d}
                    fill='none'
                    stroke={stroke}
                    strokeWidth={1.75}
                    strokeOpacity={p.flowing ? 0.95 : 0.7}
                    strokeLinecap='round'
                    strokeDasharray={p.flowing ? '7 7' : undefined}
                    className={p.flowing ? 'adhar-flow-dash' : undefined}
                  />
                  {/* Direction, stated rather than implied. A wrapped flow
                      doubles back, so which way a change travels cannot be
                      left to the reader's assumption about left-to-right. */}
                  <path
                    d='M-7,-4.5 L0,0 L-7,4.5 Z'
                    fill={stroke}
                    fillOpacity={p.flowing ? 0.95 : 0.8}
                    transform={`translate(${p.arrow.x},${p.arrow.y}) rotate(${p.arrow.deg})`}
                  />
                </g>
              )
            })}
          </svg>
          {children}
        </div>
      </div>

      <style>
        {`
        @keyframes adhar-flow-dash { to { stroke-dashoffset: -28; } }
        .adhar-flow-dash { animation: adhar-flow-dash 1s linear infinite; }
        @keyframes adhar-node-in {
          from { opacity: 0; transform: translateY(6px) scale(.97); }
          to   { opacity: 1; transform: none; }
        }
        .adhar-node-in { animation: adhar-node-in .3s cubic-bezier(.2,.7,.3,1) backwards; }
        @media (prefers-reduced-motion: reduce) {
          .adhar-flow-dash, .adhar-node-in { animation: none !important; }
        }
      `}
      </style>
    </div>
  )
}

const INTERACTIVE = 'button, a, input, select, textarea, summary, [role="button"], [tabindex]:not([tabindex="-1"])'
const MOVE_HINT = 'Drag or scroll to move · pinch or Ctrl + scroll to zoom'

function CanvasGlyph({ d, size = 13 }: { d: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox='0 0 24 24' fill='none' stroke='currentColor' strokeWidth='2' strokeLinecap='round' strokeLinejoin='round' aria-hidden>
      <path d={d} />
    </svg>
  )
}

export function CanvasBtn({
  label,
  onClick,
  disabled = false,
  active = false,
  children,
}: {
  label: string
  onClick(): void
  disabled?: boolean
  active?: boolean
  children: React.ReactNode
}) {
  return (
    <button
      type='button'
      title={label}
      aria-label={label}
      aria-pressed={active || undefined}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex h-7 w-7 items-center justify-center rounded-md text-[12px] font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40 disabled:opacity-30',
        active
          ? 'bg-brand-500/15 text-brand-700 dark:text-brand-300'
          : 'text-content-muted hover:bg-surface-sunken hover:text-content',
      )}
    >
      {children}
    </button>
  )
}

/* ─────────── layered layout ─────────── */

export interface LayoutNode {
  id: string
  /** Column index — 0 is the leftmost stage. */
  level: number
}

export interface Placed {
  x: number
  y: number
}

export interface LayoutResult {
  pos: Map<string, Placed>
  width: number
  height: number
  nodeWidth: number
  nodeHeight: number
}

/**
 * Place levelled nodes into columns, each column vertically centred against the
 * tallest one. Deliberately simple: these graphs are shallow promotion chains
 * and value streams, not arbitrary DAGs needing crossing minimisation.
 */
export function layoutLayers(
  nodes: LayoutNode[],
  opts: { nodeWidth?: number; nodeHeight?: number; colGap?: number; rowGap?: number } = {},
): LayoutResult {
  const NW = opts.nodeWidth ?? 220
  const NH = opts.nodeHeight ?? 96
  const CX = opts.colGap ?? 84
  const RY = opts.rowGap ?? 24

  const columns = new Map<number, LayoutNode[]>()
  for (const n of nodes) {
    const list = columns.get(n.level) ?? []
    list.push(n)
    columns.set(n.level, list)
  }
  const levels = [...columns.keys()].sort((a, b) => a - b)
  const maxRows = Math.max(1, ...levels.map((l) => columns.get(l)!.length))
  const totalH = maxRows * NH + (maxRows - 1) * RY

  const pos = new Map<string, Placed>()
  levels.forEach((level, col) => {
    const list = columns.get(level)!
    const colH = list.length * NH + (list.length - 1) * RY
    const top = (totalH - colH) / 2
    list.forEach((n, row) => {
      pos.set(n.id, { x: col * (NW + CX), y: top + row * (NH + RY) })
    })
  })

  return {
    pos,
    width: Math.max(NW, levels.length * NW + Math.max(0, levels.length - 1) * CX),
    height: Math.max(NH, totalH),
    nodeWidth: NW,
    nodeHeight: NH,
  }
}

/** Edge anchor points between two placed nodes, right edge to left edge. */
export function edgeBetween(a: Placed, b: Placed, nodeWidth: number, nodeHeight: number) {
  return {
    from: { x: a.x + nodeWidth, y: a.y + nodeHeight / 2 },
    to: { x: b.x, y: b.y + nodeHeight / 2 },
  }
}
