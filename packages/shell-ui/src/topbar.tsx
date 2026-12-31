import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Link } from '@tanstack/react-router'
import { formatRelative, cn } from '@adhar/utils'
import { Kbd } from './primitives.tsx'
import { Button } from './button.tsx'
import { AppLauncher, type AppLink } from './app-launcher.tsx'
import { ModeToggle } from './mode-toggle.tsx'
import { FullscreenButton } from './fullscreen-button.tsx'
import { LiveIndicator } from './live-indicator.tsx'
import { useNotifications } from './notifications.ts'
import { NotificationCard } from './notification-center.tsx'
import { useAi } from './ai-assistant.tsx'
import type { User } from '@adhar/auth'
import { sortRolesByPrivilege } from './roles.ts'

interface Props {
  user: User
  /** Override the default app-launcher entries (BFF will supply real URLs per tenant). */
  apps?: AppLink[]
  onSignOut?(): void
  onOpenCommandPalette?(): void
  /**
   * The page's width classes (`mx-auto max-w-7xl`…). The bar's row takes the
   * same ones, so on a wide screen — where a capped page is centred — the
   * search box still starts on the content's left edge.
   */
  contentClassName?: string
  /** Triggers the slide-over sidebar on mobile. Hidden at lg+. */
  onOpenSidebar?(): void
  /**
   * The permanent sidebar's state and its toggle (lg+). The control sits first
   * in the bar, before the search box, in the same place open or collapsed.
   */
  sidebarCollapsed?: boolean
  onToggleSidebar?(): void
  /** Optional controls rendered in the top bar's left cluster (e.g. the
   *  platform Cluster + Namespace pickers). */
  headerControls?: ReactNode
}

export function Topbar({
  user,
  apps,
  onSignOut,
  onOpenCommandPalette,
  onOpenSidebar,
  sidebarCollapsed = false,
  onToggleSidebar,
  headerControls,
  contentClassName,
}: Props) {
  /*
   * One surface for the whole chrome: the topbar and the sidebar share
   * `surface-sidebar`, so the two meet at the corner with no seam.
   *
   * This was `bg-surface-raised/70` with a backdrop blur. Translucency tints
   * the bar with whatever content happens to be scrolling under it, which is
   * fine when the bar floats over a page and wrong when it butts against a
   * solid sidebar — the two halves of one L-shaped frame drifted apart in
   * colour as you scrolled. Opaque is what makes them read as one piece.
   */
  return (
    <header className="sticky top-0 z-40 bg-surface-sidebar">
      <div
        className="pointer-events-none absolute inset-x-0 top-0 hidden h-px"
        aria-hidden
      />
      <div className="flex">
        {/* Desktop sidebar toggle: OUTSIDE the centred content column, flush
            on the sidebar's edge, so it sits right against what it collapses
            at every content width. */}
        {onToggleSidebar ? (
          <div className="hidden h-14 shrink-0 items-center gap-2 lg:flex">
            <button
              type="button"
              onClick={onToggleSidebar}
              aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              aria-expanded={!sidebarCollapsed}
              aria-controls="adhar-primary-sidebar"
              title={`${sidebarCollapsed ? 'Expand' : 'Collapse'} sidebar (⌘B)`}
              className={cn(
                'group flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-content-muted transition-colors duration-150',
                'hover:bg-surface-hover hover:text-content active:scale-95',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40',
              )}
            >
              <IconSidebarToggle collapsed={sidebarCollapsed} />
            </button>
            <span aria-hidden className="h-5 w-px shrink-0 bg-edge-subtle" />
          </div>
        ) : null}
      {/* Same gutters as the page below (`px-4 sm:px-6 lg:px-8` in the
          app shell), so the account menu ends on the content's right edge. */}
      <div className={cn('relative flex h-14 min-w-0 flex-1 items-center justify-between gap-2 px-3 sm:gap-4 sm:px-6 lg:px-8', onToggleSidebar && 'lg:pl-3', contentClassName)}>
        {/* Left — navigation toggle + the primary search box */}
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {onOpenSidebar ? (
            <button
              type="button"
              onClick={onOpenSidebar}
              aria-label="Open navigation"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-content-muted transition-colors hover:bg-surface-sunken hover:text-content lg:hidden"
            >
              <IconMenu />
            </button>
          ) : null}
          {onOpenCommandPalette ? (
            <>
              {/* Enhanced search field (sm+) */}
              <button
                type="button"
                onClick={onOpenCommandPalette}
                aria-label="Search"
                className={cn(
                  // Hover deepens the fill — the header is white, so a white
                  // hover made the box vanish.
                  'group hidden h-9 w-full min-w-0 max-w-lg items-center gap-2.5 rounded-lg bg-surface-hover/50 px-3 text-sm text-content-muted transition-colors duration-150',
                  'hover:bg-surface-hover hover:text-content',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40 sm:flex',
                )}
              >
                <span className="text-content-subtle transition-colors group-hover:text-brand-600">
                  <IconSearch />
                </span>
                <span className="flex-1 truncate text-left">Search resources, apps, docs…</span>
                <span className="hidden lg:contents"><Kbd size="xs">⌘K</Kbd></span>
              </button>
              {/* Compact icon (mobile) */}
              <button
                type="button"
                onClick={onOpenCommandPalette}
                aria-label="Search"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-content-muted transition-colors hover:bg-surface-sunken hover:text-content sm:hidden"
              >
                <IconSearch />
              </button>
            </>
          ) : null}
        </div>

        {/* Right — cluster + namespace context, then actions + account */}
        <div className="flex shrink-0 items-center gap-1.5">
          {headerControls ? (
            <>
              {/* Cluster + namespace pickers are wide. Below lg they crowded
                  the search box until the two overlapped, so they wait for a
                  desktop; the same context is on the page itself. */}
              <div className="hidden items-center gap-2 lg:flex">{headerControls}</div>
              <span className="mx-1 hidden h-6 w-px bg-edge-subtle lg:block" aria-hidden />
            </>
          ) : null}
          <LiveIndicator className="hidden sm:inline-flex" />
          {/* Below sm the right cluster is six controls plus the account
              button, which is wider than a phone. Help is reachable from the
              user menu; the rest stay. */}
          <span className="hidden sm:contents"><HelpMenu /></span>
          <ModeToggle />
          <AppLauncher apps={apps} />
          {/* Beside the bell. Hidden on phones, where the browser has no
              fullscreen to offer (and the button would not render anyway). */}
          <FullscreenButton className="hidden sm:flex" />
          <NotificationsMenu />
          <span className="mx-1 hidden h-6 w-px bg-edge-subtle sm:block" aria-hidden />
          <UserMenu user={user} onSignOut={onSignOut} />
        </div>
      </div>
      </div>
    </header>
  )
}

const IconButton = ({
  onClick,
  children,
  label,
  count,
  active,
  buttonRef,
}: {
  onClick(): void
  children: React.ReactNode
  label: string
  /**
   * Unread count shown on the button. Notifications are no longer toasted on
   * arrival, so this badge is how a new one announces itself — a bare dot could
   * not say whether one thing happened or twenty. 0 or undefined hides it.
   */
  count?: number
  active?: boolean
  buttonRef?: RefObject<HTMLButtonElement | null>
}) => (
  <button
    ref={buttonRef}
    type="button"
    onClick={onClick}
    aria-label={label}
    title={label}
    aria-expanded={active}
    aria-haspopup="menu"
    className={cn(
      'relative flex h-9 w-9 items-center justify-center rounded-lg transition-all duration-150',
      active
        ? 'bg-brand-50 dark:bg-brand-500/10 text-brand-700 dark:text-brand-300'
        : 'text-content-muted hover:bg-surface-sunken hover:text-content',
      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40',
    )}
  >
    {children}
    {count && count > 0 ? (
      // Capped at 99+ so a large backlog cannot stretch the button and push the
      // rest of the toolbar around. aria-label carries the exact number for
      // screen readers, which the visual cap would otherwise hide.
      <span
        aria-label={`${count} unread`}
        className={cn(
          'absolute -right-0.5 -top-0.5 flex items-center justify-center rounded-full bg-rose-500 px-1',
          // The ring is a cut-out in the bar's own colour. `surface-raised`
          // is a step lighter than the bar in dark mode, which drew a pale
          // halo round the count instead.
          'text-[10px] font-semibold leading-none text-white ring-2 ring-surface-sidebar',
          count > 9 ? 'h-4 min-w-[1.125rem]' : 'h-4 w-4',
        )}
      >
        {count > 99 ? '99+' : count}
      </span>
    ) : null}
  </button>
)

function HelpMenu() {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLButtonElement>(null)
  return (
    <>
      <IconButton onClick={() => setOpen((o) => !o)} label="Help" active={open} buttonRef={ref}>
        <IconQuestion />
      </IconButton>
      {open ? (
        <Dropdown onClose={() => setOpen(false)} anchorRef={ref}>
          <div className="px-3 pb-1.5 pt-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-content-subtle">
            Help & resources
          </div>
          <DropdownLink to="/help" icon={<IconBookOpen />} onNavigate={() => setOpen(false)}>
            Help center
          </DropdownLink>
          <DropdownLink to="/changelog" icon={<IconSparkle />} onNavigate={() => setOpen(false)}>
            What's new
          </DropdownLink>
          <DropdownLink to="/status" icon={<IconActivity />} onNavigate={() => setOpen(false)}>
            Platform status
          </DropdownLink>
          <DropdownLink to="/onboarding" icon={<IconCompass />} onNavigate={() => setOpen(false)}>
            Re-run onboarding
          </DropdownLink>
          <DropdownDivider />
          <DropdownAnchor href="https://adhar.io" external icon={<IconGlobe />}>
            adhar.io
          </DropdownAnchor>
        </Dropdown>
      ) : null}
    </>
  )
}

type Filter = 'all' | 'unread' | 'insight'

function NotificationsMenu() {
  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState<Filter>('all')
  const api = useNotifications()
  const ai = useAi()
  const ref = useRef<HTMLButtonElement>(null)
  const { items, unreadCount, markRead, markAllRead, dismiss, dismissAll } = api

  const visible = filter === 'unread' ? items.filter((n) => !n.read) : filter === 'insight' ? items.filter((n) => n.kind === 'insight') : items
  const insightCount = items.filter((n) => n.kind === 'insight' && !n.read).length

  return (
    <>
      <IconButton
        onClick={() => setOpen((o) => !o)}
        label={`Notifications${unreadCount ? ` — ${unreadCount} unread` : ''}`}
        count={unreadCount}
        active={open}
        buttonRef={ref}
      >
        <IconBell />
      </IconButton>
      {open ? (
        <Dropdown onClose={() => setOpen(false)} anchorRef={ref} widthClass="w-[26rem]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-edge-subtle px-3 py-2.5">
            <div>
              <div className="text-sm font-semibold text-content">Notifications</div>
              <div className="text-[11px] text-content-muted">
                {!api.live ? (api.loading ? 'Loading…' : 'Feed unavailable') : unreadCount ? `${unreadCount} unread · ${items.length} recent` : items.length ? `${items.length} recent` : 'All caught up'}
              </div>
            </div>
            <div className="flex items-center gap-1 rounded-md bg-surface-sunken p-0.5 text-[11px] font-medium">
              <FilterTab active={filter === 'all'} onClick={() => setFilter('all')}>All</FilterTab>
              <FilterTab active={filter === 'unread'} onClick={() => setFilter('unread')}>Unread{unreadCount ? ` ${unreadCount}` : ''}</FilterTab>
              <FilterTab active={filter === 'insight'} onClick={() => setFilter('insight')}>Insights{insightCount ? ` ${insightCount}` : ''}</FilterTab>
            </div>
          </div>

          {!api.live && !api.loading ? (
            <div className="px-6 py-9 text-center">
              <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-xl border border-edge-default bg-surface-sunken text-content-subtle"><IconBellOff /></div>
              <div className="text-sm font-medium text-content">Notification feed unavailable</div>
              <div className="mx-auto mt-1 max-w-xs text-xs leading-relaxed text-content-muted">
                {api.error ? `Couldn't reach /api/notifications (${api.error.message}).` : 'The feed needs the console database (DATABASE_URL) to record events.'}
              </div>
              <Button size="sm" className="mt-4" onClick={api.refresh}>
                Retry
              </Button>
            </div>
          ) : visible.length === 0 ? (
            <div className="px-6 py-9 text-center">
              <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-50 text-emerald-600 dark:bg-emerald-500/10 dark:text-emerald-400"><IconCheck /></div>
              <div className="text-sm font-medium text-content">{filter === 'unread' ? 'Nothing unread' : filter === 'insight' ? 'No insights yet' : "You're all caught up"}</div>
              <div className="mt-0.5 text-xs text-content-muted">{filter === 'insight' ? 'Run a scan to look for warnings, drift, policy failures and expiring certs.' : 'Operations, insights and Assist outcomes land here as they happen.'}</div>
              {filter === 'insight' && api.live ? (
                <Button size="sm" className="mt-4" onClick={() => void api.scan(true)} loading={api.scanning}>
                  {api.scanning ? 'Scanning…' : 'Scan for insights'}
                </Button>
              ) : null}
            </div>
          ) : (
            <ul className="min-h-0 !shrink overflow-y-auto max-sm:flex-1 sm:max-h-[28rem]">
              {visible.map((n) => (
                <NotificationCard
                  key={n.id}
                  n={n}
                  compact
                  onRead={() => markRead(n.id)}
                  onDismiss={() => dismiss(n.id)}
                  onAsk={n.prompt ? () => { markRead(n.id); setOpen(false); ai.ask({ prompt: n.prompt, title: n.title }) } : undefined}
                />
              ))}
            </ul>
          )}

          <div className="flex items-center justify-between gap-2 border-t border-edge-subtle bg-surface-sunken/60 px-3 py-2 text-[11px]">
            <div className="flex items-center gap-1">
              <button type="button" onClick={markAllRead} disabled={unreadCount === 0} className={cn('rounded px-2 py-1 font-medium transition-colors', unreadCount === 0 ? 'cursor-not-allowed text-content-subtle' : 'text-content-muted hover:bg-surface-raised hover:text-content')}>Mark all read</button>
              <button type="button" onClick={dismissAll} disabled={items.length === 0} className="rounded px-2 py-1 font-medium text-content-muted transition-colors hover:bg-surface-raised hover:text-content disabled:cursor-not-allowed disabled:text-content-subtle">Clear</button>
              {api.live ? <button type="button" onClick={() => void api.scan(true)} disabled={api.scanning} className="rounded px-2 py-1 font-medium text-content-muted transition-colors hover:bg-surface-raised hover:text-content disabled:opacity-50">{api.scanning ? 'Scanning…' : 'Scan'}</button> : null}
            </div>
            <Link to="/notifications" search={{ tab: 'feed' } as never} onClick={() => setOpen(false)} className="inline-flex items-center gap-1 rounded px-2 py-1 font-semibold text-brand-700 hover:bg-surface-raised dark:text-brand-300">
              Notification Center <IconArrowRight />
            </Link>
          </div>
        </Dropdown>
      ) : null}
    </>
  )
}

function FilterTab({ active, onClick, children }: { active: boolean; onClick(): void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} className={cn('rounded px-2 py-1 transition-colors', active ? 'bg-surface-raised text-content shadow-sm' : 'text-content-muted hover:text-content')}>
      {children}
    </button>
  )
}

function UserMenu({ user, onSignOut }: { user: User; onSignOut?(): void }) {
  const [open, setOpen] = useState(false)
  // Highest role first, so the line under the name is what the user can do at most.
  const roles = sortRolesByPrivilege(user.roles ?? [])
  const ref = useRef<HTMLButtonElement>(null)
  return (
    <>
      <button
        ref={ref}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-haspopup="menu"
        // Below sm the button is the avatar alone, whose only text is the
        // initials — "HO" is not a name a screen reader can use.
        aria-label={`Account menu — ${user.name}`}
        title={user.email || user.name}
        className={cn(
          'flex h-9 items-center justify-center gap-2 rounded-lg px-1 transition-colors sm:pr-1.5',
          open
            ? 'bg-surface-sunken'
            : 'hover:bg-surface-sunken',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40',
        )}
      >
        <Avatar name={user.name} size="sm" />
        <div className="hidden text-left sm:block">
          <div className="text-sm font-medium leading-none text-content">{user.name}</div>
          <div className="mt-0.5 text-[11px] capitalize text-content-muted">{roles[0]?.replace(/-/g, ' ')}</div>
        </div>
        <span className="hidden sm:block"><IconChevronDown /></span>
      </button>
      {open ? (
        <Dropdown onClose={() => setOpen(false)} anchorRef={ref} widthClass="w-72">
          <div className="relative overflow-hidden border-b border-edge-subtle bg-surface-sunken px-3.5 py-3">
            <div
              className="pointer-events-none absolute -right-6 -top-6 hidden h-24 w-24 rounded-full bg-brand-100/40 dark:bg-brand-500/15 blur-2xl"
              aria-hidden
            />
            <div className="relative flex items-center gap-3">
              <Avatar name={user.name} size="md" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold text-content">{user.name}</div>
                <div className="truncate text-[11px] text-content-muted">{user.email}</div>
                {roles.length ? (
                  <div className="mt-1 flex flex-wrap gap-1">
                    {roles.slice(0, 2).map((r) => (
                      <span
                        key={r}
                        className="rounded-md bg-surface-raised px-1.5 py-0.5 text-[10px] font-medium capitalize text-content-muted ring-1 ring-edge-subtle"
                      >
                        {r.replace(/-/g, ' ')}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
          </div>
          <div className="py-1">
            <DropdownLink to="/profile" icon={<IconUser />} onNavigate={() => setOpen(false)}>
              Your profile
            </DropdownLink>
            <DropdownLink to="/settings" icon={<IconSettings />} onNavigate={() => setOpen(false)}>
              Organization settings
            </DropdownLink>
            <span className="sm:hidden">
              <DropdownLink to="/help" icon={<IconBookOpen />} onNavigate={() => setOpen(false)}>
                Help center
              </DropdownLink>
            </span>
            <DropdownLink to="/status" icon={<IconActivity />} onNavigate={() => setOpen(false)}>
              Platform status
            </DropdownLink>
          </div>
          <DropdownDivider />
          <div className="py-1">
            {onSignOut ? (
              <button
                type="button"
                onClick={() => {
                  setOpen(false)
                  onSignOut()
                }}
                className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm font-medium text-rose-700 dark:text-rose-300 transition-colors hover:bg-rose-50 dark:hover:bg-rose-500/10"
              >
                <span className="text-rose-500">
                  <IconSignOut />
                </span>
                Sign out
              </button>
            ) : (
              <Link
                to="/auth/logout"
                onClick={() => setOpen(false)}
                className="flex items-center gap-2.5 px-3 py-2 text-sm font-medium text-rose-700 dark:text-rose-300 transition-colors hover:bg-rose-50 dark:hover:bg-rose-500/10"
              >
                <span className="text-rose-500">
                  <IconSignOut />
                </span>
                Sign out
              </Link>
            )}
          </div>
        </Dropdown>
      ) : null}
    </>
  )
}

function Avatar({ name, size = 'sm' }: { name: string; size?: 'sm' | 'md' }) {
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0])
    .join('')
    .toUpperCase()
  return (
    <div
      className={cn(
        'flex items-center justify-center rounded-full bg-linear-to-br from-brand-500 via-brand-600 to-brand-800 text-xs font-semibold text-white ring-2 shadow-sm',
        // `sm` sits on the bar, `md` on the menu's raised panel — each ring is
        // a cut-out in the colour of the surface behind it.
        size === 'sm' ? 'h-7 w-7 ring-surface-sidebar' : 'h-10 w-10 text-sm ring-surface-raised',
      )}
    >
      {initials || name.slice(0, 2).toUpperCase()}
    </div>
  )
}

function Dropdown({
  children,
  onClose,
  anchorRef,
  widthClass = 'w-56',
  align = 'right',
}: {
  children: React.ReactNode
  onClose(): void
  /** The trigger button — used to anchor positioning + skip outside-click. */
  anchorRef: RefObject<HTMLElement | null>
  widthClass?: string
  align?: 'right' | 'left'
}) {
  const panelRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number; right: number; narrow: boolean; maxH: number } | null>(null)

  useEffect(() => {
    const update = () => {
      const a = anchorRef.current
      if (!a) return
      const rect = a.getBoundingClientRect()
      const top = rect.bottom + 8
      setPos({
        top,
        left: rect.left,
        right: window.innerWidth - rect.right,
        // Phones: a 26rem panel hung off the trigger's right edge ran off the
        // left of the screen (the trigger is not the right-most icon).
        narrow: window.innerWidth < 640,
        maxH: window.innerHeight - top - 8,
      })
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [anchorRef])

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node | null
      if (!t) return
      if (panelRef.current?.contains(t)) return
      if (anchorRef.current?.contains(t)) return
      onClose()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [anchorRef, onClose])

  if (typeof document === 'undefined' || !pos) return null

  // Narrow screens: span the screen 8px in from each side and cap the height
  // to what is left below, as a column, so long content scrolls inside.
  // Wider screens get the same height cap: a short window (devtools docked, a
  // landscape tablet) otherwise ran the notifications panel off the bottom of
  // the screen, footer and all, with nothing to scroll.
  const style: React.CSSProperties = pos.narrow
    ? { top: pos.top, left: 8, right: 8, maxHeight: pos.maxH }
    : align === 'right'
      ? { top: pos.top, right: pos.right, maxHeight: pos.maxH }
      : { top: pos.top, left: pos.left, maxHeight: pos.maxH }

  return createPortal(
    <div
      ref={panelRef}
      role="menu"
      style={style}
      className={cn(
        // A column in both layouts, so a list inside (`min-h-0 !shrink`)
        // gives way first; menus with no list of their own scroll as a whole.
        'pop-in fixed z-[60] flex flex-col overflow-y-auto overflow-x-hidden rounded-xl border border-edge-default bg-surface-raised py-1 shadow-lg [&>*]:shrink-0',
        pos.narrow ? '' : widthClass,
      )}
    >
      {children}
    </div>,
    document.body,
  )
}

function DropdownLink({
  to,
  icon,
  onNavigate,
  children,
}: {
  to: string
  icon?: React.ReactNode
  onNavigate?(): void
  children: React.ReactNode
}) {
  return (
    <Link
      to={to}
      onClick={onNavigate}
      className="group flex items-center gap-2.5 px-3 py-2 text-sm text-content transition-colors hover:bg-surface-sunken"
    >
      {icon ? (
        <span className="flex h-5 w-5 items-center justify-center text-content-subtle transition-colors group-hover:text-brand-600">
          {icon}
        </span>
      ) : null}
      <span className="flex-1">{children}</span>
    </Link>
  )
}

function DropdownAnchor({
  href,
  external,
  icon,
  children,
}: {
  href: string
  external?: boolean
  icon?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <a
      href={href}
      target={external ? '_blank' : undefined}
      rel={external ? 'noreferrer' : undefined}
      className="group flex items-center gap-2.5 px-3 py-2 text-sm text-content transition-colors hover:bg-surface-sunken"
    >
      {icon ? (
        <span className="flex h-5 w-5 items-center justify-center text-content-subtle transition-colors group-hover:text-brand-600">
          {icon}
        </span>
      ) : null}
      <span className="flex-1">{children}</span>
      {external ? <span className="text-content-subtle">↗</span> : null}
    </a>
  )
}

function DropdownDivider() {
  return <div className="my-1 border-t border-edge-subtle" />
}

function safeRelative(at: string): string {
  try {
    return formatRelative(at)
  } catch {
    return at
  }
}

/* ─────────────────── inline SVG icons ─────────────────── */

function IconSearch() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="11" cy="11" r="7" />
      <path d="m21 21-4.35-4.35" />
    </svg>
  )
}

function IconQuestion() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.97" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="10" />
      <path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" />
      <path d="M12 17h.01" />
    </svg>
  )
}

function IconBell() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.97" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </svg>
  )
}

function IconChevronDown() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.62" strokeLinecap="round" strokeLinejoin="round" aria-hidden className="text-content-subtle">
      <path d="m6 9 6 6 6-6" />
    </svg>
  )
}

/**
 * A window with its left rail: filled while the sidebar is open, an outline
 * when it is collapsed, with the arrow pointing the way a click will move it.
 */
function IconSidebarToggle({ collapsed }: { collapsed: boolean }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <rect
        x="3"
        y="4"
        width="6"
        height="16"
        rx="2.5"
        stroke="none"
        fill="currentColor"
        className={cn('transition-opacity duration-200', collapsed ? 'opacity-0' : 'opacity-25')}
      />
      <path d="M9 4v16" />
      <path
        d="m16 9.5-2.5 2.5 2.5 2.5"
        className="transition-transform duration-300 ease-out"
        style={{ transformOrigin: '14.75px 12px', transform: collapsed ? 'rotate(180deg)' : 'none' }}
      />
    </svg>
  )
}

function IconMenu() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M4 7h16" />
      <path d="M4 12h16" />
      <path d="M4 17h16" />
    </svg>
  )
}

function IconBellOff() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M8.7 3A6 6 0 0 1 18 8a21.3 21.3 0 0 0 .6 5" />
      <path d="M17 17H3s3-2 3-9a4.67 4.67 0 0 1 .3-1.7" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
      <path d="m2 2 20 20" />
    </svg>
  )
}

function IconCheck() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M20 6 9 17l-5-5" />
    </svg>
  )
}

function IconX() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.62" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  )
}

function IconArrowRight() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M5 12h14" />
      <path d="m12 5 7 7-7 7" />
    </svg>
  )
}

function IconUser() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
      <circle cx="12" cy="7" r="4" />
    </svg>
  )
}

function IconSettings() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  )
}

function IconActivity() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M22 12h-4l-3 9L9 3l-3 9H2" />
    </svg>
  )
}

function IconSignOut() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
      <polyline points="16 17 21 12 16 7" />
      <line x1="21" x2="9" y1="12" y2="12" />
    </svg>
  )
}

function IconBookOpen() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2Z" />
      <path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7Z" />
    </svg>
  )
}

function IconSparkle() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 3v4" />
      <path d="M12 17v4" />
      <path d="M3 12h4" />
      <path d="M17 12h4" />
      <path d="m5.6 5.6 2.8 2.8" />
      <path d="m15.6 15.6 2.8 2.8" />
      <path d="m18.4 5.6-2.8 2.8" />
      <path d="m8.4 15.6-2.8 2.8" />
    </svg>
  )
}

function IconCompass() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="10" />
      <polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76" />
    </svg>
  )
}

function IconGlobe() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="10" />
      <path d="M2 12h20" />
      <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
    </svg>
  )
}
