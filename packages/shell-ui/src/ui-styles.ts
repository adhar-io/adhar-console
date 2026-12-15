import { cn } from '@adhar/utils'

/**
 * The console's shared control looks, as class strings.
 *
 * `Tabs` (tabs.tsx) is the component to reach for. These exist for the places
 * that cannot use it — a tab row with its own keyboard handling, routing or
 * layout, and the per-module `Segmented` controls — so that they still LOOK
 * like it. Before this, ~35 files each spelled their own tab and segmented
 * styles and no two rows matched. Change the look here, once.
 *
 * Style only: nothing here adds roles, state or behaviour.
 */

/**
 * Kept for the rows that wrap their tab list in a strip. The strip used to
 * carry a rule under the tabs; tabs are borderless now, so it adds nothing.
 */
export const tabStripClass = ''

/** A tab row that is ONE element. */
export const tabRowClass = 'flex w-full min-w-0 items-center gap-1 rounded-lg bg-surface-hover/60 p-1 dark:bg-surface-sunken'

/** The flex row holding tabs (scrolls sideways, scrollbar hidden). */
export const tabListClass = 'flex w-full min-w-0 items-center gap-1 overflow-x-auto rounded-lg bg-surface-hover/60 p-1 [scrollbar-width:none] dark:bg-surface-sunken [&::-webkit-scrollbar]:hidden'

/**
 * One tab, matching `Tabs`: the active one is a white, slightly raised pill on
 * the row's grey track. No rule, no coloured underline. Every tab is the same weight so the row does
 * not shift when the active one changes.
 */
export function tabClass(active: boolean, opts: { tone?: 'brand' | 'danger'; className?: string } = {}): string {
  const danger = opts.tone === 'danger'
  return cn(
    'relative inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-3.5 text-sm font-medium pointer-coarse:h-9',
    'transition-colors duration-150 ease-smooth',
    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-500/40',
    'disabled:cursor-not-allowed disabled:opacity-50',
    active
      ? danger
        ? 'bg-surface-raised text-rose-700 shadow-sm dark:bg-surface-hover dark:text-rose-300'
        : 'bg-surface-raised text-content shadow-sm dark:bg-surface-hover'
      : danger
        ? 'text-rose-700/80 hover:bg-surface-raised/60 hover:text-rose-700 dark:text-rose-300/80 dark:hover:bg-surface-hover/50'
        : 'text-content-muted hover:bg-surface-raised/60 hover:text-content dark:hover:bg-surface-hover/50',
    opts.className,
  )
}

/** The sunken track of a segmented control (a compact either/or switch, or second-level tabs). */
export const segmentedTrackClass = 'inline-flex max-w-full items-center gap-0.5 rounded-lg bg-surface-hover/60 p-0.5 dark:bg-surface-sunken'

const SEGMENT_SIZE = {
  xs: 'h-6 px-2 text-[11px] pointer-coarse:h-9',
  sm: 'h-7 px-2.5 text-[12px] pointer-coarse:h-9',
  md: 'h-8 px-3 text-[13px] pointer-coarse:h-9',
} as const

/** One segment: the active one is the raised surface. No ring, no border. */
export function segmentClass(active: boolean, opts: { size?: keyof typeof SEGMENT_SIZE; className?: string } = {}): string {
  return cn(
    'inline-flex shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-md font-medium transition-colors duration-150 ease-smooth',
    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-500/40',
    'disabled:cursor-not-allowed disabled:opacity-50',
    SEGMENT_SIZE[opts.size ?? 'sm'],
    active ? 'bg-surface-raised text-content shadow-sm dark:bg-surface-hover' : 'text-content-muted hover:bg-surface-raised/60 hover:text-content dark:hover:bg-surface-hover/50',
    opts.className,
  )
}

/**
 * Hover for a clickable card or tile: the surface answers — nothing lifts, no
 * shadow grows and the border does not change colour.
 */
export const interactiveCardClass = 'transition-colors duration-150 ease-smooth hover:bg-surface-hover/50'
