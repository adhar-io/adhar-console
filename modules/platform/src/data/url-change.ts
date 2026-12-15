import { useEffect, useRef } from 'react'
import { useRouter } from '@tanstack/react-router'

type RouterLike = { history?: { subscribe?: (fn: () => void) => () => void } } | undefined

/**
 * Run `onChange` whenever the page URL changes, however it changed.
 *
 * `popstate` alone covers back/forward and this module's own History API
 * writes (which announce themselves with a synthetic `popstate`). A navigation
 * the host router makes itself — a notification link, a toast action, another
 * module's deep link to the section already open — fires no `popstate`, so a
 * view listening only to it kept showing the item the previous URL named.
 *
 * TanStack Router notifies its history subscribers BEFORE it writes the URL
 * (`window.history` is updated in a microtask), so the callback is deferred a
 * microtask; reading `location` inside it then sees the new URL. Without a
 * router above (a standalone remote, a test) only `popstate` is followed.
 */
export function useUrlChange(onChange: () => void): void {
  const router = useRouter({ warn: false }) as unknown as RouterLike
  const cb = useRef(onChange)
  cb.current = onChange
  useEffect(() => {
    const run = () => cb.current()
    globalThis.addEventListener('popstate', run)
    const unsubscribe = router?.history?.subscribe?.(() => queueMicrotask(run))
    return () => {
      globalThis.removeEventListener('popstate', run)
      unsubscribe?.()
    }
  }, [router])
}
