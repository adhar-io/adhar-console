import { useMemo, useState } from 'react'
import { EmptyIcon } from '../components/empty-icon.tsx'
import {
  Button,
  type Column,
  DataTable,
  EmptyState,
  FilterBar,
  PageActions,
  StatusBadge,
  VIEW_ICONS,
  useOptionalUser,
  useToast,
  useToolPublicUrl,
  IconPlus,
} from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import type { plane } from '@adhar/api-clients'
import { useArchiveProject, useProjects } from '../data/plane.ts'
import { ArchivedSection } from '../components/archived-section.tsx'
import { DeleteProjectModal } from '../components/project-admin.tsx'
import { usePortfolio } from '../data/planning-plane.ts'
import { type ProjectMeta, storeError, usePatchProjectMeta, useProjectMetas } from '../data/planning-store.ts'
import { daysLeft, deriveHealth, effectiveHealth, type Health, isBugLabel, isOpen, isOverdue, toMs } from '../data/planning-model.ts'
import { usePlanningParams, useSetPlanningParams } from '../data/planning-nav.ts'
import { hashHue, ProjectMark } from '../components/project-picker.tsx'
import { coverImageUrl } from '../data/project-cover.ts'
import { CreateProjectModal } from '../components/create-forms.tsx'
import { ProjectDetail } from '../components/project-detail.tsx'
import { Avatar, HealthBadge, Loading, Meter, type Person, ProblemState, usePeople } from '../components/planning-ui.tsx'

/**
 * Projects — the portfolio. Every Plane project with derived health (overdue
 * work, active-sprint pace; a manual override wins), lead, members, progress,
 * active sprint, open bugs and last activity — as cards, a compact list, a
 * health board or a table, with health / lead / "show only" filters and sorts
 * that live in the URL.
 *
 * Every Plane project is always listed — the console's team lens never
 * narrows Plane. Cards lead with the project's Plane cover image (through
 * the console's Plane proxy), falling back to a tinted gradient.
 */

interface Props {
  activeId?: string
  onPick(id: string): void
  onOpenDetails?(id: string): void
}

export interface PortfolioRow {
  project: plane.Project
  health: Health
  overridden: boolean
  reasons: string[]
  total: number
  done: number
  open: number
  overdue: number
  bugs: number
  activeSprint?: plane.Cycle
  lastActivity?: string
  loaded: boolean
}

export function Projects({ activeId, onPick }: Props) {
  const projects = useProjects()
  const metas = useProjectMetas()
  const params = usePlanningParams()
  const setParams = useSetPlanningParams()
  const planeBase = useToolPublicUrl('plane')
  const { people } = usePeople()
  const [search, setSearch] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [archivedOpen, setArchivedOpen] = useState(false)
  const [deleting, setDeleting] = useState<plane.Project | null>(null)
  const restore = useArchiveProject()
  const me = (useOptionalUser()?.email ?? '').toLowerCase()
  const patchMeta = usePatchProjectMeta()
  const toast = useToast()
  const toggleStar = (id: string, on: boolean) =>
    patchMeta.mutate({ id, fn: (cur) => ({ ...(cur ?? {}), starredBy: on ? [...new Set([...(cur?.starredBy ?? []), me])] : (cur?.starredBy ?? []).filter((x) => x !== me) }) }, { onError: (e) => toast.error(storeError(e)) })
  const layout: Layout = LAYOUTS.includes(params.layout as Layout) ? params.layout as Layout : 'cards'
  const sort: SortKey = SORTS.some((x) => x.value === params.psort) ? params.psort as SortKey : 'starred'
  const listParam = (v?: string) => (v ? v.split(',').filter(Boolean) : [])
  const healthSel = listParam(params.health)
  const leadSel = listParam(params.lead)
  const showSel = listParam(params.show)

  const all = useMemo(() => (projects.data ?? []).filter((p) => !p.archived_at), [projects.data])
  const archived = useMemo(() => (projects.data ?? []).filter((p) => p.archived_at), [projects.data])
  const metaById = useMemo(() => new Map((metas.data ?? []).map((d) => [d.id, d.data] as const)), [metas.data])

  const ids = useMemo(() => all.map((p) => p.id), [all])
  const portfolio = usePortfolio(ids, { labels: true })

  const starred = useMemo(() => new Set(me ? all.filter((p) => metaById.get(p.id)?.starredBy?.includes(me)).map((p) => p.id) : []), [all, metaById, me])
  const rows: PortfolioRow[] = useMemo(() => all.map((p) => buildRow(p, portfolio, metaById.get(p.id))), [all, portfolio, metaById])
  const f = search.trim().toLowerCase()
  const shown = sortRows(
    rows.filter((r) =>
      (!healthSel.length || (r.loaded && healthSel.includes(r.health))) &&
      (!leadSel.length || leadSel.includes(r.project.project_lead ?? '_none')) &&
      showSel.every((s) => SHOW_ONLY[s]?.test(r, starred) ?? true) &&
      (!f || r.project.name.toLowerCase().includes(f) || r.project.identifier.toLowerCase().includes(f) || (r.project.description_text ?? '').toLowerCase().includes(f))
    ),
    sort,
    starred,
  )
  const counts = { 'on-track': 0, 'at-risk': 0, 'off-track': 0 } as Record<Health, number>
  for (const r of rows) if (r.loaded) counts[r.health]++
  const leadCounts = new Map<string, number>()
  for (const r of rows) leadCounts.set(r.project.project_lead ?? '_none', (leadCounts.get(r.project.project_lead ?? '_none') ?? 0) + 1)
  const card = (r: PortfolioRow, compact?: boolean) => <ProjectCard key={r.project.id} compact={compact} row={r} cover={coverImageUrl(r.project, planeBase)} lead={people.get(r.project.project_lead ?? '')} active={r.project.id === activeId} onOpen={() => open(r.project.id)} onPick={() => onPick(r.project.id)} starred={starred.has(r.project.id)} onStar={me ? (on) => toggleStar(r.project.id, on) : undefined} />

  if (projects.isLoading) return <Loading variant="cards" label="Loading projects…" />
  if (projects.isError) return <ProblemState error={projects.error} onRetry={() => projects.refetch()} />

  const open = (id: string) => setParams({ pd: id, ptab: undefined }, { push: true })

  return (
    <div className="space-y-4">
      <FilterBar
        search={{ value: search, onChange: setSearch, placeholder: 'Search projects…', label: 'Search projects' }}
        facets={[
          {
            id: 'health',
            label: 'Health',
            kind: 'multi',
            options: [
              { value: 'on-track', label: 'On track', count: counts['on-track'] },
              { value: 'at-risk', label: 'At risk', count: counts['at-risk'] },
              { value: 'off-track', label: 'Off track', count: counts['off-track'] },
            ],
          },
          {
            id: 'show',
            label: 'Show only',
            kind: 'multi',
            options: Object.entries(SHOW_ONLY).filter(([k]) => k !== 'starred' || !!me).map(([value, o]) => ({ value, label: o.label, count: rows.filter((r) => o.test(r, starred)).length })),
          },
          {
            id: 'lead',
            label: 'Lead',
            kind: 'multi',
            collapsible: leadCounts.size > 6,
            options: [...leadCounts].map(([id, n]) => ({ value: id, label: id === '_none' ? 'No lead' : people.get(id)?.name ?? 'Unknown member', count: n })).sort((a, b) => a.label.localeCompare(b.label)),
          },
        ]}
        values={{ health: healthSel, show: showSel, lead: leadSel }}
        onValuesChange={(next) => setParams({ health: next.health?.join(',') || undefined, show: next.show?.join(',') || undefined, lead: next.lead?.join(',') || undefined })}
        sort={{ value: sort, onChange: (v) => setParams({ psort: v === 'starred' ? undefined : v }), options: SORTS }}
        view={{
          value: layout,
          onChange: (v) => setParams({ layout: v === 'cards' ? undefined : v }),
          options: [
            { value: 'cards', label: 'Cards', icon: VIEW_ICONS.grid },
            { value: 'list', label: 'List', icon: VIEW_ICONS.list },
            { value: 'board', label: 'Health board', icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinejoin="round" aria-hidden><rect x="3" y="3" width="5" height="16" rx="1.5" /><rect x="10" y="3" width="5" height="11" rx="1.5" /><rect x="17" y="3" width="4" height="7" rx="1.5" /></svg> },
            { value: 'table', label: 'Table', icon: VIEW_ICONS.table },
          ],
        }}
        loading={portfolio.loading && !rows.some((r) => r.loaded)}
        summary={rows.length ? <span aria-live="polite">{shown.length === rows.length ? `${rows.length} project${rows.length === 1 ? '' : 's'}` : `${shown.length} of ${rows.length} projects`}</span> : undefined}
      />
      <PageActions>
        <Button leading={<IconPlus />} variant="primary" onClick={() => setCreateOpen(true)}>New project</Button>
      </PageActions>

      {portfolio.error && !portfolio.loading ? <ProblemState compact error={portfolio.error} /> : null}

      {all.length === 0
        ? <EmptyState icon={<EmptyIcon name="folder" />} title="No projects yet" description="Create the first project to start planning work." action={<Button leading={<IconPlus />} variant="primary" size="sm" onClick={() => setCreateOpen(true)}>New project</Button>} />
        : shown.length === 0
        ? <EmptyState icon={<EmptyIcon name="folder" />} title="No matches" description="No project matches the search and filters." action={<Button size="sm" onClick={() => { setSearch(''); setParams({ health: undefined, show: undefined, lead: undefined }) }}>Clear filters</Button>} />
        : layout === 'table'
        ? <PortfolioTable rows={shown} people={people} activeId={activeId} onOpen={open} planeBase={planeBase} />
        : layout === 'list'
        ? <PortfolioList rows={shown} people={people} activeId={activeId} planeBase={planeBase} starred={starred} onOpen={open} onPick={onPick} onStar={me ? toggleStar : undefined} />
        : layout === 'board'
        ? (
          <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-3">
            {(['off-track', 'at-risk', 'on-track'] as Health[]).map((h) => {
              const col = shown.filter((r) => r.loaded && r.health === h)
              return (
                <section key={h} className="min-w-0 rounded-xl bg-surface-sunken/50 p-2.5">
                  <header className="mb-2.5 flex items-center justify-between px-1">
                    <HealthBadge health={h} />
                    <span className="text-[12px] tabular-nums text-content-muted">{col.length}</span>
                  </header>
                  {col.length ? <div className="space-y-3">{col.map((r) => card(r, true))}</div> : <p className="px-1 py-6 text-center text-[12px] text-content-subtle">No projects</p>}
                </section>
              )
            })}
          </div>
        )
        : <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">{shown.map((r) => card(r))}</div>}

      {archived.length
        ? (
          <ArchivedSection
            noun="project"
            open={archivedOpen}
            onToggle={() => setArchivedOpen((v) => !v)}
            loading={false}
            items={archived.map((p) => ({ id: p.id, name: p.name, archived_at: p.archived_at, meta: p.identifier }))}
            onRestore={(id) => restore.mutateAsync({ id, archive: false })}
            restoring={restore.isPending}
            onDelete={(id) => setDeleting(archived.find((p) => p.id === id) ?? null)}
          />
        )
        : null}
      {deleting ? <DeleteProjectModal project={deleting} onClose={() => setDeleting(null)} onDeleted={() => setDeleting(null)} /> : null}

      <CreateProjectModal open={createOpen} onClose={() => setCreateOpen(false)} onCreated={(p) => onPick(p.id)} />
      {params.pd
        ? (
          <ProjectDetail
            projectId={params.pd}
            onClose={() => setParams({ pd: undefined, ptab: undefined })}
            onSetActive={(id) => {
              onPick(id)
              setParams({ pd: undefined, ptab: undefined })
            }}
          />
        )
        : null}
    </div>
  )
}

type Layout = 'cards' | 'list' | 'board' | 'table'
const LAYOUTS: Layout[] = ['cards', 'list', 'board', 'table']
type SortKey = 'starred' | 'name' | 'health' | 'progress' | 'overdue' | 'activity' | 'open'
const SORTS: Array<{ value: SortKey; label: string }> = [
  { value: 'starred', label: 'Favourites first' },
  { value: 'name', label: 'Name' },
  { value: 'health', label: 'Health (worst first)' },
  { value: 'progress', label: 'Progress' },
  { value: 'overdue', label: 'Most overdue' },
  { value: 'open', label: 'Most open work' },
  { value: 'activity', label: 'Recent activity' },
]
const HEALTH_RANK: Record<Health, number> = { 'off-track': 0, 'at-risk': 1, 'on-track': 2 }

/** "Show only" toggles — each a predicate over a row. */
const SHOW_ONLY: Record<string, { label: string; test(r: PortfolioRow, starred: Set<string>): boolean }> = {
  starred: { label: 'Favourites', test: (r, s) => s.has(r.project.id) },
  sprint: { label: 'Active sprint', test: (r) => !!r.activeSprint },
  overdue: { label: 'Has overdue work', test: (r) => r.overdue > 0 },
  bugs: { label: 'Has open bugs', test: (r) => r.bugs > 0 },
  quiet: { label: 'Quiet 30+ days', test: (r) => !!r.lastActivity && Date.now() - Date.parse(r.lastActivity) > 30 * 86_400_000 },
}

export function sortRows(rows: PortfolioRow[], sort: SortKey, starred: Set<string>): PortfolioRow[] {
  const pct = (r: PortfolioRow) => (r.total ? r.done / r.total : 0)
  const by: Record<SortKey, (a: PortfolioRow, b: PortfolioRow) => number> = {
    // Favourites lead; the rest keep Plane's order.
    starred: (a, b) => Number(starred.has(b.project.id)) - Number(starred.has(a.project.id)),
    name: (a, b) => a.project.name.localeCompare(b.project.name),
    health: (a, b) => HEALTH_RANK[a.health] - HEALTH_RANK[b.health] || b.overdue - a.overdue,
    progress: (a, b) => pct(b) - pct(a),
    overdue: (a, b) => b.overdue - a.overdue,
    open: (a, b) => b.open - a.open,
    activity: (a, b) => (b.lastActivity ?? '').localeCompare(a.lastActivity ?? ''),
  }
  return [...rows].sort(by[sort])
}

function PortfolioList({ rows, people, activeId, planeBase, starred, onOpen, onPick, onStar }: {
  rows: PortfolioRow[]
  people: Map<string, Person>
  activeId?: string
  planeBase?: string
  starred: Set<string>
  onOpen(id: string): void
  onPick(id: string): void
  onStar?(id: string, on: boolean): void
}) {
  return (
    <ul className="divide-y divide-edge-subtle rounded-xl border border-edge-default bg-surface-raised">
      {rows.map((r) => {
        const p = r.project
        const pct = r.total ? Math.round((r.done / r.total) * 100) : 0
        const lead = people.get(p.project_lead ?? '')
        const on = starred.has(p.id)
        return (
          <li key={p.id} className="group flex items-center gap-3 px-3 py-2.5 hover:bg-surface-sunken/40">
            <button type="button" onClick={() => onOpen(p.id)} className="flex min-w-0 flex-1 items-center gap-3 text-left" aria-label={`Open ${p.name}`}>
              <CoverThumb project={p} src={coverImageUrl(p, planeBase)} />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2">
                  <span className="truncate text-[13px] font-medium text-content">{p.name}</span>
                  <span className="font-mono text-[10px] text-content-subtle">{p.identifier}</span>
                  {p.id === activeId ? <StatusBadge kind="info">Active</StatusBadge> : null}
                </span>
                <span className="block truncate text-[11px] text-content-subtle">
                  {lead ? lead.name : 'No lead'}
                  {r.activeSprint ? ` · ${r.activeSprint.name}` : ''}
                  {r.lastActivity ? ` · active ${formatRelative(r.lastActivity)}` : ''}
                </span>
              </span>
              <span className="hidden w-40 shrink-0 items-center gap-2 md:flex">
                <Meter value={pct} className="flex-1" label="Progress" />
                <span className="w-9 text-right text-[11px] tabular-nums text-content-muted">{r.loaded ? `${pct}%` : '—'}</span>
              </span>
              <span className="hidden w-44 shrink-0 justify-end gap-3 text-[11px] tabular-nums text-content-muted lg:flex">
                <span title="Open">{r.loaded ? r.open : '—'} open</span>
                <span className={cn(r.overdue ? 'text-amber-700 dark:text-amber-300' : '')} title="Overdue">{r.loaded ? r.overdue : '—'} late</span>
                <span className={cn(r.bugs ? 'text-amber-700 dark:text-amber-300' : '')} title="Open bugs">{r.loaded ? r.bugs : '—'} bugs</span>
              </span>
              <span className="w-24 shrink-0 text-right">{r.loaded ? <HealthBadge health={r.health} overridden={r.overridden} title={r.reasons.join(' · ')} /> : null}</span>
            </button>
            {p.id !== activeId
              ? <button type="button" onClick={() => onPick(p.id)} className="hidden shrink-0 rounded-md px-2 py-1 text-[11px] font-medium text-content-muted hover:bg-surface-sunken hover:text-content group-hover:inline-flex pointer-coarse:inline-flex">Set active</button>
              : null}
            {onStar
              ? (
                <button type="button" aria-pressed={on} aria-label={on ? `Remove ${p.name} from favourites` : `Add ${p.name} to favourites`} onClick={() => onStar(p.id, !on)} className={cn('grid size-7 shrink-0 place-items-center rounded-md hover:bg-surface-sunken', on ? 'text-amber-500' : 'text-content-subtle hover:text-content')}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill={on ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9L12 3Z" /></svg>
                </button>
              )
              : null}
          </li>
        )
      })}
    </ul>
  )
}

export function buildRow(project: plane.Project, portfolio: ReturnType<typeof usePortfolio>, meta?: ProjectMeta | null, now = Date.now()): PortfolioRow {
  const issues = portfolio.issues.get(project.id)
  const cycles = portfolio.cycles.get(project.id) ?? []
  const labels = portfolio.labels.get(project.id) ?? []
  const bugLabels = new Set(labels.filter((l) => isBugLabel(l.name)).map((l) => l.id))
  const items = issues ?? []
  const live = items.filter((i) => i.state_group !== 'cancelled')
  const done = live.filter((i) => i.state_group === 'completed').length
  const openItems = live.filter((i) => isOpen(i))
  const activeSprint = cycles.find((c) => c.status === 'current')
  const derived = deriveHealth({
    items: live,
    activeSprint: activeSprint
      ? { start_date: activeSprint.start_date, end_date: activeSprint.end_date, total: (activeSprint.total_issues ?? 0) - (activeSprint.cancelled_issues ?? 0), done: activeSprint.completed_issues ?? 0 }
      : undefined,
    now,
  })
  const eff = effectiveHealth(derived, meta?.healthOverride, now)
  const last = items.reduce<number>((m, i) => Math.max(m, toMs(i.updated_at ?? i.created_at) ?? 0), 0)
  return {
    project,
    health: eff.health,
    overridden: eff.overridden,
    reasons: eff.reasons,
    total: live.length,
    done,
    open: openItems.length,
    overdue: openItems.filter((i) => isOverdue(i, now)).length,
    bugs: openItems.filter((i) => i.labels.some((l) => bugLabels.has(l))).length,
    activeSprint,
    lastActivity: last ? new Date(last).toISOString() : project.updated_at,
    loaded: !!issues,
  }
}

function ProjectCard({ row, cover, lead, active, onOpen, onPick, starred, onStar, compact }: { row: PortfolioRow; cover?: string; lead?: Person; active: boolean; onOpen(): void; onPick(): void; starred?: boolean; onStar?(on: boolean): void; /** Board view: no cover or description. */ compact?: boolean }) {
  const p = row.project
  const pct = row.total ? Math.round((row.done / row.total) * 100) : 0
  const left = row.activeSprint ? daysLeft(row.activeSprint.end_date) : undefined
  const description = (p.description_text || p.description || '').trim()
  return (
    <article
      className={cn(
        'card-hover group relative flex flex-col overflow-hidden rounded-xl border bg-surface-raised',
        active ? 'border-edge-strong' : 'border-edge-default',
      )}
    >
      <button type="button" onClick={onOpen} className="absolute inset-0 z-0 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-500/50" aria-label={`Open ${p.name}`} />
      {compact ? null : <ProjectCover project={p} src={cover} />}
      <div className="pointer-events-none relative z-10 flex flex-1 flex-col gap-3 px-4 pb-4">
        <div className={cn('flex min-h-7 items-center justify-between gap-2', compact ? 'pt-3' : 'pt-2.5')}>
          <span className={cn('rounded-lg bg-surface-raised p-0.5 ring-1 ring-edge-subtle', !compact && '-mt-9')}>
            <ProjectMark project={p} />
          </span>
          <span className="flex flex-wrap items-center justify-end gap-1.5">
            {active ? <StatusBadge kind="info">Active</StatusBadge> : null}
            {row.loaded ? <HealthBadge health={row.health} overridden={row.overridden} title={row.reasons.join(' · ')} /> : null}
          </span>
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <h3 className="min-w-0 flex-1 truncate text-[15px] font-semibold tracking-tight text-content">{p.name}</h3>
            {onStar
              ? (
                <button
                  type="button"
                  aria-pressed={!!starred}
                  aria-label={starred ? `Remove ${p.name} from favourites` : `Add ${p.name} to favourites`}
                  title={starred ? 'Favourite — click to remove' : 'Add to favourites'}
                  onClick={() => onStar(!starred)}
                  className={cn('pointer-events-auto -mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-md hover:bg-surface-sunken', starred ? 'text-amber-500' : 'text-content-subtle hover:text-content')}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill={starred ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9L12 3Z" /></svg>
                </button>
              )
              : null}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-content-subtle">
            <span className="font-mono font-semibold">{p.identifier}</span>
            {typeof p.total_members === 'number' ? <span>· {p.total_members} member{p.total_members === 1 ? '' : 's'}</span> : null}
            {row.lastActivity ? <span>· active {formatRelative(row.lastActivity)}</span> : null}
          </div>
          {description && !compact ? <p className="mt-1.5 line-clamp-2 text-[12px] leading-snug text-content-muted">{description}</p> : null}
        </div>
        <div>
          <div className="mb-1 flex items-baseline justify-between text-[11px] text-content-muted">
            <span>{row.loaded ? `${row.done} of ${row.total} done` : 'Loading work items…'}</span>
            <span className="tabular-nums font-medium text-content">{row.loaded ? `${pct}%` : ''}</span>
          </div>
          <Meter value={pct} label="Progress" />
        </div>
        <div className="grid grid-cols-3 divide-x divide-edge-subtle border-t border-edge-subtle pt-3 text-[11px]">
          <Mini label="Open" value={row.loaded ? row.open : '—'} />
          <Mini label="Overdue" value={row.loaded ? row.overdue : '—'} warn={row.overdue > 0} />
          <Mini label="Open bugs" value={row.loaded ? row.bugs : '—'} warn={row.bugs > 0} />
        </div>
        <div className="mt-auto flex items-center justify-between gap-2 border-t border-edge-subtle pt-3 text-[11px] text-content-muted">
          <span className="inline-flex min-w-0 items-center gap-1.5">
            {lead ? <Avatar person={lead} size={18} /> : null}
            <span className="truncate">{lead ? lead.name : 'No lead'}</span>
          </span>
          <span className="min-w-0 truncate text-right">
            {row.activeSprint
              ? <><span className="text-content">{row.activeSprint.name}</span> · {left === 0 ? 'ends today' : `${left}d left`}</>
              : <span className="text-content-subtle">No active sprint</span>}
          </span>
        </div>
      </div>
      {!active
        ? (
          <button
            type="button"
            onClick={onPick}
            className="absolute right-3 top-3 z-20 rounded-md border border-white/30 bg-black/45 px-2 py-1 text-[11px] font-medium text-white opacity-0 shadow-sm backdrop-blur-sm transition-opacity hover:bg-black/60 focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
          >
            Set active
          </button>
        )
        : null}
    </article>
  )
}

/**
 * The card's featured header: Plane's cover image (lazy, cropped to fill,
 * with a soft scrim so the badges and icon stay legible) or — when there is
 * none or it fails to load — a gradient tinted from the project identifier.
 */
function ProjectCover({ project, src }: { project: plane.Project; src?: string }) {
  const [failed, setFailed] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const hue = hashHue(project.identifier ?? project.id)
  const show = !!src && !failed
  return (
    <div className="pointer-events-none relative aspect-[16/6] w-full overflow-hidden bg-surface-sunken">
      <div
        aria-hidden
        className="absolute inset-0"
        style={{
          backgroundImage: [
            'radial-gradient(circle at 1px 1px, rgb(255 255 255 / 0.16) 1px, transparent 0)',
            `radial-gradient(120% 140% at 0% 0%, oklch(0.72 0.13 ${hue}) 0%, transparent 60%)`,
            `linear-gradient(135deg, oklch(0.58 0.15 ${hue}), oklch(0.42 0.14 ${(hue + 40) % 360}))`,
          ].join(', '),
          backgroundSize: '14px 14px, auto, auto',
        }}
      >
        {!show
          ? (
            <span className="absolute right-4 top-3 select-none font-mono text-[44px] font-bold leading-none tracking-tighter text-white/20">
              {project.identifier}
            </span>
          )
          : null}
      </div>
      {show
        ? (
          <img
            src={src}
            alt=""
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onLoad={() => setLoaded(true)}
            onError={() => setFailed(true)}
            className={cn('absolute inset-0 h-full w-full object-cover transition-opacity duration-500 motion-reduce:transition-none', loaded ? 'opacity-100' : 'opacity-0')}
          />
        )
        : null}
      <div aria-hidden className="absolute inset-0 bg-gradient-to-t from-black/45 via-black/5 to-black/20" />
    </div>
  )
}

function Mini({ label, value, warn }: { label: string; value: number | string; warn?: boolean }) {
  return (
    <div className="px-3 first:pl-0 last:pr-0">
      <div className={cn('text-[15px] font-semibold leading-tight tabular-nums', warn ? 'text-amber-700 dark:text-amber-300' : 'text-content')}>{value}</div>
      <div className="mt-0.5 text-[10px] uppercase tracking-wide text-content-subtle">{label}</div>
    </div>
  )
}

function PortfolioTable({ rows, people, activeId, onOpen, planeBase }: { rows: PortfolioRow[]; people: Map<string, Person>; activeId?: string; onOpen(id: string): void; planeBase?: string }) {
  const HEALTH_ORDER: Record<Health, number> = { 'off-track': 0, 'at-risk': 1, 'on-track': 2 }
  const columns: Column<PortfolioRow>[] = [
    {
      key: 'name',
      header: 'Project',
      pinned: true,
      value: (r) => r.project.name,
      cell: (r) => (
        <span className="flex min-w-0 items-center gap-2">
          <CoverThumb project={r.project} src={coverImageUrl(r.project, planeBase)} />
          <span className="truncate font-medium text-content" title={r.project.name}>{r.project.name}</span>
          <span className="font-mono text-[10px] text-content-subtle">{r.project.identifier}</span>
          {r.project.id === activeId ? <StatusBadge kind="info">Active</StatusBadge> : null}
        </span>
      ),
    },
    { key: 'health', header: 'Health', value: (r) => HEALTH_ORDER[r.health], cell: (r) => (r.loaded ? <HealthBadge health={r.health} overridden={r.overridden} title={r.reasons.join(' · ')} /> : '—') },
    {
      key: 'lead',
      header: 'Lead',
      value: (r) => people.get(r.project.project_lead ?? '')?.name ?? '',
      cell: (r) => {
        const l = people.get(r.project.project_lead ?? '')
        return l ? <span className="inline-flex items-center gap-1.5"><Avatar person={l} size={18} />{l.name}</span> : <span className="text-content-subtle">—</span>
      },
    },
    { key: 'members', header: 'Members', numeric: true, value: (r) => r.project.total_members ?? 0, cell: (r) => r.project.total_members ?? '—' },
    {
      key: 'progress',
      header: 'Progress',
      value: (r) => (r.total ? r.done / r.total : 0),
      cell: (r) => (
        <span className="flex items-center gap-2">
          <Meter value={r.total ? (r.done / r.total) * 100 : 0} className="w-20" label="Progress" />
          <span className="tabular-nums text-[11px] text-content-muted">{r.done}/{r.total}</span>
        </span>
      ),
    },
    { key: 'sprint', header: 'Active sprint', value: (r) => r.activeSprint?.name ?? '', cell: (r) => (r.activeSprint ? <span className="whitespace-nowrap">{r.activeSprint.name} <span className="text-[11px] tabular-nums text-content-muted">· {r.activeSprint.progress ?? 0}%</span></span> : <span className="text-content-subtle">—</span>) },
    { key: 'open', header: 'Open', numeric: true, value: (r) => r.open, cell: (r) => r.open },
    { key: 'overdue', header: 'Overdue', numeric: true, value: (r) => r.overdue, cell: (r) => r.overdue },
    { key: 'bugs', header: 'Open bugs', numeric: true, value: (r) => r.bugs, cell: (r) => r.bugs },
    { key: 'activity', header: 'Last activity', value: (r) => r.lastActivity ?? '', cell: (r) => (r.lastActivity ? formatRelative(r.lastActivity) : '—') },
  ]
  return (
    <DataTable
      tableId="define-portfolio"
      columns={columns}
      rows={rows}
      rowKey={(r) => r.project.id}
      onRowClick={(r) => onOpen(r.project.id)}
      features={{ columns: true, density: true, export: true }}
      defaultSort={{ key: 'health', dir: 'asc' }}
    />
  )
}

function CoverThumb({ project, src }: { project: plane.Project; src?: string }) {
  const [failed, setFailed] = useState(false)
  if (!src || failed) return <ProjectMark project={project} small />
  return <img src={src} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} className="h-6 w-9 shrink-0 rounded object-cover ring-1 ring-edge-subtle" />
}
