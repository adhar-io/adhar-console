import { useCallback, useEffect, useState } from 'react'
import { cn } from '@adhar/utils'

/**
 * Fullscreen toggle for the top bar.
 *
 * Puts the whole console (the document element, so menus, drawers and dialogs
 * come along) into the browser's fullscreen mode and back. State is read from
 * the document, never kept on the side: Esc, the browser's own exit gesture or
 * another control changing fullscreen all fire `fullscreenchange`, and the
 * button follows. Safari before 16.4 only has the `webkit`-prefixed API, so
 * both are tried. Where fullscreen is unavailable (an iPhone, an iframe
 * without the `fullscreen` permission) the button is not rendered at all.
 */

type FsDocument = Document & {
  webkitFullscreenElement?: Element | null
  webkitFullscreenEnabled?: boolean
  webkitExitFullscreen?: () => Promise<void> | void
}
type FsElement = HTMLElement & { webkitRequestFullscreen?: () => Promise<void> | void }

export function fullscreenSupported(doc: FsDocument | undefined = globalThis.document): boolean {
  if (!doc) return false
  return Boolean(doc.fullscreenEnabled ?? doc.webkitFullscreenEnabled)
}

export function isFullscreen(doc: FsDocument | undefined = globalThis.document): boolean {
  if (!doc) return false
  return Boolean(doc.fullscreenElement ?? doc.webkitFullscreenElement)
}

/** Enter or leave fullscreen. Resolves to the state the document ends up in. */
export async function toggleFullscreen(doc: FsDocument = globalThis.document): Promise<boolean> {
  try {
    if (isFullscreen(doc)) {
      if (doc.exitFullscreen) await doc.exitFullscreen()
      else await doc.webkitExitFullscreen?.()
    } else {
      const el = doc.documentElement as FsElement
      if (el.requestFullscreen) await el.requestFullscreen({ navigationUI: 'hide' })
      else await el.webkitRequestFullscreen?.()
    }
  } catch {
    // Refused (no user gesture, permission policy): the state below is still
    // the truth, and the button simply stays as it was.
  }
  return isFullscreen(doc)
}

export function useFullscreen(): { supported: boolean; active: boolean; toggle(): void } {
  // Both start false so the server render and the first client render agree.
  const [supported, setSupported] = useState(false)
  const [active, setActive] = useState(false)
  useEffect(() => {
    setSupported(fullscreenSupported())
    const sync = () => setActive(isFullscreen())
    sync()
    document.addEventListener('fullscreenchange', sync)
    document.addEventListener('webkitfullscreenchange', sync)
    return () => {
      document.removeEventListener('fullscreenchange', sync)
      document.removeEventListener('webkitfullscreenchange', sync)
    }
  }, [])
  const toggle = useCallback(() => {
    void toggleFullscreen().then(setActive)
  }, [])
  return { supported, active, toggle }
}

export function FullscreenButton({ className }: { className?: string }) {
  const { supported, active, toggle } = useFullscreen()
  if (!supported) return null
  const label = active ? 'Exit full screen' : 'Full screen'
  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={label}
      aria-pressed={active}
      title={active ? 'Exit full screen (Esc)' : 'Full screen'}
      className={cn(
        'relative flex h-9 w-9 items-center justify-center rounded-lg transition-colors duration-150',
        active
          ? 'bg-brand-500/10 text-brand-700 dark:bg-brand-500/10 dark:text-brand-300'
          : 'text-content-muted hover:bg-surface-sunken hover:text-content',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40',
        className,
      )}
    >
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.97" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        {active ? (
          <>
            <path d="M8 3v3a2 2 0 0 1-2 2H3" />
            <path d="M21 8h-3a2 2 0 0 1-2-2V3" />
            <path d="M3 16h3a2 2 0 0 1 2 2v3" />
            <path d="M16 21v-3a2 2 0 0 1 2-2h3" />
          </>
        ) : (
          <>
            <path d="M8 3H5a2 2 0 0 0-2 2v3" />
            <path d="M21 8V5a2 2 0 0 0-2-2h-3" />
            <path d="M3 16v3a2 2 0 0 0 2 2h3" />
            <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
          </>
        )}
      </svg>
    </button>
  )
}
