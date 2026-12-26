import type { ReactNode } from 'react'
import { cn } from '@adhar/utils'

/**
 * Panel — the one card shape the Design dashboard and detail rails use, so a
 * section with data and a section without it sit on the same raised surface
 * (empty sections used to be transparent dashed boxes that melted into the
 * page background).
 *
 *   ┌ Title  3                                   Action ┐
 *   │ children — a list (`PanelList`), a chart, or an `EmptyNote` │
 *   └─────────────────────────────────────────────────────┘
 */
export function Panel({
  title,
  count,
  icon,
  action,
  children,
  className,
  bodyClassName,
}: {
  title: ReactNode
  count?: number
  icon?: ReactNode
  /** Right-aligned header control: a link-style button or a node. */
  action?: { label: string; onClick(): void } | ReactNode
  children: ReactNode
  className?: string
  /** Padding for the body; lists pass none and draw their own rows. */
  bodyClassName?: string
}) {
  return (
    <section className={cn('min-w-0 rounded-xl border border-edge-default bg-surface-raised shadow-xs', className)}>
      <header className="flex min-h-11 flex-wrap items-center gap-2 px-4 py-2.5">
        {icon ? <span className="text-content-subtle">{icon}</span> : null}
        <h2 className="text-[13px] font-semibold text-content">{title}</h2>
        {count !== undefined ? (
          <span className="rounded-full bg-surface-sunken px-1.5 py-px text-[10.5px] font-medium tabular-nums text-content-muted">{count}</span>
        ) : null}
        {isAction(action) ? (
          <button type="button" onClick={action.onClick} className="ml-auto text-xs font-medium text-brand-700 hover:underline dark:text-brand-300">
            {action.label}
          </button>
        ) : action ? <div className="ml-auto flex flex-wrap items-center gap-1">{action}</div> : null}
      </header>
      <div className={bodyClassName}>{children}</div>
    </section>
  )
}

function isAction(a: unknown): a is { label: string; onClick(): void } {
  return !!a && typeof a === 'object' && 'label' in a && 'onClick' in a
}

/** Rows inside a Panel: hairline-separated, flush with the card edges. */
export function PanelList({ children, className }: { children: ReactNode; className?: string }) {
  return <ul className={cn('divide-y divide-edge-subtle border-t border-edge-subtle', className)}>{children}</ul>
}

/**
 * What an empty Panel shows: a glyph, one line saying what will appear here,
 * and — when there is one — the next step. Same height and tone everywhere.
 */
export function EmptyNote({ icon, title, children, action }: { icon: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex items-start gap-3 border-t border-edge-subtle px-4 py-3.5">
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-surface-sunken text-content-subtle">{icon}</span>
      <div className="min-w-0 flex-1">
        <p className="text-[12.5px] font-medium text-content">{title}</p>
        {children ? <p className="mt-0.5 text-xs leading-relaxed text-content-muted">{children}</p> : null}
        {action ? <div className="mt-2 flex flex-wrap gap-2">{action}</div> : null}
      </div>
    </div>
  )
}
