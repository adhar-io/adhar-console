import { useMemo, useState } from 'react'
import { Badge, Button, Checkbox, EmptyState, PageActions, Skeleton, StatusBadge, Tabs, useToast, IconPlus } from '@adhar/shell-ui'
import { formatRelative } from '@adhar/utils'
import { useChaosParams } from '../../data/chaos-nav.ts'
import { useScope } from '../../workflows/data/hooks.ts'
import { type ReportSummary, startPlan, useGameDayRuns, useInvalidateGameDays, usePlans, useReports, useSafety } from '../data/hooks.ts'
import { type GameDayParameters, type GameDayXR, ownerOf, planState, TYPE_LABEL, uniqueName } from '../data/plan.ts'
import { coverage, isDraft, upcoming } from '../data/program.ts'
import { lastVerdicts, type RunModel } from '../data/runs.ts'
import { PlanDesigner } from './designer.tsx'
import { ProgramView, useCoverageApps } from './program.tsx'
import { QuickGameDayDialog } from './quick.tsx'
import { CompareDrawer, ReportDrawer } from './report.tsx'
import { Kpi, LeverBanner, RunBadge, Section, TabIcon, VerdictBadge, VerdictDots } from './ui.tsx'

type Tab = 'overview' | 'plans' | 'history' | 'program'
type NewPlan = { name?: string; parameters: GameDayParameters; labels?: Record<string, string>; annotations?: Record<string, string> }

/**
 * Game days, on GameDay plans (design 0026 §8.8 surface 1). Runs open in the
 * run room through the page's `gameday=<ns>/<run>` drawer; plans, reports and
 * comparisons open here (`gdplan`, `gdreport`, `gdcompare`).
 */
export function GameDaysHome({ onOpenRun, initialQuick, onQuickClosed }: { onOpenRun(namespace: string, run: string): void; initialQuick?: string[] | null; onQuickClosed?(): void }) {
  const scope = useScope()
  const plansQ = usePlans(scope)
  const runsQ = useGameDayRuns(scope)
  const safety = useSafety()
  const [params, patch] = useChaosParams()
  const [tab, setTab] = useState<Tab>('overview')
  const [quick, setQuick] = useState<string[] | null>(null)
  const [newPlan, setNewPlan] = useState<NewPlan | null>(null)
  const plans = useMemo(() => (plansQ.data as { items?: GameDayXR[] } | undefined)?.items ?? [], [plansQ.data])
  const runs = runsQ.runs
  const namespaces = useMemo(() => {
    const homes = scope.namespaces.filter((n) => n.role === 'home' || n.role === 'selected').map((n) => n.namespace)
    return [...new Set(homes.length ? homes : scope.namespaces.map((n) => n.namespace))]
  }, [scope.namespaces])
  const reportsQ = useReports(namespaces)
  const reports = reportsQ.data ?? []
  const quickOpen = quick ?? initialQuick ?? null
  const closeQuick = () => {
    setQuick(null)
    onQuickClosed?.()
  }
  const [planNs, planName] = params.gdplan?.split('/') ?? []
  const [cmpA, cmpB] = params.gdcompare?.split('~') ?? []

  return (
    <section className="space-y-3">
      <div>
        <h2 className="text-sm font-semibold text-content">Game days</h2>
        <p className="text-[12px] text-content-muted">Planned, staged failure exercises: hypotheses per fault, checkpoints between stages, a guard that aborts on its own, and a report that is frozen when the run ends.</p>
      </div>
      {/* This tab's own actions, in the page header while the tab is open. */}
      <PageActions>
        <Button variant="secondary" onClick={() => setQuick([])}>Quick game day</Button>
        <Button leading={<IconPlus />} variant="primary" onClick={() => setNewPlan({ parameters: { objective: '', environment: 'test', mode: 'attended', stages: [{ name: 'stage-1', faults: [] }] } })}>New plan</Button>
      </PageActions>
      <LeverBanner settings={safety.data} />
      <Tabs<Tab>
        value={tab}
        onChange={setTab}
        ariaLabel="Game days"
        tabs={[{ id: 'overview', label: 'Overview', icon: <TabIcon d="M4 4h7v7H4zM13 4h7v4h-7zM13 11h7v9h-7zM4 14h7v6H4z" /> }, { id: 'plans', label: 'Plans', icon: <TabIcon d="M9 5h10M9 12h10M9 19h10M4.5 5h.01M4.5 12h.01M4.5 19h.01" />, badge: plans.length || undefined }, { id: 'history', label: 'History', icon: <TabIcon d="M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2" /> }, { id: 'program', label: 'Program', icon: <TabIcon d="M4 5h16v15H4zM4 10h16M9 3v4M15 3v4" /> }]}
      />
      {plansQ.error ? <EmptyState tone="error" title="Plans could not be read" description={(plansQ.error as Error).message} /> : null}
      {tab === 'overview' ? <Overview plans={plans} runs={runs} reports={reports} loading={plansQ.isLoading || runsQ.isLoading} onOpenRun={onOpenRun} onOpenPlan={(ns, n) => patch({ gdplan: `${ns}/${n}` })} scope={scope} /> : null}
      {tab === 'plans' ? <Plans plans={plans} runs={runs} onOpenRun={onOpenRun} onOpenPlan={(ns, n) => patch({ gdplan: `${ns}/${n}` })} onDuplicate={(xr) => setNewPlan({ name: uniqueName(`${xr.metadata.name}-copy`, plans.map((p) => p.metadata.name)), parameters: structuredClone(xr.spec.parameters) })} /> : null}
      {tab === 'history' ? <History runs={runs} reports={reports} onOpenRun={onOpenRun} onOpenReport={(id) => patch({ gdreport: id })} onCompare={(a, b) => patch({ gdcompare: `${a}~${b}` })} /> : null}
      {tab === 'program'
        ? <ProgramView scope={scope} plans={plans} runs={runs} settings={safety.data} namespaces={namespaces} onOpenPlan={(ns, n) => patch({ gdplan: `${ns}/${n}` })} onNewPlan={setNewPlan} />
        : null}

      {quickOpen ? <QuickGameDayDialog namespaces={namespaces} initialScenarios={quickOpen} taken={plans.map((p) => p.metadata.name)} onClose={closeQuick} onStarted={(o) => { closeQuick(); onOpenRun(o.namespace, o.run) }} /> : null}
      {newPlan
        ? <PlanDesigner key="new" namespaces={namespaces} initial={newPlan} taken={plans.map((p) => p.metadata.name)} onClose={() => setNewPlan(null)} onRun={(o) => { setNewPlan(null); onOpenRun(o.namespace, o.run) }} />
        : null}
      {planNs && planName
        ? <PlanDesigner key={params.gdplan} namespace={planNs} name={planName} namespaces={namespaces} onClose={() => patch({ gdplan: undefined })} onRun={(o) => { patch({ gdplan: undefined }); onOpenRun(o.namespace, o.run) }} />
        : null}
      {params.gdreport
        ? <ReportDrawer key={params.gdreport} id={params.gdreport} onClose={() => patch({ gdreport: undefined })} onCompare={(other) => patch({ gdreport: undefined, gdcompare: `${params.gdreport}~${other}` })} onOpenRun={(ns, r) => { patch({ gdreport: undefined }); onOpenRun(ns, r) }} />
        : null}
      {cmpA && cmpB ? <CompareDrawer key={params.gdcompare} a={cmpA} b={cmpB} onClose={() => patch({ gdcompare: undefined })} /> : null}
    </section>
  )
}

function Overview({ plans, runs, reports, loading, onOpenRun, onOpenPlan, scope }: { plans: GameDayXR[]; runs: RunModel[]; reports: ReportSummary[]; loading: boolean; onOpenRun(ns: string, run: string): void; onOpenPlan(ns: string, n: string): void; scope: ReturnType<typeof useScope> }) {
  const safety = useSafety()
  const apps = useCoverageApps(scope)
  const now = useMemo(() => Date.now(), [])
  const live = runs.filter((r) => r.live)
  const next = useMemo(() => upcoming(plans, safety.data ?? { blackouts: [] }, now, now + 30 * 86_400_000, 3), [plans, safety.data, now])
  const last = reports[0]
  const openItems = reports.reduce((n, r) => n + r.actionItems.open, 0)
  const cov = useMemo(() => coverage(apps.data ?? [], runs, now), [apps.data, runs, now])
  if (loading) return <Skeleton height={200} />
  return (
    <div className="space-y-3">
      <div className="grid gap-2 sm:grid-cols-5">
        <Kpi label="Next scheduled" value={next[0] ? formatRelative(new Date(next[0].at).toISOString()) : '—'} sub={next[0]?.title} />
        <Kpi label="Live now" value={live.length} tone={live.length ? 'warn' : undefined} />
        <Kpi label="Last verdict" value={last?.verdict ?? '—'} sub={last ? `score ${last.score.total ?? '—'} · ${last.displayName ?? last.plan}` : undefined} tone={last?.verdict === 'passed' ? 'good' : last ? 'bad' : undefined} />
        <Kpi label="Open action items" value={openItems} tone={openItems ? 'warn' : undefined} />
        <Kpi label="Coverage" value={apps.data?.length ? `${Math.round(cov.overall.ratio * 100)}%` : '—'} sub={apps.data?.length ? `${cov.overall.covered}/${cov.overall.apps} apps, 90 days` : 'no applications in scope'} />
      </div>
      <Section title="Live now">
        {live.length === 0 ? <p className="text-[12px] text-content-subtle">No game day is running.</p> : (
          <ul className="grid gap-2 sm:grid-cols-2">
            {live.map((r) => (
              <li key={`${r.namespace}/${r.name}`} className="rounded-lg bg-surface-sunken/60 p-3">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-content">{r.snapshot?.displayName || r.plan}</span>
                  <RunBadge phase={r.phase} live />
                </div>
                <div className="mt-1 flex items-center gap-2 text-[11.5px] text-content-muted">
                  <span>{r.namespace} · stage {Math.max(1, r.stages.filter((s) => s.verdict).length + 1)} of {r.stages.length}</span>
                  {r.waiting ? <Badge tone="amber">waiting for checkpoint</Badge> : null}
                  <Button size="xs" className="ml-auto" onClick={() => onOpenRun(r.namespace, r.name)}>Open run room</Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section title="Upcoming">
        {next.length === 0 ? <p className="text-[12px] text-content-subtle">Nothing scheduled in the next 30 days.</p> : (
          <ul className="space-y-1 text-[12px]">
            {next.slice(0, 8).map((e, i) => (
              <li key={i} className="flex items-center gap-2">
                <span className="w-40 shrink-0 text-content-subtle">{new Date(e.at).toLocaleString()}</span>
                <button type="button" className="font-medium text-brand-600 hover:underline" onClick={() => onOpenPlan(e.namespace, e.plan)}>{e.title}</button>
                <span className="text-content-subtle">{e.environment}{e.source === 'cron' ? ' · recurring' : ''}</span>
                {e.blackout ? <Badge tone="amber">blackout: will be refused</Badge> : null}
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  )
}

function Plans({ plans, runs, onOpenRun, onOpenPlan, onDuplicate }: { plans: GameDayXR[]; runs: RunModel[]; onOpenRun(ns: string, run: string): void; onOpenPlan(ns: string, n: string): void; onDuplicate(xr: GameDayXR): void }) {
  const toast = useToast()
  const invalidate = useInvalidateGameDays()
  const [busy, setBusy] = useState<string | null>(null)
  const run = async (xr: GameDayXR) => {
    const ns = xr.metadata.namespace ?? ''
    setBusy(xr.metadata.name)
    try {
      const r = await startPlan(ns, xr.metadata.name)
      invalidate()
      onOpenRun(ns, r.run.name)
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(null)
    }
  }
  if (plans.length === 0) return <EmptyState title="No plans yet" description="Start from a template (Program → Templates), a quick game day, or a new plan." />
  return (
    <div className="overflow-x-auto rounded-xl border border-edge-default bg-surface-raised">
      <table className="w-full text-[12.5px]">
        <thead className="text-left text-[11px] uppercase tracking-wider text-content-subtle">
          <tr><th className="px-3 py-2">Plan</th><th>Type</th><th>Env</th><th>Last runs</th><th>Owner</th><th>State</th><th /></tr>
        </thead>
        <tbody>
          {plans.map((xr) => {
            const p = xr.spec.parameters
            const st = planState(xr)
            const ns = xr.metadata.namespace ?? ''
            return (
              <tr key={`${ns}/${xr.metadata.name}`} className="border-t border-edge-subtle">
                <td className="px-3 py-2">
                  <button type="button" className="font-medium text-content hover:underline" onClick={() => onOpenPlan(ns, xr.metadata.name)}>{p.displayName || xr.metadata.name}</button>
                  <div className="text-[11px] text-content-subtle">{ns}{p.program ? ` · ${p.program}` : ''}{isDraft(xr) ? ' · AI draft' : ''}</div>
                </td>
                <td>{TYPE_LABEL[p.type ?? 'exploratory']}</td>
                <td>{p.environment}</td>
                <td><VerdictDots phases={lastVerdicts(runs, xr.metadata.name)} /></td>
                <td className="text-content-muted">{ownerOf(p) ?? '—'}</td>
                <td>{st.blocked ? <StatusBadge kind="failed">invalid</StatusBadge> : st.ready ? <StatusBadge kind="healthy">ready</StatusBadge> : <StatusBadge kind="progressing">rendering</StatusBadge>}</td>
                <td className="whitespace-nowrap pr-3 text-right">
                  <Button size="xs" variant="primary" disabled={!st.ready || busy === xr.metadata.name || (p.environment === 'prod' && !st.approved)} onClick={() => void run(xr)}>Run</Button>{' '}
                  <Button size="xs" variant="ghost" onClick={() => onOpenPlan(ns, xr.metadata.name)}>Edit</Button>{' '}
                  <Button size="xs" variant="ghost" onClick={() => onDuplicate(xr)}>Duplicate</Button>{' '}
                  <Button size="xs" variant="ghost" onClick={() => onOpenPlan(ns, xr.metadata.name)} title="Schedule tab in the designer">Schedule</Button>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function History({ runs, reports, onOpenRun, onOpenReport, onCompare }: { runs: RunModel[]; reports: ReportSummary[]; onOpenRun(ns: string, run: string): void; onOpenReport(id: string): void; onCompare(a: string, b: string): void }) {
  const [picked, setPicked] = useState<string[]>([])
  const byId = new Map(reports.map((r) => [r.id, r]))
  const finished = runs.filter((r) => !r.live).sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''))
  const rows = [...finished.map((r) => ({ id: `${r.namespace}.${r.name}`, run: r })), ...reports.filter((r) => !finished.some((f) => `${f.namespace}.${f.name}` === r.id)).map((r) => ({ id: r.id, run: undefined }))]
  if (rows.length === 0) return <EmptyState title="No finished game days" description="Reports appear here when a run ends; older runs come from the workflow archive." />
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 text-[12px] text-content-muted">
        <span>Pick two reports to compare.</span>
        <Button size="xs" variant="secondary" disabled={picked.length !== 2} onClick={() => onCompare(picked[0], picked[1])}>Compare</Button>
      </div>
      <ul className="divide-y divide-edge-subtle overflow-hidden rounded-xl border border-edge-default bg-surface-raised">
        {rows.map(({ id, run }) => {
          const rep = byId.get(id)
          return (
            <li key={id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-[12.5px]">
              <Checkbox aria-label={`select ${id}`} disabled={!rep || (picked.length >= 2 && !picked.includes(id))} checked={picked.includes(id)} onChange={(e) => setPicked((p) => (e.target.checked ? [...p, id] : p.filter((x) => x !== id)))} />
              <span className="min-w-0 flex-1 truncate font-medium text-content">{rep?.displayName || run?.snapshot?.displayName || rep?.plan || run?.plan}</span>
              <span className="text-content-subtle">{(run?.startedAt ?? rep?.window.start) ? formatRelative(run?.startedAt ?? rep!.window.start!) : ''}</span>
              {rep ? <VerdictBadge verdict={rep.verdict} /> : run ? <RunBadge phase={run.phase} /> : null}
              {rep ? <Badge tone={rep.status === 'final' ? 'violet' : 'slate'}>{rep.status}{rep.score.total !== undefined ? ` · ${rep.score.total}` : ''}</Badge> : <Badge tone="slate">no report yet</Badge>}
              {run ? <Button size="xs" variant="ghost" onClick={() => onOpenRun(run.namespace, run.name)}>Run</Button> : null}
              {rep ? <Button size="xs" variant="ghost" onClick={() => onOpenReport(id)}>Report</Button> : null}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
