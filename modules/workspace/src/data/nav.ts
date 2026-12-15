/**
 * In-app links out of the settings pages (Compliance → Deliver → Policy).
 *
 * A plain `<a href="/deliver?section=…">` reloads the whole console; these are
 * followed in place — the History API, announced with `popstate`, which the
 * host router listens to (the same fallback home.tsx uses for its own tabs).
 * The anchor keeps its real `href`, so middle-click, ⌘-click and "open in new
 * tab" still work; only a plain left click is taken over.
 */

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
