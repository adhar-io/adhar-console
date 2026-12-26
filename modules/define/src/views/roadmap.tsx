import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { EmptyIcon } from '../components/empty-icon.tsx'
import { Button, Checkbox, EmptyState, usePlaneWorkspace, useToast } from '@adhar/shell-ui'
import { IconBoard, IconCalendar, IconChevron, IconPeople, IconSearch, Popover } from '../components/work-ui.tsx'
import { cn } from '@adhar/utils'
import type { plane } from '@adhar/api-clients'
import { planeError, useProjects } from '../data/plane.ts'
import { useLinkBlocks, useModulesIssueIds, usePlanRelations, usePortfolio, useReschedule } from '../data/planning-plane.ts'
import { useAdharProjects } from '../data/adhar-projects.ts'
import { linkedAdharProject } from '../data/project-adhar.ts'
import { toReleases, useProjectMetas, useReleaseDocs } from '../data/planning-store.ts'
import { DAY_MS, startOfDay, toMs, wallNow } from '../data/planning-model.ts'
import { barFor, criticalPath, dependencyEdges, edgePath, linkProblem, placeDates, PX_PER_DAY, scheduleConflicts, shiftDates, type Span, ticks, timelineRange, type Zoom } from '../data/planning-roadmap.ts'
import { planningHref, usePlanningParams, useSetPlanningParams } from '../data/planning-nav.ts'
import { AppLink } from '../components/app-link.tsx'
import { IssueDrawer } from '../components/issue-drawer.tsx'
import { RoadmapCalendar } from '../components/roadmap-calendar.tsx'
import { EPIC_STATUS } from './modules.tsx'
import { fmtDate, Loading, Notice, ProblemState, Segmented } from '../components/planning-ui.tsx'

/**
 * Roadmap — a timeline of epics and work items across one project or all of
 * them. Bars come from Plane dates; drag a bar to move it, drag an edge to
 * change its start or end (a date PATCH to Plane). Dependency arrows come
 * from Plane's "blocks / blocked by" relations (one call per work item, so
 * they load on demand, capped); the critical path is the latest-finishing
 * chain of blockers. Releases show as milestones.
 */

type Group = 'project' | 'epic' | 'team'
type Scope = 'project' | 'all'

interface Row {
  key: string
  kind: 'group' | 'epic' | 'issue'
  id: string
  project: string
  label: string
  sub?: string
  span?: Span
  color?: string
  done?: boolean
  /** No dates yet: an empty track the user can click or drag to schedule. */
  undated?: boolean
}

const ROW_H = 32
const LABEL_W = 280
/** Two-tier time axis: period labels on top, ticks below. */
const AXIS_H = 48

/** Period bands for the axis' top tier: months (week / month zoom) or quarters. */
function periods(range: { start: number; end: number }, zoom: Zoom): Array<{ t: number; label: string }> {
  const out: Array<{ t: number; label: string }> = []
  const d0 = new Date(range.start)
  let y = d0.getUTCFullYear()
  let m = zoom === 'quarter' ? Math.floor(d0.getUTCMonth() / 3) * 3 : d0.getUTCMonth()
  for (let i = 0; i < 120; i++) {
    const t = Date.UTC(y, m, 1)
    if (t > range.end) break
    out.push({ t: Math.max(t, range.start), label: zoom === 'quarter' ? `Q${m / 3 + 1} ${y}` : new Date(t).toLocaleDateString('en', { month: 'long', year: 'numeric', timeZone: 'UTC' }) })
    m += zoom === 'quarter' ? 3 : 1
    if (m > 11) {
      m -= 12
      y++
    }
  }
  return out
}

const IconTimeline = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden><path d="M4 6h9M8 12h12M6 18h8" /></svg>
)
const IconLayers = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m12 3 9 5-9 5-9-5 9-5z" /><path d="m3 13 9 5 9-5" /></svg>
)

export function Roadmap({ projectId }: { projectId?: string }) {
  const params = usePlanningParams()
  const setParams = useSetPlanningParams()
  const zoom: Zoom = params.zoom === 'week' || params.zoom === 'quarter' ? params.zoom : 'month'
  const [scope, setScope] = useState<Scope>('project')
  const calendar = params.layout === 'calendar'
  const group: Group = params.group === 'epic' && scope === 'project' ? 'epic' : params.group === 'team' ? 'team' : 'project'
  const [showItems, setShowItems] = useState(true)
  const [showUndated, setShowUndated] = useState(false)
  const [deps, setDeps] = useState(false)
  const [critical, setCritical] = useState(false)
  const [openIssue, setOpenIssue] = useState<{ project: string; id: string } | null>(null)
  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  const [hoverRow, setHoverRow] = useState<string | null>(null)
  // Horizontal scroll, so a bar that starts off-screen keeps its label in view.
  const [scrollX, setScrollX] = useState(0)
  const scrollFrame = useRef(0)
  const [showMenu, setShowMenu] = useState(false)
  const showBtn = useRef<HTMLButtonElement>(null)

  const projects = useProjects()
  const metas = useProjectMetas()
  const releases = useReleaseDocs()
  const ids = useMemo(() => (scope === 'all' ? (projects.data ?? []).filter((p) => !p.archived_at).map((p) => p.id) : projectId ? [projectId] : []), [scope, projects.data, projectId])
  const portfolio = usePortfolio(ids, { modules: true })
  const epicIds = useMemo(() => (group === 'epic' && projectId ? (portfolio.modules.get(projectId) ?? []).map((m) => m.id) : []), [group, projectId, portfolio.modules])
  const epicMembership = useModulesIssueIds(group === 'epic' ? projectId : undefined, epicIds)
  const ws = useAdharProjects(group === 'team')
  const organisation = usePlaneWorkspace()
  const reschedule = useReschedule()
  const linkBlocks = useLinkBlocks()
  const toast = useToast()
  const now = wallNow()

  const projectName = useMemo(() => new Map((projects.data ?? []).map((p) => [p.id, p])), [projects.data])

  // Rows, grouped.
  const { rows, undated } = useMemo(() => {
    const out: Row[] = []
    let undated = 0
    const issueRow = (i: plane.PlanIssue): Row | null => {
      if (!i.start_date && !i.target_date) {
        if (i.state_group === 'completed' || i.state_group === 'cancelled') return null
        undated++
        if (!showUndated) return null
      }
      const p = projectName.get(i.project)
      return {
        undated: !i.start_date && !i.target_date,
        key: `i:${i.id}`,
        kind: 'issue',
        id: i.id,
        project: i.project,
        label: i.name,
        sub: p ? `${p.identifier}-${i.sequence_id}` : undefined,
        span: { id: i.id, start: i.start_date, end: i.target_date },
        color: i.state_color,
        done: i.state_group === 'completed' || i.state_group === 'cancelled',
      }
    }
    const epicRow = (m: plane.Module): Row => ({
      key: `e:${m.id}`,
      kind: 'epic',
      id: m.id,
      project: m.project,
      label: m.name,
      sub: EPIC_STATUS[m.status]?.label,
      span: { id: m.id, start: m.start_date, end: m.target_date },
      done: m.status === 'completed' || m.status === 'cancelled',
      undated: !m.start_date && !m.target_date,
    })
    const byStart = (a: Row, b: Row) => (toMs(a.span?.start ?? a.span?.end) ?? Infinity) - (toMs(b.span?.start ?? b.span?.end) ?? Infinity)

    if (group === 'epic' && projectId) {
      const issues = portfolio.issues.get(projectId) ?? []
      const byId = new Map(issues.map((i) => [i.id, i]))
      const placed = new Set<string>()
      for (const m of portfolio.modules.get(projectId) ?? []) {
        out.push({ ...epicRow(m), kind: 'epic' })
        if (showItems) {
          const kids = (epicMembership.ids.get(m.id) ?? []).map((id) => byId.get(id)).filter((i): i is plane.PlanIssue => !!i)
          for (const i of kids) placed.add(i.id)
          out.push(...kids.map(issueRow).filter((r): r is Row => !!r).sort(byStart))
        }
      }
      if (showItems) {
        const rest = issues.filter((i) => !placed.has(i.id)).map(issueRow).filter((r): r is Row => !!r).sort(byStart)
        if (rest.length) out.push({ key: 'g:none', kind: 'group', id: 'none', project: projectId, label: 'Not in an epic' }, ...rest)
      }
      return { rows: out, undated }
    }

    // Project or team grouping.
    const metaBy = new Map((metas.data ?? []).map((d) => [d.id, d.data]))
    const teamsOf = (pid: string): string[] => {
      const m = metaBy.get(pid)
      const viaProject = linkedAdharProject(m?.adharProject, projectName.get(pid), ws.data, organisation)?.project?.teams ?? []
      const all = [...new Set([...viaProject, ...(m?.teams ?? [])])]
      return all.length ? all : ['No team']
    }
    const groups = new Map<string, string[]>()
    for (const pid of ids) {
      const keys = group === 'team' ? teamsOf(pid) : [pid]
      for (const k of keys) groups.set(k, [...(groups.get(k) ?? []), pid])
    }
    for (const [k, pids] of groups) {
      out.push({ key: `g:${k}`, kind: 'group', id: k, project: pids[0], label: group === 'team' ? k : projectName.get(k)?.name ?? k })
      for (const pid of pids) {
        const epics = (portfolio.modules.get(pid) ?? []).map(epicRow).filter((r) => !r.undated || (showUndated && !r.done)).sort(byStart)
        out.push(...epics.map((r) => ({ ...r, key: `${k}:${r.key}`, sub: group === 'team' ? `${projectName.get(pid)?.identifier ?? ''} · ${r.sub ?? ''}` : r.sub })))
        if (showItems) {
          const items = (portfolio.issues.get(pid) ?? []).map(issueRow).filter((r): r is Row => !!r).sort(byStart)
          out.push(...items.map((r) => ({ ...r, key: `${k}:${r.key}` })))
        }
      }
    }
    return { rows: out, undated }
  }, [group, projectId, portfolio.issues, portfolio.modules, epicMembership.ids, showItems, showUndated, ids, metas.data, ws.data, organisation, projectName])

  // Search narrows rows (headers stay above their matches); collapsed headers hide their rows.
  const { shownRows, childCount } = useMemo(() => {
    const q = query.trim().toLowerCase()
    let searched = rows
    if (q) {
      searched = []
      let groupRow: Row | null = null
      let epicRow: Row | null = null
      const hit = (r: Row) => r.label.toLowerCase().includes(q) || (r.sub ?? '').toLowerCase().includes(q)
      for (const r of rows) {
        if (r.kind === 'group') {
          groupRow = r
          epicRow = null
          if (hit(r)) {
            searched.push(r)
            groupRow = null
          }
          continue
        }
        if (r.kind === 'epic') epicRow = r
        if (hit(r)) {
          if (groupRow) {
            searched.push(groupRow)
            groupRow = null
          }
          if (r.kind === 'issue' && epicRow && !searched.includes(epicRow)) searched.push(epicRow)
          if (!searched.includes(r)) searched.push(r)
        }
      }
    }
    const count = new Map<string, number>()
    const out: Row[] = []
    let header: Row | null = null
    let epicHeader: Row | null = null
    let hideGroup = false
    let hideEpic = false
    for (const r of searched) {
      if (r.kind === 'group') {
        header = r
        epicHeader = null
        hideGroup = collapsed.has(r.key)
        hideEpic = false
        out.push(r)
        continue
      }
      if (header) count.set(header.key, (count.get(header.key) ?? 0) + 1)
      if (r.kind === 'epic' && group === 'epic') {
        epicHeader = r
        hideEpic = collapsed.has(r.key)
        out.push(r)
        continue
      }
      if (epicHeader && r.kind === 'issue') count.set(epicHeader.key, (count.get(epicHeader.key) ?? 0) + 1)
      if (hideGroup || hideEpic) continue
      out.push(r)
    }
    return { shownRows: out, childCount: count }
  }, [rows, query, collapsed, group])
  const toggleCollapse = (key: string) =>
    setCollapsed((c) => {
      const n = new Set(c)
      if (n.has(key)) n.delete(key)
      else n.add(key)
      return n
    })

  // Milestones from releases in scope.
  const milestones = useMemo(
    () => toReleases(releases.data).filter((r) => ids.includes(r.project) && r.release_date && r.status !== 'archived').map((r) => ({ id: r.id, name: r.name, t: startOfDay(toMs(r.release_date)!), released: r.status === 'released' })),
    [releases.data, ids],
  )

  const spans = rows.filter((r) => r.span).map((r) => r.span!)
  const range = timelineRange([...spans, ...milestones.map((m) => ({ id: m.id, start: new Date(m.t).toISOString().slice(0, 10) }))], now, zoom)
  const ppd = PX_PER_DAY[zoom]
  const width = Math.ceil((range.end - range.start) / DAY_MS) * ppd
  const tickList = ticks(range, zoom)

  // Dependencies (opt-in): relations for dated work items in view.
  const issueRows = rows.filter((r) => r.kind === 'issue' && !r.undated)
  const relQ = usePlanRelations(issueRows.map((r) => ({ id: r.id, project: r.project })), deps, 40)
  const visible = new Set(issueRows.map((r) => r.id))
  const edges = deps ? dependencyEdges(relQ.relations, visible) : []
  const spanMap = new Map(issueRows.map((r) => [r.id, r.span!]))
  const conflicts = new Set(scheduleConflicts(edges, spanMap).map((e) => `${e.from}>${e.to}`))
  const crit = deps && critical ? criticalPath(edges, spanMap) : new Set<string>()

  // Drag state.
  const [drag, setDrag] = useState<{ row: Row; mode: 'move' | 'start' | 'end'; x0: number; dx: number } | null>(null)
  const dragDays = drag ? Math.round(drag.dx / ppd) : 0
  const scroller = useRef<HTMLDivElement>(null)
  const todayX = ((startOfDay(now) - range.start) / DAY_MS) * ppd
  // Open on today (when the timeline mounts), and again whenever the zoom changes the scale.
  const todayRef = useRef(todayX)
  todayRef.current = todayX
  const toToday = (el: HTMLDivElement | null) => {
    if (el) el.scrollLeft = Math.max(0, todayRef.current - el.clientWidth / 3)
  }
  // Stable identity, so it runs once when the timeline mounts — not on every render.
  const mountScroller = useCallback((el: HTMLDivElement | null) => {
    scroller.current = el
    if (el) el.scrollLeft = Math.max(0, todayRef.current - el.clientWidth / 3)
  }, [])
  useEffect(() => {
    toToday(scroller.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoom])

  // Scheduling an undated row: press on its empty track, drag for a span.
  const [place, setPlace] = useState<{ row: Row; x0: number; x1: number } | null>(null)
  const defaultDays = (r: Row) => (r.kind === 'epic' ? 28 : zoom === 'week' ? 3 : zoom === 'month' ? 7 : 14)
  const schedule = (row: Row, x0: number, x1: number) => {
    const next = placeDates(range, ppd, x0, x1, defaultDays(row))
    reschedule.mutate({ project: row.project, kind: row.kind === 'epic' ? 'epic' : 'issue', id: row.id, ...next }, {
      onSuccess: () => toast.success(`${row.label}: ${fmtDate(next.start_date)} → ${fmtDate(next.target_date)}`),
      onError: (e) => toast.error(planeError(e, "Couldn't schedule it.")),
    })
  }

  // Drawing a dependency: drag from a bar's right-hand dot onto another bar.
  const barsRef = useRef<HTMLDivElement>(null)
  const [link, setLink] = useState<{ from: Row; x0: number; y0: number; x: number; y: number } | null>(null)
  const localPoint = (e: { clientX: number; clientY: number }) => {
    const r = barsRef.current?.getBoundingClientRect()
    return { x: e.clientX - (r?.left ?? 0), y: e.clientY - (r?.top ?? 0) }
  }
  const dropLink = (from: Row, e: { clientX: number; clientY: number }) => {
    const hit = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-bar]')
    const to = hit ? issueRows.find((r) => r.id === hit.dataset.bar) : undefined
    if (!to) return
    const problem = linkProblem(edges, from.id, to.id)
    if (problem) return toast.error(problem)
    linkBlocks.mutate({ project: from.project, from: from.id, to: to.id }, {
      onSuccess: () => toast.success(`${from.label} now blocks ${to.label}`),
      onError: (err) => toast.error(planeError(err, "Couldn't add the dependency.")),
    })
  }

  const commit = (row: Row, mode: 'move' | 'start' | 'end', days: number) => {
    if (!days || !row.span) return
    const next = shiftDates(row.span, days, mode)
    reschedule.mutate({ project: row.project, kind: row.kind === 'epic' ? 'epic' : 'issue', id: row.id, ...next }, {
      onSuccess: () => toast.success(`${row.label}: ${fmtDate(next.start_date)} → ${fmtDate(next.target_date)}`),
      onError: (e) => toast.error(planeError(e, "Couldn't reschedule it.")),
    })
  }

  if (scope === 'project' && !projectId) return <EmptyState icon={<EmptyIcon name="folder" />} title="Pick a project" />
  if (projects.isLoading || (portfolio.loading && !rows.length)) return <Loading variant="chart" label="Loading the roadmap…" />
  if (portfolio.error && !rows.length) return <ProblemState error={portfolio.error} />

  const monthBands = periods(range, zoom)
  const activeOptions = [showItems, showUndated, deps, deps && critical].filter(Boolean).length
  const yOf = new Map(shownRows.map((r, k) => [r.id, k * ROW_H + ROW_H / 2]))

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-edge-default bg-surface-raised p-2">
        <Segmented label="View" value={calendar ? 'calendar' : 'timeline'} onChange={(v) => setParams({ layout: v === 'calendar' ? 'calendar' : undefined })} options={[{ value: 'timeline', label: 'Timeline', icon: <IconTimeline /> }, { value: 'calendar', label: 'Calendar', icon: <IconCalendar size={13} /> }]} />
        <Segmented<Scope> label="Scope" value={scope} onChange={setScope} options={[{ value: 'project', label: 'This project' }, { value: 'all', label: 'All projects' }]} />
        {calendar ? null : (
          <>
            <span aria-hidden className="hidden h-6 w-px bg-edge-subtle md:block" />
            <Segmented
              label="Group by"
              value={group}
              onChange={(g) => setParams({ group: g === 'project' ? undefined : g })}
              options={[{ value: 'project', label: 'Project', icon: <IconBoard size={13} /> }, ...(scope === 'project' ? [{ value: 'epic' as const, label: 'Epic', icon: <IconLayers /> }] : []), { value: 'team', label: 'Team', icon: <IconPeople /> }]}
            />
            <Segmented label="Zoom" value={zoom} onChange={(z) => setParams({ zoom: z === 'month' ? undefined : z })} options={[{ value: 'week', label: 'Week' }, { value: 'month', label: 'Month' }, { value: 'quarter', label: 'Quarter' }]} />
            <button ref={showBtn} type="button" onClick={() => setShowMenu((o) => !o)} aria-haspopup="dialog" aria-expanded={showMenu} className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-edge-default bg-surface-raised px-2.5 text-[12.5px] text-content-muted hover:bg-surface-sunken hover:text-content">
              Show
              <span className="rounded bg-surface-sunken px-1 text-[10.5px] tabular-nums text-content-subtle">{activeOptions}</span>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m6 9 6 6 6-6" /></svg>
            </button>
            <Popover anchor={showBtn} open={showMenu} onClose={() => setShowMenu(false)} width={260}>
              <div className="space-y-2.5 p-3">
                <Checkbox label="Work items" checked={showItems} onChange={(e) => setShowItems(e.target.checked)} />
                <Checkbox label={`Unscheduled${undated ? ` (${undated})` : ''}`} checked={showUndated} onChange={(e) => setShowUndated(e.target.checked)} />
                <Checkbox label="Dependencies" checked={deps} onChange={(e) => setDeps(e.target.checked)} />
                <Checkbox label="Critical path" checked={critical} disabled={!deps} onChange={(e) => setCritical(e.target.checked)} />
              </div>
              <div className="border-t border-edge-subtle px-3 py-2 text-[11px] text-content-subtle">Dependencies read one Plane request per work item (first 40 in view).</div>
            </Popover>
            <div className="relative min-w-40 flex-1 basis-44 md:max-w-64">
              <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-content-subtle"><IconSearch /></span>
              <input value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setQuery('')} placeholder="Filter rows…" aria-label="Filter roadmap rows" className="h-8 w-full rounded-lg border border-edge-default bg-surface-app pl-8 pr-2 text-[12.5px] text-content placeholder:text-content-subtle focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-400/20" />
            </div>
            <div className="ml-auto flex items-center gap-1.5">
              {collapsed.size ? <Button size="sm" variant="ghost" onClick={() => setCollapsed(new Set())}>Expand all</Button> : null}
              <Button size="sm" onClick={() => toToday(scroller.current)}>Today</Button>
            </div>
          </>
        )}
      </div>
      {calendar
        ? (
          <RoadmapCalendar
            issues={ids.flatMap((pid) => portfolio.issues.get(pid) ?? [])}
            today={new Date(startOfDay(now)).toISOString().slice(0, 10)}
            keyOf={(i) => `${projectName.get(i.project)?.identifier ?? ''}-${i.sequence_id ?? ''}`}
            onOpen={(i) => setOpenIssue({ project: i.project, id: i.id })}
            onMove={(i, next) =>
              reschedule.mutate({ project: i.project, kind: 'issue', id: i.id, ...next }, {
                onSuccess: () => toast.success(`${i.name}: due ${fmtDate(next.target_date ?? next.start_date)}`),
                onError: (e) => toast.error(planeError(e, "Couldn't reschedule it.")),
              })}
          />
        )
        : null}
      {calendar ? null : (
        <>
      {undated && !showUndated
        ? (
          <p className="flex flex-wrap items-center gap-2 text-[12px] text-content-muted">
            {undated} open work item{undated === 1 ? ' has' : 's have'} no dates yet.
            <Button size="sm" variant="ghost" onClick={() => setShowUndated(true)}>Schedule {undated === 1 ? 'it' : 'them'} here</Button>
          </p>
        )
        : null}
      {deps && relQ.skipped ? <Notice>Dependencies loaded for the first 40 work items in view ({relQ.skipped} more not checked) — Plane needs one request per item.</Notice> : null}
      {deps && relQ.error ? <ProblemState compact error={relQ.error} /> : null}

      {rows.length === 0
        ? <EmptyState icon={<EmptyIcon name="roadmap" />} title="Nothing on the roadmap yet" description="Give epics or work items start and due dates and they appear here." />
        : shownRows.length === 0
        ? <EmptyState icon={<EmptyIcon name="roadmap" />} title="No rows match" description={`Nothing on the roadmap matches “${query}”.`} action={<Button size="sm" onClick={() => setQuery('')}>Clear filter</Button>} />
        : (
          <div className="flex overflow-hidden rounded-xl border border-edge-default bg-surface-raised">
            <div className="shrink-0 border-r border-edge-default" style={{ width: `min(${LABEL_W}px, 40vw)` }}>
              <div className="flex items-end justify-between border-b border-edge-default px-3 pb-2 text-[11px] font-semibold uppercase tracking-wider text-content-subtle" style={{ height: AXIS_H }}>
                <span>{group === 'epic' ? 'Epics & work items' : group === 'team' ? 'Teams' : 'Projects'}</span>
                <span className="font-normal normal-case tracking-normal tabular-nums">{shownRows.filter((r) => r.kind !== 'group').length} rows</span>
              </div>
              {shownRows.map((r) => {
                const collapsible = r.kind === 'group' || (r.kind === 'epic' && group === 'epic')
                return (
                <div
                  key={r.key}
                  onMouseEnter={() => setHoverRow(r.key)}
                  onMouseLeave={() => setHoverRow((h) => (h === r.key ? null : h))}
                  className={cn('flex items-center gap-1.5 truncate border-b border-edge-subtle px-3 text-[12.5px]', r.kind === 'group' && 'bg-surface-sunken/70 font-semibold text-content', r.kind === 'epic' && 'font-medium text-content', r.kind === 'issue' && (group === 'epic' ? 'pl-9 text-content-muted' : 'pl-6 text-content-muted'), hoverRow === r.key && r.kind !== 'group' && 'bg-surface-sunken/40')}
                  style={{ height: ROW_H }}
                >
                  {collapsible
                    ? (
                      <button type="button" onClick={() => toggleCollapse(r.key)} aria-expanded={!collapsed.has(r.key)} aria-label={`${collapsed.has(r.key) ? 'Expand' : 'Collapse'} ${r.label}`} className="-ml-1 grid size-5 shrink-0 place-items-center rounded text-content-subtle hover:bg-surface-sunken hover:text-content">
                        <IconChevron open={!collapsed.has(r.key)} size={11} />
                      </button>
                    )
                    : r.kind === 'epic'
                    ? <span aria-hidden className="size-2 shrink-0 rounded-sm bg-brand-600" />
                    : <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ background: r.color ?? 'var(--color-edge-strong)' }} />}
                  {r.undated && !r.done ? <span className="shrink-0 rounded bg-surface-sunken px-1 text-[9px] font-medium uppercase tracking-wide text-content-subtle">No dates</span> : null}
                  {r.kind === 'issue'
                    ? (
                      <button type="button" onClick={() => setOpenIssue({ project: r.project, id: r.id })} className={cn('truncate text-left hover:text-content', r.done && 'line-through')} title={r.label}>
                        {r.sub ? <span className="mr-1 font-mono text-[10px] text-content-subtle">{r.sub}</span> : null}{r.label}
                      </button>
                    )
                    : r.kind === 'epic'
                    ? <AppLink href={planningHref('modules', { epic: r.id, project: r.project })} className="truncate hover:underline" title={r.label}>{r.label}</AppLink>
                    : <span className="truncate">{r.label}</span>}
                  {collapsible && childCount.get(r.key) ? <span className="ml-auto shrink-0 rounded-full bg-surface-raised px-1.5 text-[10.5px] font-normal tabular-nums text-content-subtle">{childCount.get(r.key)}</span> : null}
                </div>
                )
              })}
            </div>
            <div
              ref={mountScroller}
              className="min-w-0 flex-1 overflow-x-auto"
              onScroll={(e) => {
                const x = e.currentTarget.scrollLeft
                cancelAnimationFrame(scrollFrame.current)
                scrollFrame.current = requestAnimationFrame(() => setScrollX(x))
              }}
            >
              <div className="relative" style={{ width, height: AXIS_H + shownRows.length * ROW_H }}>
                {/* axis: periods on top, ticks below; today and releases marked */}
                <div className="sticky top-0 border-b border-edge-default bg-surface-raised" style={{ height: AXIS_H }}>
                  {monthBands.map((b, i) => (
                    <span key={b.t} className={cn('absolute top-0 flex h-6 items-center truncate pl-2 text-[11px] font-semibold text-content', i > 0 && 'border-l border-edge-subtle')} style={{ left: ((b.t - range.start) / DAY_MS) * ppd, width: (((monthBands[i + 1]?.t ?? range.end) - b.t) / DAY_MS) * ppd }}>
                      {b.label}
                    </span>
                  ))}
                  {tickList.map((t) => (
                    <span key={t.t} className={cn('absolute bottom-0 flex h-6 items-center pl-1 text-[10px] tabular-nums', t.major ? 'text-content-muted' : 'text-content-subtle')} style={{ left: ((t.t - range.start) / DAY_MS) * ppd }}>
                      {t.label}
                    </span>
                  ))}
                  <span className="absolute bottom-0.5 z-10 -translate-x-1/2 rounded-full bg-amber-500 px-1.5 py-px text-[9.5px] font-semibold text-white" style={{ left: todayX }}>Today</span>
                  {milestones.map((m) => (
                    <span key={m.id} title={`${m.name} · ${fmtDate(new Date(m.t).toISOString())}`} className={cn('absolute top-1 z-10 -translate-x-1/2 truncate rounded-full px-1.5 py-px text-[10px] font-medium', m.released ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-200' : 'bg-surface-sunken text-content')} style={{ left: ((m.t - range.start) / DAY_MS) * ppd + ppd / 2, maxWidth: 140 }}>
                      ◆ {m.name}
                    </span>
                  ))}
                </div>
                <svg className="absolute left-0" style={{ top: AXIS_H }} width={width} height={shownRows.length * ROW_H} aria-hidden>
                  {zoom === 'week'
                    ? tickList.filter((t) => [0, 6].includes(new Date(t.t).getUTCDay())).map((t) => <rect key={`we${t.t}`} x={((t.t - range.start) / DAY_MS) * ppd} y={0} width={ppd} height={shownRows.length * ROW_H} fill="var(--color-surface-sunken)" opacity="0.5" />)
                    : null}
                  {shownRows.map((r, k) => <line key={`rl${r.key}`} x1={0} x2={width} y1={(k + 1) * ROW_H - 0.5} y2={(k + 1) * ROW_H - 0.5} stroke="var(--color-edge-subtle)" />)}
                  {tickList.filter((t) => t.major).map((t) => <line key={t.t} x1={((t.t - range.start) / DAY_MS) * ppd} x2={((t.t - range.start) / DAY_MS) * ppd} y1={0} y2={shownRows.length * ROW_H} stroke="var(--color-edge-subtle)" />)}
                  {shownRows.map((r, k) => (r.kind === 'group' ? <rect key={r.key} x={0} y={k * ROW_H} width={width} height={ROW_H} fill="var(--color-surface-sunken)" opacity="0.7" /> : hoverRow === r.key ? <rect key={r.key} x={0} y={k * ROW_H} width={width} height={ROW_H} fill="var(--color-surface-sunken)" opacity="0.4" /> : null))}
                  {milestones.map((m) => {
                    const x = ((m.t - range.start) / DAY_MS) * ppd + ppd / 2
                    return <line key={m.id} x1={x} x2={x} y1={0} y2={shownRows.length * ROW_H} stroke={m.released ? 'var(--color-emerald-500, #10b981)' : 'var(--color-content-muted)'} strokeDasharray="2 3" />
                  })}
                  <line x1={todayX} x2={todayX} y1={0} y2={shownRows.length * ROW_H} stroke="#f59e0b" strokeWidth="1.5" />
                  {edges.map((e) => {
                    const a = shownRows.find((r) => r.id === e.from)
                    const b = shownRows.find((r) => r.id === e.to)
                    const ba = a?.span ? barFor(a.span, range, ppd) : null
                    const bb = b?.span ? barFor(b.span, range, ppd) : null
                    if (!ba || !bb) return null
                    const bad = conflicts.has(`${e.from}>${e.to}`)
                    const hot = crit.has(e.from) && crit.has(e.to)
                    return (
                      <path
                        key={`${e.from}>${e.to}`}
                        d={edgePath({ x: ba.x, w: ba.w, y: yOf.get(e.from)! }, { x: bb.x, y: yOf.get(e.to)! })}
                        fill="none"
                        stroke={bad ? 'var(--color-rose-500, #f43f5e)' : hot ? 'var(--color-brand-500)' : 'var(--color-content-subtle)'}
                        strokeWidth={hot ? 2 : 1.25}
                        markerEnd="url(#rm-arrow)"
                      />
                    )
                  })}
                  {link ? <line x1={link.x0} y1={link.y0} x2={link.x} y2={link.y} stroke="var(--color-brand-500)" strokeWidth="1.5" strokeDasharray="4 3" markerEnd="url(#rm-arrow)" /> : null}
                  <defs>
                    <marker id="rm-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                      <path d="M0,0 L8,4 L0,8 z" fill="var(--color-content-subtle)" />
                    </marker>
                  </defs>
                </svg>
                {/* bars */}
                <div ref={barsRef} className="absolute left-0" style={{ top: AXIS_H, width, height: shownRows.length * ROW_H }}>
                  {shownRows.map((r, k) => {
                    if (!r.undated || r.done || !r.span) return null
                    const p = place && place.row.key === r.key ? place : null
                    const preview = p ? barFor({ id: r.id, ...(() => { const d = placeDates(range, ppd, p.x0, p.x1, defaultDays(r)); return { start: d.start_date, end: d.target_date } })() }, range, ppd) : null
                    return (
                      <div
                        key={`t:${r.key}`}
                        role="button"
                        tabIndex={0}
                        aria-label={`Schedule ${r.label}: click a day, or drag across days`}
                        title="Click a day to schedule, or drag across days"
                        className="absolute left-0 cursor-crosshair touch-none hover:bg-surface-sunken/60"
                        style={{ top: k * ROW_H, height: ROW_H, width }}
                        onPointerDown={(e) => {
                          const x = localPoint(e).x
                          e.currentTarget.setPointerCapture(e.pointerId)
                          setPlace({ row: r, x0: x, x1: x })
                        }}
                        onPointerMove={(e) => p && setPlace({ ...p, x1: localPoint(e).x })}
                        onPointerUp={() => {
                          if (!p) return
                          setPlace(null)
                          schedule(r, p.x0, p.x1)
                        }}
                        onPointerCancel={() => setPlace(null)}
                        onKeyDown={(e) => {
                          // Keyboard: Enter schedules it starting today.
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            schedule(r, todayX, todayX)
                          }
                        }}
                      >
                        {preview ? <div className="pointer-events-none absolute rounded-md border border-dashed border-content-subtle bg-surface-sunken" style={{ left: preview.x, width: preview.w, top: 6, height: ROW_H - 12 }} /> : null}
                      </div>
                    )
                  })}
                  {shownRows.map((r, k) => {
                    if (!r.span) return null
                    const live = drag && drag.row.key === r.key ? shiftDates(r.span, dragDays, drag.mode) : null
                    const b = barFor(live ? { id: r.id, start: live.start_date, end: live.target_date } : r.span, range, ppd)
                    if (!b) return null
                    const hot = crit.has(r.id)
                    return (
                      <div
                        key={r.key}
                        data-bar={r.kind === 'issue' ? r.id : undefined}
                        role="button"
                        tabIndex={0}
                        aria-label={`${r.label}, ${fmtDate(r.span.start)} to ${fmtDate(r.span.end)}. Drag to reschedule.`}
                        title={`${r.label}\n${fmtDate(r.span.start)} → ${fmtDate(r.span.end)}`}
                        onPointerDown={(e) => {
                          const rect = e.currentTarget.getBoundingClientRect()
                          const local = e.clientX - rect.left
                          const mode = b.partial ? 'move' : local < 8 ? 'start' : local > rect.width - 8 ? 'end' : 'move'
                          e.currentTarget.setPointerCapture(e.pointerId)
                          setDrag({ row: r, mode, x0: e.clientX, dx: 0 })
                        }}
                        onPointerMove={(e) => drag && drag.row.key === r.key && setDrag({ ...drag, dx: e.clientX - drag.x0 })}
                        onPointerUp={() => {
                          if (drag && drag.row.key === r.key) {
                            const days = Math.round(drag.dx / ppd)
                            setDrag(null)
                            if (days) commit(r, drag.mode, days)
                            else if (r.kind === 'issue') setOpenIssue({ project: r.project, id: r.id })
                          }
                        }}
                        onPointerCancel={() => setDrag(null)}
                        onKeyDown={(e) => {
                          if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                            e.preventDefault()
                            commit(r, e.shiftKey ? 'end' : 'move', e.key === 'ArrowRight' ? 1 : -1)
                          }
                        }}
                        onMouseEnter={() => setHoverRow(r.key)}
                        onMouseLeave={() => setHoverRow((h) => (h === r.key ? null : h))}
                        className={cn(
                          'group/bar absolute flex cursor-grab touch-none items-center gap-1.5 overflow-hidden px-2 text-[11px] font-medium select-none active:cursor-grabbing focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/60',
                          r.kind === 'epic' ? 'rounded-md bg-brand-600 text-white' : 'rounded-full text-content',
                          r.done && 'opacity-50',
                          b.partial && 'border border-dashed border-content-subtle',
                          hot && 'ring-2 ring-brand-400 ring-offset-1 ring-offset-surface-raised',
                          drag?.row.key === r.key && 'opacity-80',
                        )}
                        style={{
                          left: b.x,
                          width: b.w,
                          top: k * ROW_H + (r.kind === 'epic' ? 6 : 7),
                          height: ROW_H - (r.kind === 'epic' ? 12 : 14),
                          background: r.kind === 'issue' ? `color-mix(in oklab, ${r.color ?? '#94a3b8'} 24%, var(--color-surface-raised))` : undefined,
                        }}
                      >
                        {r.kind === 'issue' ? <span aria-hidden className="size-1.5 shrink-0 rounded-full" style={{ background: r.color ?? 'var(--color-edge-strong)' }} /> : null}
                        <span className="truncate" style={scrollX > b.x && b.w > 60 ? { marginLeft: Math.min(scrollX - b.x, Math.max(0, b.w - 120)) } : undefined}>{b.w > 60 ? r.label : ''}</span>
                        <span aria-hidden className="absolute inset-y-0 left-0 w-1.5 cursor-ew-resize" />
                        <span aria-hidden className="absolute inset-y-0 right-0 w-1.5 cursor-ew-resize" />
                      </div>
                    )
                  })}
                  {deps
                    ? shownRows.map((r, k) => {
                      if (r.kind !== 'issue' || !r.span || r.done) return null
                      const b = barFor(r.span, range, ppd)
                      if (!b) return null
                      const x0 = b.x + b.w
                      const y0 = k * ROW_H + ROW_H / 2
                      return (
                        <div
                          key={`h:${r.key}`}
                          title={`Drag onto another item to make ${r.label} block it`}
                          className="absolute size-3 -translate-y-1/2 cursor-crosshair touch-none rounded-full border-2 border-surface-raised bg-content-subtle hover:bg-brand-500"
                          style={{ left: x0 + 2, top: y0 }}
                          onPointerDown={(e) => {
                            e.stopPropagation()
                            e.currentTarget.setPointerCapture(e.pointerId)
                            setLink({ from: r, x0, y0, ...localPoint(e) })
                          }}
                          onPointerMove={(e) => link && link.from.key === r.key && setLink({ ...link, ...localPoint(e) })}
                          onPointerUp={(e) => {
                            if (!link || link.from.key !== r.key) return
                            setLink(null)
                            dropLink(r, e)
                          }}
                          onPointerCancel={() => setLink(null)}
                        />
                      )
                    })
                    : null}
                </div>
                {drag && dragDays
                  ? <div className="pointer-events-none absolute right-2 top-1 z-20 rounded-md bg-content px-2 py-0.5 text-[11px] font-medium text-surface-raised">{dragDays > 0 ? '+' : ''}{dragDays} day{Math.abs(dragDays) === 1 ? '' : 's'}</div>
                  : null}
              </div>
            </div>
          </div>
        )}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-content-muted">
        <span className="inline-flex items-center gap-1.5"><span aria-hidden className="h-2.5 w-5 rounded bg-brand-600" /> Epic</span>
        <span className="inline-flex items-center gap-1.5"><span aria-hidden className="h-2.5 w-5 rounded-full bg-sky-200 dark:bg-sky-500/30" /> Work item, tinted by its state</span>
        <span className="inline-flex items-center gap-1.5"><span aria-hidden className="h-3 w-0.5 bg-amber-500" /> Today</span>
        <span>◆ Release</span>
      </div>
      <p className="text-[11px] text-content-subtle">
        Drag a bar
 to move it, its edges to change start or end; arrow keys move a focused bar a day (Shift: its end). The amber line is today; ◆ marks releases.{showUndated ? ' Rows without dates: click a day, or drag across days, to schedule.' : ''}{deps ? ' Drag the dot at the end of a bar onto another bar to draw a dependency (dependencies are removed in Plane itself — its API has no call for it). Red arrows: the blocker finishes after the blocked item starts.' : ''}
      </p>
        </>
      )}
      {openIssue ? <IssueDrawer projectId={openIssue.project} issueId={openIssue.id} onClose={() => setOpenIssue(null)} onPick={(id) => setOpenIssue({ ...openIssue, id })} /> : null}
    </div>
  )
}
