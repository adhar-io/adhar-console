import { type ReactNode, useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Button, EmptyState, PageActions, RefreshButton, Select, TabPanel, Tabs, usePlaneWorkspace, useToast } from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import type { plane } from '@adhar/api-clients'
import { planeError, useUpdateIssue } from '../data/plane.ts'
import { classifyError, useMe, useProjectsData, useScopeProjects } from '../data/insights-data.ts'
import { useDrill } from '../data/insights-drill.ts'
import { DAY, dueText, endOfDay, groupByDue, isOpen, isOverdue, startOfDay, toMs, type WorkItem } from '../data/insights-math.ts'
import { OPEN_CATEGORIES, useDefineParams, useSetDefineParams } from '../data/insights-nav.ts'
import { MENTION_SCAN_LIMIT, useMentionScan, useRecentlyViewed, useWatchList } from '../data/my-work.ts'
import { useAllPages } from '../data/pages-store.ts'
import { EmptyIcon, type EmptyGlyph } from '../components/empty-icon.tsx'
import { SearchInput } from '../components/list-toolbar.tsx'
import { ConsoleSideBadge, Loading, PriorityMark, SourceNote } from '../components/insights-ui.tsx'
import { IconList } from '../components/work-ui.tsx'

/**
 * My Work — a personal inbox across every project (capped), matched to the
 * signed-in console user's Plane account by email.
 */

type Tab = 'assigned' | 'due' | 'mentioned' | 'watching' | 'recent' | 'reported'
const TAB_IDS: Tab[] = ['assigned', 'due', 'mentioned', 'watching', 'recent', 'reported']

const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3, none: 4 }

const LIST = 'divide-y divide-edge-subtle overflow-hidden rounded-xl bg-surface-raised shadow-sm'

export function MyWork() {
  const params = useDefineParams()
  const setParams = useSetDefineParams()
  const tab = (TAB_IDS.includes(params.tab as Tab) ? params.tab : 'assigned') as Tab
  const setTab = (t: Tab) => setParams({ tab: t === 'assigned' ? undefined : t })
  const scope = useScopeProjects('all')
  const data = useProjectsData(scope.projects)
  const me = useMe()
  const watch = useWatchList()
  const recent = useRecentlyViewed()
  const qc = useQueryClient()
  const now = useMemo(() => Date.now(), [data.updatedAt])
  const [scan, setScan] = useState(false)
  const [search, setSearch] = useState('')
  const [project, setProject] = useState('')
  const mentions = useMentionScan(data.items, me.planeId, me.member?.member?.display_name ?? me.member?.display_name, scan, now)
  const drill = useDrill(scope.projects)
  const pagesQ = useAllPages()
  const myNames = [me.member?.member?.display_name, me.member?.display_name, me.user?.name, me.user?.name?.replace(/\s+/g, ''), me.user?.email?.split('@')[0]]
    .filter((n): n is string => !!n)
    .map((n) => n.toLowerCase())
  const pageMentions = (pagesQ.data ?? []).filter((p) => !p.archived && (p.mentions ?? []).some((m) => myNames.includes(m.toLowerCase())))

  const mine = me.planeId ? data.items.filter((i) => isOpen(i) && i.assignees.includes(me.planeId!)) : []
  const weekEnd = endOfDay(startOfDay(now) + (7 - new Date(now).getUTCDay()) * DAY)
  const due = mine.filter((i) => {
    const d = toMs(i.targetDate)
    return d !== undefined && d <= weekEnd
  })
  const overdue = mine.filter((i) => isOverdue(i, now))
  const reported = me.planeId ? data.items.filter((i) => isOpen(i) && i.createdBy === me.planeId) : []
  const byId = new Map(data.items.map((i) => [i.id, i]))
  const watching = (watch.data ?? []).map((w) => byId.get(w.id)).filter((i): i is WorkItem => !!i)
  const recentItems = recent.map((r) => byId.get(r.id)).filter((i): i is WorkItem => !!i)

  const err = data.errors[0] ? classifyError(data.errors[0]) : null

  if (!me.user) return <EmptyState icon={<EmptyIcon name="members" />} title="Sign in to see your work" description="My Work lists what is assigned to you, due soon and followed by you across every project." />

  const loading = data.isLoading && !data.items.length
  const refresh = () => qc.invalidateQueries({ queryKey: ['plane', 'issues-lite'] })
  const projectName = new Map(scope.projects.map((p) => [p.id, p.name]))

  const tabs = [
    { id: 'assigned' as const, label: 'Assigned', badge: mine.length || undefined },
    { id: 'due' as const, label: 'Due this week', badge: due.length ? { kind: overdue.length ? 'failed' as const : 'degraded' as const, value: due.length } : undefined },
    { id: 'mentioned' as const, label: 'Mentioned', badge: (mentions.data?.length ?? 0) + pageMentions.length || undefined },
    { id: 'watching' as const, label: 'Watching', badge: watching.length || undefined },
    { id: 'recent' as const, label: 'Recently viewed' },
    { id: 'reported' as const, label: 'Reported by me', badge: reported.length || undefined },
  ]

  const sorted = (xs: WorkItem[]) => [...xs].sort((a, b) => (PRIORITY_RANK[a.priority] ?? 5) - (PRIORITY_RANK[b.priority] ?? 5) || (a.targetDate ?? '9999').localeCompare(b.targetDate ?? '9999'))

  // One list per tab; the search and project filter narrow whichever is showing.
  const source: Record<Exclude<Tab, 'mentioned'>, WorkItem[]> = { assigned: sorted(mine), due: sorted(due), watching, recent: recentItems, reported: sorted(reported) }
  const current = tab === 'mentioned' ? [] : source[tab]
  const needle = search.trim().toLowerCase()
  const shown = current.filter((i) => (!project || i.project === project) && (!needle || i.name.toLowerCase().includes(needle) || i.key.toLowerCase().includes(needle)))
  const projectsHere = [...new Set(current.map((i) => i.project))]
  const filtered = shown.length !== current.length
  const clearFilters = () => {
    setSearch('')
    setProject('')
  }

  const browse = <Button size="sm" onClick={() => drill.open('issues', {})}>Browse issues</Button>
  // A tab that needs a Plane identity explains the missing one instead of reading as "nothing to do".
  const notMember = me.unmatched
    ? (
      <EmptyState
        icon={<EmptyIcon name="members" />}
        title="You aren’t a Plane member yet"
        description={`No Plane member has your console email (${me.user.email}). Open Plane once and sign in with Keycloak — that adds you to the workspace, and your work appears here.`}
      />
    )
    : null

  const empties: Record<Exclude<Tab, 'mentioned'>, { icon: EmptyGlyph; title: string; description: string; action?: ReactNode }> = {
    assigned: { icon: 'inbox', title: 'Nothing is assigned to you', description: 'Open work items assigned to your Plane account show up here, most urgent first.', action: browse },
    due: {
      icon: 'sprint',
      title: 'Nothing due this week',
      description: 'Items assigned to you with a due date up to Sunday, and anything already overdue, show up here.',
      action: mine.length ? <Button size="sm" onClick={() => setTab('assigned')}>See everything assigned</Button> : browse,
    },
    watching: { icon: 'view', title: 'You’re not watching anything', description: 'Press the star on any item to follow it here, whoever it is assigned to.', action: browse },
    recent: { icon: 'page', title: 'Nothing viewed yet', description: 'Issues you open from Define’s dashboard, My Work or Reports in this browser are kept here.', action: browse },
    reported: { icon: 'issues', title: 'No open items reported by you', description: 'Items created by your Plane account show up here. Items created through the console are recorded under the platform’s API key.', action: browse },
  }

  const list = (t: Exclude<Tab, 'mentioned'>) => {
    if (loading) return <ListSkeleton />
    if (err && !data.items.length) {
      return <EmptyState tone="error" title="Couldn’t load your work" description={err.message} action={<Button size="sm" variant="primary" onClick={refresh}>Try again</Button>} />
    }
    if (notMember && (t === 'assigned' || t === 'due' || t === 'reported')) return notMember
    if (!current.length) {
      const e = empties[t]
      return <EmptyState icon={<EmptyIcon name={e.icon} />} title={e.title} description={e.description} action={e.action} />
    }
    const rows = (xs: WorkItem[]) => (
      <ul className={LIST}>
        {xs.map((i) => (
          <InboxRow key={i.id} item={i} now={now} watch={watch} states={data.states.filter((s) => s.project === i.project)} project={scope.projects.length > 1 ? projectName.get(i.project) : undefined} />
        ))}
      </ul>
    )
    return (
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput value={search} onChange={setSearch} placeholder="Search your work…" />
          {projectsHere.length > 1
            ? (
              <Select
                aria-label="Project"
                value={project}
                onChange={(e) => setProject(e.target.value)}
                options={[{ value: '', label: 'All projects' }, ...projectsHere.map((id) => ({ value: id, label: projectName.get(id) ?? 'Project' }))]}
                className="h-8 py-1 text-sm"
              />
            )
            : null}
          {t === 'watching' ? <span className="ml-auto"><ConsoleSideBadge label="Kept by the console" /></span> : null}
        </div>
        {!shown.length
          ? <EmptyState compact title="No matches" description="Nothing here matches the search or project." action={filtered ? <Button size="sm" onClick={clearFilters}>Clear filters</Button> : undefined} />
          : t === 'assigned'
          // The assigned list is the long one: split it by how soon each item is due.
          ? groupByDue(shown, now, weekEnd).map((g) => (
            <section key={g.id} className="space-y-2">
              <h3 className="flex items-center gap-2 text-xs font-semibold text-content-muted">
                <span className={cn('size-1.5 rounded-full', g.id === 'overdue' ? 'bg-rose-500' : g.id === 'week' ? 'bg-amber-400' : 'bg-slate-400')} aria-hidden />
                {g.label}
                <span className="rounded-full bg-surface-sunken px-1.5 text-[11px] font-medium tabular-nums text-content-subtle">{g.items.length}</span>
              </h3>
              {rows(g.items)}
            </section>
          ))
          : rows(shown)}
      </div>
    )
  }

  return (
    <div className="space-y-5">
      {/* Header actions: the primary one last, on the far right. */}
      <PageActions>
        <RefreshButton onClick={refresh} busy={data.isFetching} />
        {mine.length
          ? (
            <Button variant="primary" leading={<IconList size={14} />} onClick={() => drill.issues({ assignee: 'me', statusCategory: OPEN_CATEGORIES })}>
              Open in Issues
            </Button>
          )
          : null}
      </PageActions>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Assigned" value={mine.length} loading={loading} active={tab === 'assigned'} onClick={() => setTab('assigned')} hint="open items" />
        <Stat label="Due this week" value={due.length - overdue.length} loading={loading} active={false} onClick={() => setTab('due')} hint="up to Sunday" />
        <Stat label="Overdue" value={overdue.length} loading={loading} active={false} onClick={() => setTab('due')} hint={overdue.length ? 'past their due date' : 'nothing late'} alert={overdue.length > 0} />
        <Stat label="Watching" value={watching.length} loading={loading || watch.isLoading} active={tab === 'watching'} onClick={() => setTab('watching')} hint="followed items" />
      </div>

      {err && data.items.length ? <SourceNote kind={err.kind} message={err.message} /> : null}
      {scope.capped ? <SourceNote kind="other" title="Large workspace" message={`My Work reads the first ${scope.projects.length} of ${scope.total} projects.`} /> : null}

      <Tabs tabs={tabs} value={tab} onChange={setTab} ariaLabel="My work" />

      <TabPanel className="space-y-4">
        {tab === 'watching' && watch.error ? <SourceNote {...classifyError(watch.error)} /> : null}
        {tab !== 'mentioned' ? list(tab) : null}
        {tab === 'mentioned'
          ? notMember ?? (
            <div className="space-y-5">
              {pageMentions.length
                ? (
                  <section className="space-y-2">
                    <h3 className="text-xs font-semibold text-content-muted">In pages</h3>
                    <ul className={LIST}>
                      {pageMentions.map((p) => (
                        <li key={p.id}>
                          <button type="button" onClick={() => drill.open('pages', { page: p.id, project: p.project })} className="flex w-full items-baseline gap-2 px-4 py-3 text-left transition-colors hover:bg-surface-hover/60">
                            <span className="truncate text-sm font-medium text-content">{p.title}</span>
                            <span className="ml-auto shrink-0 text-xs text-content-subtle">{p.updatedByName ? `${p.updatedByName} · ` : ''}{formatRelative(p.updatedAt)}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </section>
                )
                : null}
              <section className="space-y-2">
                <h3 className="text-xs font-semibold text-content-muted">In Plane comments</h3>
                {!scan
                  ? (
                    <EmptyState
                      icon={<EmptyIcon name="members" />}
                      title={mentions.candidates ? 'Scan recent comments for mentions' : 'No recent comments to scan'}
                      description={`Plane's public API has no mention feed. A scan reads the comments of the ${Math.min(MENTION_SCAN_LIMIT, mentions.candidates)} most recently updated issues (last 14 days), one request each, from the console's shared Plane budget.`}
                      action={<Button variant="primary" size="sm" disabled={!me.planeId || !mentions.candidates} onClick={() => setScan(true)}>Scan {mentions.candidates} recent issue{mentions.candidates === 1 ? '' : 's'}</Button>}
                    />
                  )
                  : mentions.isFetching
                  ? <Loading progress label={`Scanning comments… ${mentions.scanned}/${mentions.candidates}`} />
                  : mentions.error
                  ? <EmptyState tone="error" title="Couldn’t scan comments" description={classifyError(mentions.error).message} />
                  : !mentions.data?.length
                  ? <EmptyState icon={<EmptyIcon name="members" />} title="No mentions of you" description="None of the scanned comments mention you." />
                  : (
                    <ul className={LIST}>
                      {mentions.data.map((h) => (
                        <li key={h.comment.id}>
                          <button type="button" onClick={() => drill.item(h.item)} className="block w-full px-4 py-3 text-left transition-colors hover:bg-surface-hover/60">
                            <div className="flex items-baseline gap-2">
                              {h.item.key ? <span className="font-mono text-[11px] font-semibold text-content-subtle">{h.item.key}</span> : null}
                              <span className="truncate text-sm font-medium text-content">{h.item.name}</span>
                              <span className="ml-auto shrink-0 text-xs text-content-subtle">{formatRelative(h.comment.created_at)}</span>
                            </div>
                            <p className="mt-1 line-clamp-2 text-xs text-content-muted">
                              <span className="font-medium">{h.comment.actor_detail?.display_name ?? 'Someone'}:</span> {(h.comment.comment_stripped ?? h.comment.comment_html ?? '').replace(/<[^>]+>/g, ' ')}
                            </p>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
              </section>
            </div>
          )
          : null}
      </TabPanel>
    </div>
  )
}

/** One headline count; pressing it opens the list behind the number. */
function Stat({ label, value, hint, loading, active, alert, onClick }: { label: string; value: number; hint: string; loading: boolean; active: boolean; alert?: boolean; onClick(): void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        'rounded-xl bg-surface-raised p-4 text-left shadow-sm transition-colors duration-150 hover:bg-surface-hover/60',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40',
      )}
    >
      <div className="text-xs font-medium text-content-muted">{label}</div>
      <div className="mt-1 flex items-baseline gap-2">
        {loading
          ? <span className="my-1 h-6 w-10 animate-pulse rounded bg-surface-sunken" aria-label="Loading" />
          : <span className="text-2xl font-semibold tabular-nums tracking-tight text-content">{value}</span>}
        {alert && !loading ? <span className="size-1.5 -translate-y-1 rounded-full bg-rose-500" aria-hidden /> : null}
      </div>
      <div className="mt-0.5 truncate text-xs text-content-subtle">{hint}</div>
    </button>
  )
}

function ListSkeleton() {
  return (
    <ul className={LIST} aria-busy="true" aria-label="Loading your work">
      {[72, 56, 64, 48, 60].map((w, k) => (
        <li key={k} className="flex items-center gap-3 px-4 py-3.5">
          <span className="size-4 animate-pulse rounded bg-surface-sunken" />
          <span className="h-3 animate-pulse rounded bg-surface-sunken" style={{ width: `${w}%` }} />
          <span className="ml-auto h-6 w-24 animate-pulse rounded bg-surface-sunken" />
        </li>
      ))}
    </ul>
  )
}

function Star({ on }: { on: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill={on ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.75" strokeLinejoin="round" aria-hidden>
      <path d="m12 3 2.7 5.6 6.1.8-4.5 4.3 1.1 6.1L12 16.9l-5.4 2.9 1.1-6.1L3.2 9.4l6.1-.8L12 3Z" />
    </svg>
  )
}

function InboxRow({ item, now, watch, states, project }: { item: WorkItem; now: number; watch: ReturnType<typeof useWatchList>; states: plane.State[]; project?: string }) {
  const update = useUpdateIssue(item.project)
  const qc = useQueryClient()
  const slug = usePlaneWorkspace()
  const toast = useToast()
  const drill = useDrill([])
  const overdue = isOverdue(item, now)
  const watched = watch.ids.has(item.id)
  const due = dueText(item, now)
  const setState = (state: string) => {
    if (state === item.state) return
    // Optimistic: patch the shared lite list so every insight view moves at once.
    const key = ['plane', 'issues-lite', slug, item.project]
    const prev = qc.getQueryData<plane.Issue[]>(key)
    qc.setQueryData<plane.Issue[]>(key, (old) => old?.map((x) => (x.id === item.id ? { ...x, state } : x)))
    update.mutate({ id: item.id, patch: { state } }, {
      onSuccess: () => {
        toast.success(`${item.key || 'Item'} moved to ${states.find((s) => s.id === state)?.name ?? 'new state'}`)
        qc.invalidateQueries({ queryKey: key })
      },
      onError: (e) => {
        qc.setQueryData(key, prev)
        toast.error("Couldn't change the state", { description: planeError(e) })
      },
    })
  }
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5 transition-colors hover:bg-surface-hover/50">
      <button
        type="button"
        aria-label={watched ? 'Stop watching' : 'Watch'}
        aria-pressed={watched}
        title={watched ? 'Stop watching' : 'Watch'}
        onClick={() => watch.toggle.mutate(item, { onError: (e) => toast.error("Couldn't update your watch list", { description: classifyError(e).message }) })}
        className={cn('-m-1 rounded p-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40', watched ? 'text-amber-500' : 'text-content-subtle hover:text-content')}
      >
        <Star on={watched} />
      </button>
      <button type="button" onClick={() => drill.item(item)} className="group flex min-w-0 flex-1 basis-56 flex-col text-left">
        <span className="flex min-w-0 items-center gap-2">
          {item.key ? <span className="shrink-0 font-mono text-[11px] font-semibold text-content-subtle">{item.key}</span> : null}
          <span className="truncate text-sm font-medium text-content group-hover:underline">{item.name}</span>
        </span>
        {project ? <span className="truncate text-xs text-content-subtle">{project}</span> : null}
      </button>
      <PriorityMark p={item.priority} />
      {due ? <span title={item.targetDate} className={cn('text-xs tabular-nums', overdue ? 'font-medium text-rose-700 dark:text-rose-300' : 'text-content-muted')}>{due}</span> : null}
      <Select
        aria-label={`State of ${item.key || item.name}`}
        value={item.state}
        disabled={update.isPending || !states.length}
        onChange={(e) => setState(e.target.value)}
        options={states.map((s) => ({ value: s.id, label: s.name }))}
        className="h-8 py-1 text-xs"
      />
    </li>
  )
}
