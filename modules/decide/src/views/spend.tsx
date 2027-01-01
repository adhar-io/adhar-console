import { useMemo, useState } from 'react'
import {
  Button,
  type Column,
  DataTable,
  Field,
  Input,
  Modal,
  PageHeader,
  Select,
  Skeleton,
  segmentClass,
  segmentedTrackClass,
  useToast,
  IconPlus,
} from '@adhar/shell-ui'
import { ColumnChart, LineChart, Meter, RankBars, STATUS_COLOR, useSeriesColor } from '../components/viz.tsx'
import { copyLink, DLink, Panel, ScopeRow, Segmented, SourceNote, StatusText, Tile, type Tone } from '../components/ui.tsx'
import {
  type Budget,
  type BudgetEval,
  type BudgetScope,
  componentTotals,
  type CostRow,
  type DayCost,
  daysInMonth,
  evaluateBudget,
  forecastMonth,
  formatBytes,
  formatCores,
  formatDeltaPct,
  formatUsd,
  monthStart,
  movers,
  periodChange,
  prevMonthStart,
  prevSamePeriod,
  type Recommendation,
  regroup,
  requestsSnippet,
  rightsize,
  savingsSummary,
  scaleForecast,
  type Spike,
  spikes,
  stackByGroup,
  unusedSpend,
} from '../data/cost-model.ts'
import {
  aggregateParam,
  DIMENSIONS,
  type DimensionId,
  dimensionOf,
  envOfNamespace,
  PLATFORM,
  projectOfNamespace,
  scopeDays,
  SPEND_RANGES,
  spendWindow,
  useAllocation,
  useBudgets,
  useDailySpend,
  useDeleteBudget,
  useDeleteSpendView,
  useRightsizeUsage,
  useSaveBudget,
  useSaveSpendView,
  useSpendViews,
} from '../data/cost.ts'
import { downloadCsv, toCsv } from '../data/csv.ts'
import { decideHref, PARAM_KEYS, useDecideParams, useSetDecideParams } from '../data/params.ts'
import { type DecideScope, useDecideScope } from '../data/scope.ts'

/**
 * Spend — an OpenCost cost explorer in four tabs:
 *
 *  • Overview — the month against last month with a forecast, daily cost
 *    stacked by the chosen grouping, cost by resource type, movers against
 *    the previous period and days that spiked.
 *  • Breakdown — allocation by namespace / project / team / environment /
 *    workload / label; a row opens its detail (trend, resource split,
 *    requested vs used, what it is made of, its rightsizing findings).
 *  • Savings — rightsizing from Prometheus usage with the numbers behind each
 *    finding and a copyable `resources.requests` block, idle capacity, and
 *    the groups paying most for requests they do not use.
 *  • Budgets — monthly budgets (doc store `decide.budget`).
 *
 * All state lives in the URL (`range`, `project`, `dim`, `label`, `tab`,
 * `group`), so a view is shared by its link or saved by name.
 */

const DAY = 86_400_000
const fmtDay = (t: number) => new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric', timeZone: 'UTC' })

type SpendTab = 'overview' | 'breakdown' | 'savings' | 'budgets'

const ic = (d: string) => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={d} />
  </svg>
)
const TABS: Array<{ id: SpendTab; label: string; icon: ReturnType<typeof ic> }> = [
  { id: 'overview', label: 'Overview', icon: ic('M3 3v18h18M7 14l4-4 3 3 5-6') },
  { id: 'breakdown', label: 'Breakdown', icon: ic('M4 6h16M4 12h10M4 18h6') },
  { id: 'savings', label: 'Savings', icon: ic('M12 2v20M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6') },
  { id: 'budgets', label: 'Budgets', icon: ic('M3 7h18v12H3zM3 11h18M7 15h3') },
]
const asTab = (v: string | undefined): SpendTab => (TABS.some((t) => t.id === v) ? (v as SpendTab) : 'overview')

/** The groups a namespace belongs to under a dimension; null when daily data can't be split that way. */
function nsGrouper(dim: DimensionId, scope: DecideScope): ((ns: string) => string[]) | null {
  switch (dim) {
    case 'namespace':
      return (ns) => [ns]
    case 'project':
      return (ns) => [projectOfNamespace(ns)]
    case 'team':
      return (ns) => {
        const p = projectOfNamespace(ns)
        if (p === PLATFORM) return [PLATFORM]
        const t = scope.teamsOf(p)
        return t.length ? t : ['(no team)']
      }
    case 'env':
      return (ns) => [envOfNamespace(ns)]
    default:
      return null
  }
}

function errText(e: unknown): string {
  return (e as Error)?.message ?? 'unknown error'
}

/** Namespace-level rows → the requested dimension (scope-filtered). */
function useDimRows(rows: CostRow[] | undefined, dim: DimensionId, scope: DecideScope): CostRow[] {
  return useMemo(() => {
    if (!rows) return []
    const nsOf = (r: CostRow) => (dim === 'workload' ? r.namespace ?? r.key.split('/')[0] : r.key)
    const kept = dim === 'label' || !scope.inScope ? rows : rows.filter((r) => {
      const p = projectOfNamespace(nsOf(r))
      return p !== PLATFORM && scope.matches(p)
    })
    switch (dim) {
      case 'project':
        return regroup(kept, (r) => [projectOfNamespace(r.key)])
      case 'team':
        return regroup(kept, (r) => {
          const p = projectOfNamespace(r.key)
          if (p === PLATFORM) return [PLATFORM]
          const t = scope.teamsOf(p)
          return t.length ? t : ['(no team)']
        })
      case 'env':
        return regroup(kept, (r) => [envOfNamespace(r.key)])
      default:
        return kept
    }
  }, [rows, dim, scope])
}

export function SpendSummary() {
  const scope = useDecideScope()
  const params = useDecideParams()
  const set = useSetDecideParams()
  const toast = useToast()
  const color = useSeriesColor()
  const now = Math.floor(Date.now() / 3_600_000) * 3_600_000
  const win = spendWindow(params.range, now)
  const dim = dimensionOf(params.dim).id
  const labelKey = params.label ?? ''
  const agg = aggregateParam(dim, labelKey)

  const ms = monthStart(now)
  const dailyStart = Math.min(prevMonthStart(now), win.start)
  const daily = useDailySpend(dailyStart, now)
  const current = useAllocation(agg, win.start, win.end)
  const previous = useAllocation(agg, win.prevStart, win.prevEnd)
  const mtdNs = useAllocation('namespace', ms, now)
  const budgets = useBudgets()
  const usage = useRightsizeUsage(true)

  const keep = scope.inScope ? (ns: string) => {
    const p = projectOfNamespace(ns)
    return p !== PLATFORM && scope.matches(p)
  } : null
  const days = useMemo(() => scopeDays(daily.data ?? [], keep), [daily.data, scope])
  const allDays = daily.data ?? []
  const forecast = useMemo(() => forecastMonth(days, now), [days, now])
  const clusterForecast = useMemo(() => forecastMonth(allDays, now), [allDays, now])
  const prev = useMemo(() => prevSamePeriod(days, now), [days, now])
  const rows = useDimRows(current.data?.rows, dim, scope)
  const prevRows = useDimRows(previous.data?.rows, dim, scope)
  const rangeTotal = rows.reduce((s, r) => s + r.total, 0)
  const idle = scope.inScope || dim === 'label' ? null : current.data?.idle ?? null
  const eff = weightedEfficiency(rows)

  const recs = useMemo(() => {
    const all = rightsize(usage.data ?? [], mtdNs.data?.rates ?? { cpu: null, ramGiB: null })
    return scope.inScope ? all.filter((r) => keep?.(r.namespace)) : all
  }, [usage.data, mtdNs.data, scope])

  const budgetRows = useMemo(() => evaluateBudgets(budgets.data ?? [], mtdNs.data?.rows ?? [], clusterForecast, scope), [budgets.data, mtdNs.data, clusterForecast, scope])
  const alerts = budgetRows.filter((b) => b.eval.status === 'over' || b.eval.status === 'forecast-over' || b.eval.status === 'warning')

  const tab = asTab(params.tab)
  const group = params.group ?? ''
  const grouper = useMemo(() => nsGrouper(dim, scope), [dim, scope])
  const winDays = useMemo(() => days.filter((d) => d.day >= win.start && d.day < win.end), [days, win.start, win.end])
  const prevTotal = previous.data ? prevRows.reduce((s, r) => s + r.total, 0) : null
  const change = current.data ? periodChange(rangeTotal, prevTotal, win.start, win.end) : null
  const spikeList = useMemo(() => spikes(days, now).filter((x) => x.day >= win.start && x.day < win.end), [days, now, win.start, win.end])
  const savings = useMemo(() => savingsSummary(recs, idle, win.start, win.end), [recs, idle, win.start, win.end])
  const unused = rows.reduce((s, r) => s + (unusedSpend(r) ?? 0), 0)
  const dimLabel = dimensionOf(dim).label.toLowerCase()
  /** Does a namespace belong to the opened group? (Workload / label groups are not namespace sets.) */
  const inGroup = useMemo(() => (grouper && group ? (ns: string) => grouper(ns).includes(group) : null), [grouper, group])
  const openGroup = (key: string) => set({ tab: 'breakdown', group: key })

  const exportCsv = () => {
    if (!rows.length) {
      toast.info('Nothing to export for this view')
      return
    }
    const header = ['key', 'total_usd', 'share_pct', 'cpu_usd', 'ram_usd', 'gpu_usd', 'storage_usd', 'network_usd', 'other_usd', 'cpu_request_cores', 'cpu_used_cores', 'ram_request_bytes', 'ram_used_bytes', 'efficiency_pct', 'unused_requests_usd', 'previous_usd']
    const prevBy = new Map(prevRows.map((r) => [r.key, r.total]))
    const body = rows.map((r) => [
      r.key,
      r.total,
      rangeTotal ? (r.total / rangeTotal) * 100 : 0,
      r.components.cpu,
      r.components.ram,
      r.components.gpu,
      r.components.storage,
      r.components.network,
      r.components.other,
      r.cpuReq,
      r.cpuUsed,
      r.ramReq,
      r.ramUsed,
      r.efficiency == null ? null : r.efficiency * 100,
      unusedSpend(r),
      prevBy.get(r.key) ?? 0,
    ])
    downloadCsv(`spend-${dim}-${win.id}-${scope.project || scope.team || 'all'}`, toCsv(header, body))
    toast.success(`Exported ${rows.length} rows`)
  }

  const exportDaily = () => {
    if (!winDays.length) {
      toast.info('No daily cost in this range')
      return
    }
    const stack = grouper ? stackByGroup(days, grouper, win.start, win.end, Number.MAX_SAFE_INTEGER) : null
    const header = ['day', 'total_usd', 'idle_usd', ...(stack?.names ?? [])]
    const body = winDays.map((d, i) => [new Date(d.day).toISOString().slice(0, 10), d.total, d.idle, ...(stack?.series.map((x) => x.points[i]?.[1] ?? 0) ?? [])])
    downloadCsv(`spend-daily-${dim}-${win.id}-${scope.project || scope.team || 'all'}`, toCsv(header, body))
    toast.success(`Exported ${winDays.length} days`)
  }

  const openCostDown = current.error && !current.data
  const notFound = (current.error as { status?: number } | null)?.status === 404 || (current.error as { status?: number } | null)?.status === 503

  return (
    <div className="space-y-6">
      <PageHeader
        title="Spend"
        actions={
          <div className="flex flex-wrap gap-2">
            <SavedViews />
            <Button size="sm" onClick={() => copyLink(toast)}>Copy link</Button>
            <Button size="sm" variant="primary" onClick={exportCsv}>Export CSV</Button>
          </div>
        }
      />

      <ScopeRow scope={scope} ranges={SPEND_RANGES} range={win.id} onRange={(id) => set({ range: id === 'mtd' ? '' : id })}>
        <Select
          aria-label="Group cost by"
          value={dim}
          onChange={(e) => set({ dim: e.target.value === 'project' ? '' : e.target.value, group: '' })}
          options={DIMENSIONS.map((d) => ({ value: d.id, label: `By ${d.label.toLowerCase()}` }))}
          wrapperClassName="w-full sm:w-44"
          className="h-8 text-xs"
        />
        {dim === 'label'
          ? (
            <Input
              aria-label="Label key"
              placeholder="app.kubernetes.io/name"
              defaultValue={labelKey}
              onKeyDown={(e) => {
                if (e.key === 'Enter') set({ label: (e.target as HTMLInputElement).value.trim(), group: '' })
              }}
              onBlur={(e) => e.target.value.trim() !== labelKey && set({ label: e.target.value.trim(), group: '' })}
              className="h-8 w-full text-xs sm:w-56"
            />
          )
          : null}
      </ScopeRow>

      {openCostDown
        ? (
          <SourceNote tone="warn">
            OpenCost is {notFound ? 'not configured' : 'unreachable'} ({errText(current.error)}). Spend reads{' '}
            <code>/api/svc/opencost/allocation/compute</code>; set <code>OPENCOST_URL</code> on the console (adhar-controlplane:
            <code> http://opencost.adhar-system.svc:9003</code>) to enable it. No figures are shown until it answers.
          </SourceNote>
        )
        : null}

      {alerts.length ? <BudgetAlerts rows={alerts} onOpen={() => set({ tab: 'budgets' })} /> : null}

      <Kpis
        loading={daily.isLoading || current.isLoading}
        mtd={forecast?.mtd ?? sumMonth(days, now)}
        prev={prev}
        forecast={forecast}
        change={change}
        comparedTo={win.id === 'mtd' ? 'same days last month' : 'the period before'}
        idle={idle}
        idleBase={idle == null ? null : rangeTotal + idle}
        eff={eff}
        rangeLabel={win.label}
        rangeTotal={current.data ? rangeTotal : null}
        scoped={!!scope.inScope}
      />

      <div role="tablist" aria-label="Spend views" className={`${segmentedTrackClass} w-fit max-w-full overflow-x-auto [scrollbar-width:none]`}>
        {TABS.map((t) => {
          const n = t.id === 'savings' ? recs.length : t.id === 'budgets' ? budgetRows.length : 0
          return (
            <button key={t.id} type="button" role="tab" aria-selected={t.id === tab} onClick={() => set({ tab: t.id === 'overview' ? '' : t.id })} className={segmentClass(t.id === tab, { size: 'sm', className: 'inline-flex items-center gap-1.5 pointer-coarse:px-3' })}>
              {t.icon}
              {t.label}
              {n ? <span className="tabular-nums text-content-subtle">{n}</span> : null}
            </button>
          )
        })}
      </div>

      {tab === 'overview'
        ? (
          <>
            <div className="grid gap-4 xl:grid-cols-2">
              <Panel title="This month vs last month" sub="Cumulative spend by day of month; dashed line is the forecast to month end.">
                <MonthChart days={days} now={now} forecast={forecast} loading={daily.isLoading} />
              </Panel>
              <CostOverTime days={days} winDays={winDays} start={win.start} end={win.end} rangeLabel={win.label} grouper={grouper} dimLabel={dimLabel} showIdle={idle != null} error={!!daily.error} loading={daily.isLoading} onExport={exportDaily} />
            </div>
            <div className="grid gap-4 lg:grid-cols-2">
              <Panel title="Cost by resource" sub={`${win.label}. What the allocated spend bought.`}>
                {current.isLoading ? <Skeleton height={140} /> : (
                  <RankBars
                    rows={componentTotals(rows).map((c) => ({ key: c.id, label: c.label, value: c.value, sub: `${(c.share * 100).toFixed(1)}% of ${formatUsd(rangeTotal)}` }))}
                    format={(v) => formatUsd(v, { precise: true })}
                    color={color(0)}
                    empty="No allocation in this range."
                  />
                )}
              </Panel>
              <Panel
                title="Top movers"
                sub={`${win.label} vs ${win.id === 'mtd' ? 'the same days last month' : 'the period before'}, by ${dimLabel}.`}
              >
                <Movers rows={rows} prevRows={prevRows} loading={previous.isLoading} onOpen={openGroup} />
              </Panel>
            </div>
            <Panel title="Spend spikes" sub="Days at least 25% and two standard deviations above the week before them, with the namespace that rose the most.">
              <Spikes list={spikeList} loading={daily.isLoading} enough={days.length >= 4} onOpen={dim === 'namespace' ? openGroup : (ns) => set({ dim: 'namespace', tab: 'breakdown', group: ns })} />
            </Panel>
          </>
        )
        : null}

      {tab === 'breakdown'
        ? (
          <>
            {group
              ? (
                <GroupDetail
                  name={group}
                  dim={dim}
                  row={rows.find((r) => r.key === group)}
                  prev={prevRows.find((r) => r.key === group)?.total ?? null}
                  total={rangeTotal}
                  days={days}
                  inGroup={inGroup}
                  nsRows={grouper && dim !== 'namespace' ? current.data?.rows ?? [] : []}
                  recs={recs}
                  win={win}
                  loading={current.isLoading}
                  onClose={() => set({ group: '' })}
                  onOpenNamespace={(ns) => set({ dim: 'namespace', group: ns })}
                  onFilterProject={dim === 'project' && group !== PLATFORM && scope.projects.some((p) => p.slug === group) ? () => set({ project: group, group: '' }) : undefined}
                />
              )
              : null}
            <Panel
              title={`Allocation by ${dimLabel}`}
              sub={dim === 'label'
                ? `OpenCost label aggregation (${labelKey || 'app.kubernetes.io/name'}) is cluster-wide; the project filter does not apply.`
                : `${win.label}. Efficiency = share of CPU and memory spend backed by actual use. Select a row for its detail.`}
            >
              {current.isLoading ? <Skeleton height={220} /> : rows.length === 0 ? (
                // One message, not one per half (chart + table) at different heights.
                <p className="py-8 text-center text-xs text-content-subtle">No allocation in this range.</p>
              ) : (
                <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                  <RankBars
                    rows={rows.slice(0, 8).map((r) => ({
                      key: r.key,
                      label: r.key,
                      value: r.total,
                      sub: rangeTotal ? `${((r.total / rangeTotal) * 100).toFixed(1)}% of ${formatUsd(rangeTotal)}` : undefined,
                    }))}
                    format={(v) => formatUsd(v, { precise: true })}
                    color={color(0)}
                    empty="No allocation in this range."
                    onSelect={openGroup}
                  />
                  <AllocationTable rows={rows} prevRows={prevRows} total={rangeTotal} onOpen={openGroup} />
                </div>
              )}
            </Panel>
          </>
        )
        : null}

      {tab === 'savings'
        ? (
          <>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Tile
                label="Rightsizing"
                value={usage.isLoading ? '…' : usage.error ? '—' : formatUsd(savings.rightsizing)}
                unit={usage.error || usage.isLoading ? undefined : '/ month'}
                sub={usage.error ? 'Prometheus did not answer' : `${savings.overCount} over-provisioned container${savings.overCount === 1 ? '' : 's'}`}
                footer={savings.underCount ? <StatusText tone="bad">{savings.underCount} under-provisioned</StatusText> : null}
              />
              <Tile
                label="Idle capacity"
                value={formatUsd(savings.idleMonthly)}
                unit={savings.idleMonthly == null ? undefined : '/ month'}
                sub={savings.idleMonthly == null ? (scope.inScope ? 'cluster-wide only — clear the project filter' : 'not reported by OpenCost') : `at the ${win.label.toLowerCase()} rate · nodes nobody requested`}
              />
              <Tile
                label="Unused requests"
                value={current.data ? formatUsd(unused) : '—'}
                sub={current.data ? `${win.label.toLowerCase()} · CPU and memory requested but not used` : 'no allocation data'}
                footer={rangeTotal > 0 && current.data ? <StatusText tone={unused / rangeTotal > 0.5 ? 'warn' : 'neutral'}>{Math.round((unused / rangeTotal) * 100)}% of allocated spend</StatusText> : null}
              />
            </div>
            <Panel
              title="Rightsizing"
              sub="Containers whose requests are far from 7-day observed use (CPU p95, memory peak). Savings at the cluster's blended OpenCost rates."
            >
              <Rightsizing recs={recs} error={usage.error} loading={usage.isLoading} scopeName={scope.project || scope.team || 'all'} />
            </Panel>
            <Panel title={`Paying most for unused requests · by ${dimLabel}`} sub={`${win.label}. CPU and memory cost × the share of the request that went unused. Select one for its detail.`}>
              {current.isLoading ? <Skeleton height={160} /> : (
                <RankBars
                  rows={rows.map((r) => ({ r, u: unusedSpend(r) ?? 0 })).filter((x) => x.u >= 0.01).sort((a, b) => b.u - a.u).slice(0, 8).map(({ r, u }) => ({
                    key: r.key,
                    label: r.key,
                    value: u,
                    sub: `${r.efficiency == null ? '—' : `${Math.round(r.efficiency * 100)}%`} efficient · ${formatUsd(r.total, { precise: true })} total`,
                  }))}
                  format={(v) => formatUsd(v, { precise: true })}
                  color={color(1)}
                  empty={rows.length ? 'Requests match use everywhere in this range.' : 'No allocation in this range.'}
                  onSelect={openGroup}
                />
              )}
            </Panel>
          </>
        )
        : null}

      {tab === 'budgets'
        ? (
          <Panel title="Budgets" sub="Monthly budgets stored for this organization. Status uses month-to-date spend and the forecast." actions={<BudgetEditorButton scope={scope} />}>
            <Budgets rows={budgetRows} error={budgets.error} loading={budgets.isLoading} scope={scope} daysLeft={daysInMonth(now) - (now - ms) / DAY} />
          </Panel>
        )
        : null}

      <p className="text-xs text-content-subtle">
        Source: OpenCost allocation API (<code>/allocation/compute</code>) through the console; usage from Prometheus. Platform namespaces
        (no <code>&lt;project&gt;-&lt;env&gt;</code> pattern) roll up as {PLATFORM}. Idle is shown only for the whole cluster.{' '}
        <DLink href={decideHref('dashboard')} className="text-brand-700 hover:underline dark:text-brand-300">Back to overview</DLink>
      </p>
    </div>
  )
}

/* ─────────── cost over time ─────────── */

function CostOverTime({ days, winDays, start, end, rangeLabel, grouper, dimLabel, showIdle, error, loading, onExport }: {
  days: DayCost[]
  winDays: DayCost[]
  start: number
  end: number
  rangeLabel: string
  grouper: ((ns: string) => string[]) | null
  dimLabel: string
  showIdle: boolean
  error: boolean
  loading: boolean
  onExport(): void
}) {
  const color = useSeriesColor()
  const [mode, setMode] = useState<'group' | 'idle'>('group')
  const byGroup = !!grouper && (mode === 'group' || !showIdle)
  const stack = useMemo(() => (grouper ? stackByGroup(days, grouper, start, end, 4) : null), [days, grouper, start, end])
  const series = byGroup && stack
    // Colour follows the group's rank over the whole range, so it holds from day to day; "Other" is the neutral grey.
    ? stack.series.map((x, i) => ({ ...x, color: color(x.name === 'Other' ? 4 : i) }))
    : [
      { name: 'Allocated', points: winDays.map((d) => [d.day, d.total - d.idle] as [number, number]), color: color(0) },
      ...(showIdle ? [{ name: 'Idle', points: winDays.map((d) => [d.day, d.idle] as [number, number]), color: color(4) }] : []),
    ]
  return (
    <Panel
      title={`Daily spend · ${rangeLabel.toLowerCase()}`}
      sub={byGroup ? `Allocated cost by ${dimLabel}; the four largest, the rest as Other.` : showIdle ? 'Allocated to workloads, plus idle (paid-for capacity nobody requested).' : 'In-scope namespaces.'}
      actions={
        <>
          {grouper && showIdle
            ? <Segmented<'group' | 'idle'> value={mode} onChange={setMode} label="Split daily spend by" options={[{ id: 'group', label: `By ${dimLabel}` }, { id: 'idle', label: 'Allocated vs idle' }]} />
            : null}
          <Button size="xs" variant="ghost" onClick={onExport}>Export days</Button>
        </>
      }
    >
      {loading ? <Skeleton height={220} /> : (
        <ColumnChart height={200} formatY={(v) => formatUsd(v)} series={series} emptyLabel={error ? 'OpenCost did not return daily data.' : 'No cost recorded in this range.'} />
      )}
    </Panel>
  )
}

/* ─────────── spikes ─────────── */

function Spikes({ list, loading, enough, onOpen }: { list: Spike[]; loading: boolean; enough: boolean; onOpen(ns: string): void }) {
  if (loading) return <Skeleton height={80} />
  if (!list.length) {
    return <p className="py-4 text-center text-xs text-content-subtle">{enough ? 'No day in this range stood out from the week before it.' : 'Needs at least four days of cost from OpenCost to judge a day against.'}</p>
  }
  return (
    <ul className="divide-y divide-edge-default">
      {list.slice(0, 8).map((x) => (
        <li key={x.day} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2 text-sm">
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="font-medium text-content">{new Date(x.day).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })}</span>
            {x.driver
              ? (
                <button type="button" onClick={() => onOpen(x.driver!.key)} className="truncate text-xs text-brand-700 hover:underline dark:text-brand-300" title={`Open ${x.driver.key}`}>
                  {x.driver.key} +{formatUsd(x.driver.delta, { precise: true })}
                </button>
              )
              : null}
          </span>
          <span className="flex shrink-0 items-baseline gap-3 tabular-nums">
            <span className="text-xs text-content-subtle">{formatUsd(x.expected, { precise: true })} expected → {formatUsd(x.total, { precise: true })}</span>
            <span className="font-medium text-content"><span aria-hidden>↑</span> {formatUsd(x.delta, { precise: true })}</span>
            <span className="w-12 text-right text-xs text-content-muted">{formatDeltaPct(x.pct)}</span>
          </span>
        </li>
      ))}
    </ul>
  )
}

/* ─────────── group detail ─────────── */

function GroupDetail({ name, dim, row, prev, total, days, inGroup, nsRows, recs, win, loading, onClose, onOpenNamespace, onFilterProject }: {
  name: string
  dim: DimensionId
  row: CostRow | undefined
  prev: number | null
  total: number
  days: DayCost[]
  inGroup: ((ns: string) => boolean) | null
  /** Namespace-level rows, for groups made of namespaces. */
  nsRows: CostRow[]
  recs: Recommendation[]
  win: { start: number; end: number; label: string }
  loading: boolean
  onClose(): void
  onOpenNamespace(ns: string): void
  onFilterProject?: () => void
}) {
  const color = useSeriesColor()
  // A namespace is made of workloads; that split is one more OpenCost call, made only while one is open.
  const workloads = useAllocation('namespace,controller', win.start, win.end, dim === 'namespace')
  const trend = useMemo(
    () => (inGroup ? days.filter((d) => d.day >= win.start && d.day < win.end).map((d) => [d.day, Object.entries(d.byKey).reduce((s, [ns, v]) => (inGroup(ns) ? s + v : s), 0)] as [number, number]) : []),
    [days, inGroup, win.start, win.end],
  )
  const members = dim === 'namespace'
    ? (workloads.data?.rows ?? []).filter((r) => (r.namespace ?? r.key.split('/')[0]) === name).map((r) => ({ key: r.key, label: r.key.split('/').slice(1).join('/') || r.key, value: r.total, kind: r.kind }))
    : inGroup
    ? nsRows.filter((r) => inGroup(r.key)).map((r) => ({ key: r.key, label: r.key, value: r.total, kind: undefined as string | undefined }))
    : []
  const mine = inGroup ? recs.filter((r) => inGroup(r.namespace)) : dim === 'workload' ? recs.filter((r) => r.namespace === name.split('/')[0]) : []
  const mineSave = mine.reduce((s, r) => s + (r.kind === 'over' ? r.monthlySavings ?? 0 : 0), 0)
  const title = <span className="break-all">{name}</span>
  const actions = (
    <>
      {onFilterProject ? <Button size="xs" onClick={onFilterProject}>Filter the page to this project</Button> : null}
      <Button size="xs" variant="ghost" onClick={onClose} aria-label="Close detail">Close</Button>
    </>
  )
  if (loading) return <Panel title={title} actions={actions}><Skeleton height={160} /></Panel>
  if (!row) {
    return (
      <Panel title={title} actions={actions}>
        <p className="py-4 text-center text-xs text-content-subtle">Nothing was allocated to {name} in {win.label.toLowerCase()}.</p>
      </Panel>
    )
  }
  const waste = unusedSpend(row)
  const parts = componentTotals([row])
  return (
    <Panel title={title} sub={`${dimensionOf(dim).label} · ${win.label.toLowerCase()}`} actions={actions}>
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-5">
        <Stat label="Cost" value={formatUsd(row.total, { precise: true })} sub={total ? `${((row.total / total) * 100).toFixed(1)}% of the view` : undefined} />
        <Stat label="vs prior period" value={prev == null ? '—' : formatDeltaPct(prev > 0 ? (row.total - prev) / prev : null)} sub={prev == null ? 'nothing to compare' : `${formatUsd(prev, { precise: true })} before`} />
        <Stat label="Efficiency" value={row.efficiency == null ? '—' : `${Math.round(row.efficiency * 100)}%`} sub="of CPU + memory spend used" />
        <Stat label="Unused requests" value={formatUsd(waste, { precise: true })} sub={waste == null ? 'nothing requested' : 'requested, not used'} />
        <Stat label="Rightsizing" value={mine.length ? formatUsd(mineSave) : '—'} sub={mine.length ? `/ month · ${mine.length} finding${mine.length === 1 ? '' : 's'}` : dim === 'label' ? 'not mapped to labels' : 'no findings'} />
      </dl>
      <div className="mt-5 grid gap-6 lg:grid-cols-2">
        <div className="min-w-0 space-y-4">
          {inGroup
            ? (
              <div>
                <h4 className="mb-2 text-xs font-medium text-content-muted">Daily cost</h4>
                <ColumnChart height={150} formatY={(v) => formatUsd(v)} series={[{ name: name, points: trend, color: color(0) }]} emptyLabel="No daily cost in this range." />
              </div>
            )
            : null}
          <div>
            <h4 className="mb-2 text-xs font-medium text-content-muted">Requested vs used</h4>
            <div className="space-y-3">
              <Meter value={row.cpuUsed} max={row.cpuReq} color={color(0)} label={row.cpuReq > 0 ? `CPU · ${formatCores(row.cpuUsed)} used of ${formatCores(row.cpuReq)} requested (${Math.round((row.cpuUsed / row.cpuReq) * 100)}%)` : 'CPU · no requests set'} />
              <Meter value={row.ramUsed} max={row.ramReq} color={color(0)} label={row.ramReq > 0 ? `Memory · ${formatBytes(row.ramUsed)} used of ${formatBytes(row.ramReq)} requested (${Math.round((row.ramUsed / row.ramReq) * 100)}%)` : 'Memory · no requests set'} />
            </div>
          </div>
        </div>
        <div className="min-w-0 space-y-4">
          <div>
            <h4 className="mb-2 text-xs font-medium text-content-muted">Cost by resource</h4>
            <RankBars rows={parts.map((c) => ({ key: c.id, label: c.label, value: c.value, sub: `${(c.share * 100).toFixed(1)}%` }))} format={(v) => formatUsd(v, { precise: true })} color={color(0)} empty="No cost components reported." />
          </div>
          {dim === 'namespace' || members.length
            ? (
              <div>
                <h4 className="mb-2 text-xs font-medium text-content-muted">{dim === 'namespace' ? 'Workloads' : 'Namespaces'}</h4>
                {dim === 'namespace' && workloads.isLoading ? <Skeleton height={80} /> : dim === 'namespace' && workloads.error ? (
                  <p className="text-xs text-content-subtle">OpenCost did not return the workload split ({errText(workloads.error)}).</p>
                ) : (
                  <RankBars
                    rows={members.sort((a, b) => b.value - a.value).slice(0, 8).map((m) => ({ key: m.key, label: m.label, value: m.value, sub: m.kind }))}
                    format={(v) => formatUsd(v, { precise: true })}
                    color={color(1)}
                    empty="No workloads with cost in this range."
                    onSelect={dim === 'namespace' ? undefined : onOpenNamespace}
                  />
                )}
              </div>
            )
            : null}
        </div>
      </div>
      {mine.length
        ? (
          <div className="mt-5">
            <h4 className="mb-1 text-xs font-medium text-content-muted">Rightsizing findings</h4>
            <ul className="divide-y divide-edge-default">
              {mine.slice(0, 5).map((r) => (
                <li key={`${r.namespace}/${r.container}`} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1.5 text-sm">
                  <span className="min-w-0 truncate"><span className="font-medium text-content">{r.container}</span> <span className="text-xs text-content-subtle">{r.namespace} · {r.reason}</span></span>
                  <span className="shrink-0 text-xs tabular-nums text-content-muted">{r.kind === 'under' ? 'raise requests' : r.monthlySavings == null ? '—' : `${formatUsd(r.monthlySavings, { precise: true })}/mo`}</span>
                </li>
              ))}
            </ul>
          </div>
        )
        : null}
    </Panel>
  )
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] font-medium text-content-muted">{label}</dt>
      <dd className="mt-0.5 text-lg font-semibold tabular-nums tracking-tight text-content">{value}</dd>
      {sub ? <dd className="text-[11px] text-content-subtle">{sub}</dd> : null}
    </div>
  )
}

function sumMonth(days: Array<{ day: number; total: number }>, now: number): number | null {
  const ms = monthStart(now)
  const m = days.filter((d) => d.day >= ms)
  return m.length ? m.reduce((s, d) => s + d.total, 0) : null
}

function weightedEfficiency(rows: CostRow[]): number | null {
  let w = 0
  let e = 0
  for (const r of rows) {
    if (r.efficiency == null) continue
    const weight = r.components.cpu + r.components.ram
    w += weight
    e += r.efficiency * weight
  }
  return w > 0 ? e / w : null
}

/* ─────────── KPIs ─────────── */

function Kpis({ loading, mtd, prev, forecast, change, comparedTo, idle, idleBase, eff, rangeLabel, rangeTotal, scoped }: {
  loading: boolean
  mtd: number | null
  prev: { total: number; full: number; covered: boolean }
  forecast: ReturnType<typeof forecastMonth>
  change: ReturnType<typeof periodChange> | null
  comparedTo: string
  idle: number | null
  idleBase: number | null
  eff: number | null
  rangeLabel: string
  rangeTotal: number | null
  scoped: boolean
}) {
  if (loading) {
    return (
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
        {[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} height={104} className="rounded-xl" />)}
      </div>
    )
  }
  const delta = mtd != null && prev.covered && prev.total > 0 ? (mtd - prev.total) / prev.total : null
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
      <Tile
        label="Month to date"
        value={formatUsd(mtd)}
        sub={prev.covered ? `${formatUsd(prev.total)} same days last month` : 'no data for last month'}
        footer={delta == null ? null : <StatusText tone={delta > 0.1 ? 'warn' : 'neutral'}>{formatDeltaPct(delta)} vs last month</StatusText>}
      />
      <Tile
        label="Forecast · month end"
        value={formatUsd(forecast?.forecast)}
        sub={forecast ? `${formatUsd(forecast.low)}–${formatUsd(forecast.high)} · ${formatUsd(forecast.runRate, { precise: true })}/day over ${forecast.basisDays}d` : 'needs one complete day this month'}
        footer={prev.covered ? <span className="text-[11px] text-content-muted">Last month closed at {formatUsd(prev.full)}</span> : null}
      />
      <Tile
        label={`Daily average · ${rangeLabel.toLowerCase()}`}
        value={change ? formatUsd(change.perDay, { precise: true }) : '—'}
        unit={change ? '/ day' : undefined}
        sub={change ? `${formatUsd(change.current)} allocated in the range` : 'no allocation data'}
        footer={change?.pct == null ? null : <StatusText tone={change.pct > 0.1 ? 'warn' : 'neutral'}>{formatDeltaPct(change.pct)} vs {comparedTo}</StatusText>}
      />
      <Tile
        label="Idle capacity"
        value={idle == null || !idleBase ? '—' : `${((idle / idleBase) * 100).toFixed(0)}%`}
        sub={idle == null ? (scoped ? 'cluster-wide only' : 'not reported') : !idleBase ? 'no allocation in range' : `${formatUsd(idle)} of ${formatUsd(idleBase)} · ${rangeLabel.toLowerCase()}`}
      />
      <Tile
        label="Efficiency"
        value={eff == null ? '—' : `${Math.round(eff * 100)}%`}
        sub={rangeTotal == null || (eff == null && !rangeTotal) ? 'no allocation data' : 'of CPU + memory spend used'}
        footer={eff == null ? null : <StatusText tone={eff >= 0.6 ? 'good' : eff >= 0.35 ? 'warn' : 'bad'}>{eff >= 0.6 ? 'Healthy' : eff >= 0.35 ? 'Over-provisioned' : 'Mostly unused'}</StatusText>}
      />
    </div>
  )
}

/* ─────────── month chart ─────────── */

function MonthChart({ days, now, forecast, loading }: { days: Array<{ day: number; total: number }>; now: number; forecast: ReturnType<typeof forecastMonth>; loading: boolean }) {
  const color = useSeriesColor()
  const ms = monthStart(now)
  const ps = prevMonthStart(now)
  const dim = daysInMonth(now)
  const cum = (from: number, to: number, shift: number) => {
    let acc = 0
    return days.filter((d) => d.day >= from && d.day < to).map((d) => {
      acc += d.total
      return [d.day + shift + DAY, acc] as [number, number]
    })
  }
  const thisMonth = cum(ms, ms + dim * DAY, 0)
  const lastMonth = cum(ps, ms, ms - ps).filter(([t]) => t <= ms + dim * DAY)
  const end = ms + dim * DAY
  const fc: Array<[number, number]> = forecast && thisMonth.length ? [thisMonth[thisMonth.length - 1], [end, forecast.forecast]] : []
  if (loading) return <Skeleton height={220} />
  return (
    <LineChart
      height={200}
      domain={[ms, end]}
      formatY={(v) => formatUsd(v)}
      formatX={fmtDay}
      series={[
        { name: 'This month', points: thisMonth, color: color(0) },
        { name: 'Last month (same day)', points: lastMonth, color: color(1) },
        ...(fc.length ? [{ name: 'Forecast', points: fc, color: color(0), dashed: true }] : []),
      ]}
      emptyLabel="No daily cost from OpenCost yet."
    />
  )
}

/* ─────────── allocation table ─────────── */

function AllocationTable({ rows, prevRows, total, onOpen }: { rows: CostRow[]; prevRows: CostRow[]; total: number; onOpen(key: string): void }) {
  const prev = new Map(prevRows.map((r) => [r.key, r.total]))
  const columns: Column<CostRow>[] = [
    { key: 'key', header: 'Name', pinned: true, value: (r) => r.key, cell: (r) => <span className="font-medium text-content">{r.key}</span> },
    { key: 'total', header: 'Cost', numeric: true, value: (r) => r.total, cell: (r) => formatUsd(r.total, { precise: true }) },
    { key: 'share', header: 'Share', numeric: true, value: (r) => r.total, cell: (r) => (total ? `${((r.total / total) * 100).toFixed(1)}%` : '—') },
    {
      key: 'delta',
      header: 'vs prior',
      align: 'right',
      value: (r) => r.total - (prev.get(r.key) ?? 0),
      cell: (r) => {
        const p = prev.get(r.key) ?? 0
        return <span className="tabular-nums text-content-muted">{formatDeltaPct(p > 0 ? (r.total - p) / p : null)}</span>
      },
    },
    { key: 'cpu', header: 'CPU', numeric: true, value: (r) => r.components.cpu, cell: (r) => formatUsd(r.components.cpu, { precise: true }) },
    { key: 'ram', header: 'Memory', numeric: true, value: (r) => r.components.ram, cell: (r) => formatUsd(r.components.ram, { precise: true }) },
    { key: 'pv', header: 'Storage', numeric: true, value: (r) => r.components.storage, cell: (r) => formatUsd(r.components.storage, { precise: true }), defaultHidden: true },
    { key: 'net', header: 'Network', numeric: true, value: (r) => r.components.network, cell: (r) => formatUsd(r.components.network, { precise: true }), defaultHidden: true },
    { key: 'cpuReq', header: 'CPU req / used', align: 'right', value: (r) => r.cpuReq, cell: (r) => `${formatCores(r.cpuReq)} / ${formatCores(r.cpuUsed)}`, defaultHidden: true },
    { key: 'ramReq', header: 'Mem req / used', align: 'right', value: (r) => r.ramReq, cell: (r) => `${formatBytes(r.ramReq)} / ${formatBytes(r.ramUsed)}`, defaultHidden: true },
    {
      key: 'eff',
      header: 'Efficiency',
      align: 'right',
      value: (r) => r.efficiency ?? -1,
      cell: (r) => (r.efficiency == null ? '—' : `${Math.round(r.efficiency * 100)}%`),
    },
    { key: 'unused', header: 'Unused requests', numeric: true, value: (r) => unusedSpend(r) ?? -1, cell: (r) => formatUsd(unusedSpend(r), { precise: true }) },
    { key: 'gpu', header: 'GPU', numeric: true, value: (r) => r.components.gpu, cell: (r) => formatUsd(r.components.gpu, { precise: true }), defaultHidden: true },
  ]
  return (
    <DataTable
      columns={columns}
      rows={rows}
      rowKey={(r) => r.key}
      dense
      tableId="decide-spend-allocation"
      features={{ search: true, columns: true }}
      onRowClick={(r) => onOpen(r.key)}
      empty={<p className="py-6 text-center text-xs text-content-subtle">No allocation in this range.</p>}
    />
  )
}

/* ─────────── movers ─────────── */

function Movers({ rows, prevRows, loading, onOpen }: { rows: CostRow[]; prevRows: CostRow[]; loading: boolean; onOpen(key: string): void }) {
  if (loading) return <Skeleton height={160} />
  if (!prevRows.length) return <p className="py-4 text-center text-xs text-content-subtle">OpenCost has no data for the previous period, so there is nothing to compare.</p>
  const m = movers(rows, prevRows, 10)
  if (!m.length) return <p className="py-4 text-center text-xs text-content-subtle">Nothing moved by more than a cent.</p>
  return (
    <ul className="divide-y divide-edge-default">
      {m.map((x) => (
        <li key={x.key} className="flex items-center justify-between gap-3 py-2 text-sm">
          <button type="button" onClick={() => onOpen(x.key)} title={`Open ${x.key}`} className="min-w-0 truncate text-left text-content hover:underline">{x.key}</button>
          <span className="flex shrink-0 items-baseline gap-3 tabular-nums">
            <span className="text-xs text-content-subtle">{formatUsd(x.previous, { precise: true })} → {formatUsd(x.current, { precise: true })}</span>
            <span className={x.delta > 0 ? 'font-medium text-content' : 'text-content-muted'}>
              <span aria-hidden>{x.delta > 0 ? '↑' : '↓'}</span> {formatUsd(Math.abs(x.delta), { precise: true })}
            </span>
            <span className="w-12 text-right text-xs text-content-muted">{formatDeltaPct(x.pct)}</span>
          </span>
        </li>
      ))}
    </ul>
  )
}

/* ─────────── budgets ─────────── */

interface BudgetRow {
  budget: Budget
  eval: BudgetEval
}

function evaluateBudgets(budgets: Budget[], nsRows: CostRow[], clusterForecast: ReturnType<typeof forecastMonth>, scope: DecideScope): BudgetRow[] {
  const has = nsRows.length > 0
  return budgets.map((b) => {
    let mtd: number | null
    if (b.scope === 'total') {
      mtd = clusterForecast?.mtd ?? (has ? nsRows.reduce((s, r) => s + r.total, 0) : null)
    } else {
      const match = nsRows.filter((r) => {
        if (b.scope === 'namespace') return r.key === b.target
        const p = projectOfNamespace(r.key)
        if (b.scope === 'project') return p === b.target
        return scope.teamsOf(p).includes(b.target)
      })
      mtd = has ? match.reduce((s, r) => s + r.total, 0) : null
    }
    const forecast = b.scope === 'total' ? clusterForecast?.forecast ?? null : mtd == null ? null : scaleForecast(mtd, clusterForecast)
    return { budget: b, eval: evaluateBudget(b, mtd, forecast) }
  }).sort((a, b) => STATUS_ORDER[a.eval.status] - STATUS_ORDER[b.eval.status])
}

const STATUS_ORDER: Record<BudgetEval['status'], number> = { over: 0, 'forecast-over': 1, warning: 2, ok: 3, 'no-data': 4 }

function budgetTone(s: BudgetEval['status']): Tone {
  return s === 'over' ? 'bad' : s === 'forecast-over' || s === 'warning' ? 'warn' : s === 'ok' ? 'good' : 'neutral'
}

const STATUS_LABEL: Record<BudgetEval['status'], string> = {
  over: 'Over budget',
  'forecast-over': 'Forecast over',
  warning: 'Near limit',
  ok: 'On track',
  'no-data': 'No data',
}

function budgetTarget(b: Budget): string {
  return b.scope === 'total' ? 'Whole cluster' : `${b.scope} ${b.target}`
}

function BudgetAlerts({ rows, onOpen }: { rows: BudgetRow[]; onOpen(): void }) {
  return (
    <div className="rounded-xl bg-surface-raised px-4 py-3">
      <ul className="space-y-1.5">
        {rows.map(({ budget: b, eval: e }) => (
          <li key={b.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
            <StatusText tone={budgetTone(e.status)}>{STATUS_LABEL[e.status]}</StatusText>
            <button type="button" onClick={onOpen} className="font-medium text-content hover:underline">{b.name}</button>
            <span className="text-xs text-content-muted">
              {budgetTarget(b)} · {formatUsd(e.mtd)} of {formatUsd(b.monthlyUsd)} ({Math.round(e.usedPct ?? 0)}%)
              {e.forecast != null ? ` · forecast ${formatUsd(e.forecast)}` : ''}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function Budgets({ rows, error, loading, scope, daysLeft }: { rows: BudgetRow[]; error: unknown; loading: boolean; scope: DecideScope; daysLeft: number }) {
  const del = useDeleteBudget()
  const toast = useToast()
  const [editing, setEditing] = useState<Budget | null>(null)
  if (loading) return <Skeleton height={120} />
  if (error && !rows.length) {
    return <SourceNote tone="warn">Budgets live in the console document store (<code>decide.budget</code>), which is not available: {errText(error)}</SourceNote>
  }
  if (!rows.length) return <p className="py-4 text-center text-xs text-content-subtle">No budgets yet. Add one for the cluster, a project, a team or a namespace to get alerts here and on the overview.</p>
  return (
    <>
      <ul className="divide-y divide-edge-default">
        {rows.map(({ budget: b, eval: e }) => (
          <li key={b.id} className="py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="truncate text-sm font-medium text-content">{b.name}</div>
                <div className="text-[11px] text-content-subtle">{budgetTarget(b)} · alert at {b.alertPct}%</div>
              </div>
              <div className="flex items-center gap-2">
                <StatusText tone={budgetTone(e.status)}>{STATUS_LABEL[e.status]}</StatusText>
                <Button size="xs" variant="ghost" onClick={() => setEditing(b)}>Edit</Button>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() =>
                    del.mutate(b.id, {
                      onSuccess: () => toast.success(`Deleted budget ${b.name}`),
                      onError: (err) => toast.error(`Could not delete: ${errText(err)}`),
                    })}
                >
                  Delete
                </Button>
              </div>
            </div>
            <div className="mt-1.5">
              <Meter
                value={e.mtd ?? 0}
                max={b.monthlyUsd}
                color={e.status === 'over' ? STATUS_COLOR.bad : e.status === 'ok' ? STATUS_COLOR.good : STATUS_COLOR.warn}
                label={`${formatUsd(e.mtd)} of ${formatUsd(b.monthlyUsd)} this month${e.forecast != null ? ` · forecast ${formatUsd(e.forecast)} (${Math.round(e.forecastPct ?? 0)}%)` : ''}${
                  e.mtd != null && e.mtd < b.monthlyUsd && daysLeft >= 1 ? ` · ${formatUsd((b.monthlyUsd - e.mtd) / daysLeft, { precise: true })}/day left for ${Math.floor(daysLeft)} days` : ''
                }`}
              />
            </div>
          </li>
        ))}
      </ul>
      {editing ? <BudgetModal initial={editing} scope={scope} onClose={() => setEditing(null)} /> : null}
    </>
  )
}

function BudgetEditorButton({ scope }: { scope: DecideScope }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button leading={<IconPlus />} size="sm" onClick={() => setOpen(true)}>Add budget</Button>
      {open
        ? (
          <BudgetModal
            initial={{ id: '', name: '', scope: scope.project ? 'project' : scope.team ? 'team' : 'total', target: scope.project || scope.team || '', monthlyUsd: 0, alertPct: 80 }}
            scope={scope}
            onClose={() => setOpen(false)}
          />
        )
        : null}
    </>
  )
}

function BudgetModal({ initial, scope, onClose }: { initial: Budget; scope: DecideScope; onClose(): void }) {
  const [b, setB] = useState<Budget>(initial)
  const save = useSaveBudget()
  const toast = useToast()
  const valid = b.name.trim() && b.monthlyUsd > 0 && (b.scope === 'total' || b.target.trim())
  const submit = () => {
    if (!valid) return
    save.mutate({ ...b, name: b.name.trim(), target: b.scope === 'total' ? '' : b.target.trim() }, {
      onSuccess: () => {
        toast.success(`Saved budget ${b.name.trim()}`)
        onClose()
      },
      onError: (err) => toast.error(`Could not save the budget: ${errText(err)}`),
    })
  }
  const targets: Record<BudgetScope, string[]> = {
    total: [],
    project: scope.projects.map((p) => p.slug),
    team: [...new Set(scope.projects.flatMap((p) => p.teams ?? []))],
    namespace: [],
  }
  return (
    <Modal
      open
      onClose={onClose}
      title={initial.id ? 'Edit budget' : 'Add budget'}
      description="A monthly budget. Spend past the alert threshold, or forecast past the budget, shows here and on the Decide overview."
      footer={
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!valid} loading={save.isPending} onClick={submit}>Save budget</Button>
        </div>
      }
    >
      <div className="space-y-4">
        <Field label="Name" required>
          <Input value={b.name} onChange={(e) => setB({ ...b, name: e.target.value })} placeholder="Shop production" autoFocus />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Applies to">
            <Select
              value={b.scope}
              onChange={(e) => setB({ ...b, scope: e.target.value as BudgetScope })}
              options={[
                { value: 'total', label: 'Whole cluster' },
                { value: 'project', label: 'Project' },
                { value: 'team', label: 'Team' },
                { value: 'namespace', label: 'Namespace' },
              ]}
            />
          </Field>
          {b.scope !== 'total'
            ? (
              <Field label={b.scope === 'namespace' ? 'Namespace' : b.scope === 'team' ? 'Team' : 'Project'} required>
                {targets[b.scope].length
                  ? <Select value={b.target} onChange={(e) => setB({ ...b, target: e.target.value })} options={[{ value: '', label: 'Choose…' }, ...targets[b.scope].map((t) => ({ value: t, label: t }))]} />
                  : <Input value={b.target} onChange={(e) => setB({ ...b, target: e.target.value })} placeholder={b.scope === 'namespace' ? 'shop-prod' : ''} />}
              </Field>
            )
            : null}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Monthly budget (USD)" required>
            <Input type="number" min={1} step="any" value={b.monthlyUsd || ''} onChange={(e) => setB({ ...b, monthlyUsd: Number(e.target.value) })} />
          </Field>
          <Field label="Alert at (% of budget)">
            <Input type="number" min={1} max={100} value={b.alertPct} onChange={(e) => setB({ ...b, alertPct: Math.min(100, Math.max(1, Number(e.target.value) || 80)) })} />
          </Field>
        </div>
      </div>
    </Modal>
  )
}

/* ─────────── rightsizing ─────────── */

type RecFilter = 'all' | 'over' | 'under'

function Rightsizing({ recs, error, loading, scopeName }: { recs: Recommendation[]; error: unknown; loading: boolean; scopeName: string }) {
  const toast = useToast()
  const [kind, setKind] = useState<RecFilter>('all')
  if (loading) return <Skeleton height={140} />
  if (error) {
    return (
      <SourceNote tone="warn">
        Prometheus did not answer ({errText(error)}). Rightsizing needs <code>container_cpu_usage_seconds_total</code>,{' '}
        <code>container_memory_working_set_bytes</code> (cAdvisor) and <code>kube_pod_container_resource_requests</code> (kube-state-metrics)
        through <code>/api/svc/prometheus</code>.
      </SourceNote>
    )
  }
  const shown = kind === 'all' ? recs : recs.filter((r) => r.kind === kind)
  const total = recs.reduce((s, r) => s + (r.kind === 'over' ? r.monthlySavings ?? 0 : 0), 0)
  const copy = (r: Recommendation) => {
    const done = () => toast.success(`Copied requests for ${r.container}`, { description: 'Paste into the container spec in the app repository; the change rolls out through your pipeline.' })
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(requestsSnippet(r)).then(done, () => toast.error('Could not copy'))
    else toast.error('Clipboard is not available here')
  }
  const exportCsv = () => {
    if (!shown.length) {
      toast.info('No findings to export')
      return
    }
    downloadCsv(
      `rightsizing-${scopeName}`,
      toCsv(
        ['namespace', 'container', 'finding', 'replicas', 'cpu_request_cores', 'cpu_p95_cores', 'cpu_recommended_cores', 'memory_request_bytes', 'memory_peak_bytes', 'memory_recommended_bytes', 'monthly_savings_usd', 'reason'],
        shown.map((r) => [r.namespace, r.container, r.kind, r.replicas, r.cpuReq, r.cpuP95, r.cpuRec, r.memReq, r.memMax, r.memRec, r.monthlySavings, r.reason]),
      ),
    )
    toast.success(`Exported ${shown.length} findings`)
  }
  const columns: Column<Recommendation>[] = [
    { key: 'name', header: 'Container', pinned: true, value: (r) => `${r.namespace}/${r.container}`, cell: (r) => <span><span className="font-medium text-content">{r.container}</span> <span className="text-xs text-content-subtle">{r.namespace}</span></span> },
    { key: 'kind', header: 'Finding', value: (r) => r.kind, cell: (r) => <StatusText tone={r.kind === 'under' ? 'bad' : 'warn'}>{r.kind === 'under' ? 'Under-provisioned' : 'Over-provisioned'}</StatusText> },
    { key: 'cpu', header: 'CPU req → rec', align: 'right', value: (r) => r.cpuReq, cell: (r) => `${formatCores(r.cpuReq)} → ${formatCores(r.cpuRec)}` },
    { key: 'cpuP95', header: 'CPU p95', align: 'right', value: (r) => r.cpuP95 ?? -1, cell: (r) => formatCores(r.cpuP95) },
    { key: 'mem', header: 'Mem req → rec', align: 'right', value: (r) => r.memReq, cell: (r) => `${formatBytes(r.memReq)} → ${formatBytes(r.memRec)}` },
    { key: 'memMax', header: 'Mem peak', align: 'right', value: (r) => r.memMax ?? -1, cell: (r) => formatBytes(r.memMax) },
    { key: 'replicas', header: 'Replicas', numeric: true, value: (r) => r.replicas, cell: (r) => r.replicas },
    { key: 'save', header: 'Saves / mo', numeric: true, value: (r) => r.monthlySavings ?? -1, cell: (r) => (r.monthlySavings == null ? '—' : formatUsd(r.monthlySavings, { precise: true })) },
    { key: 'why', header: 'Why', value: (r) => r.reason, cell: (r) => <span className="text-xs text-content-muted">{r.reason}</span>, defaultHidden: true },
    { key: 'copy', header: '', align: 'right', sortable: false, filter: false, cell: (r) => <Button size="xs" variant="ghost" onClick={() => copy(r)} title="Copy the recommended resources.requests block">Copy requests</Button> },
  ]
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-content">
          {recs.length
            ? <>{recs.filter((r) => r.kind === 'over').length} over-provisioned · {recs.filter((r) => r.kind === 'under').length} under-provisioned{total > 0 ? <> · about <strong className="font-semibold">{formatUsd(total)}</strong>/month to reclaim</> : null}</>
            : null}
        </p>
        {recs.length
          ? (
            <div className="flex flex-wrap items-center gap-2">
              <Segmented<RecFilter> value={kind} onChange={setKind} label="Finding" options={[{ id: 'all', label: 'All' }, { id: 'over', label: 'Over-provisioned' }, { id: 'under', label: 'Under-provisioned' }]} />
              <Button size="xs" onClick={exportCsv}>Export findings</Button>
            </div>
          )
          : null}
      </div>
      <DataTable
        columns={columns}
        rows={shown}
        rowKey={(r) => `${r.namespace}/${r.container}`}
        dense
        tableId="decide-spend-rightsizing"
        features={{ search: true, columns: true }}
        empty={<p className="py-6 text-center text-xs text-content-subtle">{recs.length ? 'No findings of this kind.' : "Every container's requests are within 2× of its observed use."}</p>}
      />
      <p className="text-[11px] text-content-subtle">
        Recommendation = CPU p95 × 1.2 and memory peak × 1.2 over 7 days. Flagged when the request is ≥ 2× that with real headroom (≥ 50m CPU or 64Mi), or below observed use.
      </p>
    </div>
  )
}


/* ─────────── saved views ─────────── */

function SavedViews() {
  const views = useSpendViews()
  const save = useSaveSpendView()
  const del = useDeleteSpendView()
  const params = useDecideParams()
  const set = useSetDecideParams()
  const toast = useToast()
  const [naming, setNaming] = useState(false)
  const [name, setName] = useState('')
  const list = views.data ?? []
  const apply = (id: string) => {
    const v = list.find((x) => x.id === id)
    if (!v) return
    const cleared = Object.fromEntries(PARAM_KEYS.map((k) => [k, ''])) as Record<string, string>
    set({ ...cleared, ...v.params })
    toast.info(`Opened view ${v.name}`)
  }
  const onSave = () => {
    const n = name.trim()
    if (!n) return
    save.mutate({ name: n, params: Object.fromEntries(Object.entries(params).filter(([, v]) => v)) as Record<string, string> }, {
      onSuccess: () => {
        toast.success(`Saved view ${n}`)
        setNaming(false)
        setName('')
      },
      onError: (e) => toast.error(`Could not save the view: ${errText(e)}`),
    })
  }
  return (
    <>
      {list.length
        ? (
          <Select
            aria-label="Saved views"
            value=""
            onChange={(e) => apply(e.target.value)}
            options={[{ value: '', label: 'Saved views…' }, ...list.map((v) => ({ value: v.id, label: v.name }))]}
            wrapperClassName="w-40"
            className="h-8 text-xs"
          />
        )
        : null}
      <Button size="sm" onClick={() => setNaming(true)} disabled={!!views.error}>Save view</Button>
      {naming
        ? (
          <Modal
            open
            onClose={() => setNaming(false)}
            title="Save this view"
            description="Saves the range, project, grouping and label for everyone in the organization."
            footer={
              <div className="flex justify-end gap-2">
                <Button onClick={() => setNaming(false)}>Cancel</Button>
                <Button variant="primary" disabled={!name.trim()} loading={save.isPending} onClick={onSave}>Save view</Button>
              </div>
            }
          >
            <Field label="Name" required>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Prod by team, last month" autoFocus onKeyDown={(e) => e.key === 'Enter' && onSave()} />
            </Field>
            {list.length
              ? (
                <div className="mt-4">
                  <div className="mb-1 text-xs font-medium text-content-muted">Existing views</div>
                  <ul className="divide-y divide-edge-default text-sm">
                    {list.map((v) => (
                      <li key={v.id} className="flex items-center justify-between py-1.5">
                        <span className="text-content">{v.name}</span>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => del.mutate(v.id, { onSuccess: () => toast.success(`Deleted view ${v.name}`), onError: (e) => toast.error(errText(e)) })}
                        >
                          Delete
                        </Button>
                      </li>
                    ))}
                  </ul>
                </div>
              )
              : null}
          </Modal>
        )
        : null}
    </>
  )
}

