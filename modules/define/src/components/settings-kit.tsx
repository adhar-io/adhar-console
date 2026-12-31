import { type InputHTMLAttributes, type ReactNode, useId } from 'react'
import { cn } from '@adhar/utils'

/**
 * The building blocks of the project's settings: a titled card, a row with
 * its control on the right, and an on/off switch. Every settings section is
 * drawn from these so the tabs read as one page.
 */

/** Where a section's values are kept. Said once, as a chip, instead of in every description. */
export type SettingsSource = 'plane' | 'console'

const SOURCE: Record<SettingsSource, { label: string; title: string }> = {
  plane: { label: 'Plane', title: 'Saved in Plane' },
  console: { label: 'Console', title: 'Saved in the console' },
}

export function SourceChip({ source }: { source: SettingsSource }) {
  const s = SOURCE[source]
  return (
    <span title={s.title} className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full bg-surface-sunken px-2.5 text-[11px] font-medium text-content-muted">
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <ellipse cx="12" cy="6" rx="8" ry="3" />
        <path d="M4 6v6c0 1.66 3.58 3 8 3s8-1.34 8-3V6M4 12v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6" />
      </svg>
      <span className="sr-only">Saved in </span>
      {s.label}
    </span>
  )
}

const TILE: Record<'neutral' | 'danger', string> = {
  neutral: 'bg-surface-sunken text-content-muted',
  danger: 'bg-rose-50 text-rose-600 dark:bg-rose-500/10 dark:text-rose-300',
}

export function SettingsCard({
  icon,
  title,
  description,
  source,
  actions,
  tone = 'neutral',
  flush,
  footer,
  className,
  children,
}: {
  icon?: ReactNode
  title: ReactNode
  description?: ReactNode
  source?: SettingsSource
  /** Buttons for the section, on the right of its title. */
  actions?: ReactNode
  tone?: 'neutral' | 'danger'
  /** The body runs edge to edge: for a list of rows. */
  flush?: boolean
  /** A strip under the body, for the form's Save. */
  footer?: ReactNode
  className?: string
  children?: ReactNode
}) {
  return (
    <section className={cn('overflow-hidden rounded-xl border border-edge-default bg-surface-raised', className)}>
      <header className="flex flex-wrap items-start gap-x-3 gap-y-2 px-4 pb-3 pt-4 sm:px-5">
        {icon ? <span aria-hidden className={cn('flex h-9 w-9 shrink-0 items-center justify-center rounded-lg', TILE[tone])}>{icon}</span> : null}
        <div className="min-w-0 flex-1 basis-56">
          <h3 className="text-[14px] font-semibold leading-5 text-content">{title}</h3>
          {description ? <p className="mt-0.5 max-w-prose text-[12.5px] leading-5 text-content-muted">{description}</p> : null}
        </div>
        {actions || source
          ? (
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {source ? <SourceChip source={source} /> : null}
              {actions}
            </div>
          )
          : null}
      </header>
      {children ? <div className={flush ? 'border-t border-edge-subtle' : 'px-4 pb-5 pt-1 sm:px-5'}>{children}</div> : null}
      {footer ? <div className="flex flex-wrap items-center justify-end gap-2 border-t border-edge-subtle px-4 py-3 sm:px-5">{footer}</div> : null}
    </section>
  )
}

/** A list of rows that fills a flush card. */
export function SettingRows({ children }: { children: ReactNode }) {
  return <ul className="divide-y divide-edge-subtle">{children}</ul>
}

/** One setting: what it is on the left, its control on the right. */
export function SettingRow({ title, description, control, htmlFor }: { title: ReactNode; description?: ReactNode; control: ReactNode; htmlFor?: string }) {
  const Label = htmlFor ? 'label' : 'div'
  return (
    <li className="flex items-center gap-4 px-4 py-3.5 sm:px-5">
      <Label {...(htmlFor ? { htmlFor } : {})} className={cn('min-w-0 flex-1', htmlFor && 'cursor-pointer')}>
        <div className="text-[13.5px] font-medium text-content">{title}</div>
        {description ? <div className="mt-0.5 text-[12.5px] leading-5 text-content-muted">{description}</div> : null}
      </Label>
      <div className="shrink-0">{control}</div>
    </li>
  )
}

/** A row whose control is an on/off switch; the whole label toggles it. */
export function SwitchRow({ title, description, ...rest }: { title: ReactNode; description?: ReactNode } & Omit<InputHTMLAttributes<HTMLInputElement>, 'title' | 'type'>) {
  const id = useId()
  return <SettingRow title={title} description={description} htmlFor={id} control={<Switch id={id} {...rest} />} />
}

/**
 * An on/off switch. It is a native checkbox underneath, so the keyboard,
 * forms and screen readers treat it as one.
 */
export function Switch({ className, ...rest }: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>) {
  return (
    <span className={cn('relative inline-flex h-6 w-10 shrink-0 items-center', className)}>
      <input type="checkbox" role="switch" className="peer absolute inset-0 z-10 m-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed" {...rest} />
      <span
        aria-hidden
        className={cn(
          'pointer-events-none h-6 w-10 rounded-full bg-edge-strong transition-colors duration-150',
          "after:absolute after:left-0.5 after:top-0.5 after:h-5 after:w-5 after:rounded-full after:bg-white after:shadow-sm after:transition-transform after:duration-150 after:content-['']",
          'peer-checked:bg-brand-600 peer-checked:after:translate-x-4 dark:peer-checked:bg-brand-500',
          'peer-focus-visible:ring-2 peer-focus-visible:ring-brand-500 peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-surface-raised',
          'peer-disabled:opacity-50',
        )}
      />
    </span>
  )
}

/* ─────────── icons ─────────── */

const I = ({ children, size = 16 }: { children: ReactNode; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{children}</svg>
)

export const SettingsIcon = {
  smile: () => <I><circle cx="12" cy="12" r="9" /><path d="M8.5 14.5a4.5 4.5 0 0 0 7 0M9 9.5h.01M15 9.5h.01" /></I>,
  details: () => <I><rect x="4" y="3" width="16" height="18" rx="2" /><path d="M8 8h8M8 12h8M8 16h5" /></I>,
  tree: () => <I><rect x="9" y="3" width="6" height="5" rx="1" /><rect x="3" y="16" width="6" height="5" rx="1" /><rect x="15" y="16" width="6" height="5" rx="1" /><path d="M12 8v4M6 16v-2a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v2" /></I>,
  image: () => <I><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="9" cy="10" r="1.75" /><path d="m21 16-5-5-9 9" /></I>,
  pulse: () => <I><path d="M3 12h4l3-8 4 16 3-8h4" /></I>,
  bell: () => <I><path d="M6 9a6 6 0 1 1 12 0c0 6 2.5 7 2.5 7h-17S6 15 6 9ZM10 20a2 2 0 0 0 4 0" /></I>,
  toggle: () => <I><rect x="2" y="7" width="20" height="10" rx="5" /><circle cx="16" cy="12" r="2.5" /></I>,
  template: () => <I><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M3 9h18M9 21V9" /></I>,
  broom: () => <I><path d="M19 4 11 12M8.5 11.5l4 4L9 21H4v-5l4.5-4.5ZM14 9l1 1" /></I>,
  archive: () => <I><rect x="3" y="4" width="18" height="5" rx="1" /><path d="M5 9v9a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9M10 13h4" /></I>,
  warning: () => <I><path d="M12 4 2.5 20h19L12 4ZM12 10v4M12 17h.01" /></I>,
  ruler: () => <I><path d="m3 16 13-13 5 5L8 21l-5-5ZM7 12l2 2M10 9l2 2M13 6l2 2" /></I>,
  calendar: () => <I><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M3 10h18M8 3v4M16 3v4" /></I>,
  megaphone: () => <I><path d="M4 10v4a1 1 0 0 0 1 1h2l8 4V5L7 9H5a1 1 0 0 0-1 1ZM18.5 9.5a4 4 0 0 1 0 5M8 15v3a1.5 1.5 0 0 0 3 0v-1.5" /></I>,
  check: ({ size = 14 }: { size?: number }) => <I size={size}><path d="m5 12.5 4.5 4.5L19 7.5" /></I>,
}
