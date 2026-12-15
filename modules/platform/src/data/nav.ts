/**
 * In-app links out of Platform views.
 *
 * The host route is `/<phase>?section=<id>`; a view's own deep-link params sit
 * beside `section`. A plain `<a href="/platform?section=…">` works but reloads
 * the whole console (every remote, every query), and a bare `?nodes` goes
 * nowhere at all — so links are built here and followed in place:
 *
 *   <a {...inAppLink(platformHref('nodes'))}>Nodes</a>
 *
 * The anchor keeps its real `href` (middle-click, ⌘-click, "open in new tab"
 * and copy-link all still work); only a plain left click is taken over. It is
 * followed the way the rest of the module moves between sections
 * (category-page.tsx, workflows/data/hooks.ts): the History API, announced
 * with `popstate`, which the host router listens to.
 */

type Params = Record<string, string | undefined>

function withParams(path: string, section: string, params: Params): string {
  const q = new URLSearchParams({ section })
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v)
  return `${path}?${q.toString()}`
}

/** `/platform?section=<id>[&k=v…]` */
export function platformHref(section: string, params: Params = {}): string {
  return withParams('/platform', section, params)
}

/** `/deliver?section=<id>[&k=v…]` */
export function deliverHref(section: string, params: Params = {}): string {
  return withParams('/deliver', section, params)
}

/**
 * Explore, opened on a kind — and on one object of it when `obj` is given.
 * `kind` is anything Explore's `resolveKind` accepts; the qualified resource
 * name (`gateways.gateway.networking.k8s.io`) is exact, a bare Kind
 * (`Deployment`) is resolved against discovery.
 */
export function exploreHref(kind?: string, obj?: { namespace?: string; name?: string }): string {
  const ref = obj?.name ? (obj.namespace ? `${obj.namespace}/${obj.name}` : obj.name) : undefined
  return platformHref('explore', { kind: kind || undefined, obj: kind ? ref : undefined })
}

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
