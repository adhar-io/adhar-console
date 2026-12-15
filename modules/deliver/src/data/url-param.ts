import { useEffect, useState } from 'react'
import { decodeParam, encodeParam } from './flow-nav.ts'

/**
 * One deep-link param next to the host's `?section=`, for views whose link is
 * a single value: `/deliver?section=apps&app=<name>`,
 * `/deliver?section=stages&project=<kargo project>`.
 *
 * Same contract as flow-nav.ts / security-nav.ts: read from the URL, written
 * with the History API and announced with `popstate`, values encoded the way
 * TanStack Router writes them. Deliver does not import the router, so it also
 * listens for `adhar:locationchange`, which the host shell fires after every
 * router navigation (a sidebar row, a notification link).
 */
export function readUrlParam(key: string): string | undefined {
  if (typeof location === 'undefined') return undefined
  const raw = new URLSearchParams(location.search).get(key)
  return raw ? decodeParam(raw) : undefined
}

/** The param's value on the current URL (re-renders on navigation). */
export function useUrlParam(key: string): string | undefined {
  const [value, setValue] = useState<string | undefined>(() => readUrlParam(key))
  useEffect(() => {
    const sync = () => setValue(readUrlParam(key))
    sync()
    globalThis.addEventListener('popstate', sync); globalThis.addEventListener('adhar:locationchange', sync)
    return () => (globalThis.removeEventListener('popstate', sync), globalThis.removeEventListener('adhar:locationchange', sync))
  }, [key])
  return value
}

/** Set or clear the param in place (no history entry), keeping every other param. */
export function writeUrlParam(key: string, value: string | undefined): void {
  if (typeof location === 'undefined' || typeof history === 'undefined') return
  const q = new URLSearchParams(location.search)
  if (value) q.set(key, encodeParam(value))
  else q.delete(key)
  const qs = q.toString()
  const url = `${location.pathname}${qs ? `?${qs}` : ''}${location.hash}`
  if (url === `${location.pathname}${location.search}${location.hash}`) return
  history.replaceState(history.state, '', url)
  globalThis.dispatchEvent(new PopStateEvent('popstate', { state: history.state }))
}
