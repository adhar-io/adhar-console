import type { StatusKind } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'

const TONE_TEXT: Record<string, string> = {
  healthy: 'text-emerald-600 dark:text-emerald-300',
  degraded: 'text-amber-600 dark:text-amber-300',
  failed: 'text-rose-600 dark:text-rose-300',
  progressing: 'text-indigo-600 dark:text-indigo-300',
}

/**
 * One number in a page's stats strip; with `onClick` it is also a filter.
 *
 * Every tile sits on the same raised surface. The pressed one is a brand tint
 * on that surface — it used to drop its border and go translucent, which on
 * the page background read as a tile that had failed to draw. Hover only
 * deepens the shadow (`card-hover`), never the fill.
 */
export function StatTile({
  label,
  value,
  hint,
  tone,
  active = false,
  onClick,
}: {
  label: string
  value: number | string
  hint?: string
  tone?: StatusKind
  active?: boolean
  onClick?(): void
}) {
  const body = (
    <>
      <span className={cn('max-w-full truncate text-[10px] font-semibold uppercase tracking-wider', active ? 'text-brand-700 dark:text-brand-300' : 'text-content-subtle')} title={label}>
        {label}
      </span>
      <span className={cn('mt-1 text-xl font-semibold leading-none tabular-nums tracking-tight', tone ? TONE_TEXT[tone] : 'text-content')}>{value}</span>
      {/* Always a line, so tiles with and without a hint are the same height. */}
      <span className="mt-1 block h-3.5 max-w-full truncate text-[10px] leading-3.5 text-content-subtle">{hint ?? ''}</span>
    </>
  )
  const frame = 'flex min-w-0 flex-col items-start rounded-xl border border-edge-default px-3.5 py-2.5 text-left'
  if (!onClick) return <div className={cn(frame, 'bg-surface-raised')}>{body}</div>
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        frame,
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40',
        active ? 'bg-brand-50 dark:bg-brand-500/15' : 'card-hover bg-surface-raised',
      )}
    >
      {body}
    </button>
  )
}
