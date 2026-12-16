import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { cn, formatRelative } from '@adhar/utils'
import {
  NOTIFICATION_KIND_LABEL,
  NOTIFICATION_SOURCE_LABEL,
  notificationTone,
  useNotificationFeed,
  useNotifications,
  type Notification,
  type NotificationKind,
  type NotificationSource,
  canOpenSupportTicket,
  useCreateSupportTicket,
} from './notifications.ts'
import { useAi } from './ai-assistant.tsx'
import { useToast } from './toast.tsx'
import { EmptyState } from './empty-state.tsx'
import { routeTarget } from './notification-route.ts'
import { PageHeader } from './page-header.tsx'
import { Button } from './button.tsx'
import { StatusBadge } from './status-badge.tsx'
import { FilterBar } from './filter-bar.tsx'
import type { Facet, FacetValues } from './filter-model.ts'
import { InsightsPanel, useInsights } from './insights-panel.tsx'
import { TabPanel, Tabs } from './tabs.tsx'

/**
 * Notification Center — the full page (`/notifications`).
 *
 * Two tabs. **Insights** (the default) is what needs attention across the
 * platform right now, read live and briefed by Adhar AI (insights-panel.tsx).
 * **Notifications** is the inbox:
 *
 * Everything the platform tells you, in one inbox: workspace operations,
 * platform insights (events, GitOps drift, policy, certificates), Adhar AI
 * outcomes and your own notices. Filters by kind / source / unread, search,
 * paging, bulk mark-read / dismiss, and insight cards with **Ask Adhar AI**.
 *
 * Running a scan is not offered here. The notification bell in the topbar
 * still has **Scan for insights**, so the capability is one click away from
 * anywhere rather than duplicated onto this page twice — it used to sit both
 * in the page header and in the empty state.
 */

const KINDS: Array<{ id: NotificationKind | ''; label: string }> = [
  { id: '', label: 'All kinds' },
  { id: 'insight', label: 'Insights' },
  { id: 'error', label: 'Errors' },
  { id: 'warning', label: 'Warnings' },
  { id: 'success', label: 'Success' },
  { id: 'info', label: 'Info' },
]
const SOURCES: Array<{ id: NotificationSource | ''; label: string }> = [
  { id: '', label: 'All sources' },
  { id: 'workspace', label: 'Workspace' },
  { id: 'platform', label: 'Platform' },
  { id: 'gitops', label: 'GitOps' },
  { id: 'policy', label: 'Policy' },
  { id: 'security', label: 'Security' },
  { id: 'ai', label: 'Adhar AI' },
  { id: 'user', label: 'You' },
]
const PAGE_SIZE = 25

/*
 * The filters as FilterBar facets. Kind and source are single-select (the
 * feed API takes one of each); "unread" is a one-option facet so it shows up
 * as a chip like everything else that is applied.
 */
const FACETS: Facet[] = [
  { id: 'kind', label: 'Kind', kind: 'single', options: KINDS.filter((k) => k.id).map((k) => ({ value: k.id, label: k.label })) },
  { id: 'source', label: 'Source', kind: 'single', options: SOURCES.filter((k) => k.id).map((k) => ({ value: k.id, label: k.label })) },
  { id: 'state', label: 'State', kind: 'single', options: [{ value: 'unread', label: 'Unread only' }] },
]

type CenterTab = 'insights' | 'feed'

/** `?tab=feed` opens the inbox; anything else is Insights. Kept in the URL so the bell can link straight to the inbox. */
function useCenterTab(): [CenterTab, (t: CenterTab) => void] {
  const read = (): CenterTab => (typeof location !== 'undefined' && new URLSearchParams(location.search).get('tab') === 'feed' ? 'feed' : 'insights')
  const [tab, setTab] = useState<CenterTab>(read)
  useEffect(() => {
    const on = () => setTab(read())
    globalThis.addEventListener('popstate', on)
    return () => globalThis.removeEventListener('popstate', on)
  }, [])
  return [tab, (t) => {
    setTab(t)
    const url = new URL(location.href)
    if (t === 'feed') url.searchParams.set('tab', 'feed')
    else url.searchParams.delete('tab')
    history.replaceState(history.state, '', url)
  }]
}

export function NotificationCenter() {
  const api = useNotifications()
  const [tab, setTab] = useCenterTab()
  const insights = useInsights()
  const ai = useAi()
  const toast = useToast()
  const ticket = useCreateSupportTicket()
  const openTicket = (n: Notification) =>
    ticket.mutate(n.id, {
      onSuccess: (r) =>
        toast.success(
          r.outcome === 'exists' || r.outcome === 'suppressed' || r.outcome === 'commented'
            ? `Already tracked as ${r.ticket?.key ?? 'a Plane work item'}`
            : `Support ticket ${r.ticket?.key ?? ''} created in Plane`,
          { description: 'Logs, metrics, traces and delivery context are attached to the work item.' },
        ),
      onError: (e) => toast.error('Could not create the support ticket', { description: (e as Error).message }),
    })
  const [kind, setKind] = useState<NotificationKind | ''>('')
  const [source, setSource] = useState<NotificationSource | ''>('')
  const [unread, setUnread] = useState(false)
  const [q, setQ] = useState('')
  const [debounced, setDebounced] = useState('')
  const [page, setPage] = useState(0)
  const [selected, setSelected] = useState<Set<string>>(new Set())

  useEffect(() => {
    const id = globalThis.setTimeout(() => setDebounced(q), 250)
    return () => globalThis.clearTimeout(id)
  }, [q])
  useEffect(() => setPage(0), [kind, source, unread, debounced])

  const feed = useNotificationFeed({ limit: PAGE_SIZE, offset: page * PAGE_SIZE, kind, source, unread, q: debounced })
  const items = feed.data?.items ?? []
  const total = feed.data?.total ?? 0
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const live = feed.data?.persisted !== false && !feed.isError
  const statsKnown = live && !!feed.data
  const statsGap = feed.isLoading ? 'loading' : 'feed unavailable'

  const grouped = useMemo(() => {
    const out = new Map<string, Notification[]>()
    for (const n of items) {
      const d = new Date(n.at)
      const today = new Date()
      const key = d.toDateString() === today.toDateString() ? 'Today' : d.toDateString() === new Date(today.getTime() - 86_400_000).toDateString() ? 'Yesterday' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() !== today.getFullYear() ? 'numeric' : undefined })
      out.set(key, [...(out.get(key) ?? []), n])
    }
    return [...out.entries()]
  }, [items])

  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n })
  const bulk = (what: 'read' | 'dismiss') => {
    const ids = [...selected]
    if (!ids.length) return
    if (what === 'read') ids.forEach((id) => api.markRead(id))
    else ids.forEach((id) => api.dismiss(id))
    toast.success(what === 'read' ? `Marked ${ids.length} as read` : `Dismissed ${ids.length}`)
    setSelected(new Set())
  }



  const values = useMemo<FacetValues>(() => ({
    ...(kind ? { kind: [kind] } : {}),
    ...(source ? { source: [source] } : {}),
    ...(unread ? { state: ['unread'] } : {}),
  }), [kind, source, unread])
  const onValuesChange = (next: FacetValues) => {
    setKind((next.kind?.[0] ?? '') as NotificationKind | '')
    setSource((next.source?.[0] ?? '') as NotificationSource | '')
    setUnread(Boolean(next.state?.includes('unread')))
  }
  const insightCount = api.items.filter((n) => n.kind === 'insight').length
  const problemCount = api.items.filter((n) => n.kind === 'error' || n.kind === 'warning').length

  return (
    <>
      {/* The same header every other page has — title, badge, description,
          actions on the right — so this page sits at the same margins. */}
      <PageHeader
        title="Notifications & Insights"
        badge={api.unreadCount ? <StatusBadge kind="info">{api.unreadCount} unread</StatusBadge> : null}
        actions={
          <>
            <Button variant="secondary" size="md" onClick={() => { api.markAllRead(); toast.success('All notifications marked as read') }} disabled={!api.unreadCount} leading={<IconCheck />}>
              Mark all read
            </Button>
            <Button variant="primary" size="md" onClick={() => ai.open()} leading={<IconSpark />}>
              Ask Adhar AI
            </Button>
          </>
        }
      />

      <Tabs
        ariaLabel="Notifications and insights"
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'insights' as const, label: 'Insights', badge: insights.data?.signals.length || undefined },
          { id: 'feed' as const, label: 'Notifications', badge: api.unreadCount || undefined },
        ]}
      />
      <TabPanel className="mt-5">
      {tab === 'insights' ? <InsightsPanel /> : (
      <>
      {/* A feed that failed outright, or has no database, says so once in the
          list's own empty state. Only a failed REFRESH over a list already on
          screen needs this strip — the rows below are the last good read. */}
      {feed.isError && feed.data ? (
        <div role="status" className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-amber-50/70 px-4 py-2.5 text-[12px] text-amber-900 dark:bg-amber-500/10 dark:text-amber-100">
          <span className="flex items-center gap-2"><IconInfo />Couldn't refresh the feed — showing the last list read.</span>
          <button type="button" onClick={() => void feed.refetch()} className="rounded-md border border-edge-default px-2 py-0.5 font-medium hover:bg-amber-100 dark:hover:bg-amber-500/20">Retry</button>
        </div>
      ) : null}
      {/* stats — the same tile as the Scorecards page, and each one is a filter */}
      {/* Counts of a feed that could not be read are unknown, not zero — and
          "all caught up" would be a claim about notifications nobody saw. */}
      <section className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Unread" value={statsKnown ? api.unreadCount : '—'} sub={!statsKnown ? statsGap : api.unreadCount ? 'waiting for you' : 'all caught up'} tone={statsKnown && api.unreadCount ? 'brand' : undefined} onClick={() => setUnread((u) => !u)} active={unread} />
        <Stat label="Insights" value={statsKnown ? insightCount : '—'} sub={statsKnown ? 'from the latest 50' : statsGap} tone="violet" onClick={() => setKind(kind === 'insight' ? '' : 'insight')} active={kind === 'insight'} />
        <Stat label="Errors & warnings" value={statsKnown ? problemCount : '—'} sub={statsKnown ? 'from the latest 50' : statsGap} tone={statsKnown && problemCount ? 'rose' : undefined} onClick={() => setKind(kind === 'error' ? '' : 'error')} active={kind === 'error'} />
        <Stat label="Sources" value={statsKnown ? new Set(api.items.map((n) => n.source ?? 'system')).size : '—'} sub={statsKnown ? 'active producers' : statsGap} />
      </section>

      <FilterBar
        className="mb-3"
        search={{ value: q, onChange: setQ, placeholder: 'Search titles, descriptions, targets…', label: 'Search notifications' }}
        facets={FACETS}
        values={values}
        onValuesChange={onValuesChange}
        loading={feed.isLoading && !items.length}
        refreshing={feed.isFetching && items.length > 0}
        summary={total ? `${total.toLocaleString()} ${total === 1 ? 'notification' : 'notifications'}` : undefined}
        actions={
          selected.size ? (
            <div className="flex items-center gap-1.5 text-[12px]">
              <span className="text-content-muted">{selected.size} selected</span>
              <Button size="sm" variant="secondary" onClick={() => bulk('read')}>Mark read</Button>
              <Button size="sm" variant="secondary" onClick={() => bulk('dismiss')}>Dismiss</Button>
              <button type="button" onClick={() => setSelected(new Set())} className="text-content-subtle hover:text-content">clear</button>
            </div>
          ) : undefined
        }
      />

      {/* list */}
      <div className="overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-sm">
        {feed.isLoading && !items.length ? (
          <div className="divide-y divide-edge-subtle">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="flex gap-3 px-4 py-3"><div className="skeleton-shimmer h-8 w-8 rounded-lg" /><div className="flex-1 space-y-1.5"><div className="skeleton-shimmer h-3 w-1/2 rounded" /><div className="skeleton-shimmer h-2.5 w-3/4 rounded" /></div></div>
            ))}
          </div>
        ) : feed.isError && !feed.data ? (
          // The banner above names the failure; an empty list here would claim
          // there is nothing to read.
          <EmptyState
            bare
            tone="error"
            title="Notifications unavailable"
            description={`Couldn't reach /api/notifications${feed.error instanceof Error ? ` (${feed.error.message})` : ''}, so nothing is listed.`}
            action={<Button size="sm" variant="secondary" onClick={() => void feed.refetch()} loading={feed.isFetching}>Try again</Button>}
          />
        ) : feed.data?.persisted === false ? (
          // No database: nothing is recorded, so an empty list is not "caught
          // up" — it is a feed that does not exist yet.
          <EmptyState
            bare
            title="Notifications aren't being recorded"
            description="Connect the console database (DATABASE_URL) and operations, insights and Assist outcomes will be kept here."
          />
        ) : items.length === 0 ? (
          <EmptyState bare title={q || kind || source || unread ? 'Nothing matches' : "You're all caught up"} description={q || kind || source || unread ? 'Try loosening the filters.' : 'Operations, insights and Assist outcomes will show up here as they happen.'} />
        ) : (
          grouped.map(([day, list]) => (
            <section key={day}>
              <div className="sticky top-0 z-10 border-b border-edge-subtle bg-surface-raised/95 px-4 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-content-subtle backdrop-blur">{day}</div>
              <ul className="divide-y divide-edge-subtle">
                {list.map((n) => (
                  <NotificationCard
                    key={n.id}
                    n={n}
                    selected={selected.has(n.id)}
                    onSelect={() => toggle(n.id)}
                    onRead={() => api.markRead(n.id)}
                    onDismiss={() => api.dismiss(n.id)}
                    onAsk={n.prompt ? () => { api.markRead(n.id); ai.ask({ prompt: n.prompt, title: n.title }) } : undefined}
                    onTicket={canOpenSupportTicket(n) ? () => openTicket(n) : undefined}
                    ticketPending={ticket.isPending && ticket.variables === n.id}
                  />
                ))}
              </ul>
            </section>
          ))
        )}
        {total > PAGE_SIZE ? (
          <div className="flex items-center justify-between gap-3 border-t border-edge-subtle bg-surface-raised px-4 py-2 text-[12px] text-content-muted">
            <span>Showing {page * PAGE_SIZE + 1}–{Math.min((page + 1) * PAGE_SIZE, total)} of {total.toLocaleString()}</span>
            <div className="flex items-center gap-1">
              <Button size="sm" variant="secondary" onClick={() => setPage((p) => p - 1)} disabled={page === 0}>Previous</Button>
              <span className="px-2 font-mono text-[11px]">{page + 1} / {pageCount}</span>
              <Button size="sm" variant="secondary" onClick={() => setPage((p) => p + 1)} disabled={page + 1 >= pageCount}>Next</Button>
            </div>
          </div>
        ) : null}
      </div>
      </>
      )}
      </TabPanel>
    </>
  )
}

/* ─────────── card ─────────── */

export function NotificationCard({
  n,
  selected,
  onSelect,
  onRead,
  onDismiss,
  onAsk,
  onTicket,
  ticketPending = false,
  compact = false,
}: {
  n: Notification
  selected?: boolean
  onSelect?(): void
  onRead(): void
  onDismiss(): void
  onAsk?(): void
  /** "Create support ticket" — shown for platform failures with no ticket yet. */
  onTicket?(): void
  ticketPending?: boolean
  compact?: boolean
}) {
  const tone = notificationTone(n.kind)
  const external = n.href?.startsWith('http')
  const target = n.href && !external ? routeTarget(n.href) : null
  return (
    <li className={cn('group relative flex gap-3 px-4 transition-colors hover:bg-surface-sunken/40', compact ? 'py-2.5' : 'py-3')}>
      {onSelect ? (
        <input type="checkbox" checked={!!selected} onChange={onSelect} aria-label="Select notification" className="mt-2 h-4 w-4 shrink-0 accent-brand-600" />
      ) : null}
      <span className={cn('mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg', tone.bg, tone.text)}><KindIcon kind={n.kind} /></span>
      <div className="min-w-0 flex-1">
        <div className="flex items-start gap-2">
          <div className={cn('min-w-0 flex-1 text-[13px] leading-snug', n.read ? 'text-content-muted' : 'font-semibold text-content')}>
            {n.href ? (
              external
                ? <a href={n.href} target="_blank" rel="noreferrer" onClick={onRead} className="hover:underline">{n.title} ↗</a>
                : target
                ? <Link to={target.to as never} search={target.search as never} onClick={onRead} className="hover:underline">{n.title}</Link>
                : <button type="button" onClick={onRead} className="text-left">{n.title}</button>
            ) : (
              <button type="button" onClick={onRead} className="text-left">{n.title}</button>
            )}
          </div>
          {!n.read ? <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-brand-500" aria-label="Unread" /> : null}
        </div>
        {n.description ? <p className={cn('mt-0.5 text-[12px] leading-relaxed text-content-muted', compact ? 'line-clamp-1' : 'line-clamp-2')}>{n.description}</p> : null}
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-content-subtle">
          <span>{formatRelative(n.at)}</span>
          {n.source ? <span className="rounded bg-surface-sunken px-1.5 py-0.5">{NOTIFICATION_SOURCE_LABEL[n.source] ?? n.source}</span> : null}
          <span className={cn('rounded px-1.5 py-0.5', tone.bg, tone.text)}>{NOTIFICATION_KIND_LABEL[n.kind]}</span>
          {n.severity && (n.severity === 'high' || n.severity === 'critical') ? <span className="rounded bg-rose-50 px-1.5 py-0.5 font-medium text-rose-700 dark:bg-rose-500/10 dark:text-rose-300">{n.severity}</span> : null}
          {n.target ? <span className="truncate font-mono">{n.target.type}/{n.target.label}</span> : null}
          {n.actor && n.source === 'workspace' ? <span>by {n.actor.label}</span> : null}
          {n.ticket?.url || n.ticket?.key ? (
            n.ticket.url
              ? <a href={n.ticket.url} target="_blank" rel="noreferrer" className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono hover:underline" title="Plane support ticket">{n.ticket.key ?? 'ticket'}{n.ticket.state === 'resolved' ? ' · resolved' : ''} ↗</a>
              : <span className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono">{n.ticket.key}</span>
          ) : null}
          {onTicket ? (
            <button type="button" onClick={onTicket} disabled={ticketPending} className="ml-auto inline-flex items-center gap-1 rounded-md border border-edge-default px-2 py-0.5 font-medium text-content-muted hover:bg-surface-sunken disabled:opacity-60">{ticketPending ? 'Creating ticket…' : 'Create support ticket'}</button>
          ) : null}
          {onAsk ? (
            <button type="button" onClick={onAsk} className={cn(!onTicket && 'ml-auto', 'inline-flex items-center gap-1 rounded-md bg-brand-50 px-2 py-0.5 font-medium text-brand-700 hover:bg-brand-100 dark:bg-brand-500/10 dark:text-brand-300 dark:hover:bg-brand-500/15')}><IconSpark /> Ask Adhar AI</button>
          ) : null}
        </div>
      </div>
      <button type="button" onClick={onDismiss} aria-label="Dismiss" title="Dismiss" className="absolute right-2 top-2 flex h-6 w-6 items-center justify-center rounded text-content-subtle opacity-0 transition-opacity hover:bg-surface-raised hover:text-content group-hover:opacity-100"><IconX /></button>
    </li>
  )
}

/* ─────────── bits ─────────── */

function Stat({ label, value, sub, tone, onClick, active = false }: { label: string; value: number | string; sub?: string; tone?: 'brand' | 'violet' | 'rose'; onClick?(): void; active?: boolean }) {
  const cls = tone === 'brand' ? 'text-brand-700 dark:text-brand-300' : tone === 'violet' ? 'text-violet-700 dark:text-violet-300' : tone === 'rose' ? 'text-rose-700 dark:text-rose-300' : 'text-content'
  const Tag = onClick ? 'button' : 'div'
  return (
    <Tag
      type={onClick ? 'button' : undefined}
      onClick={onClick}
      aria-pressed={onClick ? active : undefined}
      title={onClick ? (active ? 'Clear this filter' : `Filter to ${label.toLowerCase()}`) : undefined}
      className={cn(
        'rounded-xl border bg-surface-raised px-3 py-2.5 text-left shadow-sm transition-colors',
        active ? 'border-brand-400 ring-1 ring-brand-400 dark:border-brand-500/60 dark:ring-brand-500/60' : 'border-edge-default',
        onClick && !active && 'hover:border-edge-strong',
      )}
    >
      <div className="text-[10px] font-semibold uppercase tracking-[0.08em] text-content-subtle">{label}</div>
      <div className={cn('mt-1 font-mono text-[20px] font-semibold tabular-nums leading-none', cls)}>{value}</div>
      {sub ? <div className="mt-1 truncate text-[10px] text-content-muted">{sub}</div> : null}
    </Tag>
  )
}

export function KindIcon({ kind }: { kind: NotificationKind }) {
  const p = { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true }
  switch (kind) {
    case 'success': return <svg {...p}><path d="M20 6 9 17l-5-5" /></svg>
    case 'error': return <svg {...p}><circle cx="12" cy="12" r="9" /><path d="M12 8v4M12 16h.01" /></svg>
    case 'warning': return <svg {...p}><path d="m21.73 18-8-14a2 2 0 0 0-3.46 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" /><path d="M12 9v4M12 17h.01" /></svg>
    case 'insight': return <svg {...p} fill="currentColor" stroke="none"><path d="M12 2l1.9 5.6L19.5 9l-5.6 1.9L12 16.5l-1.9-5.6L4.5 9l5.6-1.4L12 2z" /></svg>
    default: return <svg {...p}><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></svg>
  }
}

const I = ({ children, size = 13 }: { children: ReactNode; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden className="shrink-0">{children}</svg>
)
const IconInfo = () => <I><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></I>
const IconCheck = () => <I><path d="M20 6 9 17l-5-5" /></I>
const IconX = () => <I size={12}><path d="M18 6 6 18M6 6l12 12" /></I>
const IconSpark = () => <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden className="shrink-0"><path d="M12 2l1.9 5.6L19.5 9l-5.6 1.9L12 16.5l-1.9-5.6L4.5 9l5.6-1.4L12 2z" /></svg>
