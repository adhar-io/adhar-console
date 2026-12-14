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

/** The rule a row of underline tabs sits on. Put the tabs in a flex child with `-mb-px`. */
export const tabStripClass = 'border-b border-edge-default'

/**
 * A tab row that is ONE element (no separate strip to carry the border). The
 * rule is drawn as an inset shadow, inside the row's own box, so each tab's
 * indicator lands on it — with a real `border-b` the indicator sat a pixel
 * above the rule, and pushing it down would be clipped by a scrolling row.
 */
export const tabRowClass = 'flex min-w-0 gap-1 shadow-[inset_0_-1px_0_var(--color-edge-default)]'

/** The flex row holding underline tabs (scrolls sideways, scrollbar hidden). */
export const tabListClass = '-mb-px flex min-w-0 gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'

/**
 * One underline tab: a quiet rounded target, with a short brand bar that sits
 * on the strip's rule when active. Hover fills the target.
 */
export function tabClass(active: boolean, opts: { tone?: 'brand' | 'danger'; className?: string } = {}): string {
  const danger = opts.tone === 'danger'
  return cn(
    'relative mb-1.5 inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-3 py-1.5 text-sm transition-colors',
    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-500/40',
    'after:pointer-events-none after:absolute after:inset-x-3 after:-bottom-1.5 after:h-0.5 after:rounded-full after:transition-colors',
    'disabled:cursor-not-allowed disabled:opacity-50',
    active
      ? danger
        ? 'font-medium text-rose-700 after:bg-rose-600 dark:text-rose-300'
        : 'font-medium text-content after:bg-brand-600 dark:after:bg-brand-400'
      : danger
        ? 'text-rose-700/80 after:bg-transparent hover:bg-rose-50 hover:text-rose-700 dark:text-rose-300/80 dark:hover:bg-rose-500/10'
        : 'text-content-muted after:bg-transparent hover:bg-surface-sunken hover:text-content',
    opts.className,
  )
}

/** The sunken track of a segmented control (a compact either/or switch, or second-level tabs). */
export const segmentedTrackClass = 'inline-flex max-w-full items-center gap-0.5 rounded-lg bg-surface-sunken p-0.5'

const SEGMENT_SIZE = {
  xs: 'h-6 px-2 text-[11px] pointer-coarse:h-9',
  sm: 'h-7 px-2.5 text-[12px] pointer-coarse:h-9',
  md: 'h-8 px-3 text-[13px] pointer-coarse:h-9',
} as const

/** One segment: the active one is the raised surface with a hairline ring — no shadow. */
export function segmentClass(active: boolean, opts: { size?: keyof typeof SEGMENT_SIZE; className?: string } = {}): string {
  return cn(
    'inline-flex shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-md font-medium transition-colors',
    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-500/40',
    'disabled:cursor-not-allowed disabled:opacity-50',
    SEGMENT_SIZE[opts.size ?? 'sm'],
    active ? 'bg-surface-raised text-content ring-1 ring-edge-default' : 'text-content-muted hover:bg-surface-raised/60 hover:text-content',
    opts.className,
  )
}

/**
 * Hover for a clickable card or tile: the border answers, nothing lifts and no
 * shadow grows. Add to an element that already has `border border-edge-default`.
 */
export const interactiveCardClass = 'transition-[border-color,background-color] duration-150 ease-smooth hover:border-edge-strong'
