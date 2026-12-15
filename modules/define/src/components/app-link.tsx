import type { AnchorHTMLAttributes } from 'react'
import { isPlainLeftClick, navigateTo } from '../data/work-nav.ts'

/**
 * A link to another console page: a real `<a href>` (copy link, middle-click
 * and open-in-new-tab work) that routes in-app on a plain left click instead
 * of reloading the whole console.
 */
export function AppLink({ href, onClick, ...rest }: Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & { href: string }) {
  return (
    <a
      {...rest}
      href={href}
      onClick={(e) => {
        onClick?.(e)
        if (!isPlainLeftClick(e)) return
        e.preventDefault()
        navigateTo(href)
      }}
    />
  )
}
