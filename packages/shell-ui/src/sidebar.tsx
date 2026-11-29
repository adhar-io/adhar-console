import { useEffect, useMemo, useRef, useState } from 'react'
import { useRouterState } from '@tanstack/react-router'
import { cn } from '@adhar/utils'
import { NavShuttle } from './nav-shuttle.tsx'
import type { Tenant } from '@adhar/tenancy'
import type { User } from '@adhar/auth'
import { TenantSwitcher } from './tenant-switcher.tsx'
import { hasActiveDescendant, isItemActive, NavItem, NavLink } from './nav-item.tsx'
import { DEFAULT_NAV, type NavSection } from './nav-tree.tsx'
import { AdharSymbol, AdharWordmarkStack } from './brand.tsx'
import { useNavByAccess } from './can.tsx'

interface Props {
  tenants: Tenant[]
  activeTenantId: string
  onTenantChange(id: string): void
  /** Override the default nav tree. Falls back to `DEFAULT_NAV`. */
  sections?: NavSection[]
  /** Controlled collapse state. When omitted the component manages its own. */
  collapsed?: boolean
  onCollapseChange?(collapsed: boolean): void
  /** Accepted for API compatibility; the user menu + role chip live in the Topbar. */
  user?: User
  onSignOut?(): void
  /** Wires the ⌘K keyboard shortcut. The visible trigger lives in the Topbar. */
  onOpenCommandPalette?(): void
  /**
   * Rendered as the phone's slide-over sheet: the header's collapse control
   * becomes "Close navigation" (AppShell closes the sheet on it).
   */
  sheet?: boolean
}

/**
 * Sidebar layout
 * ─────────────────────────────────────────────
 *   ┌──────────────────────────┐
 *   │  Header (logo + toggle)  │
 *   ├──────────────────────────┤
 *   │                          │
 *   │  Nav (scrolls)           │
 *   │                          │
 *   ├──────────────────────────┤
 *   │  Tenant switcher         │
 *   └──────────────────────────┘
 *
 * User menu + search both live in the Topbar — keep the sidebar focused on
 * navigation.
 */
export function Sidebar({
  tenants,
  activeTenantId,
  onTenantChange,
  sections = DEFAULT_NAV,
  collapsed: controlledCollapsed,
  onCollapseChange,
  onOpenCommandPalette: _onOpenCommandPalette,
  sheet = false,
}: Props) {
  const [internalCollapsed, setInternalCollapsed] = useState(false)
  const collapsed = controlledCollapsed ?? internalCollapsed

  /*
   * The console shows *all details* to every persona — navigation is not
   * gated by persona role (a viewer sees the same surfaces as an admin). What
   * differs is write access, which pages gate with `<Can>`. The one filter here
   * is Kubernetes RBAC on rows that declare `access` (nav-access.ts): a page
   * the person cannot even READ (Billing without `get billing`) and an entry
   * that is itself a write ("Create New") are left out.
   */
  const visibleSections = useNavByAccess(sections)

  /*
   * Accordion expansion is derived from the active route — whichever
   * parent owns the current page is the one that auto-expands. The user
   * can manually override (chevron click) but a route change to a
   * different parent's domain trumps the manual choice. This prevents
   * stale parents (Kubernetes was previously hard-coded as
   * `defaultExpanded`) from staying open when the user navigates to a
   * different section like Workspace settings.
   */
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  // The shuttle measures rows against this scroll container.
  const navRef = useRef<HTMLElement | null>(null)
  // See nav-item.tsx: unregistered router type → cast the selected search.
  const routeSearch = useRouterState({ select: (s) => s.location.search }) as unknown as Record<string, unknown>

  /**
   * The search, as a value the shuttle's effect can be keyed on.
   *
   * Rows that differ only by `?section=` — every Workspace settings row shares
   * `/settings` — move the highlight without changing the pathname. The rail's
   * effect re-measures after React commits, which is the only point the DOM is
   * guaranteed settled; its MutationObserver fires too, but mid-commit, so it
   * reads whichever row was marked a moment ago and the rail lands one
   * navigation behind. Keying on a stable string rather than on `routeSearch`
   * itself, because the selector hands back a fresh object each render and the
   * effect would then re-run on every one of them.
   */
  const searchKey = useMemo(() => JSON.stringify(routeSearch ?? {}), [routeSearch])

  const autoExpandedId = useMemo<string | null>(() => {
    for (const section of visibleSections) {
      for (const item of section.items) {
        if (!item.children?.length) continue
        // A group is open when the page is one of its rows — groups never
        // match the URL themselves (isItemActive), so two groups sharing a
        // destination can no longer both claim it.
        const hasActiveChild = item.children.some((c) =>
          isItemActive(c, pathname, routeSearch) ||
          hasActiveDescendant(c, pathname, routeSearch),
        )
        if (hasActiveChild) return item.id
      }
    }
    return null
  }, [visibleSections, pathname, routeSearch])

  // Single source of truth for which parent is expanded. The auto-expand
  // computed from the active route seeds it on initial render and on every
  // route change; clicking a parent overrides freely until the route shifts.
  // This lets the user collapse the auto-expanded parent (and re-open it).
  const [expandedId, setExpandedId] = useState<string | null>(autoExpandedId)
  useEffect(() => {
    setExpandedId(autoExpandedId)
  }, [autoExpandedId])

  const toggleCollapsed = () => {
    const next = !collapsed
    if (onCollapseChange) onCollapseChange(next)
    else setInternalCollapsed(next)
  }

  // ⌘B / Ctrl+B toggles the rail, the convention editors have made muscle
  // memory. Not while typing: a B in a text field is a B.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'b') return
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
      e.preventDefault()
      toggleCollapsed()
    }
    globalThis.addEventListener('keydown', onKey)
    return () => globalThis.removeEventListener('keydown', onKey)
  }) // deliberately unmemoised: `toggleCollapsed` closes over the latest `collapsed`

  // ⌘K is handled once, in AppShell (it toggles the Adhar AI overlay).

  // No two-key nav sequences. This used to hold a global dispatcher for the
  // "g h" / "g c" bindings declared on nav items (see nav-tree.tsx): it matched
  // bare single letters with no modifier, so typing anywhere that was not an
  // input could navigate the app out from under the reader. ⌘K opens the
  // command palette instead — discoverable, and it cannot misfire.

  return (
    <aside
      className={cn(
        'relative z-20 flex h-full shrink-0 flex-col border-r border-edge-default bg-surface-sidebar',
        // Casts sideways, onto the content it sits in front of. The ramp's
        // other shadows point down, which on a full-height column falls off
        // the bottom of the screen and lands nowhere.
        'shadow-(--shadow-rail)',
        'transition-[width] duration-300 ease-in-out',
        collapsed ? 'w-16' : 'w-64',
      )}
    >
      <Header collapsed={collapsed} onToggle={toggleCollapsed} sheet={sheet} />
      {collapsed ? <ExpandRow onToggle={toggleCollapsed} /> : null}

      {/* The nav hides its scrollbar, so a column taller than the window used
          to end on a guillotined row — half of "Projects" and no sign that
          anything followed it. The fade below sits over the last few pixels of
          the scroll area and dissolves rows into the sidebar instead. It is an
          overlay, not a mask, so it changes no layout, and when the nav fits
          there is nothing under it to fade. */}
      <div className="relative flex min-h-0 flex-1 flex-col">
      <nav
        ref={navRef}
        aria-label="Primary navigation"
        className={cn(
          // Hide the scrollbar visually but keep wheel / trackpad / keyboard
          // scrolling. `scrollbar-width: none` covers Firefox;
          // `::-webkit-scrollbar { display: none }` covers Chromium + Safari.
          // `overscroll-contain` stops scroll-chaining into the main content.
          'sidebar-scroll flex-1 overflow-y-auto overscroll-contain',
          // `relative` so the shuttle's absolute rail is positioned against the
          // scroll container's content box and therefore scrolls with the rows.
          'relative',
          collapsed ? 'px-2 py-3' : 'px-3 pb-4 pt-2',
        )}
      >
        <NavShuttle
          containerRef={navRef}
          collapsed={collapsed}
          deps={[pathname, searchKey, expandedId, visibleSections.length]}
        />
        {visibleSections.map((section, i) => (
          <Section
            key={section.id}
            section={section}
            collapsed={collapsed}
            isFirst={i === 0}
            expandedId={expandedId}
            onExpandChange={setExpandedId}
          />
        ))}
      </nav>
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-surface-sidebar to-transparent"
        />
      </div>

      <Footer
        collapsed={collapsed}
        tenants={tenants}
        activeTenantId={activeTenantId}
        onTenantChange={onTenantChange}
      />
    </aside>
  )
}

function Header({
  collapsed,
  onToggle,
  sheet,
}: {
  collapsed: boolean
  onToggle(): void
  sheet: boolean
}) {
  return (
    <div
      className={cn(
        'relative shrink-0 border-b border-edge-default bg-surface-raised/70 backdrop-blur-sm',
        collapsed
          ? 'flex h-14 items-center justify-center px-2'
          : 'flex h-14 items-center justify-between pl-4 pr-2',
      )}
    >
      {/* The logo is a way home, not a nav row: the Overview row says "current". */}
      <NavLink
        to="/"
        current={false}
        aria-label="Adhar Console — home"
        className="group flex min-w-0 items-center gap-2.5 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40"
      >
        <div className="shrink-0 transition-transform duration-200 ease-out group-hover:scale-105">
          <AdharSymbol size={36} />
        </div>
        <div
          className={cn(
            'min-w-0 origin-left transition-all duration-300 ease-out',
            collapsed
              ? 'pointer-events-none w-0 -translate-x-1 scale-95 opacity-0'
              : 'translate-x-0 scale-100 opacity-100',
          )}
          aria-hidden={collapsed}
        >
          <AdharWordmarkStack fontSize={23} tracking={0.09} subtitle="Console" />
        </div>
      </NavLink>
      {collapsed ? null : (
        <button
          type="button"
          onClick={onToggle}
          aria-label={sheet ? 'Close navigation' : 'Collapse sidebar'}
          title={sheet ? 'Close (Esc)' : 'Collapse sidebar (⌘B)'}
          className="flex h-8 w-8 items-center justify-center rounded-md text-content-subtle transition-colors hover:bg-surface-hover hover:text-content focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/50"
        >
          {sheet ? <IconClose /> : <IconSidebarCollapse />}
        </button>
      )}
    </div>
  )
}

/**
 * The expand control for the collapsed rail.
 *
 * It used to be a pill floating half outside the sidebar's right edge, level
 * with the topbar — which put a stray button in the seam between two
 * surfaces, crowding the search field and reading as part of neither. It now
 * sits INSIDE the rail as the first row under the logo, styled like every
 * other icon in the column, so the rail is a self-contained strip and the
 * toggle is where the eye looks for it: opposite where it was when open.
 */
function ExpandRow({ onToggle }: { onToggle(): void }) {
  return (
    <div className="flex shrink-0 justify-center border-b border-edge-subtle px-2 py-1.5">
      <button
        type="button"
        onClick={onToggle}
        aria-label="Expand sidebar"
        title="Expand sidebar (⌘B)"
        className={cn(
          'flex h-8 w-9 items-center justify-center rounded-lg text-content-subtle transition-colors',
          'hover:bg-surface-hover hover:text-content focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40',
        )}
      >
        <IconChevronsRight />
      </button>
    </div>
  )
}

function Section({
  section,
  collapsed,
  isFirst,
  expandedId,
  onExpandChange,
}: {
  section: NavSection
  collapsed: boolean
  isFirst: boolean
  expandedId: string | null
  onExpandChange(id: string | null): void
}) {
  if (collapsed) {
    return (
      <div
        className={cn(
          'flex flex-col items-center',
          !isFirst && 'mt-2 pt-2',
        )}
      >
        {!isFirst ? (
          <span aria-hidden className="mb-2 h-px w-6 rounded-full bg-edge-subtle" />
        ) : null}
        <div className="space-y-1">
          {section.items.map((item) => (
            <NavItem key={item.id} item={item} collapsed />
          ))}
        </div>
      </div>
    )
  }
  return (
    <div className={cn(!isFirst && 'mt-6', isFirst && 'mt-1')}>
      {/* The label alone. A hairline used to run from it to the right edge,
          which drew a line across the column every few rows and competed with
          the active rail for attention. Space does the grouping instead, which
          is quieter and lets the one coloured mark in the nav mean one thing. */}
      {section.label ? (
        <div className="mb-2 px-2.5 text-[10px] font-semibold uppercase tracking-[0.1em] text-content-subtle/80">
          {section.label}
        </div>
      ) : null}
      <div className="space-y-0.5">
        {section.items.map((item) => (
          <NavItem
            key={item.id}
            item={item}
            expandedId={expandedId}
            onExpandChange={onExpandChange}
          />
        ))}
      </div>
    </div>
  )
}

function Footer({
  collapsed,
  tenants,
  activeTenantId,
  onTenantChange,
}: {
  collapsed: boolean
  tenants: Tenant[]
  activeTenantId: string
  onTenantChange(id: string): void
}) {
  if (collapsed) {
    return (
      <div className="flex shrink-0 flex-col items-center gap-2 border-t border-edge-default bg-surface-raised/80 px-2 py-2.5 backdrop-blur-sm">
        <TenantSwitcher
          tenants={tenants}
          activeId={activeTenantId}
          onChange={onTenantChange}
          collapsed
          placement="top"
        />
      </div>
    )
  }
  return (
    <div className="shrink-0 space-y-2 border-t border-edge-default bg-surface-raised/80 p-3 backdrop-blur-sm">
      <TenantSwitcher
        tenants={tenants}
        activeId={activeTenantId}
        onChange={onTenantChange}
        placement="top"
      />
    </div>
  )
}

function IconSidebarCollapse() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.97"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M9 4v16" />
      <path d="m14 10-2 2 2 2" />
    </svg>
  )
}

function IconClose() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  )
}

function IconChevronsRight() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.42"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="m6 17 5-5-5-5" />
      <path d="m13 17 5-5-5-5" />
    </svg>
  )
}


