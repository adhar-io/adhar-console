import { useMemo, useState } from 'react'
import {
  Button,
  canResource,
  type Column,
  DataTable,
  segmentClass,
  segmentedTrackClass,
  StatusBadge,
  type TabDef,
  Tabs,
  useAccessReview,
  useToast,
  useToolPublicUrl,
} from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import { StatTile } from '../components/list-kit.tsx'
import { useNow } from '../components/batch/bits.tsx'
import { AppLink, Facts, Note, Section } from './function-bits.tsx'
import { useDecide, useWorkerRequests } from '../data/workers.ts'
import {
  approvalBadge,
  approvalsOfWorker,
  type ApprovalView,
  COMMENT_MAX,
  decisionStepsFor,
  DURABLE_APPROVALS_GVR,
  DURABLE_RUNS_GVR,
  HEALTH_BADGE,
  HEALTH_LABEL,
  runBadge,
  runsOfWorker,
  type RunView,
  workerDashboardUrl,
  type WorkerGroup,
  type WorkerView,
} from '../data/workers-model.ts'
import {
  useEnvVersions,
  useFailedRuns,
  useRunActions,
  useScorecards,
  useSubmitRequest,
  useTaskQueues,
  useWorkerMetrics,
  useWorkerRuns,
  useWorkerSchedules,
} from '../data/worker-detail.ts'
import {
  actionsOn,
  buildDefinitionRun,
  durableScore,
  type FailureGroup,
  failuresOfWorker,
  formatRunParam,
  formatSeconds,
  groupFailures,
  type HealthLevel,
  isLivePoller,
  liveHealth,
  mergeRuns,
  parseRunParam,
  type QueueView,
  reachedTemporal,
  SCORECARDS_HREF,
  triggerNow,
  type WorkerRun,
  type WorkerSchedule,
} from '../data/worker-detail-model.ts'
import { runStatusBadge, WorkerRunDrawer } from './worker-run-drawer.tsx'
import { ConfirmDialog } from './worker-run-dialogs.tsx'

/**
 * Develop → Durable workers → one worker (design 0029 §6.5, §8.7–§8.9): what
 * serves its task queue right now (pollers, backlog, schedule-to-start), which
 * build each environment runs, its runs with their history and replay, the
 * schedules that start its workflows, and its failures grouped by cause beside
 * the application's durable scorecard signals.
 *
 * Reads are the user's: Temporal through the console's read-only BFF with their
 * own exchanged token, Kubernetes through the gateway. Every action is a
 * request object created as them (`DurableRunAction`, `DurableRun`,
 * `DurableApproval`); nothing here writes to Temporal.
 */

export type WorkerTab = 'overview' | 'runs' | 'schedules' | 'failures' | 'approvals'

const TABS: TabDef<WorkerTab>[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'runs', label: 'Runs' },
  { id: 'schedules', label: 'Schedules' },
  { id: 'failures', label: 'Failures' },
  { id: 'approvals', label: 'Approvals' },
]

const LEVEL: Record<HealthLevel, { kind: 'healthy' | 'degraded' | 'failed' | 'unknown' | 'info'; label: string }> = {
  healthy: { kind: 'healthy', label: 'Serving' },
  degraded: { kind: 'degraded', label: 'Degraded' },
  down: { kind: 'failed', label: 'Not serving' },
  unknown: { kind: 'unknown', label: 'Unknown' },
  client: { kind: 'info', label: 'Client' },
}

const TONE_CLASS = {
  ok: 'text-emerald-700 dark:text-emerald-300',
  info: 'text-content-muted',
  warn: 'text-amber-700 dark:text-amber-300',
  bad: 'text-rose-700 dark:text-rose-300',
} as const
const TONE_DOT = { ok: '●', info: '○', warn: '▲', bad: '■' } as const

export interface WorkerDetailProps {
  group: WorkerGroup
  worker: WorkerView
  env: string
  tab?: string
  onTab(t: WorkerTab): void
  onSelectEnv(namespace: string): void
  onBack(): void
  /** `?run=` (`<urlenc workflowId>/<runId|->`) and `?runTab=`. */
  run?: string
  runTab?: string
  onRun(run: string, tab?: string): void
}

export function WorkerDetail(p: WorkerDetailProps) {
  const { group, worker, env } = p
  const current: WorkerTab = TABS.some((t) => t.id === p.tab) ? (p.tab as WorkerTab) : 'overview'
  const now = useNow(true, 15_000)
  const queues = useTaskQueues(worker)
  const metrics = useWorkerMetrics(worker)
  const queueError = queues.workflow.error ?? queues.activity.error
  const health = useMemo(
    () =>
      liveHealth({
        mode: worker.mode,
        taskQueue: worker.taskQueue,
        workflow: queues.workflow.data ?? null,
        activity: queues.activity.data ?? null,
        ...(queueError ? { queueError: queueError instanceof Error ? queueError.message : String(queueError) } : {}),
        metrics: metrics.data ?? null,
        now,
      }),
    [worker.mode, worker.taskQueue, queues.workflow.data, queues.activity.data, queueError, metrics.data, now],
  )
  const grafana = useToolPublicUrl('grafana')
  const dashboard = workerDashboardUrl(grafana, { application: worker.application, namespace: worker.namespace })
  const openRun = parseRunParam(p.run)
  const level = LEVEL[health.level]

  return (
    <div className='space-y-4'>
      <div className='space-y-3'>
        <button type='button' className='text-[12px] text-content-subtle hover:text-content' onClick={p.onBack}>← Durable workers</button>
        <div className='flex flex-wrap items-start justify-between gap-3'>
          <div className='min-w-0'>
            <div className='flex flex-wrap items-center gap-2'>
              <h2 className='truncate text-lg font-semibold tracking-tight text-content'>{worker.name}</h2>
              <StatusBadge kind={HEALTH_BADGE[worker.health]}>{HEALTH_LABEL[worker.health]}</StatusBadge>
              <span title={health.findings.map((f) => f.text).join('\n')}>
                <StatusBadge kind={level.kind}>{level.label}</StatusBadge>
              </span>
            </div>
            <div className='mt-0.5 truncate text-[12px] text-content-subtle'>
              {[`app ${worker.application}`, group.project ? `project ${group.project}` : null, `queue ${worker.taskQueue}`, worker.namespace].filter(Boolean)
                .join(' · ')}
            </div>
          </div>
          <div className='flex flex-wrap gap-2'>
            {dashboard ? <a className='text-[12px] underline' href={dashboard} target='_blank' rel='noreferrer'>Dashboard (temporal-jvm)</a> : null}
            <AppLink className='text-[12px] underline' href='/platform?section=durable-workers'>Platform resource</AppLink>
          </div>
        </div>
        {group.cells.length > 1
          ? (
            <div className={cn(segmentedTrackClass, 'flex-wrap')} role='tablist' aria-label='Environment'>
              {group.cells.map((c) => (
                <button
                  key={c.worker.key}
                  type='button'
                  role='tab'
                  aria-selected={c.worker.key === worker.key}
                  onClick={() => p.onSelectEnv(c.worker.namespace)}
                  className={segmentClass(c.worker.key === worker.key, { size: 'sm', className: 'gap-1.5' })}
                >
                  {c.env}
                </button>
              ))}
            </div>
          )
          : null}
      </div>

      <Tabs<WorkerTab> ariaLabel='Worker' value={current} onChange={p.onTab} tabs={TABS}>
        {(t) => (
          <div className='pt-2'>
            {t === 'overview'
              ? <OverviewTab group={group} worker={worker} queues={queues} health={health} now={now} />
              : t === 'runs'
              ? <RunsTab worker={worker} onOpen={(r) => p.onRun(formatRunParam(r))} />
              : t === 'schedules'
              ? <SchedulesTab worker={worker} onOpen={(r) => p.onRun(formatRunParam(r))} />
              : t === 'failures'
              ? <FailuresTab worker={worker} onOpen={(r) => p.onRun(formatRunParam(r))} />
              : <ApprovalsTab worker={worker} />}
          </div>
        )}
      </Tabs>

      {openRun
        ? (
          <WorkerRunDrawer
            key={p.run}
            worker={worker}
            env={env}
            workflowId={openRun.workflowId}
            {...(openRun.runId ? { runId: openRun.runId } : {})}
            {...(p.runTab ? { tab: p.runTab } : {})}
            onTab={(rt) => p.onRun(p.run!, rt)}
            onClose={() => p.onRun('')}
          />
        )
        : null}
    </div>
  )
}

/* ─────────────────────────── Overview ─────────────────────────── */

function OverviewTab({ group, worker, queues, health, now }: {
  group: WorkerGroup
  worker: WorkerView
  queues: ReturnType<typeof useTaskQueues>
  health: ReturnType<typeof liveHealth>
  now: number
}) {
  const versions = useEnvVersions(group.cells, now)
  return (
    <div className='space-y-6'>
      {worker.health !== 'ready' && worker.message ? <Note tone='warn'>{worker.message}</Note> : null}

      <Section title='Health'>
        <ul className='space-y-1 text-[12px]' data-health={health.level}>
          {health.findings.map((f) => (
            <li key={f.text} className={cn('flex gap-2', TONE_CLASS[f.tone])}>
              <span aria-hidden>{TONE_DOT[f.tone]}</span>
              <span>{f.text}</span>
            </li>
          ))}
        </ul>
      </Section>

      {worker.mode === 'worker'
        ? (
          <Section title={`Task queue ${worker.taskQueue}`}>
            <div className='grid gap-4 lg:grid-cols-2'>
              <QueueCard kind='workflow' q={queues.workflow.data} loading={queues.workflow.isLoading} now={now} />
              <QueueCard kind='activity' q={queues.activity.data} loading={queues.activity.isLoading} now={now} />
            </div>
          </Section>
        )
        : null}

      <Section title='Versions per environment'>
        {versions.denied.length ? <p className='text-[11px] text-content-subtle'>Deployments not readable in: {versions.denied.join(', ')}.</p> : null}
        <div className='overflow-x-auto rounded-md border border-edge-default'>
          <table className='w-full text-[12px]'>
            <thead className='bg-surface-sunken text-left text-[11px] uppercase tracking-wide text-content-subtle'>
              <tr>
                <th className='px-3 py-1.5'>Environment</th>
                <th className='px-3 py-1.5'>Image</th>
                <th className='px-3 py-1.5'>Ready</th>
                <th className='px-3 py-1.5'>Pollers</th>
                <th className='px-3 py-1.5'>Builds polling</th>
                <th className='px-3 py-1.5'>Deployment version</th>
              </tr>
            </thead>
            <tbody className='divide-y divide-edge-default'>
              {versions.rows.map((r) => (
                <tr key={r.namespace} data-env={r.env}>
                  <td className='px-3 py-1.5 font-medium text-content'>{r.env}</td>
                  <td className='px-3 py-1.5 font-mono'>
                    {r.image ?? '—'}
                    {r.vsPrevious === 'differs'
                      ? <span className='ml-2 text-[11px] text-amber-700 dark:text-amber-300' title='Differs from the environment before it'>≠ previous</span>
                      : null}
                    {r.vsPrevious === 'same' ? <span className='ml-2 text-[11px] text-content-subtle'>= previous</span> : null}
                  </td>
                  <td className='px-3 py-1.5'>{r.replicas === undefined ? '—' : `${r.ready}/${r.replicas}`}</td>
                  <td className='px-3 py-1.5'>{r.pollers}</td>
                  <td className='px-3 py-1.5 font-mono'>{r.buildIds.join(', ') || <span className='text-content-subtle'>unversioned</span>}</td>
                  <td className='px-3 py-1.5 font-mono'>
                    {r.current ?? '—'}
                    {r.ramping
                      ? (
                        <span className='ml-2 text-content-subtle'>
                          ramping {r.ramping.version}
                          {r.ramping.percent !== undefined ? ` ${r.ramping.percent}%` : ''}
                        </span>
                      )
                      : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {versions.queueErrors.length ? <p className='text-[11px] text-content-subtle'>Task queue not readable: {versions.queueErrors.join('; ')}</p> : null}
      </Section>

      <Section title='Identity on Temporal'>
        <Facts
          rows={[
            ['Temporal namespace', <span key='tns' className='font-mono'>{worker.temporalNamespace}</span>],
            ['Task queue', <span key='tq' className='font-mono'>{worker.taskQueue}</span>],
            ['Mode', worker.mode],
            [
              'Credential',
              <span key='cred'>
                <span className='font-mono'>{worker.credential.secret}</span>
                <span className='ml-2 text-[11px] text-content-subtle'>
                  {worker.credential.derived ? 'the Secret the composition will mint (not published yet)' : 'Keycloak client secret'}
                </span>
              </span>,
            ],
          ]}
        />
      </Section>

      <Section title='Workflow types'>
        {worker.types.length
          ? (
            <ul className='space-y-1.5 text-[12px]'>
              {worker.types.map((t) => (
                <li key={t.name} className='rounded-md border border-edge-default px-3 py-2'>
                  <div className='font-mono text-content'>{t.name}</div>
                  {t.description ? <div className='text-content-muted'>{t.description}</div> : null}
                  <div className='text-[11px] text-content-subtle'>
                    {[
                      t.signals?.length ? `signals: ${t.signals.map((s) => s.name).join(', ')}` : null,
                      t.updates?.length ? `updates: ${t.updates.map((u) => u.name).join(', ')}` : null,
                    ].filter(Boolean).join(' · ') || 'no signals or updates declared'}
                  </div>
                </li>
              ))}
            </ul>
          )
          : <p className='text-[12px] text-content-subtle'>None declared: the platform starts only the types a DurableWorker declares.</p>}
      </Section>
    </div>
  )
}

function QueueCard({ kind, q, loading, now }: { kind: 'workflow' | 'activity'; q?: QueueView; loading: boolean; now: number }) {
  const live = (q?.pollers ?? []).filter((x) => isLivePoller(x, now))
  return (
    <div className='space-y-2 rounded-xl border border-edge-default p-3' data-queue={kind}>
      <div className='text-[12px] font-semibold capitalize text-content'>{kind} tasks</div>
      <div className='grid grid-cols-2 gap-2 sm:grid-cols-4'>
        <StatTile
          label='Pollers'
          value={loading ? '…' : live.length}
          hint={q && q.pollers.length > live.length ? `${q.pollers.length - live.length} silent` : undefined}
          tone={q && !live.length ? 'amber' : 'slate'}
        />
        <StatTile label='Backlog' value={q?.stats?.backlog ?? '—'} />
        <StatTile
          label='Oldest waiting'
          value={q?.stats?.backlogAgeSec !== undefined ? formatSeconds(q.stats.backlogAgeSec) : '—'}
          hint='schedule-to-start now'
        />
        <StatTile
          label='Add / dispatch'
          value={q?.stats?.addRate !== undefined ? `${q.stats.addRate.toFixed(1)} / ${(q.stats.dispatchRate ?? 0).toFixed(1)}` : '—'}
          hint='tasks per second'
        />
      </div>
      {q?.pollers.length
        ? (
          <table className='w-full text-[12px]'>
            <thead className='text-left text-[11px] uppercase tracking-wide text-content-subtle'>
              <tr>
                <th className='py-1'>Poller</th>
                <th className='py-1'>Last poll</th>
                <th className='py-1'>Rate</th>
                <th className='py-1'>Build</th>
              </tr>
            </thead>
            <tbody>
              {q.pollers.map((x) => (
                <tr key={x.identity} className={isLivePoller(x, now) ? '' : 'text-content-subtle'}>
                  <td className='max-w-[16rem] truncate py-1 font-mono' title={x.identity}>{x.identity}</td>
                  <td className='py-1' title={x.lastAccess}>{x.lastAccess ? formatRelative(x.lastAccess) : '—'}</td>
                  <td className='py-1'>{x.ratePerSecond !== undefined ? `${x.ratePerSecond}/s` : '—'}</td>
                  <td className='py-1 font-mono'>{x.buildId ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )
        : !loading
        ? <p className='text-[12px] text-content-subtle'>No poller has polled this queue recently.</p>
        : null}
    </div>
  )
}

/* ─────────────────────────── Runs ─────────────────────────── */

const STATUS_FILTERS = ['', 'Running', 'Completed', 'Failed', 'TimedOut', 'Terminated', 'Canceled'] as const

function RunsTab({ worker, onOpen }: { worker: WorkerView; onOpen(r: { workflowId: string; runId?: string }): void }) {
  const [status, setStatus] = useState<string>('')
  const [type, setType] = useState<string>('')
  const q = useWorkerRuns(worker, { ...(status ? { status } : {}), ...(type ? { type } : {}) })
  const req = useWorkerRequests(worker.namespace)
  const actions = useRunActions(worker.namespace)
  const temporal = useMemo(() => (q.data?.pages ?? []).flatMap((pg) => pg.runs), [q.data])
  const requests = useMemo(() => runsOfWorker(worker, req.data?.runs.items ?? []).filter((r) => (!type || r.type === type)), [worker, req.data, type])
  // A request the interpreter refused or has not picked up is shown only when no status filter hides it.
  const rows = useMemo(
    () => mergeRuns(temporal, status ? requests.filter((r) => r.workflowId && temporal.some((t) => t.workflowId === r.workflowId)) : requests),
    [temporal, requests, status],
  )
  const taken = useMemo(() => actionsOn(actions.data?.items ?? [], new Set(rows.map((r) => r.workflowId))), [actions.data, rows])
  const err = q.error as { status?: number; message?: string } | null

  const columns = useMemo((): Column<WorkerRun>[] => [
    {
      key: 'workflowId',
      header: 'Workflow id',
      pinned: true,
      value: (r) => r.workflowId,
      cell: (r) => <span className='font-mono text-[12px]'>{r.workflowId}</span>,
    },
    { key: 'type', header: 'Type', value: (r) => r.type, cell: (r) => <span className='font-mono text-[12px]'>{r.type || '—'}</span> },
    {
      key: 'status',
      header: 'Status',
      value: (r) => r.status,
      cell: (
        r,
      ) => (reachedTemporal(r)
        ? runStatusBadge(r.status)
        : <StatusBadge kind={r.status === 'Refused' ? 'failed' : 'progressing'}>{r.status === 'Refused' ? 'Refused' : 'Requested'}</StatusBadge>),
    },
    { key: 'start', header: 'Started', value: (r) => r.start ?? '', cell: (r) => <span title={r.start}>{r.start ? formatRelative(r.start) : '—'}</span> },
    { key: 'close', header: 'Closed', value: (r) => r.close ?? '', cell: (r) => <span title={r.close}>{r.close ? formatRelative(r.close) : '—'}</span> },
    {
      key: 'by',
      header: 'Requested by',
      value: (r) => r.request?.actor ?? '',
      cell: (r) => (
        <span className='text-[12px] text-content-muted' title={r.request?.message}>
          {r.request?.actor?.replace(/^oidc:/, '') ?? <span className='text-content-subtle'>the worker’s code</span>}
        </span>
      ),
    },
  ], [])

  return (
    <div className='space-y-4'>
      <div className='flex flex-wrap items-center gap-3'>
        <div className={segmentedTrackClass} role='tablist' aria-label='Status'>
          {STATUS_FILTERS.map((s) => (
            <button
              key={s || 'all'}
              type='button'
              role='tab'
              aria-selected={status === s}
              className={segmentClass(status === s, { size: 'sm' })}
              onClick={() => setStatus(s)}
            >
              {s || 'All'}
            </button>
          ))}
        </div>
        {worker.types.length > 1
          ? (
            <select
              className='h-8 rounded-md border border-edge-default bg-surface-raised px-2 text-[12px]'
              value={type}
              onChange={(e) => setType(e.target.value)}
              aria-label='Workflow type'
            >
              <option value=''>Every type</option>
              {worker.types.map((t) => <option key={t.name} value={t.name}>{t.name}</option>)}
            </select>
          )
          : null}
      </div>
      {err?.status === 403
        ? <Note tone='warn'>You may not list runs in {worker.namespace}: listing needs list durableruns there.</Note>
        : err
        ? <Note tone='warn'>{err.message ?? String(err)}</Note>
        : null}
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(r) => `${r.workflowId}/${r.runId ?? r.request?.name ?? ''}`}
        onRowClick={(r) => (reachedTemporal(r) ? onOpen({ workflowId: r.workflowId, ...(r.runId ? { runId: r.runId } : {}) }) : undefined)}
        loading={q.isLoading}
        empty={<p className='py-6 text-center text-[12px] text-content-subtle'>No runs on {worker.taskQueue}{status ? ` that are ${status}` : ''}.</p>}
        dense
      />
      {q.hasNextPage ? <Button size='sm' variant='secondary' loading={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>Load more</Button> : null}

      <Section title='Actions taken'>
        {actions.data?.denied
          ? <p className='text-[12px] text-content-subtle'>You may not list DurableRunActions in {worker.namespace}.</p>
          : !taken.length
          ? <p className='text-[12px] text-content-subtle'>No signal, cancel, terminate or reset on these runs.</p>
          : (
            <ul className='divide-y divide-edge-default rounded-md border border-edge-default text-[12px]'>
              {taken.map((a) => (
                <li key={a.name} className='px-3 py-2'>
                  <div className='flex flex-wrap items-center gap-2'>
                    <span className='font-medium text-content'>{a.action}{a.signal ? ` ${a.signal}` : ''}</span>
                    <StatusBadge kind={a.phase === 'Refused' ? 'failed' : a.phase === 'Pending' ? 'progressing' : 'healthy'}>{a.phase}</StatusBadge>
                    <span className='font-mono text-content-subtle'>{a.workflowId}</span>
                    <span className='text-content-subtle'>
                      {[a.actor ? `by ${a.actor.replace(/^oidc:/, '')}` : null, a.created ? formatRelative(a.created) : null].filter(Boolean).join(' · ')}
                    </span>
                  </div>
                  {a.reason ? <div className='text-content-muted'>“{a.reason}”</div> : null}
                  {a.phase === 'Refused' && a.message ? <div className='text-[11px] text-rose-700 dark:text-rose-300'>{a.message}</div> : null}
                </li>
              ))}
            </ul>
          )}
      </Section>
    </div>
  )
}

/* ─────────────────────────── Schedules ─────────────────────────── */

function SchedulesTab({ worker, onOpen }: { worker: WorkerView; onOpen(r: { workflowId: string; runId?: string }): void }) {
  const { rows, defs, server } = useWorkerSchedules(worker, true)
  const canRun = useAccessReview(canResource(DURABLE_RUNS_GVR, 'create', { namespace: worker.namespace }))
  const submit = useSubmitRequest(worker.namespace)
  const toast = useToast()
  const [confirm, setConfirm] = useState<WorkerSchedule | null>(null)
  if (defs.isLoading) return <p className='py-4 text-[12px] text-content-subtle'>Reading the definitions…</p>
  if (defs.data && !defs.data.installed) return <Note>The control plane does not serve DurableWorkflows on this cluster.</Note>
  if (defs.data?.denied) return <Note tone='warn'>You may not list DurableWorkflows in {worker.namespace}.</Note>
  if (!rows.length) {
    return (
      <Note>
        No schedule starts {worker.types.map((t) => t.name).join(', ') || 'this worker’s workflows'}. A schedule is declared in a DurableWorkflow’s{' '}
        <span className='font-mono'>spec.schedules</span> whose tasks start one of these types on <span className='font-mono'>{worker.taskQueue}</span>.
      </Note>
    )
  }
  const trigger = (row: WorkerSchedule) => {
    const t = triggerNow(row)
    setConfirm(null)
    if (!t.ok) return
    submit.mutate(
      (actor) =>
        buildDefinitionRun({
          namespace: worker.namespace,
          actor,
          definition: t.definition,
          specHash: t.specHash,
          ...(t.parameters ? { parameters: t.parameters } : {}),
        }),
      {
        onSuccess: (req) =>
          req.status?.phase === 'Refused'
            ? toast.error('The run was refused', { description: req.status.message ?? req.status.reason })
            : toast.success(`${row.definition} started`, { description: req.status?.workflowId ?? 'Requested; the interpreter starts it.' }),
        onError: (e) => toast.error('Could not start the run', { description: e instanceof Error ? e.message : String(e) }),
      },
    )
  }
  return (
    <div className='space-y-3'>
      {server.error
        ? (
          <Note tone='warn'>
            Temporal’s schedules could not be read ({server.error instanceof Error ? server.error.message : String(server.error)}): next runs and drift are not
            shown.
          </Note>
        )
        : null}
      <ul className='space-y-2'>
        {rows.map((r) => {
          const t = triggerNow(r)
          const paused = r.server ? r.server.paused : r.declaredPaused
          const why = !t.ok ? t.reason : !canRun.allowed ? `Starting a run needs create durableruns in ${worker.namespace}.` : undefined
          return (
            <li key={r.id} className='space-y-1.5 rounded-md border border-edge-default px-3 py-2 text-[12px]' data-schedule={r.id}>
              <div className='flex flex-wrap items-center gap-2'>
                <span className='font-mono font-medium text-content'>{r.definition}/{r.name}</span>
                <StatusBadge kind={paused ? 'paused' : 'healthy'}>{paused ? 'Paused' : 'Active'}</StatusBadge>
                {r.drift === 'missing' ? <StatusBadge kind='failed'>not on Temporal</StatusBadge> : null}
                {r.drift === 'stale' ? <StatusBadge kind='degraded'>older spec on Temporal</StatusBadge> : null}
                <span className='ml-auto flex gap-1.5'>
                  <Button
                    size='sm'
                    variant='secondary'
                    disabled={Boolean(why) || submit.isPending}
                    title={why}
                    data-action='trigger'
                    onClick={() => setConfirm(r)}
                  >
                    Trigger now
                  </Button>
                  <Button
                    size='sm'
                    variant='ghost'
                    disabled
                    data-action='pause'
                    title={`Pausing is ${paused ? 'unsetting' : 'setting'} spec.schedules[${r.name}].paused on ${r.definition} in Git${
                      r.gitOwned ? ' (Argo CD owns the definition)' : ''
                    }; the platform has no request object to pause a schedule.`}
                  >
                    {paused ? 'Unpause' : 'Pause'}
                  </Button>
                </span>
              </div>
              <div className='text-content-muted'>
                {[r.timing.join(' · ') || 'no timing declared', `${r.timezone}`, `overlap ${r.overlap}`, `starts ${r.starts.join(', ')}`].join(' · ')}
              </div>
              {r.server?.next.length
                ? <div className='text-content-subtle'>Next: {r.server.next.slice(0, 3).map((n) => new Date(n).toLocaleString()).join(' · ')}</div>
                : null}
              {r.server?.last
                ? (
                  <div className='text-content-subtle'>
                    Last: {r.server.last.at ? formatRelative(r.server.last.at) : '—'}
                    {r.server.last.workflowId
                      ? (
                        <>
                          {' · '}
                          <button
                            type='button'
                            className='font-mono underline'
                            onClick={() =>
                              onOpen({ workflowId: r.server!.last!.workflowId!, ...(r.server!.last!.runId ? { runId: r.server!.last!.runId } : {}) })}
                          >
                            {r.server.last.workflowId}
                          </button>
                          <span className='text-[11px]'>&nbsp;(an interpreter run: the full run view shows its tasks)</span>
                        </>
                      )
                      : null}
                  </div>
                )
                : null}
              {r.drift === 'missing'
                ? (
                  <div className='text-[11px] text-rose-700 dark:text-rose-300'>
                    Declared, but Temporal holds no schedule {r.id}: it does not fire. The interpreter creates it when it next reconciles the definition.
                  </div>
                )
                : null}
            </li>
          )
        })}
      </ul>
      <p className='text-[11px] text-content-subtle'>
        Schedules are the interpreter’s, declared in Git. Trigger now starts one run of the definition, pinned to its published spec hash, as you; pausing
        changes the declaration.
      </p>
      {confirm
        ? (
          <ConfirmDialog
            title={`Run ${confirm.definition} now?`}
            body={`One run of ${confirm.definition}, outside its schedule ${confirm.name}${
              confirm.parameters ? ', with the schedule’s parameters' : ''
            }. It is a DurableRun in your name.`}
            action='Start run'
            onClose={() => setConfirm(null)}
            onConfirm={() => trigger(confirm)}
          />
        )
        : null}
    </div>
  )
}

/* ─────────────────────────── Failures ─────────────────────────── */

function FailuresTab({ worker, onOpen }: { worker: WorkerView; onOpen(r: { workflowId: string; runId?: string }): void }) {
  const q = useFailedRuns(worker, true)
  const sc = useScorecards(true)
  const groups = useMemo(() => groupFailures(failuresOfWorker(q.data?.runs ?? [], worker)), [q.data, worker])
  const score = useMemo(() => durableScore(sc.data, worker.application), [sc.data, worker.application])
  const total = groups.reduce((a, g) => a + g.count, 0)
  return (
    <div className='space-y-6'>
      <Section title={`Failures since ${q.data?.since ? new Date(q.data.since).toLocaleDateString() : '7 days ago'}`}>
        {q.isLoading
          ? <p className='text-[12px] text-content-subtle'>Reading failed runs…</p>
          : q.error
          ? <Note tone='warn'>{q.error instanceof Error ? q.error.message : String(q.error)}</Note>
          : !groups.length
          ? <Note>No run on {worker.taskQueue} failed, timed out or was terminated in this window.</Note>
          : (
            <>
              <p className='text-[12px] text-content-muted'>
                {total} run{total === 1 ? '' : 's'} in {groups.length} cause{groups.length === 1 ? '' : 's'}.
                {q.data?.truncated ? ' Only the most recent are read; the CLI lists them all.' : ''}
              </p>
              <ul className='space-y-2'>{groups.map((g) => <FailureCard key={g.cause.key} g={g} onOpen={onOpen} />)}</ul>
            </>
          )}
      </Section>
      <Section title='Scorecard'>
        <ScoreCard score={score} application={worker.application} loading={sc.isLoading} error={sc.error} />
      </Section>
    </div>
  )
}

function FailureCard({ g, onOpen }: { g: FailureGroup; onOpen(r: { workflowId: string; runId?: string }): void }) {
  const [open, setOpen] = useState(false)
  return (
    <li className='rounded-md border border-edge-default px-3 py-2 text-[12px]' data-cause={g.cause.kind}>
      <button type='button' className='flex w-full flex-wrap items-center gap-2 text-left' onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className='rounded bg-rose-500/10 px-1.5 font-semibold tabular-nums text-rose-700 dark:text-rose-300'>{g.count}</span>
        <span className='font-medium text-content'>{g.cause.title}</span>
        {g.cause.nonRetryable ? <StatusBadge kind='info'>non-retryable</StatusBadge> : null}
        <span className='ml-auto text-content-subtle'>{g.last ? `last ${formatRelative(g.last)}` : ''}</span>
      </button>
      {g.cause.message ? <div className='mt-0.5 font-mono text-[11px] text-content-muted'>{g.cause.message}</div> : null}
      <div className='mt-0.5 text-[11px] text-content-subtle'>
        {[
          Object.entries(g.types).map(([t, n]) => `${t} ×${n}`).join(', '),
          Object.entries(g.statuses).map(([t, n]) => `${t} ×${n}`).join(', '),
          g.actors.length ? `by ${g.actors.map((a) => a.replace(/^oidc:/, '')).join(', ')}` : null,
        ].filter(Boolean).join(' · ')}
      </div>
      {open
        ? (
          <ul className='mt-2 divide-y divide-edge-default border-t border-edge-default'>
            {g.runs.map((r) => (
              <li key={`${r.workflowId}/${r.runId ?? ''}`} className='flex items-center gap-2 py-1'>
                <button
                  type='button'
                  className='font-mono underline'
                  onClick={() => onOpen({ workflowId: r.workflowId, ...(r.runId ? { runId: r.runId } : {}) })}
                >
                  {r.workflowId}
                </button>
                <span className='text-content-subtle'>{r.status}</span>
                <span className='ml-auto text-content-subtle'>{r.closeTime ? formatRelative(r.closeTime) : ''}</span>
              </li>
            ))}
          </ul>
        )
        : null}
    </li>
  )
}

function ScoreCard({ score, application, loading, error }: { score: ReturnType<typeof durableScore>; application: string; loading: boolean; error: unknown }) {
  const link = <AppLink className='underline' href={SCORECARDS_HREF}>Open Scorecards</AppLink>
  if (loading) return <p className='text-[12px] text-content-subtle'>Reading the scorecard…</p>
  if (error) return <Note tone='warn'>The scorecard could not be read: {error instanceof Error ? error.message : String(error)}</Note>
  if (score.state === 'no-scorer') return <Note>The platform scorer is not configured on this cluster. {link}</Note>
  if (score.state === 'not-scored') return <Note>The scorer has not graded {application} yet. {link}</Note>
  return (
    <div className='space-y-2'>
      <div className='flex flex-wrap items-center gap-3 text-[12px]'>
        {score.grade ? <span className='text-lg font-semibold text-content'>{score.grade}</span> : null}
        <span className='text-content-muted'>
          {[`${application}${score.environment ? ` on ${score.environment}` : ''}`, score.lastRun ? `scored ${formatRelative(score.lastRun)}` : null].filter(
            Boolean,
          ).join(' · ')}
        </span>
        <span className='ml-auto'>
          {link} <span className='text-content-subtle'>(find {application})</span>
        </span>
      </div>
      {score.signals.length
        ? (
          <ul className='divide-y divide-edge-default rounded-md border border-edge-default text-[12px]'>
            {score.signals.map((s) => (
              <li key={s.name} className='flex items-start gap-3 px-3 py-1.5' data-signal={s.name}>
                <StatusBadge kind={!s.applicable ? 'unknown' : s.score >= 1 ? 'healthy' : s.score > 0 ? 'degraded' : 'failed'}>
                  {!s.applicable ? 'n/a' : `${Math.round(s.score * 100)}%`}
                </StatusBadge>
                <div className='min-w-0'>
                  <div className='font-medium text-content'>{s.label}</div>
                  <div className='text-content-subtle'>{s.detail ?? s.means}</div>
                </div>
              </li>
            ))}
          </ul>
        )
        : <Note>The scorecard carries no durable signals: the environment it grades has no durable workflows.</Note>}
    </div>
  )
}

/* ─────────────────────────── Approvals ─────────────────────────── */

function ApprovalsTab({ worker }: { worker: WorkerView }) {
  const req = useWorkerRequests(worker.namespace)
  const runs = useMemo(() => runsOfWorker(worker, req.data?.runs.items ?? []), [worker, req.data?.runs.items])
  const approvals = useMemo(() => approvalsOfWorker(worker, req.data?.approvals.items ?? [], runs), [worker, req.data?.approvals.items, runs])
  const canDecide = useAccessReview(canResource(DURABLE_APPROVALS_GVR, 'create', { namespace: worker.namespace }))
  const temporalMissing = req.data && !req.data.runs.installed
  return (
    <div className='space-y-6'>
      <Section title='Runs started through the platform'>
        {temporalMissing
          ? <p className='text-[12px] text-content-subtle'>The Temporal package is not installed on this cluster: there are no DurableRun objects to read.</p>
          : req.data?.runs.denied
          ? <p className='text-[12px] text-content-subtle'>You may not list DurableRuns in {worker.namespace}.</p>
          : runs.length === 0
          ? <p className='text-[12px] text-content-subtle'>{req.isLoading ? 'Loading…' : 'No runs started through the platform yet.'}</p>
          : (
            <ul className='divide-y divide-edge-default rounded-md border border-edge-default'>
              {runs.map((r) => <RunRow key={r.name} run={r} worker={worker} canDecide={canDecide.allowed} />)}
            </ul>
          )}
      </Section>
      <Section title='Decisions'>
        {req.data?.approvals.denied
          ? <p className='text-[12px] text-content-subtle'>You may not list DurableApprovals in {worker.namespace}.</p>
          : approvals.length === 0
          ? <p className='text-[12px] text-content-subtle'>No decisions taken on this worker’s runs.</p>
          : <ul className='divide-y divide-edge-default rounded-md border border-edge-default'>{approvals.map((a) => <ApprovalRow key={a.name} a={a} />)}</ul>}
      </Section>
      <p className='text-[11px] text-content-subtle'>
        Approve and Reject answer a decision step the workflow declares. Signal, cancel, terminate and reset are on the run itself (Runs → a run).
      </p>
    </div>
  )
}

function RunRow({ run, worker, canDecide }: { run: RunView; worker: WorkerView; canDecide: boolean }) {
  const badge = runBadge(run)
  const steps = run.active ? decisionStepsFor(worker, run) : []
  const [deciding, setDeciding] = useState<'approve' | 'reject' | null>(null)
  return (
    <li className='px-3 py-2 text-[12px]'>
      <div className='flex flex-wrap items-center gap-2'>
        <span className='font-mono text-content'>{run.type}</span>
        <StatusBadge kind={badge.kind}>{badge.label}</StatusBadge>
        <span className='text-content-subtle'>
          {[run.actor ? `by ${run.actor.replace(/^oidc:/, '')}` : null, run.created ? formatRelative(run.created) : null].filter(Boolean).join(' · ')}
        </span>
        {steps.length
          ? (
            <span className='ml-auto flex gap-1.5'>
              <Button
                size='sm'
                variant='secondary'
                disabled={!canDecide}
                title={canDecide ? undefined : `Deciding needs create durableapprovals in ${worker.namespace}`}
                onClick={() => setDeciding('approve')}
              >
                Approve…
              </Button>
              <Button
                size='sm'
                variant='secondary'
                disabled={!canDecide}
                title={canDecide ? undefined : `Deciding needs create durableapprovals in ${worker.namespace}`}
                onClick={() => setDeciding('reject')}
              >
                Reject…
              </Button>
            </span>
          )
          : null}
      </div>
      {run.workflowId
        ? <div className='mt-0.5 truncate font-mono text-[11px] text-content-subtle'>{run.workflowId}{run.runId ? ` · ${run.runId}` : ''}</div>
        : null}
      {run.message && run.phase !== 'Accepted' ? <div className='mt-0.5 text-[11px] text-content-muted'>{run.message}</div> : null}
      {deciding ? <DecisionForm run={run} steps={steps} decision={deciding} namespace={worker.namespace} onDone={() => setDeciding(null)} /> : null}
    </li>
  )
}

function DecisionForm(
  { run, steps, decision, namespace, onDone }: { run: RunView; steps: string[]; decision: 'approve' | 'reject'; namespace: string; onDone(): void },
) {
  const toast = useToast()
  const mutate = useDecide(namespace)
  const [step, setStep] = useState(steps[0])
  const [comment, setComment] = useState('')
  const submit = () => {
    if (!run.workflowId) return
    mutate.mutate({ namespace, run: { workflowId: run.workflowId, runId: run.runId }, node: step, decision, comment }, {
      onSuccess: () => {
        toast.success(`${decision === 'approve' ? 'Approval' : 'Rejection'} requested`, {
          description: 'The interpreter carries it to the run; it shows here as Recorded or Refused.',
        })
        onDone()
      },
      onError: (e) => toast.error('The decision was not accepted', { description: e instanceof Error ? e.message : String(e) }),
    })
  }
  return (
    <div className='mt-2 space-y-2 rounded-md border border-edge-default bg-surface-sunken p-3'>
      {steps.length > 1
        ? (
          <label className='block'>
            <span className='text-[11px] text-content-subtle'>Decision step</span>
            <select
              className='mt-0.5 block w-full rounded-md border border-edge-default bg-surface-raised px-2 py-1'
              value={step}
              onChange={(e) => setStep(e.target.value)}
            >
              {steps.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </label>
        )
        : (
          <div className='text-[11px] text-content-subtle'>
            Step <span className='font-mono text-content'>{step}</span>
          </div>
        )}
      <label className='block'>
        <span className='text-[11px] text-content-subtle'>Comment (optional)</span>
        <textarea
          className='mt-0.5 block w-full rounded-md border border-edge-default bg-surface-raised px-2 py-1'
          rows={2}
          maxLength={COMMENT_MAX}
          value={comment}
          onChange={(e) => setComment(e.target.value)}
        />
      </label>
      <div className='flex gap-2'>
        <Button size='sm' variant='primary' loading={mutate.isPending} onClick={submit}>{decision === 'approve' ? 'Approve' : 'Reject'}</Button>
        <Button size='sm' variant='ghost' onClick={onDone}>Cancel</Button>
      </div>
      <p className='text-[11px] text-content-subtle'>
        Recorded as you. The platform refuses a decision on your own submission when the workflow forbids it, and tells you why.
      </p>
    </div>
  )
}

function ApprovalRow({ a }: { a: ApprovalView }) {
  const badge = approvalBadge(a)
  return (
    <li className='px-3 py-2 text-[12px]'>
      <div className='flex flex-wrap items-center gap-2'>
        <span className={cn('font-medium', a.decision === 'reject' ? 'text-rose-600 dark:text-rose-300' : 'text-content')}>
          {a.decision === 'reject' ? 'Reject' : 'Approve'}
        </span>
        <span className='font-mono text-content'>{a.node}</span>
        <StatusBadge kind={badge.kind}>{badge.label}</StatusBadge>
        <span className='text-content-subtle'>
          {[a.actor ? `by ${a.actor.replace(/^oidc:/, '')}` : null, a.created ? formatRelative(a.created) : null].filter(Boolean).join(' · ')}
        </span>
      </div>
      {a.workflowId ? <div className='mt-0.5 truncate font-mono text-[11px] text-content-subtle'>{a.workflowId}</div> : null}
      {a.comment ? <div className='mt-0.5 text-content-muted'>“{a.comment}”</div> : null}
      {a.phase === 'Refused' && a.message ? <div className='mt-0.5 text-[11px] text-rose-700 dark:text-rose-300'>{a.message}</div> : null}
    </li>
  )
}
