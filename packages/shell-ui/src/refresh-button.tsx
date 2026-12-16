import type { ReactNode } from 'react'
import { Button, type ButtonProps } from './button.tsx'
import { Spinner } from './primitives.tsx'

/**
 * The page's Refresh action — one look everywhere: an icon and the word.
 *
 * Pages used to draw it five ways (icon only, text only, "↻ Refresh", a
 * spinner in place of the label…). While `busy` the icon becomes a spinner and
 * the label stays, so the button never changes width.
 *
 * It is `secondary` — except when it is the ONLY action in the page header,
 * where it is the page's primary action and is drawn as one. That switch is a
 * stylesheet rule keyed on `data-refresh` (apps/console/app/styles.css), not a
 * prop: whether another action sits beside it is decided by other components
 * (a view's own `PageActions`, a tab's actions), which this button cannot see.
 */
export function RefreshButton({
  onClick,
  busy = false,
  disabled,
  label = 'Refresh',
  title,
  size,
  className,
}: {
  onClick(): void
  /** A refresh is in flight. */
  busy?: boolean
  disabled?: boolean
  label?: ReactNode
  title?: string
  size?: ButtonProps['size']
  className?: string
}) {
  return (
    <Button
      data-refresh=""
      variant="secondary"
      size={size}
      onClick={onClick}
      disabled={disabled}
      aria-busy={busy || undefined}
      title={title}
      className={className}
      leading={busy ? <Spinner size={14} /> : <RefreshGlyph />}
    >
      {label}
    </Button>
  )
}

function RefreshGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M21 12a9 9 0 1 1-3-6.7L21 8" />
      <path d="M21 3v5h-5" />
    </svg>
  )
}
