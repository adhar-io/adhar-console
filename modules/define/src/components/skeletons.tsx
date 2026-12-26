import type { ReactNode } from 'react'
import { Skeleton } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'

/**
 * Loading placeholders for Define, shaped like what will arrive: a table's
 * rows, the project cards, a board's columns, a drawer's stats. A spinner and
 * "Loading…" made every page jump from one line of text to its full layout;
 * a skeleton holds the layout and only fills it in.
 *
 * Every variant is announced once to screen readers (`role=status` + the
 * label) and hidden from them otherwise. Widths vary row to row by a fixed
 * pattern, never randomly, so a re-render does not make the skeleton twitch.
 */

export type SkeletonVariant = 'list' | 'table' | 'cards' | 'board' | 'backlog' | 'detail' | 'chart' | 'dashboard' | 'document' | 'widget'

/** The skeleton a whole Define section shows before its first data (config, lazy code). */
export function sectionSkeleton(section: string): SkeletonVariant {
  switch (section) {
    case 'dashboard': return 'dashboard'
    case 'projects': return 'cards'
    case 'board': return 'board'
    case 'backlog': return 'backlog'
    case 'cycles': return 'detail'
    case 'roadmap':
    case 'reports': return 'chart'
    case 'okrs': return 'list'
    default: return 'table'
  }
}

const W = ['78%', '62%', '86%', '54%', '70%', '66%', '82%', '58%']
const w = (i: number) => W[i % W.length]

export function DefineSkeleton({ variant = 'list', label = 'Loading…', rows, className, children }: {
  variant?: SkeletonVariant
  label?: string
  /** Row / card / column count, where the variant has one. */
  rows?: number
  className?: string
  /** Shown above the placeholder — a progress line such as "Reading activity… 3/10". */
  children?: ReactNode
}) {
  return (
    <div role="status" aria-live="polite" aria-busy className={cn('motion-safe:animate-[adhar-fade-in_200ms_ease-out]', className)}>
      <span className="sr-only">{label}</span>
      {children ? <div className="mb-3 text-[12px] text-content-muted">{children}</div> : null}
      <div aria-hidden>{BODY[variant](rows)}</div>
    </div>
  )
}

const BODY: Record<SkeletonVariant, (n?: number) => ReactNode> = {
  list: (n = 4) => <ListRows n={n} />,
  widget: (n = 3) => <ListRows n={n} dense />,
  table: (n = 8) => <TableSkeleton rows={n} />,
  cards: (n = 6) => <CardsSkeleton count={n} />,
  board: (n = 4) => <BoardSkeleton columns={n} />,
  backlog: (n = 2) => <BacklogSkeleton panels={n} />,
  detail: () => <DetailSkeleton />,
  chart: () => <ChartSkeleton />,
  dashboard: () => <DashboardSkeleton />,
  document: (n = 9) => <DocumentSkeleton lines={n} />,
}

/* ───────────── pieces ───────────── */

function ListRows({ n, dense }: { n: number; dense?: boolean }) {
  return (
    <ul className={cn('divide-y divide-edge-subtle', dense ? '' : 'overflow-hidden rounded-xl border border-edge-default bg-surface-raised')}>
      {Array.from({ length: n }).map((_, i) => (
        <li key={i} className={cn('flex items-center gap-3', dense ? 'py-2' : 'px-4 py-3')}>
          <Skeleton width={dense ? 8 : 10} height={dense ? 8 : 10} rounded="full" className="shrink-0" />
          <Skeleton height={dense ? 10 : 12} width={w(i)} />
          <Skeleton height={10} width={dense ? 28 : 48} className="ml-auto shrink-0" />
        </li>
      ))}
    </ul>
  )
}

export function TableSkeleton({ rows = 8, cols = 5, bare }: { rows?: number; cols?: number; bare?: boolean }) {
  const colW = ['42%', '14%', '12%', '16%', '10%', '12%']
  return (
    <div className={cn(!bare && 'overflow-hidden rounded-xl border border-edge-default bg-surface-raised')}>
      {/* Bare: inside a table that already draws its own header row. */}
      {bare ? null : (
        <div className="flex items-center gap-4 border-b border-edge-subtle bg-surface-sunken/50 px-4 py-2.5">
          {Array.from({ length: cols }).map((_, c) => <Skeleton key={c} height={9} width={c === 0 ? '18%' : '8%'} className={c === 0 ? '' : 'ml-auto'} />)}
        </div>
      )}
      {Array.from({ length: rows }).map((_, r) => (
        <div key={r} className="flex items-center gap-4 border-b border-edge-subtle px-4 py-3 last:border-0">
          <div className="flex min-w-0 items-center gap-2.5" style={{ width: colW[0] }}>
            <Skeleton width={14} height={14} rounded="sm" className="shrink-0" />
            <Skeleton height={11} width={w(r)} />
          </div>
          {Array.from({ length: cols - 1 }).map((_, c) => (
            <div key={c} className="flex items-center" style={{ width: colW[c + 1] }}>
              {c === 0 ? <Skeleton height={18} width={72} rounded="full" /> : c === 2 ? <Skeleton width={20} height={20} rounded="full" /> : <Skeleton height={10} width={c % 2 ? '70%' : '55%'} />}
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

function CardsSkeleton({ count }: { count: number }) {
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className="overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-(--shadow-card)">
          <Skeleton height={72} rounded="sm" className="rounded-none" />
          <div className="space-y-3 p-4">
            <div className="flex items-center gap-2.5">
              <Skeleton width={32} height={32} rounded="lg" className="-mt-8 shrink-0 ring-4 ring-surface-raised" />
              <Skeleton height={13} width={w(i + 2)} />
            </div>
            <Skeleton height={10} width="40%" />
            <Skeleton height={6} rounded="full" />
            <div className="flex gap-6 pt-1">
              {[0, 1, 2].map((k) => (
                <div key={k} className="space-y-1.5">
                  <Skeleton height={14} width={22} />
                  <Skeleton height={8} width={36} />
                </div>
              ))}
            </div>
          </div>
        </div>
      ))}
    </div>
  )
}

function BoardSkeleton({ columns }: { columns: number }) {
  const cards = [3, 2, 4, 1, 2, 3]
  return (
    <div className="flex gap-3 overflow-hidden">
      {Array.from({ length: columns }).map((_, c) => (
        <div key={c} className="w-72 shrink-0 rounded-xl bg-surface-sunken/50 p-2">
          <div className="flex items-center gap-2 px-1.5 pb-2.5 pt-1">
            <Skeleton width={8} height={8} rounded="full" />
            <Skeleton height={11} width={c % 2 ? 72 : 96} />
            <Skeleton height={16} width={22} rounded="full" className="ml-auto" />
          </div>
          <div className="space-y-2">
            {Array.from({ length: cards[c % cards.length] }).map((_, k) => (
              <div key={k} className="space-y-2.5 rounded-lg border border-edge-subtle bg-surface-raised p-3">
                <Skeleton height={9} width={48} />
                <Skeleton height={11} width={w(c + k)} />
                {k % 2 === 0 ? <Skeleton height={11} width="45%" /> : null}
                <div className="flex items-center gap-2 pt-1">
                  <Skeleton height={16} width={16} rounded="sm" />
                  <Skeleton height={16} width={44} rounded="full" />
                  <Skeleton height={20} width={20} rounded="full" className="ml-auto" />
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

function BacklogSkeleton({ panels }: { panels: number }) {
  return (
    <div className="space-y-3">
      {Array.from({ length: panels }).map((_, p) => (
        <div key={p} className="overflow-hidden rounded-xl border border-edge-default bg-surface-raised">
          <div className="flex items-center gap-3 border-b border-edge-subtle px-4 py-3">
            <Skeleton width={12} height={12} rounded="sm" />
            <Skeleton height={13} width={p === 0 ? 140 : 96} />
            <Skeleton height={10} width={110} />
            <Skeleton height={26} width={92} rounded="lg" className="ml-auto" />
          </div>
          <TableSkeleton rows={p === 0 ? 4 : 3} cols={4} bare />
        </div>
      ))}
    </div>
  )
}

function StatTiles({ n = 4 }: { n?: number }) {
  return (
    <div className={cn('grid grid-cols-2 gap-2', n >= 6 ? 'sm:grid-cols-3 lg:grid-cols-6' : 'sm:grid-cols-4')}>
      {Array.from({ length: n }).map((_, i) => (
        <div key={i} className="space-y-2 rounded-lg border border-edge-subtle bg-surface-raised px-3 py-2.5">
          <Skeleton height={8} width="55%" />
          <Skeleton height={18} width={i % 2 ? 36 : 48} />
        </div>
      ))}
    </div>
  )
}

function DetailSkeleton() {
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Skeleton height={22} width={92} rounded="full" />
        <Skeleton height={10} width="40%" />
      </div>
      <StatTiles n={6} />
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {[0, 1].map((s) => (
          <div key={s} className="space-y-2">
            <Skeleton height={9} width={110} />
            <div className="space-y-2.5 rounded-xl border border-edge-default bg-surface-raised p-4">
              <Skeleton height={12} width="60%" />
              <Skeleton height={6} rounded="full" />
              <Skeleton height={10} width="35%" />
            </div>
          </div>
        ))}
      </div>
      <div className="space-y-2">
        <Skeleton height={9} width={120} />
        <ListRows n={4} />
      </div>
    </div>
  )
}

function ChartSkeleton() {
  const bars = [38, 52, 46, 64, 58, 72, 66, 80, 74, 88, 70, 92]
  return (
    <div className="rounded-xl border border-edge-default bg-surface-raised p-4">
      <div className="mb-4 flex items-center gap-3">
        <Skeleton height={11} width={120} />
        <Skeleton height={9} width={70} className="ml-auto" />
        <Skeleton height={9} width={70} />
      </div>
      <div className="flex h-44 items-end gap-2 border-b border-l border-edge-subtle pb-px pl-px">
        {bars.map((h, i) => <Skeleton key={i} height={`${h}%`} rounded="sm" className="flex-1 rounded-b-none" />)}
      </div>
      <div className="mt-2 flex justify-between">
        {[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} height={8} width={32} />)}
      </div>
    </div>
  )
}

function DashboardSkeleton() {
  return (
    <div className="space-y-4">
      <StatTiles n={4} />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="rounded-xl border border-edge-default bg-surface-raised p-4">
            <div className="mb-3 flex items-center gap-2">
              <Skeleton height={12} width={i % 2 ? 110 : 150} />
              <Skeleton height={9} width={48} className="ml-auto" />
            </div>
            <ListRows n={i % 2 ? 3 : 4} dense />
          </div>
        ))}
      </div>
    </div>
  )
}

function DocumentSkeleton({ lines }: { lines: number }) {
  return (
    <div className="max-w-3xl space-y-3">
      <Skeleton height={22} width="45%" />
      <Skeleton height={9} width="25%" />
      <div className="space-y-2.5 pt-3">
        {Array.from({ length: lines }).map((_, i) => <Skeleton key={i} height={11} width={i % 4 === 3 ? '40%' : ['100%', '96%', '92%'][i % 3]} />)}
      </div>
    </div>
  )
}
