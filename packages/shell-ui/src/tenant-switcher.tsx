import { useCallback, useRef, useState } from 'react'
import { cn } from '@adhar/utils'
import type { Tenant } from '@adhar/tenancy'
import { useOrganizations } from './use-organizations.ts'
import { type TeamSummary, useTeams } from './use-teams.ts'
import { useClickOutside } from './use-click-outside.ts'

/**
 * The sidebar's organization and team switcher.
 *
 * It only switches. Creating, renaming, leaving or deleting an organization or
 * a team is administration, and lives with the rest of it (Settings, and
 * onboarding for a first organization) rather than one click from every page.
 */

interface Props {
  /** Fallback list used until the live `/api/organizations` list loads. */
  tenants: Tenant[]
  activeId: string
  /** Fallback switch handler used before the live list loads. */
  onChange(id: string): void
  /** Icon-only when true — shows just the org avatar. */
  collapsed?: boolean
  /** Whether the menu opens upward (true when placed in the sidebar footer). */
  placement?: 'top' | 'bottom'
}

interface OrgItem {
  id: string
  name: string
  subtitle: string
}

/** Shown in the trigger when the live list is empty: the user is in no organization yet. */
const NO_ORG: OrgItem = { id: '', name: 'No organization', subtitle: 'Ask an admin to add you' }

export function TenantSwitcher({
  tenants,
  activeId: activeIdProp,
  onChange,
  collapsed = false,
  placement = 'bottom',
}: Props) {
  const org = useOrganizations()
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const close = useCallback(() => setOpen(false), [])
  // Outside click or Escape closes the menu wherever the click lands — the
  // sidebar, the topbar, a drawer — not only on the page body.
  useClickOutside(rootRef, close, open)

  // Teams belong to the active organization, so the hook re-fetches whenever
  // the org changes. Passing undefined before the live list arrives keeps it
  // quiet rather than firing a request against an id that isn't settled yet.
  const teams = useTeams(org.ready ? org.activeId : undefined)

  // Live data once loaded, else the props passed by the shell (keeps the
  // switcher populated during the initial fetch / when signed out). The
  // fallback is the built-in Default Organization — real orgs always come
  // from the server so nothing about a company is ever hardcoded.
  const usingLive = org.ready
  const items: OrgItem[] = usingLive
    ? org.orgs.map((o) => ({
      id: o.id,
      name: o.name,
      subtitle: o.via === 'platform-admin' ? `${o.slug} · platform admin` : `${o.slug}.*`,
    }))
    : tenants.map((t) => ({ id: t.id, name: t.name, subtitle: t.description ?? `${t.namespacePrefix}.*` }))
  const activeId = usingLive ? org.activeId : activeIdProp
  const active = items.find((t) => t.id === activeId) ?? items[0] ?? (usingLive ? NO_ORG : undefined)
  const hasOrg = active !== NO_ORG

  function select(id: string) {
    setOpen(false)
    if (!id || id === activeId) return
    if (usingLive) void org.switchOrg(id)
    else onChange(id)
  }

  if (!active) return null

  const switching = org.busy === 'switch'

  const trigger = collapsed ? (
    <button
      type="button"
      onClick={() => setOpen((o) => !o)}
      title={active.name}
      aria-label={`Active organization: ${active.name}. Click to switch.`}
      className="relative block rounded-lg border border-edge-default bg-surface-hover/50 p-0.5 transition-colors hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40"
    >
      <OrgAvatar name={active.name} />
      {switching ? <BusyDot /> : null}
    </button>
  ) : (
    <button
      type="button"
      onClick={() => setOpen((o) => !o)}
      aria-haspopup="listbox"
      aria-expanded={open}
      className={cn(
        'flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors',
        // A filled, outlined control on the white sidebar.
        'border border-edge-default bg-surface-hover/50 hover:bg-surface-hover',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40',
      )}
    >
      <OrgAvatar name={active.name} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium text-content">{active.name}</div>
        {/* The second line shows the active TEAM, so the two levels a person
            works inside are both visible without opening anything. It falls
            back to the org subtitle when teams have not loaded. */}
        <div className="truncate text-[11px] text-content-subtle">
          {switching
            ? 'Switching…'
            : teams.active
            ? teams.active.name
            : active.subtitle}
        </div>
      </div>
      {switching ? <MiniSpinner /> : <IconChevronUpDown />}
    </button>
  )

  return (
    <div ref={rootRef} className="relative">
      {trigger}
      {open ? (
        <Menu
          placement={placement}
          collapsed={collapsed}
          items={items}
          activeId={activeId}
          degraded={usingLive && org.degraded}
          teams={usingLive && teams.ready ? teams.teams : []}
          activeTeamId={teams.activeId}
          teamBusy={teams.switching || teams.busy !== null}
          teamsReady={usingLive && hasOrg && teams.ready}
          onSelectTeam={(id) => {
            setOpen(false)
            void teams.switchTeam(id)
          }}
          onSelect={select}
        />
      ) : null}
    </div>
  )
}

/** A section heading inside the panel: a tinted band, so the two lists read as two. */
function SectionHead({ children, first = false }: { children: React.ReactNode; first?: boolean }) {
  return (
    <div
      className={cn(
        'flex items-center justify-between gap-2 bg-surface-sunken/70 px-3 py-2 text-[10px] font-semibold uppercase tracking-wider text-content-subtle',
        !first && 'border-t border-edge-subtle',
      )}
    >
      {children}
    </div>
  )
}

function Menu({
  placement,
  collapsed = false,
  items,
  activeId,
  degraded,
  teams,
  activeTeamId,
  teamBusy,
  teamsReady,
  onSelectTeam,
  onSelect,
}: {
  placement: 'top' | 'bottom'
  collapsed?: boolean
  items: OrgItem[]
  activeId: string
  /** The list came from the sign-in token: Keycloak could not be asked. */
  degraded: boolean
  /** Teams inside the active organization. Empty until the live list loads. */
  teams: TeamSummary[]
  activeTeamId: string
  teamBusy: boolean
  /** The live team list has loaded — show the section even when it is empty. */
  teamsReady: boolean
  onSelectTeam(id: string): void
  onSelect(id: string): void
}) {
  return (
    <div
      role="listbox"
      aria-label="Switch organization or team"
      className={cn(
        // The sidebar is the same white as a raised surface, so the panel is
        // set off the way every other popover is: a hairline ring and a
        // shadow deep enough to lift it off the page.
        'pop-in absolute z-50 overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-xl ring-1 ring-black/5 dark:ring-white/10',
        collapsed ? 'left-full ml-2 w-64' : 'left-0 right-0',
        placement === 'top' ? 'bottom-full mb-2' : 'top-full mt-2',
      )}
    >
      <SectionHead first>
        <span>
          Organization
          {degraded ? (
            <span
              title="Keycloak could not be asked just now, so this list comes from your sign-in token and may miss a membership added since."
              className="ml-1.5 normal-case tracking-normal text-amber-700 dark:text-amber-300"
            >
              · from your sign-in
            </span>
          ) : null}
        </span>
      </SectionHead>
      {items.length === 0 ? (
        <p className="px-3 py-2 text-[12px] leading-snug text-content-subtle">
          You are not in an organization yet. Ask an organization admin to add you.
        </p>
      ) : null}
      <ul className="max-h-72 overflow-y-auto p-1">
        {items.map((t) => {
          const isActive = t.id === activeId
          return (
            <li key={t.id}>
              <button
                type="button"
                role="option"
                aria-selected={isActive}
                onClick={() => onSelect(t.id)}
                className={cn(
                  'flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors',
                  isActive ? 'bg-brand-50 dark:bg-brand-500/10' : 'hover:bg-surface-hover/60',
                )}
              >
                <OrgAvatar name={t.name} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-content">{t.name}</div>
                  <div className="truncate text-[11px] text-content-subtle">{t.subtitle}</div>
                </div>
                {isActive ? <IconCheck /> : null}
              </button>
            </li>
          )
        })}
      </ul>

      {/* Teams in the active organization. Switching one is a scope change
          within the same tenant, so unlike an org switch it neither re-signs
          the session nor reloads the page. Hidden entirely when the live list
          is unavailable rather than showing an empty, unexplained heading. */}
      {teamsReady ? (
        <>
          <SectionHead>
            <span>Team</span>
            {teamBusy ? <MiniSpinner /> : null}
          </SectionHead>
          {teams.length === 0 ? (
            <p className="px-3 py-2.5 text-[12px] leading-snug text-content-subtle">
              No teams in this organization yet.
            </p>
          ) : (
            <ul className="max-h-48 overflow-y-auto p-1">
              {teams.map((t) => {
                const isActive = t.id === activeTeamId
                return (
                  <li key={t.id}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      onClick={() => onSelectTeam(t.id)}
                      className={cn(
                        'flex h-8 w-full items-center gap-2.5 rounded-lg px-2 text-left transition-colors',
                        isActive ? 'bg-brand-50 dark:bg-brand-500/10' : 'hover:bg-surface-hover/60',
                      )}
                    >
                      <span
                        aria-hidden
                        className={cn('mx-[13px] h-1.5 w-1.5 shrink-0 rounded-full', isActive ? 'bg-brand-500' : 'bg-edge-strong')}
                      />
                      <span className="min-w-0 flex-1 truncate text-[13px] text-content">{t.name}</span>
                      {/* Teams you belong to are listed first and marked, so a
                          large organization's list stays navigable. */}
                      {t.mine
                        ? (
                          <span className="shrink-0 rounded bg-brand-50 px-1 py-0.5 text-[9px] font-medium uppercase tracking-wide text-brand-700 dark:bg-brand-500/15 dark:text-brand-300">
                            You
                          </span>
                        )
                        : null}
                      {t.accessBinding === 'pending-platform-upgrade'
                        ? (
                          <span
                            title="Membership works, but cluster RBAC still binds this team's old, organization-less group; access granted through it reaches Kubernetes after the next platform upgrade."
                            className="shrink-0 rounded bg-amber-50 px-1 py-0.5 text-[9px] font-medium uppercase tracking-wide text-amber-800 dark:bg-amber-500/15 dark:text-amber-300"
                          >
                            Pending
                          </span>
                        )
                        : null}
                      {isActive ? <IconCheck /> : null}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </>
      ) : null}
    </div>
  )
}

/* ─────────── bits ─────────── */

function OrgAvatar({ name }: { name: string }) {
  const initials = name.slice(0, 2).toUpperCase()
  const hue = hashHue(name)
  return (
    <div
      aria-hidden
      style={{
        backgroundImage: `linear-gradient(135deg, hsl(${hue} 60% 42%), hsl(${(hue + 30) % 360} 60% 28%))`,
      }}
      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-[11px] font-semibold text-white shadow-sm ring-1 ring-black/10"
    >
      {initials}
    </div>
  )
}

function hashHue(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0
  return Math.abs(h) % 360
}

function BusyDot() {
  return (
    <span className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 animate-pulse rounded-full bg-brand-500 ring-2 ring-surface-raised" />
  )
}

function MiniSpinner({ light }: { light?: boolean }) {
  return (
    <svg
      className={cn('animate-spin shrink-0', light ? 'text-white' : 'text-content-subtle')}
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden
    >
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  )
}

function IconChevronUpDown() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden className="shrink-0 text-content-subtle">
      <path d="m7 15 5 5 5-5" />
      <path d="m7 9 5-5 5 5" />
    </svg>
  )
}

function IconCheck() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden className="ml-auto shrink-0 text-brand-600 dark:text-brand-400">
      <path d="M20 6 9 17l-5-5" />
    </svg>
  )
}
