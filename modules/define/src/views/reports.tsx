import { createContext, type MutableRefObject, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { EmptyIcon } from '../components/empty-icon.tsx'
import { Button, EmptyState, useToast } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import type { plane } from '@adhar/api-clients'
import { useProject } from '../data/plane.ts'
import {
  classifyError,
  downloadText,
  HISTORY_BATCH,
  useContainerIds,
  useContainersIds,
  useCyclesFor,
  useIssueHistories,
  useMemberNames,
  useModulesFor,
  useProjectsData,
  useSnapshots,
} from '../data/insights-data.ts'
import { useDrill } from '../data/insights-drill.ts'
import { estimateVariance, worklogReport } from '../data/worklog-report.ts'
import { analyse, analysisRows, type Choice, type Dim, DIM_LABEL, DIMS, formatChoice, monthKey, MULTI, OTHER, parseChoice } from '../data/custom-analytics.ts'
import { KINDS, useDocs, type WorklogDoc } from '../data/work-store.ts'
import { formatMinutes } from '../data/work-time.ts'
import {
  averageAge,
  burn,
  controlChart,
  createdVsResolved,
  DAY,
  epicForecast,
  firstStarted,
  type Group,
  GROUP_LABEL,
  isOpen,
  type Metric,
  percentile,
  type Segment,
  sprintReport,
  startOfDay,
  timeInStatus,
  timelineFromHistory,
  toCsv,
  toMs,
  velocity,
  type WorkItem,
  workload,
} from '../data/insights-math.ts'
import { cfd, timelineFromDays } from '../data/insights-snapshot.ts'
import { defineLink, OPEN_CATEGORIES, useDefineParams, useSetDefineParams } from '../data/insights-nav.ts'
import { ItemRow, Loading, MiniSelect, Provenance, SourceNote, Stat, StateChip, useGroupColor } from '../components/insights-ui.tsx'
import { downloadXlsx } from '../data/export-xlsx.ts'
import { ActionMenu } from '../components/pages-ui.tsx'
import { IconBars, IconDownload, IconLink, IconPeople, IconSprint, Popover } from '../components/work-ui.tsx'
import { fmtDay, GroupedBars, LineChart, Meter, MUTED, RankBars, Scatter, StackedArea, useSeriesColor } from '../components/insights-viz.tsx'
import { copyAndToast } from '../data/clipboard.ts'

/**
 * Agile reports for the active project — Jira's report set on live Plane
 * data, with each chart saying where its numbers come from:
 *
 *   • timestamps on issues (created_at / completed_at) — burndown, burnup,
 *     created vs resolved, average age, lead time, epic forecast;
 *   • Plane's cycle totals — velocity (counts);
 *   • cycle/module membership endpoints — sprint and epic scope;
 *   • console daily snapshots (`define.snapshot`) — cumulative flow and
 *     day-granular time in status / cycle time;
 *   • Plane's per-issue activity log, read on request for a bounded batch —
 *     exact time in status and cycle time.
 */

type ReportId = 'burndown' | 'burnup' | 'velocity' | 'cfd' | 'control' | 'created' | 'age' | 'status' | 'workload' | 'sprint' | 'epic' | 'worklog' | 'custom'

type ReportGroup = 'Sprints' | 'Flow' | 'Work' | 'Explore'
const REPORTS: Array<{ id: ReportId; label: string; description: string; group: ReportGroup }> = [
  { id: 'burndown', label: 'Burndown', description: 'Remaining sprint work vs the ideal line', group: 'Sprints' },
  { id: 'burnup', label: 'Burnup', description: 'Completed vs total scope', group: 'Sprints' },
  { id: 'velocity', label: 'Velocity', description: 'Committed vs completed per sprint', group: 'Sprints' },
  { id: 'sprint', label: 'Sprint report', description: 'What a sprint finished', group: 'Sprints' },
  { id: 'cfd', label: 'Cumulative flow', description: 'Work in each state over time', group: 'Flow' },
  { id: 'control', label: 'Control chart', description: 'Cycle / lead time per item', group: 'Flow' },
  { id: 'status', label: 'Time in status', description: 'Where work waits', group: 'Flow' },
  { id: 'created', label: 'Created vs resolved', description: 'Inflow against outflow', group: 'Flow' },
  { id: 'age', label: 'Average age', description: 'How old open work is', group: 'Work' },
  { id: 'workload', label: 'Workload', description: 'Open work per person', group: 'Work' },
  { id: 'epic', label: 'Epic report', description: 'Progress and forecast of an epic', group: 'Work' },
  { id: 'worklog', label: 'Time logged', description: 'Hours logged per person, item and day', group: 'Work' },
  { id: 'custom', label: 'Custom', description: 'Any field against any other, by count or points', group: 'Explore' },
]
const GROUP_ICON: Record<ReportGroup, ReactNode> = {
  Sprints: <IconSprint />,
  Flow: <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M3 17c3 0 4-4 7-4s4 3 7 3 3-2 4-2" /><path d="M3 11c3 0 4-5 7-5s4 4 7 4 3-2 4-2" /></svg>,
  Work: <IconPeople />,
  Explore: <IconBars />,
}

/** What the shown report hands the shared bar: its controls (portalled into the bar) and its export rows. */
interface ReportExport {
  title: string
  subtitle?: string
  name: string
  rows?(): Array<Record<string, unknown>>
}
const ReportBarContext = createContext<{ slot: HTMLElement | null; current: MutableRefObject<ReportExport | null> } | null>(null)

const RANGES = [
  { value: '14', label: 'Last 14 days' },
  { value: '30', label: 'Last 30 days' },
  { value: '90', label: 'Last 90 days' },
  { value: '180', label: 'Last 180 days' },
]

interface Filters {
  assignee: string
  label: string
  priority: string
}

export function Reports({ projectId }: { projectId?: string }) {
  const params = useDefineParams()
  const setParams = useSetDefineParams()
  const report = (REPORTS.some((r) => r.id === params.report) ? params.report : 'burndown') as ReportId
  const project = useProject(projectId)
  const projects = useMemo(() => (project.data ? [project.data] : []), [project.data])
  const data = useProjectsData(projects, { labels: true })
  const cycles = useCyclesFor(projectId ? [projectId] : [])[0]
  const modules = useModulesFor(projectId ? [projectId] : [])[0]
  const [filters, setFilters] = useState<Filters>({ assignee: '', label: '', priority: '' })
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  const current = useRef<ReportExport | null>(null)
  const memberName = useMemberNames()
  const now = useMemo(() => Date.now(), [data.updatedAt])
  const days = Number(params.range ?? '30') || 30
  const from = startOfDay(now - (days - 1) * DAY)

  if (!projectId) return <EmptyState icon={<EmptyIcon name="folder" />} title="Pick a project" description="Reports read one project at a time." />

  const items = data.items.filter((i) =>
    (!filters.assignee || (filters.assignee === '-' ? !i.assignees.length : i.assignees.includes(filters.assignee))) &&
    (!filters.label || i.labels.includes(filters.label)) &&
    (!filters.priority || i.priority === filters.priority)
  )
  const filtered = !!(filters.assignee || filters.label || filters.priority)
  const filtersLabel = [
    filters.assignee ? `assignee ${filters.assignee === '-' ? 'unassigned' : memberName(filters.assignee)}` : '',
    filters.label ? `label ${data.labels.find((l) => l.id === filters.label)?.name ?? ''}` : '',
    filters.priority ? `priority ${filters.priority}` : '',
  ].filter(Boolean).join(', ')
  const err = data.errors[0] ? classifyError(data.errors[0]) : null
  const ctx: Ctx = {
    projectId,
    project: project.data,
    items,
    allItems: data.items,
    states: data.states,
    labels: data.labels,
    cycles: cycles?.data ?? [],
    modules: modules?.data ?? [],
    cyclesLoading: !!cycles?.isLoading,
    now,
    from,
    days,
    filtered,
  }

  const meta = REPORTS.find((r) => r.id === report)!
  return (
    <ReportBarContext.Provider value={{ slot, current }}>
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-edge-default bg-surface-raised p-2" data-print-hide>
          <ReportPicker value={report} onChange={(r) => setParams({ report: r })} />
          <span aria-hidden className="hidden h-6 w-px bg-edge-subtle sm:block" />
          <div ref={setSlot} className="flex flex-wrap items-center gap-2 empty:hidden" />
          <span aria-hidden className="hidden h-6 w-px bg-edge-subtle sm:block" />
          <FilterRow data={data} filters={filters} onChange={setFilters} />
          <div className="ml-auto flex items-center gap-1.5">
            <ExportMenu project={project.data?.name} items={items} states={data.states} filters={filtersLabel} />
          </div>
        </div>
        {err ? <SourceNote kind={err.kind} message={err.message} /> : null}
        <div className="adhar-print-root min-w-0 space-y-4">
          <div className="hidden print:block">
            <div className="text-[11px] uppercase tracking-wider text-content-subtle">{project.data?.name ?? 'Project'} · Define report</div>
            <div className="text-[11px] text-content-subtle">Printed {new Date().toLocaleString()}{filtersLabel ? ` · Filters: ${filtersLabel}` : ''}</div>
          </div>
          <p className="sr-only">{meta.description}</p>
          {data.isLoading && !data.items.length ? <Loading variant="chart" label="Loading project data…" /> : (
            <div key={report} className="space-y-4 motion-safe:animate-[adhar-fade-in_200ms_ease-out]">
              {report === 'burndown' || report === 'burnup' ? <BurnReport ctx={ctx} kind={report} /> : null}
              {report === 'velocity' ? <VelocityReport ctx={ctx} /> : null}
              {report === 'cfd' ? <CfdReport ctx={ctx} /> : null}
              {report === 'control' ? <ControlReport ctx={ctx} /> : null}
              {report === 'created' ? <CreatedReport ctx={ctx} /> : null}
              {report === 'age' ? <AgeReport ctx={ctx} /> : null}
              {report === 'status' ? <StatusReport ctx={ctx} /> : null}
              {report === 'workload' ? <WorkloadReport ctx={ctx} /> : null}
              {report === 'sprint' ? <SprintReportView ctx={ctx} /> : null}
              {report === 'epic' ? <EpicReport ctx={ctx} /> : null}
              {report === 'worklog' ? <WorklogReportView ctx={ctx} /> : null}
              {report === 'custom' ? <CustomReportView ctx={ctx} /> : null}
            </div>
          )}
        </div>
      </div>
    </ReportBarContext.Provider>
  )
}

function ReportPicker({ value, onChange }: { value: ReportId; onChange(r: ReportId): void }) {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const cur = REPORTS.find((r) => r.id === value)!
  const groups: ReportGroup[] = ['Sprints', 'Flow', 'Work', 'Explore']
  return (
    <>
      <button ref={anchor} type="button" onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open} className="inline-flex h-8 items-center gap-2 rounded-lg bg-surface-sunken px-2.5 text-[13px] font-semibold text-content hover:bg-surface-sunken/70">
        <span className="text-brand-600 dark:text-brand-300">{GROUP_ICON[cur.group]}</span>
        {cur.label}
        <span className="text-content-subtle"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden className={cn('transition-transform', open && 'rotate-180')}><path d="m6 9 6 6 6-6" /></svg></span>
      </button>
      <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} width={560}>
        <div className="grid grid-cols-1 gap-x-2 gap-y-3 overflow-auto p-3 sm:grid-cols-2">
          {groups.map((g) => (
            <section key={g}>
              <div className="mb-1 flex items-center gap-1.5 px-2 text-[10.5px] font-semibold uppercase tracking-wider text-content-subtle">{GROUP_ICON[g]} {g}</div>
              <ul>
                {REPORTS.filter((r) => r.group === g).map((r) => (
                  <li key={r.id}>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={r.id === value}
                      onClick={() => {
                        setOpen(false)
                        onChange(r.id)
                      }}
                      className={cn('block w-full rounded-lg px-2 py-1.5 text-left hover:bg-surface-sunken', r.id === value && 'bg-surface-sunken')}
                    >
                      <span className={cn('block text-[13px]', r.id === value ? 'font-semibold text-content' : 'text-content')}>{r.label}</span>
                      <span className="block text-[11px] text-content-subtle">{r.description}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </Popover>
    </>
  )
}

const slugName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'report'

/** Print just the report (see the print rules in the console stylesheet) — the browser's "Save as PDF". */
function printReport() {
  document.body.classList.add('adhar-printing')
  const done = () => {
    document.body.classList.remove('adhar-printing')
    globalThis.removeEventListener('afterprint', done)
  }
  globalThis.addEventListener('afterprint', done)
  globalThis.print()
}

function ExportMenu({ project, items, states, filters }: { project?: string; items: WorkItem[]; states: plane.State[]; filters: string }) {
  const bar = useContext(ReportBarContext)
  const toast = useToast()
  const name = useMemberNames()
  const day = new Date().toISOString().slice(0, 10)
  const report = () => bar?.current.current
  const file = (ext: string) => `${slugName(project ?? 'project')}-${report()?.name ?? 'report'}-${day}.${ext}`
  const itemRows = () => {
    const stateName = new Map(states.map((s) => [s.id, s.name]))
    return items.map((i) => ({
      key: i.key ?? '',
      title: i.name,
      state: stateName.get(i.state) ?? '',
      group: GROUP_LABEL[i.group] ?? i.group,
      priority: i.priority ?? '',
      assignees: i.assignees.map((a) => name(a)).join('; '),
      points: i.points ?? '',
      created: new Date(i.createdAt).toISOString().slice(0, 10),
      completed: i.completedAt ? new Date(i.completedAt).toISOString().slice(0, 10) : '',
    }))
  }
  return (
    <ActionMenu
      label="Export report"
      trigger={<span className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-edge-default bg-surface-raised px-2.5 text-[12.5px] font-medium text-content hover:bg-surface-sunken"><IconDownload /> Export</span>}
      items={[
        {
          id: 'xlsx',
          label: 'Excel workbook (.xlsx)',
          icon: <XlsIcon />,
          run: () => {
            const r = report()
            const rows = r?.rows?.() ?? []
            const about = [{ field: 'Project', value: project ?? '' }, { field: 'Report', value: r?.title ?? '' }, { field: 'Summary', value: r?.subtitle ?? '' }, { field: 'Filters', value: filters || 'None' }, { field: 'Exported', value: new Date().toISOString() }]
            downloadXlsx(file('xlsx'), [...(rows.length ? [{ name: r?.title ?? 'Report', rows }] : []), { name: 'Work items', rows: itemRows() }, { name: 'About', rows: about }])
            toast.success('Excel workbook downloaded', { description: rows.length ? `${rows.length} report rows and ${items.length} work items` : `${items.length} work items` })
          },
        },
        {
          id: 'csv',
          label: 'CSV (report data)',
          icon: <IconDownload />,
          run: () => {
            const rows = report()?.rows?.() ?? []
            if (!rows.length) return toast.info('This report has no table to export — try Excel for the work items')
            downloadText(file('csv'), toCsv(rows))
          },
        },
        { id: 'pdf', label: 'PDF / Print', icon: <PrintIcon />, run: printReport },
        'divider',
        { id: 'link', label: 'Copy link to this report', icon: <IconLink />, run: () => copyAndToast(toast, defineLink({}), 'Link copied') },
      ]}
    />
  )
}

const XlsIcon = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M3 9h18M3 15h18M9 3v18" /></svg>
)
const PrintIcon = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M6 9V3h12v6" /><rect x="3" y="9" width="18" height="8" rx="2" /><path d="M7 14h10v7H7z" /></svg>
)

interface Ctx {
  projectId: string
  project?: plane.Project
  items: WorkItem[]
  allItems: WorkItem[]
  states: plane.State[]
  labels: plane.Label[]
  cycles: plane.Cycle[]
  modules: plane.Module[]
  cyclesLoading: boolean
  now: number
  from: number
  days: number
  filtered: boolean
}

function FilterRow({ data, filters, onChange }: { data: ReturnType<typeof useProjectsData>; filters: Filters; onChange(f: Filters): void }) {
  const name = useMemberNames()
  const people = [...new Set(data.items.flatMap((i) => i.assignees))]
  return (
    <div className="flex flex-wrap items-center gap-2">
      <MiniSelect label="Assignee" value={filters.assignee} onChange={(v) => onChange({ ...filters, assignee: v })} options={[{ value: '', label: 'Anyone' }, { value: '-', label: 'Unassigned' }, ...people.map((p) => ({ value: p, label: name(p) })).sort((a, b) => a.label.localeCompare(b.label))]} />
      <MiniSelect label="Label" value={filters.label} onChange={(v) => onChange({ ...filters, label: v })} options={[{ value: '', label: 'Any label' }, ...data.labels.map((l) => ({ value: l.id, label: l.name }))]} />
      <MiniSelect label="Priority" value={filters.priority} onChange={(v) => onChange({ ...filters, priority: v })} options={[{ value: '', label: 'Any priority' }, ...['urgent', 'high', 'medium', 'low', 'none'].map((p) => ({ value: p, label: p === 'none' ? 'No priority' : p[0].toUpperCase() + p.slice(1) }))]} />
      {filters.assignee || filters.label || filters.priority ? <Button size="xs" variant="ghost" onClick={() => onChange({ assignee: '', label: '', priority: '' })}>Clear</Button> : null}
    </div>
  )
}

/** Report heading. Its controls render in the shared bar above; its rows feed the Export menu. */
function ReportHead({ title, subtitle, controls, csv, csvName }: { title: string; subtitle?: ReactNode; controls?: ReactNode; csv?(): Array<Record<string, unknown>>; csvName?: string }) {
  const bar = useContext(ReportBarContext)
  useEffect(() => {
    if (!bar) return
    bar.current.current = { title, subtitle: typeof subtitle === 'string' ? subtitle : undefined, name: csvName ?? slugName(title), rows: csv }
  })
  useEffect(() => () => {
    if (bar) bar.current.current = null
  }, [bar])
  return (
    <div className="min-w-0">
      <h2 className="text-[18px] font-semibold tracking-tight text-content">{title}</h2>
      {subtitle ? <p className="mt-0.5 text-[13px] text-content-muted">{subtitle}</p> : null}
      {controls && bar?.slot ? createPortal(controls, bar.slot) : controls && !bar ? <div className="mt-2 flex flex-wrap items-center gap-2">{controls}</div> : null}
    </div>
  )
}

/** Headline figures above a chart: flat tiles, one row. */
function Kpis({ items }: { items: Array<{ label: string; value: ReactNode; hint?: ReactNode; tone?: 'warn' | 'bad' }> }) {
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
      {items.map((k) => (
        <div key={k.label} className="rounded-xl border border-edge-default bg-surface-raised px-4 py-3 break-inside-avoid">
          <div className="text-[11px] font-medium text-content-muted">{k.label}</div>
          <div className={cn('mt-0.5 text-[22px] font-semibold tabular-nums tracking-tight text-content', k.tone === 'warn' && 'text-amber-700 dark:text-amber-300', k.tone === 'bad' && 'text-rose-700 dark:text-rose-300')}>{k.value}</div>
          {k.hint ? <div className="truncate text-[11px] text-content-subtle">{k.hint}</div> : null}
        </div>
      ))}
    </div>
  )
}

function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('rounded-xl border border-edge-default bg-surface-raised p-5 break-inside-avoid', className)}>{children}</div>
}

function RangeSelect() {
  const params = useDefineParams()
  const setParams = useSetDefineParams()
  return <MiniSelect label="Range" value={params.range ?? '30'} onChange={(v) => setParams({ range: v === '30' ? undefined : v })} options={RANGES} />
}

function MetricSelect({ value, onChange }: { value: Metric; onChange(m: Metric): void }) {
  return <MiniSelect label="Measure" value={value} onChange={onChange} options={[{ value: 'count', label: 'Issue count' }, { value: 'points', label: 'Story points' }]} />
}

function CycleSelect({ ctx, filter }: { ctx: Ctx; filter?(c: plane.Cycle): boolean }) {
  const params = useDefineParams()
  const setParams = useSetDefineParams()
  const list = ctx.cycles.filter((c) => c.start_date && c.end_date && (!filter || filter(c)))
  const sorted = [...list].sort((a, b) => (b.start_date ?? '').localeCompare(a.start_date ?? ''))
  const value = params.cycle && list.some((c) => c.id === params.cycle) ? params.cycle : pickDefaultCycle(sorted)?.id ?? ''
  return (
    <MiniSelect
      label="Sprint"
      value={value}
      onChange={(v) => setParams({ cycle: v })}
      options={sorted.length ? sorted.map((c) => ({ value: c.id, label: `${c.name}${c.status === 'current' ? ' (active)' : c.status === 'upcoming' ? ' (upcoming)' : ''}` })) : [{ value: '', label: 'No dated cycles' }]}
    />
  )
}

function pickDefaultCycle(sorted: plane.Cycle[]): plane.Cycle | undefined {
  return sorted.find((c) => c.status === 'current') ?? sorted.find((c) => c.status === 'completed') ?? sorted[0]
}

function useSelectedCycle(ctx: Ctx): plane.Cycle | undefined {
  const params = useDefineParams()
  const dated = ctx.cycles.filter((c) => c.start_date && c.end_date)
  return dated.find((c) => c.id === params.cycle) ?? pickDefaultCycle([...dated].sort((a, b) => (b.start_date ?? '').localeCompare(a.start_date ?? '')))
}

function useMembersOf(ctx: Ctx, kind: 'cycle' | 'module', id: string | undefined) {
  const ids = useContainerIds(ctx.projectId, kind, id)
  const byId = new Map(ctx.items.map((i) => [i.id, i]))
  return { ...ids, items: (ids.data ?? []).map((x) => byId.get(x)).filter((i): i is WorkItem => !!i) }
}

/* ───── burndown / burnup ───── */

function BurnReport({ ctx, kind }: { ctx: Ctx; kind: 'burndown' | 'burnup' }) {
  const c = useSeriesColor()
  const [metric, setMetric] = useState<Metric>('count')
  const cycle = useSelectedCycle(ctx)
  const members = useMembersOf(ctx, 'cycle', cycle?.id)
  const start = toMs(cycle?.start_date) ?? ctx.now
  const end = toMs(cycle?.end_date) ?? ctx.now
  const b = burn(members.items, start, end, ctx.now, metric)
  const unit = metric === 'points' ? 'pts' : 'issues'
  const noPoints = metric === 'points' && members.items.every((i) => i.points == null)
  const series = kind === 'burndown'
    ? [
      { name: 'Remaining', color: c(0), points: b.points.filter((p) => p.remaining !== undefined).map((p) => [p.t, p.remaining!] as [number, number]) },
      { name: 'Ideal', color: 'var(--color-content-subtle)', dashed: true, points: b.points.map((p) => [p.t, p.ideal] as [number, number]) },
    ]
    : [
      { name: 'Scope', color: c(1), points: b.points.filter((p) => p.scope !== undefined).map((p) => [p.t, p.scope!] as [number, number]) },
      { name: 'Completed', color: c(0), points: b.points.filter((p) => p.completed !== undefined).map((p) => [p.t, p.completed!] as [number, number]) },
    ]
  return (
    <>
      <ReportHead
        title={kind === 'burndown' ? 'Sprint burndown' : 'Sprint burnup'}
        subtitle={cycle ? `${cycle.name} · ${cycle.start_date} → ${cycle.end_date} · ${b.total} ${unit} in scope` : 'Pick a sprint with start and end dates.'}
        controls={<><CycleSelect ctx={ctx} /><MetricSelect value={metric} onChange={setMetric} /></>}
        csvName={kind}
        csv={() => b.points.map((p) => ({ date: new Date(p.t).toISOString().slice(0, 10), remaining: p.remaining ?? '', ideal: Math.round(p.ideal * 10) / 10, completed: p.completed ?? '', scope: p.scope ?? '' }))}
      />
      {cycle && !members.isLoading
        ? (() => {
          const last = b.points.filter((p) => p.remaining !== undefined).at(-1)
          const remaining = last?.remaining ?? b.total
          const done = Math.max(0, b.total - remaining)
          const ideal = b.points.filter((p) => p.t <= ctx.now).at(-1)?.ideal
          const behind = ideal != null && remaining > ideal + 0.5
          const left = Math.max(0, Math.ceil((end - ctx.now) / DAY))
          return (
            <Kpis
              items={[
                { label: 'In scope', value: b.total, hint: unit },
                { label: 'Done', value: done, hint: b.total ? `${Math.round((done / b.total) * 100)}% complete` : undefined },
                { label: 'Remaining', value: remaining, hint: ideal != null ? `${behind ? 'behind' : 'on'} the ideal line (${Math.round(ideal)})` : undefined, tone: behind ? 'warn' : undefined },
                { label: 'Days left', value: end > ctx.now ? left : 'Ended', hint: `ends ${fmtDay(end)}` },
              ]}
            />
          )
        })()
        : null}
      <Card>
        {ctx.cyclesLoading || members.isLoading ? <Loading /> : members.error ? <SourceNote {...classifyError(members.error)} /> : !cycle
          ? <p className="text-[12px] text-content-subtle">This project has no cycles with dates. Create one under Cycles.</p>
          : noPoints
          ? <p className="text-[12px] text-content-subtle">No item in this sprint has an estimate. Switch to issue count, or estimate the work.</p>
          : <LineChart series={series} height={300} domain={[startOfDay(start), startOfDay(end)]} formatY={(v) => (Number.isInteger(v) ? String(v) : v.toFixed(1))} emptyLabel="No work in this sprint yet." />}
        <Provenance>
          Built from the issues currently in the sprint and their completion dates (Plane's <code>completed_at</code>). Cancelled work is out of scope. Plane's API does not record when an
          issue joined a cycle, so work moved in mid-sprint counts from its creation date{kind === 'burnup' ? ' — scope steps up on that day' : ''}.
          {ctx.filtered ? ' Filters apply.' : ''}
        </Provenance>
      </Card>
    </>
  )
}

/* ───── velocity ───── */

function VelocityReport({ ctx }: { ctx: Ctx }) {
  const c = useSeriesColor()
  const [metric, setMetric] = useState<Metric>('count')
  const finished = ctx.cycles.filter((cy) => cy.end_date && (toMs(cy.end_date) ?? 0) + DAY <= ctx.now)
    .sort((a, b) => (a.end_date ?? '').localeCompare(b.end_date ?? ''))
    .slice(-8)
  // Points need each sprint's membership — one id-only request per sprint, only when asked.
  const ids = useContainersIds(metric === 'points' ? ctx.projectId : undefined, 'cycle', metric === 'points' ? finished.map((x) => x.id) : [])
  const byId = new Map(ctx.allItems.map((i) => [i.id, i]))
  const itemsByCycle = metric === 'points' && ids.every((q) => q.data)
    ? new Map(finished.map((cy, k) => [cy.id, (ids[k].data ?? []).map((x) => byId.get(x)).filter((i): i is WorkItem => !!i)]))
    : undefined
  const v = velocity(finished, ctx.now, itemsByCycle)
  const pts = metric === 'points'
  const loadingPts = pts && ids.some((q) => q.isLoading)
  return (
    <>
      <ReportHead
        title="Velocity"
        subtitle={v.rows.length ? `Average of the last ${Math.min(3, v.rows.length)} sprints: ${pts ? `${(v.averagePts ?? 0).toFixed(1)} points` : `${v.average.toFixed(1)} issues`}` : 'Velocity needs at least one finished sprint.'}
        controls={<MetricSelect value={metric} onChange={setMetric} />}
        csvName="velocity"
        csv={() => v.rows.map((r) => ({ sprint: r.name, ended: new Date(r.end).toISOString().slice(0, 10), committed: r.committed, completed: r.completed, committed_points: r.committedPts ?? '', completed_points: r.completedPts ?? '' }))}
      />
      {v.rows.length
        ? (() => {
          const val = (r: (typeof v.rows)[number], k: 'committed' | 'completed') => (pts ? (k === 'committed' ? r.committedPts : r.completedPts) ?? 0 : r[k])
          const last = v.rows.at(-1)!
          const committed = v.rows.reduce((a, r) => a + val(r, 'committed'), 0)
          const completed = v.rows.reduce((a, r) => a + val(r, 'completed'), 0)
          const best = v.rows.reduce((a, r) => (val(r, 'completed') > val(a, 'completed') ? r : a))
          const rate = committed ? Math.round((completed / committed) * 100) : 0
          const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1))
          return (
            <Kpis
              items={[
                { label: 'Average velocity', value: fmt(pts ? v.averagePts ?? 0 : v.average), hint: `${pts ? 'points' : 'issues'} · last ${Math.min(3, v.rows.length)} sprints` },
                { label: 'Last sprint', value: fmt(val(last, 'completed')), hint: `${last.name} · of ${fmt(val(last, 'committed'))} committed` },
                { label: 'Say / do ratio', value: `${rate}%`, hint: 'completed ÷ committed, all shown', tone: rate < 70 ? 'warn' : undefined },
                { label: 'Best sprint', value: fmt(val(best, 'completed')), hint: best.name },
              ]}
            />
          )
        })()
        : null}
      <Card>
        {ctx.cyclesLoading || loadingPts ? <Loading /> : (
          <GroupedBars
            categories={v.rows.map((r) => r.name)}
            series={[
              { name: 'Committed', color: c(1), values: v.rows.map((r) => (pts ? r.committedPts ?? 0 : r.committed)) },
              { name: 'Completed', color: c(0), values: v.rows.map((r) => (pts ? r.completedPts ?? 0 : r.completed)) },
            ]}
            height={300}
            emptyLabel="No finished sprints yet."
          />
        )}
        <Provenance>
          Counts come from Plane's cycle totals; “committed” is the sprint's final scope (minus cancelled) — Plane does not snapshot scope at sprint start.
          {pts ? ' Points add up the estimates of the issues still in each sprint.' : ''}
        </Provenance>
      </Card>
    </>
  )
}

/* ───── cumulative flow ───── */

function CfdReport({ ctx }: { ctx: Ctx }) {
  const groupColor = useGroupColor()
  const [metric, setMetric] = useState<Metric>('count')
  const snaps = useSnapshots(ctx.projectId, ctx.from, ctx.now)
  const order: Group[] = ['completed', 'started', 'unstarted', 'backlog']
  const flow = cfd(snaps.days, metric, order)
  const enough = snaps.days.length >= 2
  // Before snapshots exist: the two bands issue timestamps can support.
  const buckets = createdVsResolved(ctx.allItems, ctx.from, ctx.now)
  const preexisting = ctx.allItems.filter((i) => i.createdAt < ctx.from)
  const baseOpen = preexisting.length
  return (
    <>
      <ReportHead
        title="Cumulative flow"
        subtitle={enough ? `Daily snapshots since ${fmtDay(snaps.firstDay!)}` : 'Per-state history is still being collected.'}
        controls={<><RangeSelect /><MetricSelect value={metric} onChange={setMetric} /></>}
        csvName="cumulative-flow"
        csv={() => snaps.days.map((d) => ({ date: new Date(d.t).toISOString().slice(0, 10), ...Object.fromEntries(order.map((g) => [GROUP_LABEL[g], (metric === 'points' ? d.points[g] : d.counts[g]) ?? 0])) }))}
      />
      <Card>
        {snaps.isLoading ? <Loading /> : snaps.storeError ? <SourceNote {...snaps.storeError} /> : enough
          ? <StackedArea height={280} series={flow.map((f) => ({ name: GROUP_LABEL[f.group], color: groupColor(f.group), points: f.points }))} />
          : (
            <LineChart
              height={260}
              series={[
                { name: 'Created (cumulative)', color: groupColor('unstarted'), points: buckets.map((b) => [b.t, baseOpen + b.cumCreated]) },
                { name: 'Done (cumulative)', color: groupColor('completed'), points: buckets.map((b) => [b.t, preexisting.filter((i) => i.group === 'completed' && (i.completedAt ?? 0) < ctx.from).length + b.cumResolved]) },
              ]}
            />
          )}
        <Provenance>
          {enough
            ? <>History starts on {fmtDay(snaps.firstDay!)}: Plane's API has no project-wide state history, so the console records every issue's state once a day whenever someone opens this project in Define (stored console-side). Gaps are days nobody looked.</>
            : <>Per-state bands appear once two daily snapshots exist{snaps.firstDay ? ` (first taken ${fmtDay(snaps.firstDay)})` : ' — the first is taken now'}. Until then this shows the two bands issue timestamps support: everything created vs everything done.</>}
          {ctx.filtered ? ' Filters do not apply to snapshot bands.' : ''}
        </Provenance>
      </Card>
    </>
  )
}

/* ───── control chart + time in status (history sources) ───── */

type HistorySource = 'lead' | 'snapshots' | 'plane'

function useTimelines(ctx: Ctx, items: WorkItem[], source: HistorySource, load: boolean) {
  const snaps = useSnapshots(source === 'snapshots' ? ctx.projectId : undefined, ctx.from - 60 * DAY, ctx.now)
  const ids = items.map((i) => i.id)
  const hist = useIssueHistories(ctx.projectId, ids, source === 'plane' && load)
  const timelines = new Map<string, Segment[]>()
  if (source === 'snapshots') {
    for (const i of items) if (i.seq != null) {
      const tl = timelineFromDays(i.seq, snaps.days, ctx.now)
      if (tl.length) timelines.set(i.id, tl)
    }
  } else if (source === 'plane' && hist.data) {
    for (const i of items) {
      const rows = hist.data.get(i.id)
      if (rows) timelines.set(i.id, timelineFromHistory(i, rows, ctx.states, ctx.now))
    }
  }
  return { timelines, snaps, hist }
}

function SourcePicker({ value, onChange, allowLead }: { value: HistorySource; onChange(s: HistorySource): void; allowLead?: boolean }) {
  return (
    <MiniSelect
      label="Source"
      value={value}
      onChange={onChange}
      options={[
        ...(allowLead ? [{ value: 'lead' as const, label: 'Lead time (created → done)' }] : []),
        { value: 'snapshots' as const, label: 'Daily snapshots (console)' },
        { value: 'plane' as const, label: `Plane activity log (≤${HISTORY_BATCH} items)` },
      ]}
    />
  )
}

function HistoryGate({ source, hist, onLoad, count }: { source: HistorySource; hist: ReturnType<typeof useIssueHistories>; onLoad(): void; count: number }) {
  if (source !== 'plane') return null
  if (hist.isFetching) return <Loading variant="chart" progress label={`Reading Plane activity… ${hist.progress}/${hist.total}`} />
  if (hist.error) return <SourceNote {...classifyError(hist.error)} />
  if (hist.data) return null
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-edge-default bg-surface-sunken/40 px-3 py-2 text-[12px] text-content-muted">
      Reading exact state history costs one Plane request per item ({Math.min(count, HISTORY_BATCH)} here) from the console's shared budget.
      <Button size="sm" variant="primary" onClick={onLoad} disabled={!count}>Load history</Button>
    </div>
  )
}

function ControlReport({ ctx }: { ctx: Ctx }) {
  const c = useSeriesColor()
  const drill = useDrill(ctx.project ? [ctx.project] : [])
  const [source, setSource] = useState<HistorySource>('lead')
  const [load, setLoad] = useState(false)
  const done = ctx.items.filter((i) => i.group === 'completed' && (i.completedAt ?? 0) >= ctx.from).sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0))
  const sample = source === 'plane' ? done.slice(0, HISTORY_BATCH) : done
  const { timelines, snaps, hist } = useTimelines(ctx, sample, source, load)
  const startOf = source === 'lead' ? undefined : (i: WorkItem) => {
    const tl = timelines.get(i.id)
    return tl ? firstStarted(tl) : undefined
  }
  const usable = source === 'lead' ? sample : sample.filter((i) => startOf?.(i) !== undefined)
  const cc = controlChart(usable, ctx.from, ctx.now, startOf)
  const vals = cc.points.map((p) => p.days)
  const label = source === 'lead' ? 'Lead time' : 'Cycle time'
  const byId = new Map(ctx.items.map((i) => [i.id, i]))
  return (
    <>
      <ReportHead
        title="Control chart"
        subtitle={cc.points.length ? `${label}: mean ${cc.mean.toFixed(1)}d · median ${percentile(vals, 50).toFixed(1)}d · 85th pct ${percentile(vals, 85).toFixed(1)}d · ${cc.points.length} items` : `${label} of work finished in range`}
        controls={<><RangeSelect /><SourcePicker value={source} onChange={(s) => { setSource(s); setLoad(false) }} allowLead /></>}
        csvName="control-chart"
        csv={() => cc.points.map((p) => ({ key: p.key, name: p.name, done: new Date(p.t).toISOString(), days: Math.round(p.days * 100) / 100 }))}
      />
      <Card>
        <HistoryGate source={source} hist={hist} onLoad={() => setLoad(true)} count={done.length} />
        {source === 'snapshots' && snaps.storeError ? <SourceNote {...snaps.storeError} /> : null}
        <Scatter
          points={cc.points.map((p) => ({ id: p.id, t: p.t, v: p.days, label: `${p.key ? `${p.key} · ` : ''}${p.name}` }))}
          line={cc.rolling}
          refLines={cc.points.length ? [{ value: cc.mean, label: `mean ${cc.mean.toFixed(1)}d` }] : []}
          color={c(0)}
          lineColor={c(1)}
          pointName={label}
          lineName="Rolling average (5)"
          emptyLabel={source === 'lead' ? 'Nothing finished in this range.' : source === 'plane' && !hist.data ? 'Load history to plot cycle time.' : 'No finished item has a recorded start in this range.'}
          onSelect={(id) => { const i = byId.get(id); if (i) drill.item(i) }}
        />
        <Provenance>
          {source === 'lead' && 'Lead time runs from creation to completion — available for every item from Plane timestamps.'}
          {source === 'snapshots' && <>Cycle time from the console's daily snapshots: the first day an item was seen in a started state, to completion (day granularity){snaps.firstDay ? `; history starts ${fmtDay(snaps.firstDay)}` : '; no snapshots yet'}. Items that started before history began are left out.</>}
          {source === 'plane' && <>Cycle time from Plane's activity log for the {Math.min(done.length, HISTORY_BATCH)} most recently finished items: first move into a started state → completion.</>}
          {' '}Click a dot to open the item.
        </Provenance>
      </Card>
    </>
  )
}

function StatusReport({ ctx }: { ctx: Ctx }) {
  const c = useSeriesColor()
  const [source, setSource] = useState<HistorySource>('snapshots')
  const [load, setLoad] = useState(false)
  const pool = [...ctx.items].filter((i) => i.updatedAt >= ctx.from).sort((a, b) => b.updatedAt - a.updatedAt)
  const sample = source === 'plane' ? pool.slice(0, HISTORY_BATCH) : pool
  const { timelines, snaps, hist } = useTimelines(ctx, sample, source, load)
  const totals = timeInStatus([...timelines.values()])
  const stateById = new Map(ctx.states.map((s) => [s.id, s]))
  const rows = [...totals].map(([id, v]) => ({ id, name: stateById.get(id)?.name ?? 'Removed state', group: v.group, avgDays: v.ms / DAY / Math.max(1, v.items), totalDays: v.ms / DAY, items: v.items }))
    .sort((a, b) => b.avgDays - a.avgDays)
  return (
    <>
      <ReportHead
        title="Time in status"
        subtitle={`Average days an item spends in each state · ${timelines.size} item${timelines.size === 1 ? '' : 's'} with history`}
        controls={<><RangeSelect /><SourcePicker value={source === 'lead' ? 'snapshots' : source} onChange={(s) => { setSource(s); setLoad(false) }} /></>}
        csvName="time-in-status"
        csv={() => rows.map((r) => ({ state: r.name, group: r.group, items: r.items, avg_days: Math.round(r.avgDays * 100) / 100, total_days: Math.round(r.totalDays * 100) / 100 }))}
      />
      <Card>
        <HistoryGate source={source} hist={hist} onLoad={() => setLoad(true)} count={pool.length} />
        {source === 'snapshots' && snaps.isLoading ? <Loading /> : source === 'snapshots' && snaps.storeError ? <SourceNote {...snaps.storeError} /> : (
          <RankBars
            rows={rows.map((r) => ({ key: r.id, label: <span className="inline-flex items-center gap-2">{r.name} <StateChip group={r.group} /></span>, value: r.avgDays, sub: `${r.items} item${r.items === 1 ? '' : 's'} · ${r.totalDays.toFixed(1)} days in total` }))}
            color={c(0)}
            format={(v) => `${v.toFixed(1)}d`}
            empty={source === 'plane' && !hist.data ? 'Load history to measure time in status.' : 'No state history in this range yet.'}
          />
        )}
        <Provenance>
          Completed and cancelled states aren't timed. {source === 'snapshots'
            ? <>From the console's daily snapshots (day granularity){snaps.firstDay ? `, collected since ${fmtDay(snaps.firstDay)}` : ' — none collected yet; they start when people open this project'}.</>
            : <>From Plane's activity log for the {Math.min(pool.length, HISTORY_BATCH)} most recently updated items.</>}
        </Provenance>
      </Card>
    </>
  )
}

/* ───── created vs resolved, age ───── */

function CreatedReport({ ctx }: { ctx: Ctx }) {
  const c = useSeriesColor()
  const [bucket, setBucket] = useState<'day' | 'week'>(ctx.days > 60 ? 'week' : 'day')
  const [mode, setMode] = useState<'cumulative' | 'per'>('cumulative')
  const b = createdVsResolved(ctx.items, ctx.from, ctx.now, bucket)
  const last = b.at(-1)
  return (
    <>
      <ReportHead
        title="Created vs resolved"
        subtitle={last ? `${last.cumCreated} created · ${last.cumResolved} resolved · net ${last.cumCreated - last.cumResolved >= 0 ? '+' : ''}${last.cumCreated - last.cumResolved}` : undefined}
        controls={
          <>
            <RangeSelect />
            <MiniSelect label="Bucket" value={bucket} onChange={(v) => setBucket(v as 'day' | 'week')} options={[{ value: 'day', label: 'Daily' }, { value: 'week', label: 'Weekly' }]} />
            <MiniSelect label="Show" value={mode} onChange={(v) => setMode(v as 'cumulative' | 'per')} options={[{ value: 'cumulative', label: 'Cumulative' }, { value: 'per', label: `Per ${bucket}` }]} />
          </>
        }
        csvName="created-vs-resolved"
        csv={() => b.map((x) => ({ from: new Date(x.t).toISOString().slice(0, 10), created: x.created, resolved: x.resolved, cumulative_created: x.cumCreated, cumulative_resolved: x.cumResolved }))}
      />
      {last
        ? (
          <Kpis
            items={[
              { label: 'Created', value: last.cumCreated, hint: `in the last ${ctx.days} days` },
              { label: 'Resolved', value: last.cumResolved, hint: last.cumCreated ? `${Math.round((last.cumResolved / last.cumCreated) * 100)}% of created` : undefined },
              { label: 'Net change', value: `${last.cumCreated - last.cumResolved >= 0 ? '+' : ''}${last.cumCreated - last.cumResolved}`, hint: last.cumCreated > last.cumResolved ? 'backlog growing' : last.cumCreated < last.cumResolved ? 'backlog shrinking' : 'no change', tone: last.cumCreated - last.cumResolved > 5 ? 'warn' : undefined },
              { label: `Per ${bucket}`, value: (last.cumResolved / Math.max(1, b.length)).toFixed(1), hint: 'resolved on average' },
            ]}
          />
        )
        : null}
      <Card>
        <LineChart
          height={260}
          series={[
            { name: 'Created', color: c(1), points: b.map((x) => [x.t, mode === 'cumulative' ? x.cumCreated : x.created]) },
            { name: 'Resolved', color: c(0), points: b.map((x) => [x.t, mode === 'cumulative' ? x.cumResolved : x.resolved]) },
          ]}
        />
        <Provenance>Created from <code>created_at</code>, resolved from <code>completed_at</code> (done states only). A widening gap means the backlog is growing.{ctx.filtered ? ' Filters apply.' : ''}</Provenance>
      </Card>
    </>
  )
}

function AgeReport({ ctx }: { ctx: Ctx }) {
  const c = useSeriesColor()
  const a = averageAge(ctx.items, ctx.from, ctx.now)
  const drill = useDrill(ctx.project ? [ctx.project] : [])
  const oldest = ctx.items.filter(isOpen).sort((x, y) => x.createdAt - y.createdAt).slice(0, 8)
  const names = new Map(ctx.states.map((s) => [s.id, s.name]))
  return (
    <>
      <ReportHead
        title="Average age"
        subtitle={a.at(-1) ? `${a.at(-1)!.open} open items, ${a.at(-1)!.age.toFixed(1)} days old on average` : undefined}
        controls={<RangeSelect />}
        csvName="average-age"
        csv={() => a.map((x) => ({ date: new Date(x.t).toISOString().slice(0, 10), open: x.open, average_age_days: Math.round(x.age * 10) / 10 }))}
      />
      <Card>
        <LineChart height={240} series={[{ name: 'Average age (days)', color: c(0), points: a.map((x) => [x.t, x.age]) }]} formatY={(v) => `${Math.round(v)}d`} />
        <Provenance>For each day: the mean age of items created by then and not yet done or cancelled. Cancelled items count as closed on their last update.{ctx.filtered ? ' Filters apply.' : ''}</Provenance>
      </Card>
      <Card>
        <h3 className="mb-1 text-[13px] font-semibold text-content">Oldest open work</h3>
        {oldest.length
          ? <ul className="divide-y divide-edge-subtle">{oldest.map((i) => <ItemRow key={i.id} item={i} stateName={names.get(i.state)} now={ctx.now} onOpen={() => drill.item(i)} trailing={<span className="w-14 shrink-0 text-right text-[11px] tabular-nums text-content-subtle">{Math.floor((ctx.now - i.createdAt) / DAY)}d</span>} />)}</ul>
          : <p className="text-[12px] text-content-subtle">No open work.</p>}
      </Card>
    </>
  )
}

/* ───── workload ───── */

function WorkloadReport({ ctx }: { ctx: Ctx }) {
  const c = useSeriesColor()
  const name = useMemberNames()
  const drill = useDrill(ctx.project ? [ctx.project] : [])
  const [metric, setMetric] = useState<Metric>('count')
  const rows = workload(ctx.items, ctx.now)
  return (
    <>
      <ReportHead
        title="Workload"
        subtitle="Open work per assignee — an item with two assignees counts for both."
        controls={<MetricSelect value={metric} onChange={setMetric} />}
        csvName="workload"
        csv={() => rows.map((r) => ({ assignee: name(r.assignee), open: r.open, in_progress: r.inProgress, overdue: r.overdue, points: r.points }))}
      />
      <Card>
        <RankBars
          rows={rows.map((r) => ({ key: r.assignee, label: name(r.assignee), value: metric === 'points' ? r.points : r.open, sub: `${r.inProgress} in progress · ${r.overdue} overdue${metric === 'count' && r.points ? ` · ${r.points} pts` : ''}` }))}
          color={c(0)}
          format={(v) => (metric === 'points' ? `${v} pts` : String(v))}
          empty="No open work."
          onSelect={(k) => drill.issues({ statusCategory: OPEN_CATEGORIES, assignee: k ? name(k) : 'EMPTY' })}
        />
      </Card>
    </>
  )
}

/* ───── sprint report ───── */

function SprintReportView({ ctx }: { ctx: Ctx }) {
  const cycle = useSelectedCycle(ctx)
  const members = useMembersOf(ctx, 'cycle', cycle?.id)
  const drill = useDrill(ctx.project ? [ctx.project] : [])
  const color = useSeriesColor()
  const start = toMs(cycle?.start_date) ?? ctx.now
  const end = toMs(cycle?.end_date) ?? ctx.now
  const r = sprintReport(members.items, start)
  const b = burn(members.items, start, end, ctx.now)
  const names = new Map(ctx.states.map((s) => [s.id, s.name]))
  const section = (title: string, list: WorkItem[], q: ReactNode) => (
    <Card>
      <div className="mb-1 flex items-baseline justify-between gap-2">
        <h3 className="text-[13px] font-semibold text-content">{title} <span className="font-normal text-content-subtle">({list.length})</span></h3>
        {q}
      </div>
      {list.length
        ? <ul className="divide-y divide-edge-subtle">{list.map((i) => <ItemRow key={i.id} item={i} stateName={names.get(i.state)} now={ctx.now} onOpen={() => drill.item(i)} trailing={i.points != null ? <span className="w-10 shrink-0 text-right text-[11px] tabular-nums text-content-subtle">{i.points} pt</span> : null} />)}</ul>
        : <p className="text-[12px] text-content-subtle">None.</p>}
    </Card>
  )
  return (
    <>
      <ReportHead
        title="Sprint report"
        subtitle={cycle ? `${cycle.name} · ${cycle.start_date} → ${cycle.end_date}${cycle.status === 'current' ? ' · in progress' : ''}` : 'Pick a sprint.'}
        controls={<CycleSelect ctx={ctx} />}
        csvName="sprint-report"
        csv={() => members.items.map((i) => ({ key: i.key, name: i.name, outcome: i.group === 'completed' ? 'completed' : i.group === 'cancelled' ? 'cancelled' : 'not completed', points: i.points ?? '', created_after_start: i.createdAt > start ? 'yes' : '' }))}
      />
      {members.isLoading ? <Loading /> : members.error ? <SourceNote {...classifyError(members.error)} /> : !cycle ? null : (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Stat label="Completed" value={r.completed.length} hint={`${r.completedPts} pts`} />
            <Stat label="Not completed" value={r.notCompleted.length} hint={`${r.notCompletedPts} pts`} />
            <Stat label="Completion" value={`${r.completion}%`} />
            <Stat label="Created after start" value={r.createdAfterStart.length} hint="scope added" />
          </div>
          <Card>
            <LineChart
              height={200}
              series={[
                { name: 'Remaining', color: color(0), points: b.points.filter((p) => p.remaining !== undefined).map((p) => [p.t, p.remaining!]) },
                { name: 'Ideal', color: 'var(--color-content-subtle)', dashed: true, points: b.points.map((p) => [p.t, p.ideal]) },
              ]}
              domain={[startOfDay(start), startOfDay(end)]}
            />
          </Card>
          {section('Completed', r.completed, null)}
          {section('Not completed', r.notCompleted, <button type="button" className="text-[12px] font-medium text-brand-700 hover:underline dark:text-brand-300" onClick={() => drill.issues({ cycle: cycle.name, statusCategory: OPEN_CATEGORIES })}>Open in Issues →</button>)}
          {r.cancelled.length ? section('Cancelled', r.cancelled, null) : null}
          <Provenance>“Created after start” is the closest signal Plane's API gives for scope added mid-sprint (it doesn't record when an issue joined a cycle).</Provenance>
        </>
      )}
    </>
  )
}

/* ───── epic report ───── */

function EpicReport({ ctx }: { ctx: Ctx }) {
  const params = useDefineParams()
  const setParams = useSetDefineParams()
  const c = useSeriesColor()
  const drill = useDrill(ctx.project ? [ctx.project] : [])
  const mods = [...ctx.modules].sort((a, b) => a.name.localeCompare(b.name))
  const mod = mods.find((m) => m.id === params.module) ?? mods.find((m) => m.status === 'in-progress') ?? mods[0]
  const members = useMembersOf(ctx, 'module', mod?.id)
  const f = epicForecast(members.items, ctx.now)
  const first = Math.min(ctx.now, ...members.items.map((i) => i.createdAt))
  const from = Math.max(startOfDay(first), ctx.now - 180 * DAY)
  const b = createdVsResolved(members.items, from, ctx.now, ctx.now - from > 60 * DAY ? 'week' : 'day')
  const base = members.items.filter((i) => i.createdAt < from)
  const target = toMs(mod?.target_date)
  const names = new Map(ctx.states.map((s) => [s.id, s.name]))
  const open = members.items.filter(isOpen)
  return (
    <>
      <ReportHead
        title="Epic report"
        subtitle={mod ? `${mod.name}${mod.target_date ? ` · target ${mod.target_date}` : ''} · ${mod.status}` : 'This project has no modules (epics) yet.'}
        controls={<MiniSelect label="Epic" value={mod?.id ?? ''} onChange={(v) => setParams({ module: v })} options={mods.length ? mods.map((m) => ({ value: m.id, label: m.name })) : [{ value: '', label: 'No epics' }]} />}
        csvName="epic-report"
        csv={() => members.items.map((i) => ({ key: i.key, name: i.name, state: names.get(i.state) ?? i.group, points: i.points ?? '', created: new Date(i.createdAt).toISOString().slice(0, 10), completed: i.completedAt ? new Date(i.completedAt).toISOString().slice(0, 10) : '' }))}
      />
      {!mod ? null : members.isLoading ? <Loading /> : members.error ? <SourceNote {...classifyError(members.error)} /> : (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Stat label="Done" value={`${f.done}/${f.total}`} hint={f.total ? `${Math.round((f.done / f.total) * 100)}%` : undefined} />
            <Stat label="Remaining" value={f.remaining} />
            <Stat label="Throughput" value={`${f.ratePerWeek.toFixed(1)}/wk`} hint="last 4 weeks" />
            <Stat
              label="Forecast"
              value={f.remaining === 0 ? 'Done' : f.eta ? new Date(f.eta).toISOString().slice(0, 10) : '—'}
              hint={f.remaining && !f.eta ? 'nothing finished lately' : target && f.eta && f.eta > target + DAY ? `after target (${mod.target_date})` : target && f.eta ? 'before target' : undefined}
              tone={target && f.eta && f.eta > target + DAY ? 'warn' : undefined}
            />
          </div>
          <Card>
            <Meter value={f.total ? (f.done / f.total) * 100 : 0} color={c(0)} />
            <div className="mt-4">
              <LineChart
                height={220}
                series={[
                  { name: 'Scope', color: c(1), points: b.map((x) => [x.t, base.length + x.cumCreated]) },
                  { name: 'Done', color: c(0), points: b.map((x) => [x.t, base.filter((i) => i.group === 'completed' && (i.completedAt ?? 0) < from).length + x.cumResolved]) },
                ]}
              />
            </div>
            <Provenance>Burnup from the epic's current issues (Plane module membership). Forecast = remaining ÷ items finished per week over the last 4 weeks — a projection, not a promise.</Provenance>
          </Card>
          <Card>
            <div className="mb-1 flex items-baseline justify-between">
              <h3 className="text-[13px] font-semibold text-content">Open in this epic ({open.length})</h3>
              <button type="button" className="text-[12px] font-medium text-brand-700 hover:underline dark:text-brand-300" onClick={() => drill.issues({ module: mod.name, statusCategory: OPEN_CATEGORIES })}>Open in Issues →</button>
            </div>
            {open.length ? <ul className="divide-y divide-edge-subtle">{open.slice(0, 15).map((i) => <ItemRow key={i.id} item={i} stateName={names.get(i.state)} now={ctx.now} onOpen={() => drill.item(i)} />)}</ul> : <p className="text-[12px] text-content-subtle">Nothing open.</p>}
          </Card>
        </>
      )}
    </>
  )
}


/* ───── time logged ───── */

const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10)

function WorklogReportView({ ctx }: { ctx: Ctx }) {
  const c = useSeriesColor()
  const docs = useDocs<WorklogDoc>(KINDS.worklog)
  const drill = useDrill(ctx.project ? [ctx.project] : [])
  const byId = useMemo(() => new Map(ctx.allItems.map((i) => [i.id, i])), [ctx.allItems])
  const r = useMemo(
    () =>
      worklogReport((docs.data ?? []).map((d) => d.data), {
        projectId: ctx.projectId,
        from: dayKey(ctx.from),
        to: dayKey(ctx.now),
        only: ctx.filtered ? new Set(ctx.items.map((i) => i.id)) : undefined,
      }),
    [docs.data, ctx.projectId, ctx.from, ctx.now, ctx.filtered, ctx.items],
  )
  // Past ~6 weeks a bar per day is too thin to read: sum into weeks.
  const weekly = ctx.days > 45
  const buckets = useMemo(() => {
    if (!weekly) return r.byDay.map((d) => ({ label: fmtDay(Date.parse(d.day)), minutes: d.minutes }))
    const out: Array<{ label: string; minutes: number }> = []
    for (let i = 0; i < r.byDay.length; i += 7) {
      const week = r.byDay.slice(i, i + 7)
      out.push({ label: fmtDay(Date.parse(week[0].day)), minutes: week.reduce((n, d) => n + d.minutes, 0) })
    }
    return out
  }, [r.byDay, weekly])
  const label = (id: string) => {
    const i = byId.get(id)
    return i ? `${i.key ? `${i.key} · ` : ''}${i.name}` : 'Item no longer in this project'
  }
  const head = (
    <ReportHead
      title="Time logged"
      subtitle={r.total ? `${formatMinutes(r.total)} in ${r.entries} ${r.entries === 1 ? 'entry' : 'entries'} · ${r.byPerson.length} ${r.byPerson.length === 1 ? 'person' : 'people'} · ${r.byItem.length} ${r.byItem.length === 1 ? 'item' : 'items'}` : 'Time people logged on work items in this project.'}
      controls={<RangeSelect />}
      csvName="time-logged"
      csv={() => r.rows.map((x) => ({ date: x.date, key: byId.get(x.issueId)?.key ?? '', item: byId.get(x.issueId)?.name ?? '', person: x.name, minutes: x.minutes, hours: Math.round((x.minutes / 60) * 100) / 100, note: x.note }))}
    />
  )
  if (docs.isLoading) return <>{head}<Loading variant="table" label="Loading logged time…" /></>
  if (docs.error) return <>{head}<SourceNote kind="other" title="Logged time could not be read" message={(docs.error as Error).message} /></>
  if (!r.total) {
    return (
      <>
        {head}
        <EmptyState icon={<EmptyIcon name="chart" />} title="No time logged in this range" description="Open a work item and use Log time to record hours against it. The report fills in from those entries." />
      </>
    )
  }
  return (
    <>
      {head}
      <Card>
        <GroupedBars height={220} categories={buckets.map((b) => b.label)} series={[{ name: weekly ? 'Logged per week' : 'Logged per day', color: c(0), values: buckets.map((b) => b.minutes) }]} formatY={(v) => (v < 60 ? `${Math.round(v)}m` : `${Math.round((v / 60) * 10) / 10}h`)} />
      </Card>
      <div className="grid gap-3 lg:grid-cols-2">
        <Card>
          <h3 className="mb-2 text-[13px] font-semibold text-content">By person</h3>
          <RankBars
            rows={r.byPerson.map((p) => ({ key: p.by, label: p.name, value: p.minutes, sub: `${p.items} ${p.items === 1 ? 'item' : 'items'} · ${p.days} ${p.days === 1 ? 'day' : 'days'}` }))}
            color={c(0)}
            format={(v) => formatMinutes(v)}
          />
        </Card>
        <Card>
          <h3 className="mb-2 text-[13px] font-semibold text-content">By item</h3>
          <RankBars
            rows={r.byItem.slice(0, 25).map((i) => {
              const v = estimateVariance(i.minutes, i.original)
              return {
                key: i.issueId,
                label: label(i.issueId),
                value: i.minutes,
                sub: [v ? `${formatMinutes(v.minutes)} ${v.over ? 'over' : 'under'} the ${formatMinutes(i.original)} estimate` : 'no estimate', i.remaining != null ? `${formatMinutes(i.remaining)} remaining` : null, `${i.people} ${i.people === 1 ? 'person' : 'people'}`].filter(Boolean).join(' · '),
              }
            })}
            color={c(1)}
            format={(v) => formatMinutes(v)}
            onSelect={(k) => {
              const i = byId.get(k)
              if (i) drill.item(i)
            }}
          />
          {r.byItem.length > 25 ? <p className="mt-2 text-[11px] text-content-subtle">Top 25 of {r.byItem.length} items — the CSV has every entry.</p> : null}
        </Card>
      </div>
      <Provenance>Time is logged in the console (Plane's API has no time tracking). Estimates are each item's original estimate.{ctx.filtered ? ' Filters apply.' : ''}</Provenance>
    </>
  )
}

/* ───── custom analytics ───── */

const GROUP_ORDER: Group[] = ['backlog', 'unstarted', 'started', 'completed', 'cancelled']
const PRIORITY_ORDER = ['urgent', 'high', 'medium', 'low']

/**
 * Any dimension against any other. The choice lives in `?mode=<measure>.<x>.<segment>`
 * so a link reopens the same chart. Sprint and epic membership is read only
 * when one of them is chosen — it costs one Plane request per sprint or epic.
 */
function CustomReportView({ ctx }: { ctx: Ctx }) {
  const params = useDefineParams()
  const setParams = useSetDefineParams()
  const c = useSeriesColor()
  const name = useMemberNames()
  const choice = parseChoice(params.mode)
  const set = (patch: Partial<Choice>) => {
    const next = { ...choice, ...patch }
    if (next.segment === next.x) next.segment = null
    setParams({ mode: formatChoice(next) })
  }
  const uses = (d: Dim) => choice.x === d || choice.segment === d
  const cycleIds = useMemo(() => ctx.cycles.map((x) => x.id), [ctx.cycles])
  const moduleIds = useMemo(() => ctx.modules.map((x) => x.id), [ctx.modules])
  const inCycles = useContainersIds(ctx.projectId, 'cycle', uses('sprint') ? cycleIds : [])
  const inModules = useContainersIds(ctx.projectId, 'module', uses('epic') ? moduleIds : [])
  const membership = (ids: string[], qs: Array<{ data?: string[] }>) => {
    const m = new Map<string, string[]>()
    qs.forEach((q, i) => (q.data ?? []).forEach((item) => m.set(item, [...(m.get(item) ?? []), ids[i]])))
    return m
  }
  const sprintOf = useMemo(() => membership(cycleIds, inCycles), [cycleIds, inCycles.map((q) => q.dataUpdatedAt).join()]) // eslint-disable-line react-hooks/exhaustive-deps
  const epicOf = useMemo(() => membership(moduleIds, inModules), [moduleIds, inModules.map((q) => q.dataUpdatedAt).join()]) // eslint-disable-line react-hooks/exhaustive-deps
  const loading = [...inCycles, ...inModules].some((q) => q.isLoading)
  const failed = [...inCycles, ...inModules].find((q) => q.error)

  const a = useMemo(() => {
    const stateName = new Map(ctx.states.map((s) => [s.id, s.name]))
    const labelName = new Map(ctx.labels.map((l) => [l.id, l.name]))
    const cycleName = new Map(ctx.cycles.map((x) => [x.id, x.name]))
    const moduleName = new Map(ctx.modules.map((x) => [x.id, x.name]))
    const stateOrder = [...ctx.states].sort((x, y) => GROUP_ORDER.indexOf(x.group as Group) - GROUP_ORDER.indexOf(y.group as Group) || (x.sequence ?? 0) - (y.sequence ?? 0)).map((s) => s.id)
    const cycleOrder = [...ctx.cycles].sort((x, y) => (x.start_date ?? '9999').localeCompare(y.start_date ?? '9999')).map((x) => x.id)
    return analyse(ctx.items, {
      ...choice,
      pointsOf: (i) => i.points,
      keysOf: (i, d) =>
        d === 'status' ? [i.state]
          : d === 'group' ? [i.group]
          : d === 'priority' ? (i.priority && i.priority !== 'none' ? [i.priority] : [])
          : d === 'assignee' ? i.assignees
          : d === 'label' ? i.labels
          : d === 'sprint' ? sprintOf.get(i.id) ?? []
          : d === 'epic' ? epicOf.get(i.id) ?? []
          : d === 'created' ? [monthKey(i.createdAt)]
          : d === 'due' ? [monthKey(i.targetDate)]
          : [monthKey(i.completedAt)],
      labelOf: (d, k) =>
        d === 'status' ? stateName.get(k) ?? 'Removed status'
          : d === 'group' ? GROUP_LABEL[k as Group] ?? k
          : d === 'priority' ? k[0].toUpperCase() + k.slice(1)
          : d === 'assignee' ? name(k)
          : d === 'label' ? labelName.get(k) ?? 'Removed label'
          : d === 'sprint' ? cycleName.get(k) ?? 'Removed sprint'
          : d === 'epic' ? moduleName.get(k) ?? 'Removed epic'
          : k,
      order: (d) => (d === 'status' ? stateOrder : d === 'group' ? GROUP_ORDER : d === 'priority' ? PRIORITY_ORDER : d === 'sprint' ? cycleOrder : undefined),
    })
  }, [ctx.items, ctx.states, ctx.labels, ctx.cycles, ctx.modules, choice.measure, choice.x, choice.segment, sprintOf, epicOf, name])

  const measureLabel = choice.measure === 'points' ? 'Estimate points' : 'Work items'
  const fmt = (v: number) => String(Math.round(v * 10) / 10)
  const split = !!choice.segment
  // Colour follows the segment's place in its own order; the folded tail is always the neutral.
  const series = a.segments.map((s, i) => ({ name: split ? s.label : measureLabel, color: s.key === OTHER ? MUTED : c(i), values: a.cells[i] }))
  const multi = [choice.x, choice.segment].filter((d): d is Dim => !!d && MULTI.has(d))
  const dimOptions = DIMS.map((d) => ({ value: d, label: DIM_LABEL[d] }))
  const rows = analysisRows(a, DIM_LABEL[choice.x], measureLabel)
  const cols = rows[0] ? Object.keys(rows[0]) : []

  const head = (
    <ReportHead
      title="Custom"
      subtitle={`${measureLabel} by ${DIM_LABEL[choice.x].toLowerCase()}${choice.segment ? `, split by ${DIM_LABEL[choice.segment].toLowerCase()}` : ''} · ${a.items} ${a.items === 1 ? 'item' : 'items'}${choice.measure === 'points' ? ` · ${fmt(a.total)} points` : ''}`}
      controls={
        <>
          <MiniSelect label="Measure" value={choice.measure} onChange={(v) => set({ measure: v })} options={[{ value: 'count', label: 'Work items' }, { value: 'points', label: 'Estimate points' }]} />
          <MiniSelect label="X-axis" value={choice.x} onChange={(v) => set({ x: v })} options={dimOptions} />
          <MiniSelect<Dim | 'none'> label="Segment by" value={choice.segment ?? 'none'} onChange={(v) => set({ segment: v === 'none' ? null : v })} options={[{ value: 'none', label: 'None' }, ...dimOptions.filter((d) => d.value !== choice.x)]} />
        </>
      }
      csvName="custom-analytics"
      csv={() => rows}
    />
  )
  if (loading) return <>{head}<Loading label={`Loading ${uses('sprint') && uses('epic') ? 'sprint and epic' : uses('sprint') ? 'sprint' : 'epic'} membership…`} /></>
  if (!a.items) {
    return (
      <>
        {head}
        <EmptyState
          icon={<EmptyIcon name="chart" />}
          title={choice.measure === 'points' && a.unestimated ? 'No estimated work items' : 'No work items to chart'}
          description={choice.measure === 'points' && a.unestimated ? 'None of these work items has an estimate. Add estimates in the backlog, or measure by work items.' : ctx.filtered ? 'No work items match the filters above.' : 'Create work items in this project and they show up here.'}
          action={choice.measure === 'points' && a.unestimated ? <Button size="sm" onClick={() => set({ measure: 'count' })}>Measure by work items</Button> : undefined}
        />
      </>
    )
  }
  return (
    <>
      {head}
      {failed ? <SourceNote kind="other" title="Some sprint or epic membership could not be read" message={(failed.error as Error).message} /> : null}
      <Card>
        <GroupedBars height={260} categories={a.categories.map((x) => x.label)} series={series} formatY={fmt} />
        {multi.length || (choice.measure === 'points' && a.unestimated)
          ? (
            <Provenance>
              {multi.length ? `A work item with several ${multi.map((d) => DIM_LABEL[d].toLowerCase() + 's').join(' or ')} is counted once under each. ` : ''}
              {choice.measure === 'points' && a.unestimated ? `${a.unestimated} ${a.unestimated === 1 ? 'item has' : 'items have'} no estimate and ${a.unestimated === 1 ? 'is' : 'are'} left out.` : ''}
            </Provenance>
          )
          : null}
      </Card>
      <div className="overflow-x-auto rounded-xl border border-edge-default bg-surface-raised">
        <table className="w-full text-left text-[12.5px]">
          <thead>
            <tr className="border-b border-edge-default text-[11px] uppercase tracking-wider text-content-subtle">
              {cols.map((k, i) => <th key={k} scope="col" className={cn('px-4 py-2 font-semibold', i ? 'text-right' : '')}>{k}</th>)}
            </tr>
          </thead>
          <tbody className="divide-y divide-edge-subtle">
            {rows.map((r, ri) => (
              <tr key={a.categories[ri].key}>
                {cols.map((k, i) => (i
                  ? <td key={k} className="px-4 py-1.5 text-right tabular-nums text-content-muted last:font-medium last:text-content">{fmt(Number(r[k]))}</td>
                  : <th key={k} scope="row" className="px-4 py-1.5 font-medium text-content">{r[k]}</th>))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  )
}
