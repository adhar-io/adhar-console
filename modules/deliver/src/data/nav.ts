/**
 * In-app links out of Deliver views.
 *
 * The host route is `/<phase>?section=<id>`; a view's own deep-link params sit
 * beside `section`. A plain `<a href="/deliver?section=…">` works but reloads
 * the whole console (every remote, every query), so in-app links are followed
 * in place:
 *
 *   <a {...inAppLink('/deliver?section=stages')}>Kargo stages</a>
 *
 * The anchor keeps its real `href` (middle-click, ⌘-click, "open in new tab"
 * and copy-link all still work); only a plain left click is taken over. It is
 * followed the way this module already writes its params (security-nav.ts,
 * flow-nav.ts, chaos-link.ts): Deliver does not share the host router, so the
 * History API, announced with `popstate`, which the host router listens to.
 */

/** A same-origin console page (not an API download, not another site). */
export function isInAppHref(href: string): boolean {
  return (href.startsWith('/') && !href.startsWith('//') && !href.startsWith('/api/')) || href.startsWith('?')
}

/** Go to an in-app URL without reloading: a history entry the host router hears. */
export function openInApp(href: string): void {
  if (typeof history === 'undefined' || typeof location === 'undefined') return
  const url = new URL(href, location.href)
  const next = `${url.pathname}${url.search}${url.hash}`
  if (next !== `${location.pathname}${location.search}${location.hash}`) history.pushState(history.state, '', next)
  globalThis.dispatchEvent(new PopStateEvent('popstate', { state: history.state }))
}

interface ClickLike {
  button?: number
  metaKey?: boolean
  ctrlKey?: boolean
  shiftKey?: boolean
  altKey?: boolean
  defaultPrevented?: boolean
  preventDefault(): void
}

/** Whether a click is the plain left click an in-app link takes over. */
export function isPlainLeftClick(e: ClickLike): boolean {
  return !e.defaultPrevented && (e.button ?? 0) === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey
}

/** Props for an `<a>` to an in-app page: the real href, followed in place on a plain click. */
export function inAppLink(href: string): { href: string; onClick(e: ClickLike): void } {
  return {
    href,
    onClick(e) {
      if (!isPlainLeftClick(e)) return
      e.preventDefault()
      openInApp(href)
    },
  }
}

/**
 * Props for an anchor whose href may be in-app or external (a value-stream
 * fact, a stage link): in-app ones are followed in place, others untouched.
 */
export function linkProps(href: string): { href: string; onClick?(e: ClickLike): void } {
  return isInAppHref(href) ? inAppLink(href) : { href }
}
