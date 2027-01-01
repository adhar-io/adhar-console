import { useMemo, useRef, useState } from 'react'
import { useElementWidth } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import { fmtMs, type TraceHit, type TraceSpan } from '../data/traceql.ts'
import { clampZoom, type DurationBin, durationBins, operationBreakdown, type ServiceSummary } from '../data/trace-tools.ts'
import { IconBad } from './discover-ui.tsx'

/**
 * Pieces of the Traces workbench that stand on their own: the flat tile and
 * card surfaces, the duration distribution, the per-service summary of a
 * search, the operations table of a trace and the waterfall's minimap.
 */

export const cardCls = 'rounded-xl bg-surface-raised'
export const theadCls = 'bg-surface-sunken/50 text-[10px] uppercase tracking-wider text-content-subtle'

/** Borderless stat tile (the shared one carries a border + shadow). */
export function Tile({ label, value, hint, tone, icon }: { label: string; value: React.ReactNode; hint?: React.ReactNode; tone?: 'ok' | 'bad'; icon?: React.ReactNode }) {
  return (
    <div className={cn(cardCls, 'px-4 py-3')}>
      <div className="text-[10px] font-semibold uppercase tracking-[0.08em] text-content-subtle">{label}</div>
      <div className={cn('mt-1 flex items-center gap-1.5 text-2xl font-semibold tabular-nums tracking-tight', tone === 'bad' ? 'text-rose-700 dark:text-rose-300' : tone === 'ok' ? 'text-emerald-700 dark:text-emerald-300' : 'text-content')}>
        {icon}
        {value}
      </div>
      {hint ? <div className="mt-0.5 truncate text-[11px] text-content-muted">{hint}</div> : null}
    </div>
  )
}

export function Card({ title, right, children, className }: { title?: React.ReactNode; right?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <section className={cn(cardCls, 'min-w-0 p-4', className)}>
      {title || right ? (
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">{title}</div>
          {right}
        </div>
      ) : null}
      {children}
    </section>
  )
}

/* ─────────── duration distribution ─────────── */

const BAR = 'var(--color-brand-500)'
const ERR = 'var(--color-rose-500)'

/**
 * How the returned traces spread over duration. One series (trace count); the
 * error share of a bucket is drawn as a separate segment on top with a 2px
 * gap, and named in the legend. Click a bucket to keep only those traces.
 */
export function DurationHistogram({
  hits,
  selected,
  onSelect,
}: {
  hits: TraceHit[]
  selected: { fromMs: number; toMs: number } | null
  onSelect(range: { fromMs: number; toMs: number } | null): void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const width = useElementWidth(ref) || 480
  const bins = useMemo(() => durationBins(hits, width < 420 ? 10 : 16), [hits, width])
  const [hover, setHover] = useState<number | null>(null)
  const H = 192
  const PAD = { l: 30, r: 8, t: 22, b: 22 }
  const plotW = Math.max(10, width - PAD.l - PAD.r)
  const plotH = H - PAD.t - PAD.b
  const maxC = Math.max(1, ...bins.map((b) => b.count))
  const bw = plotW / Math.max(1, bins.length)
  const y = (c: number) => PAD.t + plotH - (c / maxC) * plotH
  const yTicks = maxC <= 2 ? [0, maxC] : [0, Math.round(maxC / 2), maxC]
  const isSel = (b: DurationBin) => !!selected && selected.fromMs === b.fromMs && selected.toMs === b.toMs
  const labelAt = bins.length <= 1 ? [0] : [0, Math.floor(bins.length / 2), bins.length - 1]
  const hb = hover != null ? bins[hover] : null
  return (
    <div ref={ref} className="relative">
      <svg width={width} height={H} role="img" aria-label="Distribution of trace durations" onMouseLeave={() => setHover(null)}>
        {yTicks.map((v, i) => (
          <g key={i}>
            <line x1={PAD.l} x2={width - PAD.r} y1={y(v)} y2={y(v)} stroke="var(--color-edge-subtle)" strokeDasharray={i === 0 ? undefined : '3 4'} />
            <text x={PAD.l - 6} y={y(v) + 3} textAnchor="end" fontSize="9" fill="var(--color-content-subtle)" fontFamily="var(--font-mono)">{v}</text>
          </g>
        ))}
        {bins.map((b, i) => {
          const x = PAD.l + i * bw
          const okH = ((b.count - b.errors) / maxC) * plotH
          const errH = (b.errors / maxC) * plotH
          const gap = okH > 0 && errH > 0 ? 2 : 0
          const dim = selected && !isSel(b)
          return (
            <g
              key={i}
              role="button"
              tabIndex={b.count ? 0 : -1}
              aria-label={`${fmtMs(b.fromMs)} to ${fmtMs(b.toMs)}: ${b.count} traces${b.errors ? `, ${b.errors} with errors` : ''}`}
              aria-pressed={isSel(b)}
              className={b.count ? 'cursor-pointer outline-none' : undefined}
              opacity={dim ? 0.35 : 1}
              onMouseEnter={() => setHover(i)}
              onFocus={() => setHover(i)}
              onClick={() => b.count && onSelect(isSel(b) ? null : { fromMs: b.fromMs, toMs: b.toMs })}
              onKeyDown={(e) => {
                if ((e.key === 'Enter' || e.key === ' ') && b.count) {
                  e.preventDefault()
                  onSelect(isSel(b) ? null : { fromMs: b.fromMs, toMs: b.toMs })
                }
              }}
            >
              {/* hit area: the whole column, taller than the mark */}
              <rect x={x} y={PAD.t} width={bw} height={plotH} fill={hover === i ? 'var(--color-surface-sunken)' : 'transparent'} />
              {okH > 0 ? <rect x={x + 1} y={PAD.t + plotH - okH} width={Math.max(1, bw - 2)} height={okH} rx={Math.min(4, okH)} fill={BAR} /> : null}
              {errH > 0 ? <rect x={x + 1} y={PAD.t + plotH - okH - gap - errH} width={Math.max(1, bw - 2)} height={errH} rx={Math.min(4, errH)} fill={ERR} /> : null}
            </g>
          )
        })}
        {labelAt.map((i, n) => (
          <text key={n} x={n === 0 ? PAD.l : n === labelAt.length - 1 ? width - PAD.r : PAD.l + (i + 0.5) * bw} y={H - 6} textAnchor={n === 0 ? 'start' : n === labelAt.length - 1 ? 'end' : 'middle'} fontSize="9" fill="var(--color-content-subtle)" fontFamily="var(--font-mono)">
            {fmtMs(n === labelAt.length - 1 && bins.length > 1 ? bins[i].toMs : bins[i].fromMs)}
          </text>
        ))}
      </svg>
      {hb && hover != null ? (
        <div className="pointer-events-none absolute z-10 rounded-md border border-edge-default bg-surface-raised px-2.5 py-1.5 text-[11px]" style={{ left: Math.min(width - 170, Math.max(0, PAD.l + hover * bw + bw + 4)), top: 4 }}>
          <div className="font-mono text-content">{fmtMs(hb.fromMs)} – {fmtMs(hb.toMs)}</div>
          <div className="text-content-muted">{hb.count} trace{hb.count === 1 ? '' : 's'}{hb.errors ? ` · ${hb.errors} with errors` : ''}</div>
          {hb.count ? <div className="text-content-subtle">{isSel(hb) ? 'Click to clear' : 'Click to keep only these'}</div> : null}
        </div>
      ) : null}
    </div>
  )
}

/* ─────────── services of a search ─────────── */

export function SampledServices({ rows, color, onSearch, onErrors }: { rows: ServiceSummary[]; color(service: string): string; onSearch(service: string): void; onErrors(service: string): void }) {
  const max = Math.max(0.001, ...rows.map((r) => r.p95Ms))
  return (
    <section className={cn(cardCls, 'overflow-hidden')}>
      <div className="overflow-x-auto">
        <table className="w-full min-w-160 text-left text-[12px]">
          <thead className={theadCls}>
            <tr>
              <th className="px-3 py-2">Root service</th>
              <th className="px-3 py-2 text-right">Traces</th>
              <th className="px-3 py-2 text-right">With errors</th>
              <th className="px-3 py-2 text-right">p50</th>
              <th className="w-1/4 px-3 py-2">p95</th>
              <th className="px-3 py-2 text-right">Slowest</th>
              <th className="px-3 py-2 text-right">Last seen</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-edge-subtle">
            {rows.map((r) => (
              <tr key={r.service} className="cursor-pointer hover:bg-surface-hover" onClick={() => onSearch(r.service)} title={`Search traces of ${r.service}`}>
                <td className="px-3 py-2">
                  <span className="inline-flex items-center gap-1.5 font-mono text-content">
                    <span className="h-2 w-2 rounded-full" style={{ backgroundColor: color(r.service) }} />
                    {r.service}
                  </span>
                </td>
                <td className="px-3 py-2 text-right font-mono tabular-nums text-content">{r.traces}</td>
                <td className="px-3 py-2 text-right" onClick={(e) => e.stopPropagation()}>
                  {r.errors == null ? (
                    <span className="font-mono text-content-subtle" title="The search did not report span status">—</span>
                  ) : r.errors ? (
                    <button type="button" onClick={() => onErrors(r.service)} className="inline-flex items-center gap-1 font-mono tabular-nums text-rose-700 hover:underline dark:text-rose-300" title={`Search error traces of ${r.service}`}>
                      <IconBad /> {r.errors}
                    </button>
                  ) : (
                    <span className="font-mono tabular-nums text-content-muted">0</span>
                  )}
                </td>
                <td className="px-3 py-2 text-right font-mono tabular-nums text-content-muted">{fmtMs(r.p50Ms)}</td>
                <td className="px-3 py-2">
                  <div className="flex items-center gap-2">
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-sunken">
                      <div className="h-full rounded-full" style={{ width: `${(r.p95Ms / max) * 100}%`, backgroundColor: color(r.service) }} />
                    </div>
                    <span className="w-16 text-right font-mono tabular-nums text-content">{fmtMs(r.p95Ms)}</span>
                  </div>
                </td>
                <td className="px-3 py-2 text-right font-mono tabular-nums text-content-muted">{fmtMs(r.maxMs)}</td>
                <td className="whitespace-nowrap px-3 py-2 text-right font-mono text-[11px] text-content-muted">{new Date(r.lastMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

/* ─────────── operations of a trace ─────────── */

type OpSort = 'selfMs' | 'totalMs' | 'count' | 'maxMs' | 'avgMs'

export function OperationsView({ spans, color, onSelect }: { spans: TraceSpan[]; color(service: string): string; onSelect(spanId: string): void }) {
  const [sort, setSort] = useState<OpSort>('selfMs')
  const rows = useMemo(() => [...operationBreakdown(spans)].sort((a, b) => b[sort] - a[sort]), [spans, sort])
  const max = Math.max(0.001, ...rows.map((r) => r.selfMs))
  const head = (k: OpSort, label: string) => (
    <th className="px-3 py-2 text-right">
      <button type="button" onClick={() => setSort(k)} className="inline-flex items-center gap-1 uppercase tracking-wider hover:text-content" aria-pressed={sort === k}>
        {label}{sort === k ? <span aria-hidden>↓</span> : null}
      </button>
    </th>
  )
  return (
    <section className={cn(cardCls, 'overflow-hidden')}>
      <div className="max-h-[65vh] overflow-auto">
        <table className="w-full min-w-180 text-left text-[12px]">
          <thead className={cn(theadCls, 'sticky top-0 z-[1] bg-surface-sunken')}>
            <tr>
              <th className="px-3 py-2">Service · operation</th>
              {head('count', 'Calls')}
              <th className="w-1/4 px-3 py-2">
                <button type="button" onClick={() => setSort('selfMs')} className="inline-flex items-center gap-1 uppercase tracking-wider hover:text-content" aria-pressed={sort === 'selfMs'}>
                  Self time{sort === 'selfMs' ? <span aria-hidden>↓</span> : null}
                </button>
              </th>
              {head('totalMs', 'Total')}
              {head('avgMs', 'Avg')}
              {head('maxMs', 'Slowest')}
              <th className="px-3 py-2 text-right">Errors</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-edge-subtle">
            {rows.map((r) => (
              <tr key={r.key} className="cursor-pointer hover:bg-surface-hover" onClick={() => onSelect(r.slowestId)} title="Show the slowest of these spans in the waterfall">
                <td className="max-w-[360px] px-3 py-1.5">
                  <div className="flex min-w-0 items-center gap-1.5 font-mono">
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: color(r.service) }} />
                    <span className="shrink-0 text-[11px] text-content-subtle">{r.service}</span>
                    <span className="truncate text-content">{r.name}</span>
                  </div>
                </td>
                <td className="px-3 py-1.5 text-right font-mono tabular-nums text-content-muted">{r.count}</td>
                <td className="px-3 py-1.5">
                  <div className="flex items-center gap-2">
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-sunken">
                      <div className="h-full rounded-full" style={{ width: `${(r.selfMs / max) * 100}%`, backgroundColor: color(r.service) }} />
                    </div>
                    <span className="w-16 text-right font-mono tabular-nums text-content">{fmtMs(r.selfMs)}</span>
                  </div>
                </td>
                <td className="px-3 py-1.5 text-right font-mono tabular-nums text-content-muted">{fmtMs(r.totalMs)}</td>
                <td className="px-3 py-1.5 text-right font-mono tabular-nums text-content-muted">{fmtMs(r.avgMs)}</td>
                <td className="px-3 py-1.5 text-right font-mono tabular-nums text-content-muted">{fmtMs(r.maxMs)}</td>
                <td className="px-3 py-1.5 text-right">
                  {r.errors ? <span className="inline-flex items-center gap-1 font-mono text-rose-700 dark:text-rose-300"><IconBad /> {r.errors}</span> : <span className="font-mono text-content-subtle">0</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="border-t border-edge-subtle px-3 py-2 text-[11px] text-content-muted">
        Spans with the same service and name are added up. Self time leaves out what their children cover. Click a row to open its slowest span.
      </div>
    </section>
  )
}

/* ─────────── waterfall minimap ─────────── */

const MINI_ROWS = 14
const MINI_CAP = 1500

/**
 * The whole trace at a glance: every span as a thin bar on its tree depth,
 * with the zoomed window shaded. Drag across it to zoom to that stretch;
 * double-click to see everything again.
 */
export function Minimap({
  ordered,
  t0,
  total,
  zoom,
  onZoom,
  color,
}: {
  ordered: Array<{ span: TraceSpan; depth: number }>
  t0: number
  total: number
  zoom: [number, number]
  onZoom(z: [number, number]): void
  color(s: TraceSpan): string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null)
  const maxDepth = Math.max(0, ...ordered.map((o) => o.depth))
  const rows = Math.min(MINI_ROWS, maxDepth + 1)
  const frac = (clientX: number) => {
    const r = ref.current?.getBoundingClientRect()
    return r && r.width ? Math.min(1, Math.max(0, (clientX - r.left) / r.width)) : 0
  }
  const zoomed = zoom[0] > 0 || zoom[1] < 1
  const shown = drag ? clampZoom(drag.from, drag.to, 0) : zoom
  return (
    <div
      ref={ref}
      role="slider"
      tabIndex={0}
      aria-label="Trace overview — drag to zoom, arrow keys to pan"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(zoom[0] * 100)}
      aria-valuetext={`${fmtMs(total * zoom[0])} to ${fmtMs(total * zoom[1])}`}
      className="relative cursor-crosshair touch-none select-none overflow-hidden rounded-md bg-surface-sunken/60 outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40"
      style={{ height: rows * 3 + 8 }}
      onPointerDown={(e) => {
        ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
        const f = frac(e.clientX)
        setDrag({ from: f, to: f })
      }}
      onPointerMove={(e) => drag && setDrag({ from: drag.from, to: frac(e.clientX) })}
      onPointerUp={() => {
        if (drag && Math.abs(drag.to - drag.from) > 0.01) onZoom(clampZoom(drag.from, drag.to))
        setDrag(null)
      }}
      onPointerCancel={() => setDrag(null)}
      onDoubleClick={() => onZoom([0, 1])}
      onKeyDown={(e) => {
        const w = zoom[1] - zoom[0]
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault()
          const d = (e.key === 'ArrowLeft' ? -1 : 1) * w * 0.2
          const a = Math.min(1 - w, Math.max(0, zoom[0] + d))
          onZoom([a, a + w])
        } else if (e.key === 'Escape' || e.key === 'Home') onZoom([0, 1])
      }}
    >
      {ordered.slice(0, MINI_CAP).map(({ span: s, depth }) => (
        <span
          key={s.spanID}
          className="absolute h-0.5 rounded-full"
          style={{ top: 4 + Math.min(rows - 1, depth) * 3, left: `${((s.startMs - t0) / total) * 100}%`, width: `max(2px, ${(s.durationMs / total) * 100}%)`, backgroundColor: color(s) }}
        />
      ))}
      {zoomed || drag ? (
        <>
          <span className="absolute inset-y-0 left-0 bg-surface-canvas/70" style={{ width: `${shown[0] * 100}%` }} />
          <span className="absolute inset-y-0 right-0 bg-surface-canvas/70" style={{ width: `${(1 - shown[1]) * 100}%` }} />
          <span className="absolute inset-y-0 border-x border-content/50" style={{ left: `${shown[0] * 100}%`, width: `${(shown[1] - shown[0]) * 100}%` }} />
        </>
      ) : null}
    </div>
  )
}
