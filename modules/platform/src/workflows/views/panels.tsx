import { type ReactNode, useEffect, useRef, useState } from 'react'
import { cn } from '@adhar/utils'
import { keySize, LIMITS, type Panel } from './panel-sizes.ts'

/**
 * The designer's layout pieces (design 0029 §9 #13): a splitter that resizes
 * a side panel by pointer or keyboard, a sheet that holds a panel on a narrow
 * screen, and the media query that chooses between them.
 */

/** Whether a media query matches, following it as the window changes. `initial` is the answer before there is a window (server render). */
export function useMediaQuery(query: string, initial = true): boolean {
  const read = () => {
    try {
      return globalThis.matchMedia ? globalThis.matchMedia(query).matches : initial
    } catch {
      return initial
    }
  }
  const [matches, setMatches] = useState(read)
  useEffect(() => {
    let mq: MediaQueryList | undefined
    try {
      mq = globalThis.matchMedia?.(query)
    } catch {
      return
    }
    if (!mq) return
    const on = () => setMatches(mq!.matches)
    on()
    mq.addEventListener('change', on)
    return () => mq!.removeEventListener('change', on)
  }, [query])
  return matches
}

/**
 * A vertical splitter: drag it, or focus it and use the arrows (⇧ for big
 * steps), Home and End; double-click puts the panel back to its default width.
 * An ARIA `separator` with its value, so a screen reader says how wide the
 * panel is.
 */
export function Splitter(
  { panel, size, grows, label, onSize }: {
    panel: Panel
    size: number
    grows: 'ArrowRight' | 'ArrowLeft'
    label: string
    onSize(px: number): void
  },
) {
  const drag = useRef<{ x: number; start: number } | null>(null)
  const { min, max, def } = LIMITS[panel]
  return (
    <div
      role='separator'
      aria-orientation='vertical'
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={size}
      aria-valuetext={`${size} pixels wide`}
      tabIndex={0}
      title={`${label} — drag, or use the arrow keys; double-click to reset`}
      className='group relative z-10 w-2 shrink-0 cursor-col-resize touch-none select-none rounded focus-visible:outline-none'
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = { x: e.clientX, start: size }
      }}
      onPointerMove={(e) => {
        const d = drag.current
        if (!d) return
        const dx = e.clientX - d.x
        onSize(d.start + (grows === 'ArrowRight' ? dx : -dx))
      }}
      onPointerUp={(e) => {
        drag.current = null
        e.currentTarget.releasePointerCapture(e.pointerId)
      }}
      onDoubleClick={() => onSize(def)}
      onKeyDown={(e) => {
        const next = keySize(panel, size, e.key, e.shiftKey, grows)
        if (next === null) return
        e.preventDefault()
        // The page's keys (arrows nudge steps) are not the splitter's.
        e.stopPropagation()
        onSize(next)
      }}
    >
      <span
        aria-hidden
        className='absolute inset-y-2 left-1/2 w-px -translate-x-1/2 bg-edge-subtle transition-colors group-hover:bg-brand-500 group-focus-visible:w-0.5 group-focus-visible:bg-brand-500 motion-reduce:transition-none'
      />
    </div>
  )
}

/**
 * A side sheet for a narrow screen: a modal panel from the left or right with
 * a backdrop. Esc or the backdrop closes it, focus moves into it when it opens
 * and back to what opened it when it closes.
 */
export function Sheet(
  { open, side, label, onClose, children }: {
    open: boolean
    side: 'left' | 'right'
    label: string
    onClose(): void
    children: ReactNode
  },
) {
  const panel = useRef<HTMLDivElement | null>(null)
  const opener = useRef<Element | null>(null)
  useEffect(() => {
    if (!open) return
    opener.current = document.activeElement
    panel.current?.querySelector<HTMLElement>(
      'input, button, select, textarea, [tabindex]:not([tabindex="-1"])',
    )?.focus()
    return () => (opener.current as HTMLElement | null)?.focus?.()
  }, [open])
  if (!open) return null
  return (
    <div className='fixed inset-0 z-50 flex' data-sheet={side}>
      <button
        type='button'
        aria-label={`Close ${label}`}
        className='absolute inset-0 bg-black/30'
        onClick={onClose}
      />
      <div
        ref={panel}
        role='dialog'
        aria-modal='true'
        aria-label={label}
        className={cn(
          'relative flex h-full w-[min(22rem,88vw)] flex-col gap-2 overflow-hidden bg-surface-raised p-3 shadow-xl',
          side === 'right' && 'ml-auto',
        )}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return
          e.stopPropagation()
          onClose()
        }}
      >
        <div className='flex items-center justify-between'>
          <span className='text-sm font-semibold text-content'>{label}</span>
          <button
            type='button'
            className='rounded-md px-2 py-0.5 text-xs text-content-muted hover:bg-surface-sunken'
            onClick={onClose}
          >
            Close
          </button>
        </div>
        <div className='min-h-0 flex-1 overflow-y-auto'>{children}</div>
      </div>
    </div>
  )
}
