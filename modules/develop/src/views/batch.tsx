import { useLayoutEffect, useMemo, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  type Column,
  CONSOLE_PERMISSIONS,
  DataTable,
  EmptyState,
  type Facet,
  type FacetValues,
  FilterBar,
  matchesFacets,
  matchesQuery,
  optionsFromItems,
  PAGE_ACTIONS_SLOT_ID,
  PageHeader,
  StatusBadge,
  useAccessReview,
  useActiveNamespace,
} from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import { useDevelopParams, useSetDevelopParams } from '../data/nav.ts'
import { StatTile } from '../components/list-kit.tsx'
import { useApplications, useProjects } from '../data/functions.ts'
import { candidateNamespaces, scopeList } from '../data/tenant-scope.ts'
import { PLATFORM_ENVIRONMENTS } from '../data/functions-model.ts'
import { useBatchJobList, useBatchRuns, useNamespaceWatches, useNextSchedules, useRunRows } from '../data/batch.ts'
import {
  batchRef,
  groupByApplication,
  isActivePhase,
  JOB_STATUS_BADGE,
  JOB_STATUS_LABEL,
  type JobRow,
  jobRows,
  jobSearchText,
  type JobStatus,
  pageStateOf,
  parseBatchRef,
  pendingApplications,
  PHASE_LABEL,
  runPhaseOf,
  type RunRow,
  runSearchText,
} from '../data/batch-model.ts'
import { AppLink, Note } from './function-bits.tsx'
import {
  BatchEmpty,
  BatchForbidden,
  BatchLoadError,
  BatchNotInstalled,
  DurationText,
  ExitCode,
  GROUP_BAND,
  NEW_JOB_HREF,
  ROW_HOVER,
  RunBadge,
  SlaBadge,
  TABLE,
  TD,
  TH,
  Until,
  useNow,
  When,
} from '../components/batch/bits.tsx'
import { JobDrawer, type JobTab } from '../components/batch/job-drawer.tsx'
import { RunDrawer, type RunTab } from '../components/batch/run-drawer.tsx'
import { useVolcanoInstalled } from '../data/batch-queues.ts'
import { useBatchSchedules } from '../data/batch-schedules.ts'
import { InServiceSchedules, ScheduleWatches } from '../components/batch/in-service-schedules.tsx'
import { BatchQueues } from './batch-queues.tsx'
import { BatchHistory } from './batch-history.tsx'
import { BatchTonight } from './batch-tonight.tsx'

/**
 * Batch (design 0025 §7): every BatchJob the signed-in user can see, and every
 * run of them. Shown as the batch tabs of Platform → Batch & Workflows: the
 * console's page frame draws the title and the one tab row, and this renders
 * the active tab's body (`view`) and portals "New batch job" into the frame's
 * header. Rendered on its own (`framed` false) it draws its own title.
 *
 * Read as the user through the Kubernetes gateway and kept live by apiserver
 * watches. There is no BFF endpoint and no console permission: every action is a
 * Kubernetes verb on a namespaced object, gated with `useAccessReview` on the
 * request it will make, and hidden when the answer is no (§7.4).
 *
 * Four page states are told apart on purpose (`pageStateOf`): the API not
 * installed, the caller not allowed, nothing there yet, and the request failing.
 * Each has its own words, and none of them is an empty table.
 *
 * Beside the BatchJobs, the Jobs view shows the in-service schedules (§5.20.8):
 * jobs a service runs on its own Quartz scheduler, read from the schedule
 * reports in the same namespaces. They have no BatchJob, so a page whose only
 * jobs are in-service is not empty, and none of them carries an action.
 *
 * Two views look beyond what the cluster holds now (Phase 3, §7.2): Tonight,
 * the next 24 hours with calendars applied, and History, the runs past their
 * TTL. History is the page's one BFF read (`/api/batch/history`, D12): the
 * event stream belongs to no user, so the console reads it and hands back the
 * namespaces the caller may list BatchJobs in.
 */

export type BatchView = 'jobs' | 'runs' | 'tonight' | 'history' | 'queues'

const BUTTON_PRIMARY =
  'inline-flex h-9 items-center gap-1.5 rounded-lg bg-brand-600 px-3.5 text-[13px] font-semibold text-white shadow-sm transition-colors hover:bg-brand-700 hover:text-white visited:text-white'

export function Batch({ view = 'jobs', framed = false }: { view?: BatchView; framed?: boolean } = {}) {
  const params = useDevelopParams()
  const setParams = useSetDevelopParams()
  const { namespace: shellNamespace } = useActiveNamespace()
  const projects = useProjects()
  const apps = useApplications()
  const candidates = useMemo(
    () => candidateNamespaces(projects.envNamespaces, PLATFORM_ENVIRONMENTS, shellNamespace, projects.filtering),
    [projects.envNamespaces, shellNamespace, projects.filtering],
  )
  const listQ = useBatchJobList(candidates)
  // Cluster-wide, so every organisation's: only the selected organisation's and team's (tenant-scope.ts).
  const list = useMemo(() => scopeList(listQ.data, projects.scope), [listQ.data, projects.scope])
  const runsQ = useBatchRuns(list)
  const anyActive = useMemo(() => (runsQ.data?.runs ?? []).some((r) => isActivePhase(runPhaseOf(r))), [runsQ.data])
  const now = useNow(anyActive)
  const runs = useRunRows(runsQ.data, now)

  const scheduledNamespaces = useMemo(
    () => [...new Set((list?.items ?? []).filter((j) => j.spec?.parameters?.schedule?.cron).map((j) => j.metadata.namespace ?? ''))].filter(Boolean),
    [list?.items],
  )
  const nextByCronJob = useNextSchedules(scheduledNamespaces)
  const rows = useMemo(
    () => jobRows(list?.items ?? [], runs, { envByNamespace: projects.envByNamespace, nextByCronJob, now }),
    [list?.items, runs, projects.envByNamespace, nextByCronJob, now],
  )
  const pending = useMemo(() => pendingApplications(apps.data, rows), [apps.data, rows])
  // The schedule reports live in the services' own namespaces: the same
  // environments the BatchJobs are looked for in, plus any a cluster-wide list found.
  const scheduleNamespaces = useMemo(() => [...new Set([...candidates, ...(list?.namespaces ?? [])])].filter(Boolean).sort(), [candidates, list?.namespaces])
  const schedules = useBatchSchedules(scheduleNamespaces, { envByNamespace: projects.envByNamespace })

  const listed = pageStateOf({ list, isLoading: listQ.isLoading, isError: listQ.isError }, pending.length + schedules.services.length)
  // "Empty" is a claim about the schedule reports too, so it waits until every namespace has answered.
  const state = listed === 'empty' && schedules.loading ? 'loading' : listed
  const volcanoQ = useVolcanoInstalled()
  const queuesServed = Boolean(volcanoQ.data?.queues)

  const createAccess = useAccessReview(CONSOLE_PERMISSIONS.applicationsCreate)
  const newJob = createAccess.allowed ? <AppLink href={NEW_JOB_HREF} className={BUTTON_PRIMARY}>New batch job</AppLink> : null

  // The open drawers: `?job=<namespace>/<name>`, `?run=<namespace>/<name>`.
  const openJobRef = parseBatchRef(params.job)
  const openJob = openJobRef ? rows.find((r) => r.key === batchRef(openJobRef.namespace, openJobRef.name)) : undefined
  const openRunRef = parseBatchRef(params.run)
  const openRun = openRunRef ? runs.find((r) => r.key === batchRef(openRunRef.namespace, openRunRef.name)) : undefined
  const jobOfRun = openRunRef && openRun?.batchJob ? rows.find((r) => r.key === batchRef(openRunRef.namespace, openRun.batchJob as string)) : undefined
  const namesForRestart = useMemo(
    () => (openRunRef && openRun?.batchJob ? runs.filter((r) => r.namespace === openRunRef.namespace && r.batchJob === openRun.batchJob).map((r) => r.name) : []),
    [runs, openRun?.batchJob, openRunRef?.namespace],
  )

  const openRunIn = (namespace: string, name: string) => setParams({ run: batchRef(namespace, name), runTab: '' })
  const openJobIn = (namespace: string, name: string) => setParams({ job: batchRef(namespace, name), tab: '' })
  const jobKeys = useMemo(() => new Set(rows.map((r) => r.key)), [rows])
  const heldRuns = useMemo(() => new Set(runs.map((r) => r.key)), [runs])
  const empty = state === 'empty'

  return (
    <div className='space-y-4'>
      <HeaderActions framed={framed}>{empty || state === 'not-installed' || state === 'forbidden' ? null : newJob}</HeaderActions>
      {list?.scope === 'namespaces' ? <LiveWatches list={list} volcano={Boolean(runsQ.data?.volcano)} /> : null}
      <ScheduleWatches namespaces={scheduleNamespaces} />

      {state === 'not-installed' || state === 'forbidden' || state === 'error'
        ? (
          <>
            {state === 'not-installed'
              ? <BatchNotInstalled />
              : state === 'forbidden'
              ? <BatchForbidden denied={list?.denied ?? []} />
              : <BatchLoadError error={listQ.error} onRetry={() => listQ.refetch()} />}
            {/* In-service schedules need no BatchJob API: what the caller may read is still shown. */}
            <InServiceSchedules namespaces={scheduleNamespaces} envByNamespace={projects.envByNamespace} />
          </>
        )
        : state === 'empty'
        ? (
          <>
            <BatchEmpty action={newJob} />
            {/* Renders only a namespace whose reports could not be read: the empty claim does not cover it. */}
            <InServiceSchedules namespaces={scheduleNamespaces} envByNamespace={projects.envByNamespace} />
          </>
        )
        : (
          <>
            {list?.scope === 'namespaces' && list.denied.length
              ? (
                <p className='text-[11px] text-content-subtle'>
                  Showing the namespaces you can read. Not visible to you: <span className='font-mono'>{list.denied.join(', ')}</span>.
                </p>
              )
              : null}
            {view === 'jobs'
              ? (
                <JobsView
                  rows={rows}
                  pending={pending.map((a) => a.metadata.labels?.['adhar.io/application'] || a.metadata.name)}
                  loading={state === 'loading'}
                  refreshing={listQ.isFetching && state !== 'loading'}
                  runsLoading={runsQ.isLoading}
                  now={now}
                  initialQuery={params.app}
                  scheduleNamespaces={scheduleNamespaces}
                  envByNamespace={projects.envByNamespace}
                  inService={schedules.services.length}
                  onOpen={(r) => setParams({ job: r.key, tab: '' })}
                />
              )
              : view === 'queues'
              ? (queuesServed
                ? <BatchQueues list={list} projects={projects.items} onOpenRun={openRunIn} />
                : volcanoQ.isLoading
                ? null
                : (
                  <EmptyState
                    title='Queues need Volcano'
                    description='Queues come from the Volcano batch scheduler, which is not installed on this cluster. Jobs still run on the default scheduler.'
                  />
                ))
              : view === 'tonight'
              ? <BatchTonight jobs={list?.items ?? []} runs={runs} envByNamespace={projects.envByNamespace} now={now} onOpenJob={openJobIn} onOpenRun={openRunIn} />
              : view === 'history'
              ? <BatchHistory envByNamespace={projects.envByNamespace} heldRuns={heldRuns} jobKeys={jobKeys} onOpenJob={openJobIn} onOpenRun={openRunIn} />
              : (
                <RunsView
                  rows={runs}
                  loading={runsQ.isLoading || state === 'loading'}
                  refreshing={runsQ.isFetching && !runsQ.isLoading}
                  error={runsQ.error}
                  forbidden={Boolean(runsQ.data?.forbidden)}
                  partial={Boolean(runsQ.data?.partial)}
                  podsUnknown={Boolean(runsQ.data?.podsUnknown)}
                  onRetry={() => runsQ.refetch()}
                  onOpen={(r) => openRunIn(r.namespace, r.name)}
                />
              )}
          </>
        )}

      {openJob
        ? (
          <JobDrawer
            key={openJob.key}
            row={openJob}
            applications={apps.data}
            now={now}
            tab={params.tab}
            onTab={(t: JobTab) => setParams({ tab: t })}
            onClose={() => setParams({ job: '', tab: '' })}
            onOpenRun={(name) => openRunIn(openJob.namespace, name)}
          />
        )
        : null}
      {openRunRef
        ? (
          <RunDrawer
            key={`${openRunRef.namespace}/${openRunRef.name}`}
            namespace={openRunRef.namespace}
            name={openRunRef.name}
            kind={openRun?.kind}
            job={jobOfRun?.job ?? (openJob?.namespace === openRunRef.namespace ? openJob.job : undefined)}
            existingNames={namesForRestart}
            tab={params.runTab}
            onTab={(t: RunTab) => setParams({ runTab: t })}
            onClose={() => setParams({ run: '', runTab: '' })}
            onOpenRun={(name) => openRunIn(openRunRef.namespace, name)}
          />
        )
        : null}
    </div>
  )
}

/**
 * "New batch job" in the page header: the frame's slot when framed (the frame
 * is the host's, so this portals into it), its own title row otherwise.
 */
function HeaderActions({ framed, children }: { framed: boolean; children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (framed) setSlot(document.getElementById(PAGE_ACTIONS_SLOT_ID))
  }, [framed])
  if (!framed) return <PageHeader title='Batch' actions={children ?? undefined} />
  return slot && children ? createPortal(children, slot) : null
}

/** The change signal for a caller who cannot watch cluster-wide. Renders nothing. */
function LiveWatches({ list, volcano }: { list: { namespaces: string[]; denied: string[] }; volcano: boolean }) {
  const readable = list.namespaces.filter((n) => !list.denied.includes(n))
  return <>{readable.map((ns) => <NamespaceWatch key={ns} namespace={ns} volcano={volcano} />)}</>
}

function NamespaceWatch({ namespace, volcano }: { namespace: string; volcano: boolean }) {
  useNamespaceWatches(namespace, volcano)
  return null
}

/* ─────────────────────────── Jobs ─────────────────────────── */

const JOB_FACETS = ['status', 'environment', 'project', 'team'] as const
type JobFacet = (typeof JOB_FACETS)[number]
const JOB_FACET_LABEL: Record<JobFacet, string> = { status: 'Status', environment: 'Environment', project: 'Project', team: 'Team' }

const jobFacetOf = (r: JobRow, id: JobFacet): string[] => {
  if (id === 'status') return [r.status, ...(r.held ? ['held'] : [])]
  const v = r[id]
  return v ? [v] : []
}

const statusLabel = (v: string) => (v === 'held' ? 'Held' : JOB_STATUS_LABEL[v as JobStatus] ?? v)

function JobsView({
  rows,
  pending,
  loading,
  refreshing,
  runsLoading,
  now,
  initialQuery,
  scheduleNamespaces,
  envByNamespace,
  inService,
  onOpen,
}: {
  rows: readonly JobRow[]
  pending: readonly string[]
  loading: boolean
  refreshing: boolean
  runsLoading: boolean
  now: number
  /** `?app=` (the Create New success link) starts the search on that application. */
  initialQuery?: string
  /** Where the in-service schedule reports are read (§5.20.8). */
  scheduleNamespaces: readonly string[]
  envByNamespace?: ReadonlyMap<string, string>
  /** How many services report in-service schedules: with some, no BatchJob is not an empty page. */
  inService: number
  onOpen(r: JobRow): void
}) {
  const [query, setQuery] = useState(initialQuery ?? '')
  const [values, setValues] = useState<FacetValues>({})

  const facets = useMemo((): Facet[] =>
    JOB_FACETS.map((id) => ({
      id,
      label: JOB_FACET_LABEL[id],
      kind: 'multi' as const,
      options: optionsFromItems(rows as JobRow[], (r) => jobFacetOf(r, id), id === 'status' ? { label: statusLabel } : {}),
    })).filter((f) => f.options.length > 0), [rows])

  const accessors = useMemo(() => Object.fromEntries(JOB_FACETS.map((id) => [id, (r: JobRow) => jobFacetOf(r, id)])), [])
  const filtered = useMemo(
    () => rows.filter((r) => matchesQuery(query, jobSearchText(r)) && matchesFacets(r, values, accessors)),
    [rows, query, values, accessors],
  )
  const groups = useMemo(() => groupByApplication(filtered), [filtered])
  const count = {
    running: rows.filter((r) => r.status === 'running').length,
    failed: rows.filter((r) => r.status === 'failed').length,
    held: rows.filter((r) => r.held).length,
    breached: rows.filter((r) => r.sla.level === 'breached').length,
  }
  const toggle = (id: string, v: string) => {
    const cur = values[id] ?? []
    setValues({ ...values, [id]: cur.includes(v) ? cur.filter((x) => x !== v) : [...cur, v] })
  }
  const faceted = Object.values(values).some((v) => v.length)
  const filtering = Boolean(query) || faceted
  const scheduled = rows.filter((r) => r.schedule.cron).length
  const noMatch = <EmptyState compact title='No jobs match' description='Nothing matches the search and filters. Clear them to see every job.' />

  return (
    <>
      <div className='grid grid-cols-2 gap-2 sm:grid-cols-5'>
        <StatTile className='col-span-2 sm:col-span-1' label='Jobs' value={loading ? '…' : rows.length} hint={loading ? undefined : `${scheduled} scheduled`} />
        <StatTile label='Running' value={loading || runsLoading ? '…' : count.running} tone='info' on={(values.status ?? []).includes('running')} onClick={() => toggle('status', 'running')} />
        <StatTile label='Last run failed' value={loading || runsLoading ? '…' : count.failed} tone='amber' on={(values.status ?? []).includes('failed')} onClick={() => toggle('status', 'failed')} />
        <StatTile label='Held' value={loading ? '…' : count.held} tone='violet' hint='schedule suspended' on={(values.status ?? []).includes('held')} onClick={() => toggle('status', 'held')} />
        <StatTile label='SLA breached' value={loading || runsLoading ? '…' : count.breached} tone='amber' />
      </div>

      <FilterBar
        search={{ value: query, onChange: setQuery, placeholder: 'Search jobs, applications, namespaces…', label: 'Search batch jobs' }}
        facets={facets}
        values={values}
        onValuesChange={setValues}
        loading={loading}
        refreshing={refreshing}
        summary={<span aria-live='polite'>{filtered.length} {filtered.length === 1 ? 'job' : 'jobs'}{filtered.length !== rows.length ? ` of ${rows.length}` : ''}</span>}
      />

      {!loading && !groups.length && !pending.length
        ? inService > 0 && !faceted
          ? null // the in-service group below answers, or says nothing matches
          : filtering
          ? noMatch
          : <BatchEmpty compact />
        : (
          <div className='overflow-x-auto rounded-xl border border-edge-default bg-surface-raised'>
            <table className={TABLE}>
              <thead className='bg-surface-muted'>
                <tr>
                  {/* Wide enough that a name breaks at most once on a phone, instead of at every hyphen. */}
                  <th className={cn(TH, 'min-w-[13rem]')}>Job</th>
                  <th className={TH}>Environment</th>
                  <th className={TH}>Schedule</th>
                  <th className={TH}>Next run</th>
                  <th className={TH}>Last run</th>
                  <th className={TH}>Last success</th>
                  <th className={TH}>SLA</th>
                </tr>
              </thead>
              {loading
                ? (
                  <tbody>
                    {[0, 1, 2].map((i) => (
                      <tr key={i}><td colSpan={7} className={TD}><div className='h-5 animate-pulse rounded bg-surface-sunken' /></td></tr>
                    ))}
                  </tbody>
                )
                : null}
              {groups.map((g) => (
                <tbody key={g.application} className='divide-y divide-edge-subtle border-t border-edge-default'>
                  <tr>
                    <th colSpan={7} scope='rowgroup' className={GROUP_BAND}>
                      {g.application}
                      {g.rows[0].project ? <span className='font-normal text-content-subtle'> · project {g.rows[0].project}</span> : null}
                    </th>
                  </tr>
                  {g.rows.map((r) => <JobRowView key={r.key} row={r} now={now} runsLoading={runsLoading} onOpen={() => onOpen(r)} />)}
                </tbody>
              ))}
              {pending.length && !filtering
                ? (
                  <tbody className='divide-y divide-edge-subtle border-t border-edge-default'>
                    {pending.map((app) => (
                      <tr key={app}>
                        <td className={cn(TD, 'font-medium')}>{app}</td>
                        <td colSpan={6} className={cn(TD, 'text-content-subtle')}>
                          <StatusBadge kind='info'>not deployed yet</StatusBadge>{' '}
                          Its first build has to pass its gates and be promoted before a BatchJob exists.{' '}
                          <AppLink href={`/catalog?entity=${encodeURIComponent(`component:${app}`)}&tab=deploy`} className='text-brand-700 hover:underline dark:text-brand-300'>Deploy status</AppLink>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                )
                : null}
            </table>
          </div>
        )}

      {/* The facets describe BatchJobs (status, SLA, project); the in-service group follows the search alone, and steps aside while a facet is set. */}
      {faceted
        ? null
        : <InServiceSchedules namespaces={scheduleNamespaces} envByNamespace={envByNamespace} query={query} empty={!groups.length && !pending.length && query ? noMatch : undefined} />}
    </>
  )
}

function JobRowView({ row, now, runsLoading, onOpen }: { row: JobRow; now: number; runsLoading: boolean; onOpen(): void }) {
  const last = row.lastRun
  return (
    <tr className={ROW_HOVER} onClick={onOpen}>
      <td className={TD}>
        <div className='flex flex-wrap items-center gap-1.5'>
          <button
            type='button'
            className='text-left font-medium text-content hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40'
            onClick={(e) => {
              e.stopPropagation()
              onOpen()
            }}
          >
            {row.displayName}
          </button>
          {row.held ? <span title={row.held.reason}><StatusBadge kind='paused'>Held</StatusBadge></span> : null}
          {row.status === 'not-ready' ? <span title={row.problem}><StatusBadge kind={JOB_STATUS_BADGE['not-ready']}>Not ready</StatusBadge></span> : null}
        </div>
        <div className='text-[11px] text-content-subtle'>{[row.displayName !== row.name ? row.name : null, row.job.spec?.parameters?.job, row.queue ? `queue ${row.queue}` : null].filter(Boolean).join(' · ')}</div>
      </td>
      <td className={cn(TD, 'capitalize')}>{row.environment ?? <span className='font-mono normal-case text-content-subtle'>{row.namespace}</span>}</td>
      <td className={TD}>
        <div title={row.schedule.cron}>{row.schedule.label}</div>
        {row.schedule.cron ? <div className='text-[11px] text-content-subtle'>{row.schedule.timeZone}</div> : null}
      </td>
      <td className={TD}>
        {row.held
          ? <span className='text-content-subtle'>held</span>
          : row.schedule.suspended
          ? <span className='text-content-subtle'>suspended</span>
          : <Until at={row.nextRunMs} timeZone={row.schedule.timeZone} now={now} />}
      </td>
      <td className={TD}>
        {last
          ? (
            <div className='space-y-0.5'>
              <RunBadge row={last} />
              <div className='text-[11px] text-content-subtle'>
                <DurationText ms={last.durationMs} running={isActivePhase(last.phase)} /> · <When at={last.startedAt ?? last.created} />
              </div>
            </div>
          )
          : runsLoading
          ? <span className='text-content-subtle'>…</span>
          : <span className='text-content-subtle'>No runs yet</span>}
      </td>
      <td className={cn(TD, 'text-content-muted')}><When at={row.lastSuccess} /></td>
      <td className={TD}><SlaBadge sla={row.sla} /></td>
    </tr>
  )
}

/* ─────────────────────────── Runs ─────────────────────────── */

const RUN_FACETS = ['status', 'trigger', 'environment', 'job'] as const
type RunFacet = (typeof RUN_FACETS)[number]
const RUN_FACET_LABEL: Record<RunFacet, string> = { status: 'Status', trigger: 'Trigger', environment: 'Environment', job: 'Job' }

const runFacetOf = (r: RunRow, id: RunFacet): string[] => {
  const v = id === 'status' ? r.phase : id === 'trigger' ? r.trigger : id === 'environment' ? r.environment : r.batchJob
  return v ? [v] : []
}

function RunsView({
  rows,
  loading,
  refreshing,
  error,
  forbidden,
  partial,
  podsUnknown,
  onRetry,
  onOpen,
}: {
  rows: readonly RunRow[]
  loading: boolean
  refreshing: boolean
  error: unknown
  forbidden: boolean
  partial: boolean
  podsUnknown: boolean
  onRetry(): void
  onOpen(r: RunRow): void
}) {
  const [query, setQuery] = useState('')
  const [values, setValues] = useState<FacetValues>({})
  const facets = useMemo((): Facet[] =>
    RUN_FACETS.map((id) => ({
      id,
      label: RUN_FACET_LABEL[id],
      kind: 'multi' as const,
      options: optionsFromItems(rows as RunRow[], (r) => runFacetOf(r, id), id === 'status' ? { label: (v: string) => PHASE_LABEL[v as RunRow['phase']] ?? v } : {}),
    })).filter((f) => f.options.length > 0), [rows])
  const accessors = useMemo(() => Object.fromEntries(RUN_FACETS.map((id) => [id, (r: RunRow) => runFacetOf(r, id)])), [])
  const filtered = useMemo(
    () => rows.filter((r) => matchesQuery(query, runSearchText(r)) && matchesFacets(r, values, accessors)),
    [rows, query, values, accessors],
  )
  const columns = useMemo((): Column<RunRow>[] => [
    {
      key: 'run',
      header: 'Run',
      pinned: true,
      value: (r) => r.name,
      cell: (r) => (
        <div className='min-w-0'>
          <div className='truncate font-mono text-[12px] text-content'>{r.name}</div>
          <div className='truncate text-[11px] text-content-subtle'>{[r.batchJob, r.environment ?? r.namespace].filter(Boolean).join(' · ')}</div>
        </div>
      ),
    },
    { key: 'status', header: 'Status', value: (r) => r.phase, cell: (r) => <RunBadge row={r} /> },
    { key: 'trigger', header: 'Trigger', value: (r) => r.trigger ?? '', cell: (r) => r.trigger ?? <span className='text-content-subtle'>—</span> },
    { key: 'actor', header: 'Actor', value: (r) => r.actor ?? '', cell: (r) => (r.actor ? <span className='font-mono text-[11px]'>{r.actor}</span> : <span className='text-content-subtle'>—</span>) },
    { key: 'date', header: 'Business date', value: (r) => r.businessDate ?? '', cell: (r) => (r.businessDate ? <span className='font-mono text-[12px]'>{r.businessDate}</span> : <span className='text-content-subtle'>—</span>) },
    { key: 'attempts', header: 'Attempts', numeric: true, value: (r) => r.attempts, cell: (r) => r.attempts },
    { key: 'duration', header: 'Took', value: (r) => r.durationMs ?? -1, cell: (r) => <DurationText ms={r.durationMs} running={isActivePhase(r.phase)} /> },
    { key: 'exit', header: 'Exit', value: (r) => r.exitCode ?? -1, filter: false, cell: (r) => <ExitCode code={r.exitCode} /> },
    { key: 'started', header: 'Started', value: (r) => r.startedAt ?? r.created ?? '', cell: (r) => <When at={r.startedAt ?? r.created} /> },
  ], [])
  const filtering = Boolean(query) || Object.values(values).some((v) => v.length)

  if (forbidden) {
    return <EmptyState title='You may not list runs here' description={<>Runs are <span className='font-mono'>jobs.batch</span> labelled for a batch job. Your account may not list them in the namespaces it was checked against.</>} />
  }
  if (error && !rows.length) {
    return (
      <EmptyState
        tone='error'
        title='Could not load runs'
        description={error instanceof Error ? error.message : String(error)}
        action={
          <button type='button' onClick={onRetry} className='inline-flex h-8 items-center rounded-md border border-edge-default bg-surface-raised px-3 text-[12px] font-medium text-content shadow-sm hover:border-edge-strong'>
            Retry
          </button>
        }
      />
    )
  }
  return (
    <>
      <FilterBar
        search={{ value: query, onChange: setQuery, placeholder: 'Search runs, jobs, actors, business dates…', label: 'Search runs' }}
        facets={facets}
        values={values}
        onValuesChange={setValues}
        loading={loading}
        refreshing={refreshing}
        summary={<span aria-live='polite'>{filtered.length} {filtered.length === 1 ? 'run' : 'runs'}{filtered.length !== rows.length ? ` of ${rows.length}` : ''}</span>}
      />
      {partial ? <Note>Some namespaces refused the list, so this is not every run.</Note> : null}
      {podsUnknown ? <Note tone='warn'>Pods could not be read, so exit codes and summaries are unknown, not absent.</Note> : null}
      <DataTable
        tableId='develop.batch.runs'
        columns={columns}
        rows={filtered}
        rowKey={(r) => r.key}
        onRowClick={onOpen}
        loading={loading}
        dense
        empty={
          filtering
            ? <EmptyState compact title='No runs match' description='Nothing matches the search and filters. Clear them to see every run.' />
            : <EmptyState compact title='No runs yet' description='A run appears when a schedule fires or someone starts one from a job. Finished runs stay here until their TTL passes (seven days by default).' />
        }
      />
    </>
  )
}
