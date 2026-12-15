import type { ReactNode } from 'react'
import { cn } from '@adhar/utils'
import { useInAppClick } from '../data/nav.ts'

/** Small presentational pieces shared by the Functions drawer's tabs. */

export function Section({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className='space-y-2'>
      <div className='flex items-center justify-between gap-2'>
        <h3 className='text-[11px] font-semibold uppercase tracking-wider text-content-subtle'>{title}</h3>
        {actions}
      </div>
      {children}
    </section>
  )
}

/** A definition list; rows whose value is empty are left out rather than shown as blanks. */
export function Facts({ rows }: { rows: Array<[string, ReactNode]> }) {
  const shown = rows.filter(([, v]) => v !== undefined && v !== null && v !== '')
  return (
    <dl className='grid grid-cols-1 gap-x-6 gap-y-2 rounded-xl border border-edge-default bg-surface-raised p-4 text-[13px] sm:grid-cols-[11rem_1fr]'>
      {shown.map(([k, v]) => (
        <div key={k} className='contents'>
          <dt className='text-content-subtle'>{k}</dt>
          <dd className='min-w-0 break-words text-content [overflow-wrap:anywhere]'>{v}</dd>
        </div>
      ))}
    </dl>
  )
}

export function Note({ tone = 'info', children }: { tone?: 'info' | 'warn' | 'zero'; children: ReactNode }) {
  return (
    <div
      className={cn(
        'rounded-lg border px-3 py-2 text-[12px] leading-relaxed',
        tone === 'warn'
          ? 'border-transparent bg-amber-50 text-amber-900 dark:bg-amber-500/10 dark:text-amber-200'
          : tone === 'zero'
          ? 'border-transparent bg-violet-50 text-violet-900 dark:bg-violet-500/10 dark:text-violet-200'
          : 'border-edge-default bg-surface-sunken text-content-muted',
      )}
    >
      {children}
    </div>
  )
}

/**
 * A link to a console page (`/catalog?section=create`): a real `<a href>` that
 * routes in-app on a plain click, with whatever classes the caller gives it.
 */
export function AppLink({ href, className, children }: { href: string; className?: string; children: ReactNode }) {
  const inApp = useInAppClick()
  return <a href={href} onClick={inApp} className={className}>{children}</a>
}

/**
 * A link; one that leaves the console opens in a new tab and says so, one to
 * a console page routes in-app (no full reload).
 */
export function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  const external = /^https?:/.test(href)
  const inApp = useInAppClick()
  return (
    <a
      href={href}
      {...(external ? { target: '_blank', rel: 'noreferrer' } : { onClick: inApp })}
      className='text-brand-700 hover:underline dark:text-brand-300'
    >
      {children}
      {external ? ' ↗' : ''}
    </a>
  )
}
