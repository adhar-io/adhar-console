import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useRouterState } from '@tanstack/react-router'
import { Sidebar } from './sidebar.tsx'
import { Topbar } from './topbar.tsx'
import { ErrorBoundary } from './error-boundary.tsx'
import { CommandPalette, type CommandItem } from './command-palette.tsx'
import { CLOSE_EVENT, OPEN_EVENT } from './ai-assistant.tsx'
import { cn } from '@adhar/utils'
import { useOverlayDismiss } from './overlay.ts'
import { tabSwitchedWithin } from './tabs.tsx'
import type { NavSection } from './nav-tree.tsx'
import type { AppLink } from './app-launcher.tsx'
import type { Tenant } from '@adhar/tenancy'
import type { User } from '@adhar/auth'

/** @deprecated breadcrumbs were removed; the prop is accepted but ignored. */
type LegacyCrumb = { label: string; to?: string }

interface Props {
  children: ReactNode
  user: User
  tenants: Tenant[]
  activeTenantId: string
  onTenantChange(id: string): void
  /** @deprecated ignored — breadcrumbs are no longer rendered. */
  crumbs?: LegacyCrumb[]
  onSignOut?(): void
  /** Override the default app-launcher entries (usually supplied by the BFF). */
  apps?: AppLink[]
  /** Override the default nav tree. Forwarded to <Sidebar /> + <CommandPalette />. */
  sections?: NavSection[]
  /** Extra command-palette items — merged with items derived from `sections`. */
  commandItems?: CommandItem[]
  /** Enable the ⌘K command palette. Defaults to true. */
  commandPaletteEnabled?: boolean
  /** Optional controls rendered into the top bar's left cluster — e.g. the
   *  platform Cluster + Namespace pickers, mounted here by the host so both the
   *  shell and the platform remote share one selection. */
  headerControls?: ReactNode
  /**
   * Content width:
   *   • `standard` (default) — `max-w-7xl`, the right size for forms + tables.
   *   • `wide` — `max-w-screen-2xl`, for dense dashboards (Decide / Platform).
   *   • `full` — `max-w-none`, for full-bleed boards (Define Kanban, Discover).
   */
  contentWidth?: 'standard' | 'wide' | 'full' | 'bleed'
}

const SIDEBAR_KEY = 'adhar.shell.sidebar-collapsed.v1'

/** Fired on `window` after every host-router navigation (see AppShell). */
export const LOCATION_CHANGE_EVENT = 'adhar:locationchange'

const CONTENT_WIDTH_CLASS = {
  standard: 'max-w-7xl',
  wide: 'max-w-screen-2xl',
  full: 'max-w-none',
  /** No padding, no max width: the page fills the frame and scrolls its own panes (Adhar AI). */
  bleed: '',
} as const

export function AppShell({
  children,
  user,
  tenants,
  activeTenantId,
  onTenantChange,
  onSignOut,
  apps,
  sections,
  commandItems,
  commandPaletteEnabled = true,
  contentWidth = 'standard',
  headerControls,
}: Props) {
  // Remembered across reloads. Collapsing the sidebar is a layout preference,
  // and a preference that resets on every navigation to a fresh document is
  // one the operator has to keep re-making — which is how it reads as broken.
  const [sidebarCollapsed, setSidebarCollapsedState] = useState<boolean>(() => {
    try {
      return globalThis.localStorage?.getItem(SIDEBAR_KEY) === '1'
    } catch {
      return false
    }
  })
  const setSidebarCollapsed = (next: boolean) => {
    setSidebarCollapsedState(next)
    try {
      globalThis.localStorage?.setItem(SIDEBAR_KEY, next ? '1' : '0')
    } catch {
      // private mode / quota — the choice just does not persist
    }
  }
  const [mobileOpen, setMobileOpen] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const openPalette = commandPaletteEnabled ? () => setPaletteOpen(true) : undefined

  // Adhar AI is the ⌘K overlay — any remote can open it via the
  // `adhar:ai:open` event (the floating launcher, `useAi().ask()`, AiButton).
  useEffect(() => {
    if (!commandPaletteEnabled || typeof document === 'undefined') return
    const onOpen = () => setPaletteOpen(true)
    const onClose = () => setPaletteOpen(false)
    // ⌘K / Ctrl+K toggles the overlay from anywhere.
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPaletteOpen((o) => !o)
      }
    }
    globalThis.addEventListener(OPEN_EVENT, onOpen)
    globalThis.addEventListener(CLOSE_EVENT, onClose)
    globalThis.addEventListener('keydown', onKey)
    return () => {
      globalThis.removeEventListener(OPEN_EVENT, onOpen)
      globalThis.removeEventListener(CLOSE_EVENT, onClose)
      globalThis.removeEventListener('keydown', onKey)
    }
  }, [commandPaletteEnabled])

  // Close the mobile drawer if the viewport grows past lg — the sidebar
  // becomes permanent and the overlay would otherwise trap clicks.
  useEffect(() => {
    if (typeof document === 'undefined') return
    const mq = globalThis.matchMedia('(min-width: 1024px)')
    const onChange = () => {
      if (mq.matches) setMobileOpen(false)
    }
    mq.addEventListener?.('change', onChange)
    return () => mq.removeEventListener?.('change', onChange)
  }, [])

  // The mobile sheet is a modal overlay like any other: ESC closes it (only
  // when nothing above it — a tenant menu inside it — is open), page scroll is
  // locked, Tab stays inside, and focus returns to the hamburger on close.
  const sheetRef = useRef<HTMLDivElement>(null)
  useOverlayDismiss(mobileOpen, () => setMobileOpen(false), { focusRef: sheetRef })

  // A page that crashed must not keep showing its error card once the user
  // navigates elsewhere under the same shell.
  const routeKey = useRouterState({ select: (s) => s.location.pathname })

  /*
   * Page transition: the content eases in (a short fade and 6px rise) whenever
   * the page changes — a new path, or a new `section` under the same phase.
   * Web Animations on the element that is already there: the page is not
   * re-keyed or remounted, and nothing (no transform, no opacity) is left on
   * it afterwards, so `position: fixed` children and stacking are untouched.
   * Skipped when a tab made the change (its panel eases in by itself) and
   * under reduced motion.
   */
  const pageKey = useRouterState({
    select: (s) => `${s.location.pathname}?${String((s.location.search as Record<string, unknown>).section ?? '')}`,
  })
  /*
   * Tell the modules the URL changed. A remote that does not carry the router
   * (Deliver, Discover) follows the URL by listening for `popstate`, which a
   * router navigation — a sidebar row, a notification, any RouteLink — never
   * fires, so an open drawer or a filter could outlive the URL that named it.
   * The shell has the router: it announces every location change as a plain
   * window event those hooks also listen for. Deferred a tick, because the
   * router notifies before it writes the URL.
   */
  const href = useRouterState({ select: (s) => s.location.href })
  useEffect(() => {
    const id = setTimeout(() => globalThis.dispatchEvent(new Event(LOCATION_CHANGE_EVENT)), 0)
    return () => clearTimeout(id)
  }, [href])
  const pageRef = useRef<HTMLElement | null>(null)
  const shownPage = useRef(pageKey)
  useEffect(() => {
    if (shownPage.current === pageKey) return
    shownPage.current = pageKey
    const el = pageRef.current
    if (!el || typeof el.animate !== 'function' || tabSwitchedWithin(600)) return
    if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
    el.animate(
      [
        { opacity: 0, transform: 'translateY(6px)' },
        { opacity: 1, transform: 'none' },
      ],
      { duration: 240, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' },
    )
  }, [pageKey])

  return (
    // `h-dvh`, not `h-screen`: 100vh on a phone includes the strip behind the
    // browser's address/tool bars, so a full-height page (Adhar AI) put its
    // input box below the visible area. The dynamic viewport is what is shown.
    <div className="flex h-dvh bg-surface-app text-content">
      {/* Permanent sidebar — shown at lg and above. Its collapse/expand
          control lives in the top bar, before the search box (Topbar's
          `onToggleSidebar`), so it never moves between the two states. The
          wrapper's stacking context (`relative z-30`) keeps the rail's
          sideways shadow above the content column, which is `isolate`d
          further down so the topbar's sticky z-40 stays scoped there. */}
      <div id="adhar-primary-sidebar" className="relative z-30 hidden lg:flex">
        <Sidebar
          tenants={tenants}
          activeTenantId={activeTenantId}
          onTenantChange={onTenantChange}
          sections={sections}
          collapsed={sidebarCollapsed}
          onCollapseChange={setSidebarCollapsed}
          user={user}
          onSignOut={onSignOut}
          onOpenCommandPalette={openPalette}
        />
      </div>

      {/* Mobile slide-over — always rendered so transitions can animate. */}
      <div
        className={cn(
          'fixed inset-0 z-50 flex lg:hidden',
          mobileOpen ? 'pointer-events-auto' : 'pointer-events-none',
        )}
        role="dialog"
        aria-modal={mobileOpen}
        aria-label="Primary navigation"
        aria-hidden={!mobileOpen}
        // Closed, the sheet is only translated off-screen: without `inert` its
        // links stayed in the tab order and in the accessibility tree.
        inert={!mobileOpen}
      >
        <button
          type="button"
          aria-label="Close navigation"
          onClick={() => setMobileOpen(false)}
          className={cn(
            'absolute inset-0 bg-scrim/40 backdrop-blur-[2px] transition-opacity duration-200 ease-smooth',
            mobileOpen ? 'opacity-100' : 'opacity-0',
          )}
        />
        <div
          ref={sheetRef}
          tabIndex={-1}
          // Picking a destination closes the sheet. Between two pages of the
          // same route (`/settings?section=…`, one lifecycle phase to another)
          // the shell does not remount, so the sheet stayed open over the page
          // just navigated to. A parent row is excluded — its link carries
          // `aria-expanded` and the tap is there to open its submenu.
          onClickCapture={(e) => {
            const link = (e.target as Element | null)?.closest?.('a[href]')
            if (link && !link.hasAttribute('aria-expanded')) setMobileOpen(false)
          }}
          className={cn(
            'relative flex w-70 max-w-[calc(100vw-3.5rem)] shrink-0 transform-gpu outline-none transition-transform duration-250 ease-smooth',
            mobileOpen ? 'translate-x-0 shadow-xl' : '-translate-x-full',
          )}
        >
          <Sidebar
            tenants={tenants}
            activeTenantId={activeTenantId}
            onTenantChange={(id) => {
              onTenantChange(id)
              setMobileOpen(false)
            }}
            sections={sections}
            collapsed={false}
            sheet
            // The header's collapse control closes the sheet here — it used to
            // be wired to a no-op, a button on the phone that did nothing.
            onCollapseChange={(next) => {
              if (next) setMobileOpen(false)
            }}
            user={user}
            onSignOut={onSignOut}
            onOpenCommandPalette={openPalette}
          />
        </div>
      </div>

      {/* The column wears the chrome's colour so the content area's rounded
          top-left corner (where the header meets the sidebar) shows the chrome
          behind it, as one continuous L-shaped frame. */}
      <div className="isolate flex min-w-0 flex-1 flex-col bg-surface-sidebar">
        <Topbar
          user={user}
          apps={apps}
          onSignOut={onSignOut}
          onOpenCommandPalette={openPalette}
          onOpenSidebar={() => setMobileOpen(true)}
          sidebarCollapsed={sidebarCollapsed}
          onToggleSidebar={() => setSidebarCollapsed(!sidebarCollapsed)}
          headerControls={headerControls}
          contentClassName={contentWidth === 'bleed' ? undefined : cn('mx-auto', CONTENT_WIDTH_CLASS[contentWidth])}
        />
        {/* The chrome's shadow. The header and sidebar are one white L-shaped
            frame; this layer lies over the content area and draws the frame's
            shadow along its top and left edges, following the rounded corner.
            A layer rather than an inset shadow on <main>: that one is painted
            under the page, so scrolled content would cover it. */}
        <div className="relative flex min-h-0 flex-1 flex-col">
        {/* `relative`: an absolutely positioned descendant with no positioned
            ancestor (an `sr-only` live region, a ghost layer) otherwise anchors
            to the viewport, stretches the document past the window and adds a
            second scrollbar with blank space under the app. */}
        {contentWidth === 'bleed' ? (
          // A bleed page pads itself; the crash card that replaces it has to
          // be inset here or it sits flush against the top bar and sidebar.
          <main ref={pageRef} className="relative isolate flex min-h-0 flex-1 flex-col overflow-hidden bg-surface-canvas lg:rounded-tl-2xl [&>[data-error-fallback]]:my-10 [&>[data-error-fallback]]:px-4">
            <ErrorBoundary resetKey={routeKey}>{children}</ErrorBoundary>
          </main>
        ) : (
          <main className="relative isolate flex-1 overflow-y-auto bg-surface-canvas lg:rounded-tl-2xl">
            {/* The boundary sits INSIDE the padded column: outside it, the
                fallback card rendered with none of the page's gutters. */}
            <div
              ref={pageRef as RefObject<HTMLDivElement | null>}
              className={cn(
                'mx-auto px-4 py-6 sm:px-6 sm:py-8 lg:px-8',
                CONTENT_WIDTH_CLASS[contentWidth],
              )}
            >
              <ErrorBoundary resetKey={routeKey}>{children}</ErrorBoundary>
            </div>
          </main>
        )}
          <div aria-hidden className="pointer-events-none absolute inset-0 shadow-(--shadow-frame) lg:rounded-tl-2xl" />
        </div>
      </div>

      {commandPaletteEnabled ? (
        <CommandPalette
          open={paletteOpen}
          onClose={() => setPaletteOpen(false)}
          sections={sections}
          items={commandItems}
        />
      ) : null}
    </div>
  )
}
