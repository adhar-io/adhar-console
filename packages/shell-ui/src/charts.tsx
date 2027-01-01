import { useMemo, useRef, useState, type ReactNode } from 'react'
import { cn } from '@adhar/utils'
import { chartMax, chartPeak } from './chart-scale.ts'
import { useElementWidth } from './use-element-size.ts'

/**
 * Zero-dep SVG charts used throughout the console.
 *
 * Every chart renders via an explicit viewBox so it scales cleanly to its
 * container — no JavaScript layout, no chart-library bloat, theme-aware via
 * the `--color-brand-*` / `--color-accent-*` design tokens. Line widths +
 * ease-curves follow the same vocabulary as the rest of the shell-ui.
 */

export type SeriesPoint = number | { v: number; t?: number | string; label?: string }

function normalize(points: SeriesPoint[]): Array<{ v: number; label?: string }> {
  return points.map((p) =>
    typeof p === 'number'
      ? { v: p }
      : { v: p.v, label: p.label ?? (p.t ? new Date(p.t).toLocaleTimeString() : undefined) },
  )
}

/* ───────────────────────────────────────────────────── Sparkline ── */

export function Sparkline({
  points,
  color = 'var(--color-brand-500)',
  height = 28,
  width,
  strokeWidth = 1.5,
  className,
}: {
  points: SeriesPoint[]
  color?: string
  height?: number
  /** Omit for a 100% responsive width (svg fills container). */
  width?: number | string
  strokeWidth?: number
  className?: string
}) {
  const data = useMemo(() => normalize(points), [points])
  const W = 120
  const H = height
  if (data.length < 2) {
    return (
      <svg width={width ?? '100%'} height={H} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className={className}>
        <line x1="0" x2={W} y1={H / 2} y2={H / 2} stroke={color} strokeOpacity="0.15" strokeDasharray="3 3" />
      </svg>
    )
  }
  const max = chartMax(data.map((d) => d.v))
  const step = W / (data.length - 1)
  const ys = data.map((d) => H - (d.v / max) * (H - 2) - 1)
  const path = ys.map((y, i) => `${i === 0 ? 'M' : 'L'}${(i * step).toFixed(2)},${y.toFixed(2)}`).join(' ')
  return (
    <svg
      width={width ?? '100%'}
      height={H}
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      className={className}
    >
      <path d={path} fill="none" stroke={color} strokeWidth={strokeWidth} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  )
}

/* ───────────────────────────────────────────────────── AreaChart ── */

export function AreaChart({
  points,
  color = 'var(--color-brand-500)',
  height = 96,
  strokeWidth = 1.5,
  showAxis = true,
  formatY = defaultFormat,
  emptyLabel = 'Awaiting samples…',
  className,
}: {
  points: SeriesPoint[]
  color?: string
  height?: number
  strokeWidth?: number
  /** Render the min/max axis labels under the chart. */
  showAxis?: boolean
  formatY?(v: number): string
  emptyLabel?: string
  className?: string
}) {
  const data = useMemo(() => normalize(points), [points])
  // Before the early return: a hook after it changed the hook count when a
  // series went from under two points to two or more, which React refuses.
  const uniqueId = useMemo(() => `grad-${Math.random().toString(36).slice(2, 9)}`, [])
  const W = 320
  const H = height
  if (data.length < 2) {
    return (
      <div className={cn('flex h-24 items-center justify-center rounded-lg border border-dashed border-edge-default text-xs text-content-subtle', className)}>
        {emptyLabel}
      </div>
    )
  }
  const values = data.map((d) => d.v)
  // `max` scales the drawing and is never 0; `peak` is what was measured and
  // is what the axis reports — a flat-zero series must not claim a peak of 1.
  const max = chartMax(values)
  const peak = chartPeak(values)
  const step = W / (data.length - 1)
  const ys = data.map((d) => H - (d.v / max) * (H - 6) - 3)
  const path = ys.map((y, i) => `${i === 0 ? 'M' : 'L'}${(i * step).toFixed(2)},${y.toFixed(2)}`).join(' ')
  const area = `${path} L${W},${H} L0,${H} Z`
  return (
    <div className={className}>
      <svg width="100%" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
        <defs>
          <linearGradient id={uniqueId} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity="0.35" />
            <stop offset="100%" stopColor={color} stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={area} fill={`url(#${uniqueId})`} />
        <path
          d={path}
          fill="none"
          stroke={color}
          strokeWidth={strokeWidth}
          strokeLinejoin="round"
          strokeLinecap="round"
        />
        <circle cx={(data.length - 1) * step} cy={ys[ys.length - 1]} r="2.5" fill={color} />
      </svg>
      {showAxis ? (
        <div className="mt-1 flex items-baseline justify-between text-[10px] text-content-subtle">
          <span>{formatY(0)}</span>
          <span className="tabular-nums">
            {data.length} pts · peak {formatY(peak)}
          </span>
          <span>{formatY(peak)}</span>
        </div>
      ) : null}
    </div>
  )
}

/* ───────────────────────────────────────────────────── BarChart ── */

export function BarChart({
  bars,
  color = 'var(--color-brand-500)',
  height = 96,
  formatY = defaultFormat,
  className,
}: {
  bars: Array<{ label: string; value: number; color?: string }>
  color?: string
  height?: number
  formatY?(v: number): string
  className?: string
}) {
  if (!bars.length) {
    return (
      <div className={cn('flex h-24 items-center justify-center rounded-lg border border-dashed border-edge-default text-xs text-content-subtle', className)}>
        No data
      </div>
    )
  }
  const max = Math.max(1, ...bars.map((b) => b.value))
  return (
    <div className={className}>
      <div className="flex items-end gap-1.5" style={{ height }}>
        {bars.map((b, i) => {
          const h = (b.value / max) * 100
          // `h-full`: the bar's percentage height resolves against this
          // column, and a column without an explicit height collapses every
          // bar to its 3px minimum.
          return (
            <div key={i} className="group relative flex h-full flex-1 flex-col items-center justify-end">
              <div
                className="w-full rounded-t-md transition-[height] duration-500 ease-smooth"
                style={{
                  height: `${h}%`,
                  minHeight: b.value > 0 ? '3px' : '0',
                  backgroundColor: b.color ?? color,
                }}
              />
              <div className="pointer-events-none absolute -top-7 whitespace-nowrap rounded bg-code px-1.5 py-0.5 text-[10px] font-medium text-code-fg ring-1 ring-white/10 opacity-0 shadow-md transition-opacity group-hover:opacity-100">
                {formatY(b.value)}
              </div>
            </div>
          )
        })}
      </div>
      <div className="mt-2 flex items-baseline justify-between text-[10px] font-medium uppercase tracking-wider text-content-subtle">
        {bars.map((b, i) => (
          <span key={i} className="flex-1 truncate text-center" title={b.label}>
            {b.label}
          </span>
        ))}
      </div>
    </div>
  )
}

/* ───────────────────────────────────────────────────── DonutGauge ── */

export function DonutGauge({
  value,
  max = 100,
  size = 120,
  thickness = 12,
  color = 'var(--color-brand-500)',
  trackColor = 'var(--color-edge-default)',
  label,
  caption,
  className,
}: {
  value: number
  max?: number
  size?: number
  thickness?: number
  color?: string
  trackColor?: string
  label?: ReactNode
  caption?: ReactNode
  className?: string
}) {
  const clamped = Math.max(0, Math.min(max, value))
  const pct = (clamped / max) * 100
  const r = (size - thickness) / 2
  const c = 2 * Math.PI * r
  const dash = (pct / 100) * c
  return (
    <div className={cn('relative inline-flex items-center justify-center', className)} style={{ width: size, height: size }}>
      <svg width={size} height={size}>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={trackColor} strokeWidth={thickness} />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={color}
          strokeWidth={thickness}
          strokeLinecap="round"
          strokeDasharray={`${dash} ${c}`}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
          style={{ transition: 'stroke-dasharray 500ms cubic-bezier(0.32,0.72,0,1)' }}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
        {label ? <div className="text-lg font-semibold tabular-nums text-content">{label}</div> : null}
        {caption ? <div className="text-[10px] font-medium uppercase tracking-wider text-content-subtle">{caption}</div> : null}
      </div>
    </div>
  )
}

/* ───────────────────────────────────────────────────── HeatMap ── */

/**
 * GitHub-style activity heatmap. `cells` is a flat 7×N grid (Sun…Sat rows,
 * left-to-right weeks) with intensity 0–1.
 */
export function HeatMap({
  cells,
  weeks,
  color = 'var(--color-brand-500)',
  cellSize = 11,
  gap = 2,
  className,
}: {
  cells: number[]
  weeks: number
  color?: string
  cellSize?: number
  gap?: number
  className?: string
}) {
  const total = 7 * weeks
  const data = cells.length === total ? cells : [...cells, ...new Array(total - cells.length).fill(0)]
  const w = weeks * (cellSize + gap) - gap
  const h = 7 * (cellSize + gap) - gap
  return (
    <svg width={w} height={h} className={cn('overflow-visible', className)}>
      {data.map((v, i) => {
        const row = i % 7
        const col = Math.floor(i / 7)
        const intensity = Math.max(0, Math.min(1, v))
        const opacity = intensity === 0 ? 0.08 : 0.15 + intensity * 0.85
        return (
          <rect
            key={i}
            x={col * (cellSize + gap)}
            y={row * (cellSize + gap)}
            width={cellSize}
            height={cellSize}
            rx={2}
            fill={color}
            fillOpacity={opacity}
          />
        )
      })}
    </svg>
  )
}

/* ───────────────────────────────────────────────────── LegendDot ── */

export function LegendDot({
  color,
  children,
}: {
  color: string
  children: ReactNode
}) {
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px] text-content-muted">
      <span className="h-2 w-2 rounded-full" style={{ backgroundColor: color }} />
      {children}
    </span>
  )
}

function defaultFormat(v: number) {
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`
  return String(Math.round(v))
}

/* ───────────────────────────────────────────────── TimeSeriesChart ── */

export interface TimeSeries {
  name: string
  /** Samples as [epoch ms, value]. Gaps are allowed; points are sorted on draw. */
  points: Array<[number, number]>
  color?: string
  /** Draw as a dashed reference line (e.g. "desired replicas") instead of a filled area. */
  dashed?: boolean
}

export interface Threshold {
  value: number
  label?: string
  color?: string
}

/** A moment worth marking on the time axis — a deploy, an incident, a config change. */
export interface ChartMarker {
  t: number
  label: string
  detail?: string
}

/** Markers closer together than this (px) are drawn as one. */
const MARKER_GAP = 12

/**
 * A proper time-series chart for the metrics surfaces: gridlines, a time
 * axis, a value axis, several series on one plot (filled area for the first,
 * lines for the rest), optional threshold lines, event markers and a hover
 * crosshair with a tooltip. Still plain SVG, still theme-aware through tokens, so it costs
 * nothing to ship and looks identical in both modes.
 *
 * Nothing is interpolated: a series only draws where it has samples, so a
 * gap in collection shows as a gap, which is what an operator needs to see.
 *
 * Vertical rules are kept quiet on purpose. The grid is solid hairlines one
 * step off the surface (dashes read as "threshold", and thresholds are the
 * only dashed thing here). An event marker is a small diamond on the top edge
 * of the plot with a rule that fades out on its way down, so a busy window —
 * forty deploys in a day — is a row of ticks along the top, not a fence drawn
 * across the data; markers that would touch are drawn as one, and pointing at
 * one draws its rule in full and names the events in the tooltip.
 */
export function TimeSeriesChart({
  series,
  height = 160,
  formatY = defaultFormat,
  formatTime = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
  thresholds = [],
  markers = [],
  markerLabel = 'Event',
  yMax,
  emptyLabel = 'Awaiting samples…',
  className,
}: {
  series: TimeSeries[]
  height?: number
  formatY?(v: number): string
  formatTime?(t: number): string
  thresholds?: Threshold[]
  /** Events drawn on the time axis; ones outside the plotted span are skipped. */
  markers?: ChartMarker[]
  /** What one marker is called in the tooltip ("Deploy"). */
  markerLabel?: string
  /** Pin the top of the value axis (e.g. 100 for a percentage). */
  yMax?: number
  emptyLabel?: string
  className?: string
}) {
  const [hover, setHover] = useState<number | null>(null)
  // Draw at the width the chart actually has. A fixed 640-unit viewBox
  // stretched into a 360px card scaled the axis text to ~5px (and blew it up
  // in a wide one); measuring keeps 9px text 9px at any width.
  const boxRef = useRef<HTMLDivElement | null>(null)
  const measured = useElementWidth(boxRef)
  const W = measured > 0 ? Math.round(measured) : 640
  const H = height

  const data = useMemo(
    () =>
      series.map((s) => ({
        ...s,
        points: [...s.points].filter(([t, v]) => Number.isFinite(t) && Number.isFinite(v)).sort((a, b) => a[0] - b[0]),
      })),
    [series],
  )
  const all = data.flatMap((s) => s.points)
  const gradId = useMemo(() => `ts-${Math.random().toString(36).slice(2, 9)}`, [])
  if (all.length < 2) {
    return (
      <div
        ref={boxRef}
        className={cn(
          'flex items-center justify-center rounded-lg border border-dashed border-edge-default text-xs text-content-subtle',
          className,
        )}
        style={{ height }}
      >
        {emptyLabel}
      </div>
    )
  }
  const t0 = Math.min(...all.map((p) => p[0]))
  const t1 = Math.max(...all.map((p) => p[0]))
  const span = Math.max(1, t1 - t0)
  const peak = Math.max(chartPeak(all.map((p) => p[1])), ...thresholds.map((th) => th.value))
  const top = yMax ?? niceCeil(peak || 1)
  const gridVals = [0, 0.25, 0.5, 0.75, 1].map((f) => f * top)
  // The value axis is as wide as its longest label (9px mono ≈ 5.5px a char).
  const PAD = { l: Math.max(28, Math.ceil(Math.max(...gridVals.map((v) => formatY(v).length)) * 5.6) + 10), r: 12, t: markers.length ? 14 : 10, b: 22 }
  const tickCount = W < 420 ? 2 : 4
  const plotW = W - PAD.l - PAD.r
  const plotH = H - PAD.t - PAD.b
  const x = (t: number) => PAD.l + ((t - t0) / span) * plotW
  const y = (v: number) => PAD.t + plotH - (Math.min(v, top) / top) * plotH
  const ticks = Array.from({ length: tickCount + 1 }, (_, i) => t0 + (span * i) / tickCount)

  const pathOf = (pts: Array<[number, number]>) =>
    pts.map(([t, v], i) => `${i === 0 ? 'M' : 'L'}${x(t).toFixed(1)},${y(v).toFixed(1)}`).join(' ')

  // Hover: nearest sample of the primary series by time.
  const primary = data[0]
  const hoverT = hover === null ? null : t0 + ((hover - PAD.l) / plotW) * span
  const nearest = (pts: Array<[number, number]>, t: number) => {
    let best = pts[0]
    for (const p of pts) if (Math.abs(p[0] - t) < Math.abs(best[0] - t)) best = p
    return best
  }
  const hoverPts = hoverT === null ? [] : data.filter((s) => s.points.length).map((s) => ({ s, p: nearest(s.points, hoverT) }))
  const hoverX = hoverPts.length ? x(hoverPts[0].p[0]) : null

  // Event markers, merged where they would overlap.
  const clusters: Array<{ x0: number; x: number; items: ChartMarker[] }> = []
  for (const m of markers.filter((m) => m.t >= t0 && m.t <= t1).sort((a, b) => a.t - b.t)) {
    const mx = x(m.t)
    const last = clusters[clusters.length - 1]
    if (last && mx - last.x0 < MARKER_GAP) {
      last.items.push(m)
      last.x = (last.x0 + mx) / 2
    } else clusters.push({ x0: mx, x: mx, items: [m] })
  }
  // The pointer picks a marker by where it is, not by the sample it snapped to.
  const hoverCluster = hover === null
    ? null
    : clusters.reduce<(typeof clusters)[number] | null>(
      (best, c) => (Math.abs(c.x - hover) <= 7 && (!best || Math.abs(c.x - hover) < Math.abs(best.x - hover)) ? c : best),
      null,
    )
  const markerNoun = (n: number) => (n === 1 ? markerLabel : `${n} ${markerLabel.toLowerCase()}s`)

  return (
    <div ref={boxRef} className={cn('relative', className)}>
      <svg
        width="100%"
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        className="block"
        onMouseMove={(e) => {
          const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect()
          const px = ((e.clientX - r.left) / r.width) * W
          setHover(px < PAD.l || px > W - PAD.r ? null : px)
        }}
        onMouseLeave={() => setHover(null)}
      >
        <defs>
          <linearGradient id={gradId} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor={primary.color ?? 'var(--color-brand-500)'} stopOpacity="0.18" />
            <stop offset="100%" stopColor={primary.color ?? 'var(--color-brand-500)'} stopOpacity="0" />
          </linearGradient>
          <linearGradient id={`${gradId}-m`} gradientUnits="userSpaceOnUse" x1="0" x2="0" y1={PAD.t} y2={PAD.t + plotH}>
            <stop offset="0%" stopColor="var(--color-content-subtle)" stopOpacity="0.5" />
            <stop offset="45%" stopColor="var(--color-content-subtle)" stopOpacity="0" />
          </linearGradient>
        </defs>
        {/* gridlines + value axis */}
        {gridVals.map((v) => (
          <g key={v}>
            <line x1={PAD.l} x2={W - PAD.r} y1={Math.round(y(v)) + 0.5} y2={Math.round(y(v)) + 0.5} stroke={v === 0 ? 'var(--color-edge-default)' : 'var(--color-edge-subtle)'} strokeWidth="1" />
            <text x={PAD.l - 6} y={y(v) + 3} textAnchor="end" fontSize="9" fill="var(--color-content-subtle)" fontFamily="var(--font-mono)">
              {formatY(v)}
            </text>
          </g>
        ))}
        {/* time axis */}
        {ticks.map((t, i) => (
          <text
            key={i}
            x={x(t)}
            y={H - 6}
            textAnchor={i === 0 ? 'start' : i === tickCount ? 'end' : 'middle'}
            fontSize="9"
            fill="var(--color-content-subtle)"
            fontFamily="var(--font-mono)"
          >
            {formatTime(t)}
          </text>
        ))}
        {/* thresholds */}
        {thresholds.map((th) => (
          <g key={th.label ?? th.value}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(th.value)} y2={y(th.value)} stroke={th.color ?? 'var(--color-rose-500, #f43f5e)'} strokeWidth="1" strokeDasharray="4 3" strokeOpacity="0.8" />
            {th.label ? (
              <text x={W - PAD.r - 2} y={y(th.value) - 3} textAnchor="end" fontSize="9" fill={th.color ?? 'var(--color-rose-500, #f43f5e)'} fontFamily="var(--font-mono)">
                {th.label}
              </text>
            ) : null}
          </g>
        ))}
        {/* event rules: behind the data, fading out as they go down */}
        {clusters.map((c) => {
          const cx = Math.round(c.x) + 0.5
          const on = c === hoverCluster
          return (
            <rect
              key={`r${c.x0}`}
              x={cx - 0.5}
              y={PAD.t}
              width="1"
              height={plotH}
              fill={on ? 'var(--color-content-muted)' : `url(#${gradId}-m)`}
            />
          )
        })}
        {/* series */}
        {data.map((s, i) => {
          if (s.points.length < 2) return null
          const color = s.color ?? (i === 0 ? 'var(--color-brand-500)' : 'var(--color-accent-500)')
          const d = pathOf(s.points)
          const first = s.points[0]
          const last = s.points[s.points.length - 1]
          return (
            <g key={s.name}>
              {i === 0 && !s.dashed ? <path d={`${d} L${x(last[0]).toFixed(1)},${(PAD.t + plotH).toFixed(1)} L${x(first[0]).toFixed(1)},${(PAD.t + plotH).toFixed(1)} Z`} fill={`url(#${gradId})`} /> : null}
              <path d={d} fill="none" stroke={color} strokeWidth={s.dashed ? 1.25 : 1.75} strokeDasharray={s.dashed ? '5 4' : undefined} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
              {!s.dashed ? <circle cx={x(last[0])} cy={y(last[1])} r="3" fill={color} stroke="var(--color-surface-raised)" strokeWidth="1.5" /> : null}
            </g>
          )
        })}
        {/* crosshair */}
        {hoverX !== null ? (
          <g>
            <line x1={Math.round(hoverX) + 0.5} x2={Math.round(hoverX) + 0.5} y1={PAD.t} y2={PAD.t + plotH} stroke="var(--color-edge-strong)" strokeWidth="1" />
            {hoverPts.map(({ s, p }, i) => (
              <circle key={s.name} cx={x(p[0])} cy={y(p[1])} r="3.5" fill={s.color ?? (i === 0 ? 'var(--color-brand-500)' : 'var(--color-accent-500)')} stroke="var(--color-surface-raised)" strokeWidth="1.5" />
            ))}
          </g>
        ) : null}
        {/* event markers: diamonds on the top edge, above the data */}
        {clusters.map((c) => {
          const cx = Math.round(c.x) + 0.5
          const on = c === hoverCluster
          const s = c.items.length > 1 ? 6.5 : 5
          return (
            <rect
              key={`m${c.x0}`}
              x={cx - s / 2}
              y={PAD.t - s / 2}
              width={s}
              height={s}
              rx="1"
              transform={`rotate(45 ${cx} ${PAD.t})`}
              fill={on ? 'var(--color-content)' : 'var(--color-content-muted)'}
              stroke="var(--color-surface-raised)"
              strokeWidth="1.5"
            >
              <title>{`${markerNoun(c.items.length)}: ${c.items.map((m) => m.label).join(', ')} · ${new Date(c.items[0].t).toLocaleString()}`}</title>
            </rect>
          )
        })}
      </svg>
      {hoverPts.length ? (
        <div
          className="pointer-events-none absolute top-1 z-10 rounded-md border border-edge-default bg-surface-raised/95 px-2 py-1 font-mono text-[10px] text-content shadow-md backdrop-blur"
          style={{ left: `${Math.min(92, Math.max(8, ((hoverX ?? 0) / W) * 100))}%`, transform: 'translateX(-50%)' }}
        >
          <div className="text-content-subtle">{new Date(hoverPts[0].p[0]).toLocaleTimeString()}</div>
          {hoverPts.map(({ s, p }, i) => (
            <div key={s.name} className="flex items-center gap-1.5 whitespace-nowrap">
              <span className="inline-block size-1.5 rounded-full" style={{ backgroundColor: s.color ?? (i === 0 ? 'var(--color-brand-500)' : 'var(--color-accent-500)') }} />
              <span className="text-content-muted">{s.name}</span>
              <span className="tabular-nums">{formatY(p[1])}</span>
            </div>
          ))}
          {hoverCluster ? (
            <div className="mt-1 border-t border-edge-subtle pt-1">
              <div className="text-content-subtle">{markerNoun(hoverCluster.items.length)}</div>
              {hoverCluster.items.slice(0, 3).map((m, i) => (
                <div key={i} className="flex items-center gap-1.5 whitespace-nowrap">
                  <span className="inline-block size-1.5 rotate-45 bg-content-muted" />
                  <span>{m.label}</span>
                  {m.detail ? <span className="text-content-subtle">{m.detail}</span> : null}
                </div>
              ))}
              {hoverCluster.items.length > 3 ? <div className="text-content-subtle">+{hoverCluster.items.length - 3} more</div> : null}
            </div>
          ) : null}
        </div>
      ) : null}
      {data.length > 1 ? (
        <div className="mt-1 flex flex-wrap items-center gap-3 text-[10px] text-content-subtle">
          {data.map((s, i) => (
            <span key={s.name} className="inline-flex items-center gap-1.5">
              <span className={cn('inline-block h-0.5 w-3', s.dashed && 'border-t border-dashed bg-transparent')} style={s.dashed ? { borderColor: s.color ?? 'var(--color-accent-500)' } : { backgroundColor: s.color ?? (i === 0 ? 'var(--color-brand-500)' : 'var(--color-accent-500)') }} />
              {s.name}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  )
}

/** Round a chart ceiling up to a tidy number (1, 2, 2.5, 5 × 10ⁿ). */
function niceCeil(v: number): number {
  if (!(v > 0)) return 1
  const exp = Math.floor(Math.log10(v))
  const base = Math.pow(10, exp)
  const m = v / base
  const step = m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10
  return step * base
}
