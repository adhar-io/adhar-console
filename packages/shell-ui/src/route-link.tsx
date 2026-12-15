import type { AnchorHTMLAttributes, MouseEvent, ReactNode } from 'react'
import { useRouter } from '@tanstack/react-router'
import { routeTarget } from './notification-route.ts'

/**
 * A link to a console page, given as the plain href a person would paste:
 * `/deliver?section=apps&app=shop`.
 *
 * Two ways of writing that link were broken. A TanStack `<Link to>` handed the
 * whole string treats it as a PATHNAME — `/deliver?section=apps` matches no
 * route cleanly, and the router either renders not-found or never commits the
 * navigation. A bare `<a href>` works, but reloads the whole console (every
 * remote, every query) to move one page. This splits the href into `to` +
 * `search` (routeTarget), renders a real `href` so middle-click, copy-link and
 * "open in new tab" behave, and takes a plain click through the router.
 *
 * Anything that is not a console page — another origin, `mailto:`, an in-page
 * `#anchor`, the BFF's `/api/…` downloads — renders as an ordinary anchor.
 */
export function RouteLink({
  href,
  onClick,
  children,
  ...rest
}: Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & { href: string; children?: ReactNode }) {
  // No router above (an error boundary's fallback, a test harness): a plain
  // anchor still gets the person there.
  const router = useRouter({ warn: false }) as ReturnType<typeof useRouter> | undefined
  const target = routeLinkTarget(href)
  if (!target || !router) {
    return <a {...rest} href={href} onClick={onClick}>{children}</a>
  }
  const nav = { to: target.to, search: target.search, hash: target.hash } as never
  return (
    <a
      {...rest}
      href={router.buildLocation(nav).href}
      onClick={(e: MouseEvent<HTMLAnchorElement>) => {
        onClick?.(e)
        if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
        if (rest.target && rest.target !== '_self') return
        e.preventDefault()
        void router.navigate(nav)
      }}
    >
      {children}
    </a>
  )
}

export interface RouteLinkTarget {
  to: string
  search: Record<string, string>
  hash?: string
}

/**
 * The router target of an in-console href, or null when the href is not a
 * console page (external, protocol-relative, an anchor, or a BFF endpoint).
 */
export function routeLinkTarget(href: string): RouteLinkTarget | null {
  if (!href.startsWith('/') || href.startsWith('//') || href.startsWith('/\\')) return null
  if (href === '/api' || href.startsWith('/api/')) return null
  const at = href.indexOf('#')
  const hash = at >= 0 ? href.slice(at + 1) : ''
  const target = routeTarget(at >= 0 ? href.slice(0, at) : href)
  if (!target) return null
  return hash ? { ...target, hash } : target
}
