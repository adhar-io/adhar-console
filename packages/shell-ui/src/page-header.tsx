import { useLayoutEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { cn } from '@adhar/utils'

/**
 * A page's title row.
 *
 * No description. Every page carried a sentence under its heading explaining
 * what the page was — "Every service, API, resource and team the organisation
 * depends on…" above a screen already full of services, APIs and resources.
 * It restated the title at length, pushed the content down by a paragraph on
 * every route, and was read once and never again. The title says what the page
 * is; the page says the rest.
 */
interface Props {
  title: ReactNode
  /** Optional pill rendered inline next to the title. */
  badge?: ReactNode
  actions?: ReactNode
  /** Tight bottom margin. Useful inside tabs/sub-headers. */
  compact?: boolean
  className?: string
}

export function PageHeader({
  title,
  badge,
  actions,
  compact = false,
  className,
}: Props) {
  return (
    <header
      className={cn(
        // Centred on the cross axis from sm up: a one-line title (34px line)
        // beside 36px buttons sat 2px high with `items-start`.
        'flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-6',
        compact ? 'mb-4' : 'mb-6',
        className,
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-[26px] font-semibold leading-tight tracking-tight text-content sm:text-[28px]">
            {title}
          </h1>
          {badge}
        </div>
      </div>
      {/* Wraps rather than overflowing on a phone, where three actions are
          wider than the screen. */}
      {/* Always present: the page under this header sends its own actions
          here with `PageActions`. Collapses while it has nothing in it. A long
          set of actions wraps onto a second line, right-aligned, rather than
          squeezing the title. */}
      <div data-page-action-bar="" className="flex max-w-full flex-wrap items-center gap-2 sm:max-w-[75%] sm:shrink-0 sm:justify-end has-[>[data-slot=page-actions]:only-child:empty]:hidden">
        <div data-slot="page-actions" className="contents" />
        {actions}
      </div>
    </header>
  )
}

/**
 * Puts a page's action buttons in the top-right corner of its `PageHeader`.
 *
 * A module draws one header for all of its sections and each section is its
 * own view, so the view cannot pass `actions` to the header. It renders
 * `<PageActions>` instead, anywhere in its tree, and the buttons appear in the
 * header's action area. House rule: a page's actions live top right, the main
 * one as the primary button.
 *
 * Renders nothing when no header is on screen (a view shown on its own).
 */
export function PageActions({ children }: { children?: ReactNode }) {
  const [slot, setSlot] = useState<Element | null>(null)
  // No dependency list on purpose: the header can be replaced while this view
  // stays mounted, so the target is re-checked after every render (cheap —
  // the state only changes when the element does).
  useLayoutEffect(() => {
    if (typeof document === 'undefined') return
    if (slot?.isConnected) return
    const all = document.querySelectorAll('[data-slot="page-actions"]')
    const next = all.length ? all[all.length - 1] : null
    if (next !== slot) setSlot(next)
  })
  return slot ? createPortal(children, slot) : null
}
