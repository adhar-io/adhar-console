import { Skeleton } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'

const WIDTHS = ['w-11/12', 'w-4/5', 'w-full', 'w-3/4', 'w-5/6', 'w-2/3']

/**
 * Placeholder rows for a list, table body or panel that is still loading.
 * Announces itself as busy; the bars themselves are hidden from readers.
 */
export function LoadingRows({ label, rows = 4, rowClassName = 'h-8', className }: {
  /** What is loading, for screen readers — e.g. "Loading pods". */
  label: string
  rows?: number
  /** Height (and any width override) of each bar. */
  rowClassName?: string
  className?: string
}) {
  return (
    <div role="status" aria-busy="true" aria-label={label} className={cn('space-y-2', className)}>
      {Array.from({ length: rows }, (_, i) => <Skeleton key={i} className={cn('w-full', rowClassName)} />)}
    </div>
  )
}

/** Placeholder for a detail pane: a title, then label/value lines in two blocks. */
export function LoadingDetail({ label, className }: { label: string; className?: string }) {
  return (
    <div role="status" aria-busy="true" aria-label={label} className={cn('space-y-6', className)}>
      {[0, 1].map((block) => (
        <div key={block} className="space-y-2.5">
          <Skeleton className="h-4 w-32" />
          {WIDTHS.slice(block * 2, block * 2 + 4).map((w, i) => (
            <div key={i} className="flex items-center gap-4">
              <Skeleton className="h-3.5 w-24 shrink-0" />
              <Skeleton className={cn('h-3.5', w)} />
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}
