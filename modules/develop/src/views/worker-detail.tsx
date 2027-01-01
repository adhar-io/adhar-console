import { useMemo, useState } from 'react'
import {
  Button,
  canResource,
  type Column,
  DataTable,
  EmptyState,
  SearchInput,
  segmentClass,
  segmentedTrackClass,
  Select,
  StatusBadge,
  type TabDef,
  Tabs,
  useAccessReview,
  useGiteaOrg,
  useToast,
  useToolPublicUrl,
} from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import { useNow } from '../components/batch/bits.tsx'
import { AppLink, Facts, Note, Section } from './function-bits.tsx'
import { useDecide, useWorkerRequests } from '../data/workers.ts'
import {
  approvalBadge,
  approvalsOfWorker,
  type ApprovalView,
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
  buildCodeRun,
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
import { formatDuration, RANGES, runDuration, sinceOf, workerFlowHref, workerLogsHref, workerRepoHref } from '../data/worker-insight-model.ts'
import { runStatusBadge, WorkerRunDrawer } from './worker-run-drawer.tsx'
import { ConfirmDialog } from './worker-run-dialogs.tsx'
import { CARD, DecisionDialog, DeploymentTab, Icon, LINK_BUTTON, MiniStat, ROWS, RowsSkeleton, StartRunDialog, TABLE_HEAD } from './worker-detail-extra.tsx'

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

export type WorkerTab = 'overview' | 'runs' | 'schedules' | 'failures' | 'approvals' | 'deployment'

const TABS: TabDef<WorkerTab>[] = [
  { id: 'overview', label: 'Overview' },
  { id: 'runs', label: 'Runs' },
  { id: 'schedules', label: 'Schedules' },
  { id: 'failures', label: 'Failures' },
  { id: 'approvals', label: 'Approvals' },
  { id: 'deployment', label: 'Deployment' },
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

const copy = (text: string, done: () => void, failed: () => void) => {
  const c = globalThis.navigator?.clipboard
  if (!c) return failed()
  c.writeText(text).then(done, failed)
}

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
  /** The runs' status filter (`?view=`) and the runs' and failures' time window (`?range=`), kept in the URL when the host passes them. */
  status?: string
  range?: string
  onFilter?(patch: { status?: string; range?: string }): void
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
  const toast = useToast()
  const home = useGiteaOrg()
  const repo = workerRepoHref(group.repoUrl, home)
  const flow = workerFlowHref({ ...(group.project ? { project: group.project } : {}), application: worker.application })
  const serving = worker.mode === 'worker' && queues.workflow.data ? queues.workflow.data.pollers.filter((x) => isLivePoller(x, now)).length : undefined

  // Start a run: a DurableRun created as the caller. Offered only to someone who may create one here.
  const canRun = useAccessReview(canResource(DURABLE_RUNS_GVR, 'create', { namespace: worker.namespace }))
  const submit = useSubmitRequest(worker.namespace)
  const [starting, setStarting] = useState<{ type?: string } | null>(null)
  const start = (type: string, input?: Record<string, unknown>) => {
    submit.mutate(
      (actor) => buildCodeRun({ namespace: worker.namespace, actor, type, taskQueue: worker.taskQueue, ...(input ? { input } : {}) }),
      {
        onSuccess: (req) => {
          setStarting(null)
          if (req.status?.phase === 'Refused') return toast.error('The run was refused', { description: req.status.message ?? req.status.reason })
          const wid = req.status?.workflowId
          toast.success(`${type} ${wid ? 'started' : 'requested'}`, { description: wid ?? 'The interpreter has not picked it up yet; it shows under Runs when it does.' })
          if (wid) p.onRun(formatRunParam({ workflowId: wid, ...(req.status?.runId ? { runId: req.status.runId } : {}) }))
          else p.onTab('runs')
        },
        onError: (e) => toast.error('Could not start the run', { description: e instanceof Error ? e.message : String(e) }),
      },
    )
  }
  const startable = worker.types.length > 0 && canRun.allowed === true
  const copyLink = () =>
    copy(globalThis.location?.href ?? '', () => toast.success('Link copied'), () => toast.error('Could not copy the link', { description: 'The browser refused access to the clipboard.' }))

  return (
    <div className='space-y-4'>
      <div className='space-y-3'>
        <button type='button' className='inline-flex items-center gap-1 rounded text-[12px] text-content-subtle hover:text-content' onClick={p.onBack}>
          <Icon size={12}><path d='m15 18-6-6 6-6' /></Icon>
          Durable workers
        </button>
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
          <div className='flex flex-wrap items-center gap-1.5'>
            <AppLink className={LINK_BUTTON} href={workerLogsHref({ namespace: worker.namespace, application: worker.application })}>
              <Icon><path d='M4 6h16M4 12h16M4 18h10' /></Icon>Logs
            </AppLink>
            {dashboard
              ? (
                <a className={LINK_BUTTON} href={dashboard} target='_blank' rel='noreferrer' title='Dashboard (temporal-jvm) in Grafana'>
                  <Icon><path d='M3 3v18h18' /><path d='m7 15 4-5 3 3 5-7' /></Icon>Dashboard
                </a>
              )
              : null}
            {repo
              ? (
                <AppLink className={LINK_BUTTON} href={repo.href}>
                  <Icon><circle cx='6' cy='6' r='2.5' /><circle cx='6' cy='18' r='2.5' /><circle cx='18' cy='8' r='2.5' /><path d='M6 8.5v7M18 10.5c0 4-6 3-9 5' /></Icon>
                  <span className='max-w-[12rem] truncate' title={repo.label}>Repository</span>
                </AppLink>
              )
              : null}
            {flow
              ? (
                <AppLink className={LINK_BUTTON} href={flow}>
                  <Icon><path d='M5 12h14' /><path d='m13 6 6 6-6 6' /></Icon>Delivery flow
                </AppLink>
              )
              : null}
            <AppLink className={LINK_BUTTON} href='/platform?section=durable-workers'>
              <Icon><rect x='4' y='4' width='16' height='16' rx='2' /><path d='M9 9h6v6H9z' /></Icon>Platform resource
            </AppLink>
            <Button size='sm' variant='ghost' onClick={copyLink} aria-label='Copy a link to this worker' title='Copy a link to this page'>
              <Icon><path d='M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1' /><path d='M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1' /></Icon>
            </Button>
            {startable ? <Button size='sm' variant='primary' data-action='start' onClick={() => setStarting({})}>Start run</Button> : null}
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
                  title={`${c.worker.namespace} · ${HEALTH_LABEL[c.worker.health]}`}
                  className={segmentClass(c.worker.key === worker.key, { size: 'sm', className: 'gap-1.5' })}
                >
                  <span
                    aria-hidden
                    className={cn(
                      'h-1.5 w-1.5 rounded-full',
                      c.worker.health === 'ready' ? 'bg-emerald-500' : c.worker.health === 'not-ready' ? 'bg-rose-500' : c.worker.health === 'pending' ? 'bg-indigo-500' : 'bg-slate-400',
                    )}
                  />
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
              ? <OverviewTab group={group} worker={worker} queues={queues} health={health} now={now} {...(startable ? { onStart: (type: string) => setStarting({ type }) } : {})} />
              : t === 'runs'
              ? (
                <RunsTab
                  worker={worker}
                  now={now}
                  onOpen={(r) => p.onRun(formatRunParam(r))}
                  {...(p.status ? { status: p.status } : {})}
                  {...(p.range ? { range: p.range } : {})}
                  {...(p.onFilter ? { onFilter: p.onFilter } : {})}
                  {...(startable ? { onStart: () => setStarting({}) } : {})}
                />
              )
              : t === 'schedules'
              ? <SchedulesTab worker={worker} onOpen={(r) => p.onRun(formatRunParam(r))} />
              : t === 'failures'
              ? <FailuresTab worker={worker} now={now} onOpen={(r) => p.onRun(formatRunParam(r))} {...(p.range ? { range: p.range } : {})} {...(p.onFilter ? { onFilter: p.onFilter } : {})} />
              : t === 'approvals'
              ? <ApprovalsTab worker={worker} />
              : <DeploymentTab worker={worker} env={env} />}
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
      {starting
        ? (
          <StartRunDialog
            worker={worker}
            env={env}
            {...(starting.type ? { initialType: starting.type } : {})}
            {...(serving !== undefined ? { serving } : {})}
            busy={submit.isPending}
            onClose={() => setStarting(null)}
            onStart={start}
          />
        )
        : null}
    </div>
  )
}

/* ─────────────────────────── Overview ─────────────────────────── */

function OverviewTab({ group, worker, queues, health, now, onStart }: {
  group: WorkerGroup
  worker: WorkerView
  queues: ReturnType<typeof useTaskQueues>
  health: ReturnType<typeof liveHealth>
  now: number
  /** Offered when the caller may start a run here. */
  onStart?(type: string): void
}) {
  const versions = useEnvVersions(group.cells, now)
  return (
    <div className='space-y-6'>
      {worker.health !== 'ready' && worker.message ? <Note tone='warn'>{worker.message}</Note> : null}

      <Section title='Health'>
        <ul className={cn(CARD, 'space-y-1.5 px-4 py-3 text-[12px]')} data-health={health.level}>
          {health.findings.map((f) => (
            <li key={f.text} className={cn('flex gap-2', TONE_CLASS[f.tone])}>
              <span aria-hidden className='w-3 shrink-0 text-center'>{TONE_DOT[f.tone]}</span>
              <span>{f.text}</span>
            </li>
          ))}
        </ul>
      </Section>

      {worker.mode === 'worker'
        ? (
          <Section title={`Task queue ${worker.taskQueue}`}>
            <div className='grid gap-3 lg:grid-cols-2'>
              <QueueCard kind='workflow' q={queues.workflow.data} loading={queues.workflow.isLoading} now={now} />
              <QueueCard kind='activity' q={queues.activity.data} loading={queues.activity.isLoading} now={now} />
            </div>
          </Section>
        )
        : null}

      <Section title='Versions per environment'>
        {versions.denied.length ? <p className='text-[11px] text-content-subtle'>Deployments not readable in: {versions.denied.join(', ')}.</p> : null}
        <div className={cn(CARD, 'overflow-x-auto')}>
          <table className='w-full text-[12px]'>
            <thead className={TABLE_HEAD}>
              <tr>
                <th className='px-4 py-2'>Environment</th>
                <th className='px-4 py-2'>Image</th>
                <th className='px-4 py-2'>Ready</th>
                <th className='px-4 py-2'>Pollers</th>
                <th className='px-4 py-2'>Builds polling</th>
                <th className='px-4 py-2'>Deployment version</th>
              </tr>
            </thead>
            <tbody className='divide-y divide-edge-subtle'>
              {versions.rows.map((r) => (
                <tr key={r.namespace} data-env={r.env}>
                  <td className='px-4 py-2 font-medium text-content'>
                    {r.env}
                    {r.namespace === worker.namespace && versions.rows.length > 1 ? <span className='ml-2 text-[11px] font-normal text-content-subtle'>shown</span> : null}
                  </td>
                  <td className='px-4 py-2 font-mono'>
                    {r.image ?? '—'}
                    {r.vsPrevious === 'differs'
                      ? <span className='ml-2 text-[11px] text-amber-700 dark:text-amber-300' title='Differs from the environment before it'>≠ previous</span>
                      : null}
                    {r.vsPrevious === 'same' ? <span className='ml-2 text-[11px] text-content-subtle'>= previous</span> : null}
                  </td>
                  <td className='px-4 py-2'>{r.replicas === undefined ? '—' : `${r.ready}/${r.replicas}`}</td>
                  <td className='px-4 py-2'>{r.pollers}</td>
                  <td className='px-4 py-2 font-mono'>{r.buildIds.join(', ') || <span className='font-sans text-content-subtle'>unversioned</span>}</td>
                  <td className='px-4 py-2 font-mono'>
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

      <Section title='Workflow types'>
        {worker.types.length
          ? (
            <ul className={ROWS}>
              {worker.types.map((t) => (
                <li key={t.name} className='flex flex-wrap items-start gap-x-3 gap-y-1.5 px-4 py-3 text-[12px]' data-type={t.name}>
                  <div className='min-w-0 flex-1 space-y-1'>
                    <div className='font-mono text-[13px] text-content'>{t.name}</div>
                    {t.description ? <div className='text-content-muted'>{t.description}</div> : null}
                    <div className='flex flex-wrap items-center gap-1.5 text-[11px] text-content-subtle'>
                      {(t.signals ?? []).map((x) => <HandlerChip key={`s:${x.name}`} kind='signal' name={x.name} />)}
                      {(t.updates ?? []).map((x) => <HandlerChip key={`u:${x.name}`} kind='update' name={x.name} />)}
                      {!t.signals?.length && !t.updates?.length ? 'no signals or updates declared' : null}
                      {t.input ? <span>· input schema declared</span> : null}
                    </div>
                  </div>
                  {onStart ? <Button size='xs' onClick={() => onStart(t.name)} aria-label={`Start a run of ${t.name}`}>Start run</Button> : null}
                </li>
              ))}
            </ul>
          )
          : (
            <EmptyState
              compact
              title='No workflow types declared'
              description='The platform starts only the types a DurableWorker declares in spec.parameters.workflowTypes; add them to the application’s overlay.'
            />
          )}
      </Section>

      <Section title='Identity on Temporal'>
        <Facts
          rows={[
            ['Temporal namespace', <span key='tns' className='font-mono'>{worker.temporalNamespace}</span>],
            ['Task queue', <span key='tq' className='font-mono'>{worker.taskQueue}</span>],
            ['Mode', worker.mode],
            ['Versioning', worker.versioning],
            [
              'Credential',
              <span key='cred'>
                <span className='font-mono'>{worker.credential.secret}</span>
                <span className='ml-2 text-[11px] text-content-subtle'>
                  {worker.credential.derived ? 'the Secret the composition will mint (not published yet)' : 'Keycloak client secret'}
                </span>
              </span>,
            ],
            ['Declared', worker.created ? formatRelative(worker.created) : undefined],
          ]}
        />
      </Section>
    </div>
  )
}

function HandlerChip({ kind, name }: { kind: 'signal' | 'update'; name: string }) {
  return (
    <span className='inline-flex items-center gap-1 rounded bg-surface-sunken px-1.5 py-0.5 text-content-muted'>
      <span className='text-content-subtle'>{kind}</span>
      <span className='font-mono'>{name}</span>
    </span>
  )
}

function QueueCard({ kind, q, loading, now }: { kind: 'workflow' | 'activity'; q?: QueueView; loading: boolean; now: number }) {
  const live = (q?.pollers ?? []).filter((x) => isLivePoller(x, now))
  return (
    <div className={cn(CARD, 'space-y-3 p-4')} data-queue={kind}>
      <div className='text-[12px] font-semibold capitalize text-content'>{kind} tasks</div>
      <div className='grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4'>
        <MiniStat
          label='Pollers'
          value={loading ? '…' : live.length}
          {...(q && q.pollers.length > live.length ? { hint: `${q.pollers.length - live.length} silent` } : {})}
          {...(q && !live.length ? { tone: 'warn' as const } : {})}
        />
        <MiniStat label='Backlog' value={q?.stats?.backlog ?? '—'} hint='tasks waiting' />
        <MiniStat
          label='Oldest waiting'
          value={q?.stats?.backlogAgeSec !== undefined ? formatSeconds(q.stats.backlogAgeSec) : '—'}
          hint='schedule-to-start now'
        />
        <MiniStat
          label='Add / dispatch'
          value={q?.stats?.addRate !== undefined ? `${q.stats.addRate.toFixed(1)} / ${(q.stats.dispatchRate ?? 0).toFixed(1)}` : '—'}
          hint='tasks per second'
        />
      </div>
      {q?.pollers.length
        ? (
          <div className='overflow-x-auto'>
            <table className='w-full text-[12px]'>
              <thead className={TABLE_HEAD}>
                <tr>
                  <th className='py-1 pr-3'>Poller</th>
                  <th className='py-1 pr-3'>Last poll</th>
                  <th className='py-1 pr-3'>Rate</th>
                  <th className='py-1'>Build</th>
                </tr>
              </thead>
              <tbody>
                {q.pollers.map((x) => (
                  <tr key={x.identity} className={isLivePoller(x, now) ? '' : 'text-content-subtle'}>
                    <td className='max-w-[16rem] truncate py-1 pr-3 font-mono' title={x.identity}>{x.identity}</td>
                    <td className='whitespace-nowrap py-1 pr-3' title={x.lastAccess}>{x.lastAccess ? formatRelative(x.lastAccess) : '—'}</td>
                    <td className='py-1 pr-3'>{x.ratePerSecond !== undefined ? `${x.ratePerSecond}/s` : '—'}</td>
                    <td className='py-1 font-mono'>{x.buildId ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
        : !loading
        ? <p className='text-[12px] text-content-subtle'>No poller has polled this queue recently.</p>
        : null}
    </div>
  )
}

/* ─────────────────────────── Runs ─────────────────────────── */

const STATUS_FILTERS = ['', 'Running', 'Completed', 'Failed', 'TimedOut', 'Terminated', 'Canceled'] as const
const STATUS_LABEL: Record<string, string> = { '': 'All', TimedOut: 'Timed out' }

function RunsTab({ worker, now, onOpen, onStart, status: statusProp, range: rangeProp, onFilter }: {
  worker: WorkerView
  now: number
  onOpen(r: { workflowId: string; runId?: string }): void
  onStart?(): void
  status?: string
  range?: string
  onFilter?(patch: { status?: string; range?: string }): void
}) {
  // In the URL when the host keeps them there, else here.
  const [local, setLocal] = useState<{ status: string; range: string }>({ status: '', range: '' })
  const status = (STATUS_FILTERS as readonly string[]).includes(statusProp ?? local.status) ? (statusProp ?? local.status) : ''
  const range = RANGES.some(([v]) => v === (rangeProp ?? local.range)) ? (rangeProp ?? local.range) : ''
  const setFilter = (patch: { status?: string; range?: string }) => (onFilter ? onFilter(patch) : setLocal((l) => ({ ...l, ...patch })))
  const [type, setType] = useState<string>('')
  const [search, setSearch] = useState('')
  const since = sinceOf(range, now)
  const q = useWorkerRuns(worker, { ...(status ? { status } : {}), ...(type ? { type } : {}), ...(since ? { since } : {}) })
  const req = useWorkerRequests(worker.namespace)
  const actions = useRunActions(worker.namespace)
  const temporal = useMemo(() => (q.data?.pages ?? []).flatMap((pg) => pg.runs), [q.data])
  const requests = useMemo(
    () => runsOfWorker(worker, req.data?.runs.items ?? []).filter((r) => (!type || r.type === type) && (!since || (r.created ?? '') >= since)),
    [worker, req.data, type, since],
  )
  // A request the interpreter refused or has not picked up is shown only when no status filter hides it.
  const merged = useMemo(
    () => mergeRuns(temporal, status ? requests.filter((r) => r.workflowId && temporal.some((t) => t.workflowId === r.workflowId)) : requests),
    [temporal, requests, status],
  )
  const rows = useMemo(() => {
    const s = search.trim().toLowerCase()
    if (!s) return merged
    return merged.filter((r) => r.workflowId.toLowerCase().includes(s) || (r.runId ?? '').toLowerCase().includes(s) || (r.request?.actor ?? '').toLowerCase().includes(s))
  }, [merged, search])
  const taken = useMemo(() => actionsOn(actions.data?.items ?? [], new Set(merged.map((r) => r.workflowId))), [actions.data, merged])
  const err = q.error as { status?: number; message?: string } | null
  const filtered = Boolean(status || type || range || search)
  const clear = () => (setFilter({ status: '', range: '' }), setType(''), setSearch(''))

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
        : (
          <span title={r.request?.message}>
            <StatusBadge kind={r.status === 'Refused' ? 'failed' : 'progressing'}>{r.status === 'Refused' ? 'Refused' : 'Requested'}</StatusBadge>
          </span>
        )),
    },
    { key: 'start', header: 'Started', value: (r) => r.start ?? '', cell: (r) => <span title={r.start}>{r.start ? formatRelative(r.start) : '—'}</span> },
    {
      key: 'duration',
      header: 'Duration',
      value: (r) => runDuration(r, now) ?? -1,
      cell: (r) => {
        const d = reachedTemporal(r) ? runDuration(r, now) : undefined
        return <span className='tabular-nums text-content-muted' title={r.close ? `closed ${r.close}` : r.start ? 'still running' : undefined}>{d === undefined ? '—' : formatDuration(d)}</span>
      },
    },
    { key: 'close', header: 'Closed', defaultHidden: true, value: (r) => r.close ?? '', cell: (r) => <span title={r.close}>{r.close ? formatRelative(r.close) : '—'}</span> },
    { key: 'runId', header: 'Run id', defaultHidden: true, value: (r) => r.runId ?? '', cell: (r) => <span className='font-mono text-[11px] text-content-muted'>{r.runId ?? '—'}</span> },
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [Math.floor(now / 60_000)])

  return (
    <div className='space-y-4'>
      <div className={cn(segmentedTrackClass, 'max-w-full overflow-x-auto')} role='tablist' aria-label='Status'>
        {STATUS_FILTERS.map((s) => (
          <button
            key={s || 'all'}
            type='button'
            role='tab'
            aria-selected={status === s}
            className={segmentClass(status === s, { size: 'sm', className: 'whitespace-nowrap' })}
            onClick={() => setFilter({ status: s })}
          >
            {STATUS_LABEL[s] ?? s}
          </button>
        ))}
      </div>
      {err?.status === 403
        ? <Note tone='warn'>You may not list runs in {worker.namespace}: listing needs list durableruns there.</Note>
        : err
        ? <Note tone='warn'>{err.message ?? String(err)}</Note>
        : null}
      <DataTable
        tableId='develop.worker.runs'
        columns={columns}
        rows={rows}
        rowKey={(r) => `${r.workflowId}/${r.runId ?? r.request?.name ?? ''}`}
        onRowClick={(r) => (reachedTemporal(r) ? onOpen({ workflowId: r.workflowId, ...(r.runId ? { runId: r.runId } : {}) }) : undefined)}
        loading={q.isLoading}
        features={{ columns: true, export: true }}
        emptyInline
        toolbar={
          <div className='flex min-w-0 flex-1 flex-wrap items-center gap-2'>
            <SearchInput value={search} onChange={setSearch} placeholder='Search workflow id, run id, requester…' label='Search runs' block={false} shortcut='' className='w-full sm:w-72' />
            {worker.types.length > 1
              ? (
                <Select controlSize='sm' wrapperClassName='w-44' value={type} onChange={(e) => setType(e.currentTarget.value)} aria-label='Workflow type'>
                  <option value=''>Every type</option>
                  {worker.types.map((t) => <option key={t.name} value={t.name}>{t.name}</option>)}
                </Select>
              )
              : null}
            <Select controlSize='sm' wrapperClassName='w-40' value={range} onChange={(e) => setFilter({ range: e.currentTarget.value })} aria-label='Started within'>
              {RANGES.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
            </Select>
            {filtered ? <Button size='sm' variant='ghost' onClick={clear}>Clear</Button> : null}
          </div>
        }
        empty={
          <EmptyState
            bare
            compact
            title={filtered ? 'No run matches' : `No runs on ${worker.taskQueue} yet`}
            description={filtered
              ? `No run on ${worker.taskQueue}${status ? ` that is ${STATUS_LABEL[status] ?? status}` : ''} matches the search and filters.`
              : 'A run appears here when the worker’s code, a schedule or a person starts one of its workflow types.'}
            action={filtered ? <Button size='sm' onClick={clear}>Clear filters</Button> : onStart ? <Button size='sm' variant='primary' onClick={onStart}>Start run</Button> : undefined}
          />
        }
        dense
      />
      {q.hasNextPage ? <Button size='sm' variant='secondary' loading={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>Load more</Button> : null}

      <Section title='Actions taken'>
        {actions.data?.denied
          ? <Note tone='warn'>You may not list DurableRunActions in {worker.namespace}.</Note>
          : !taken.length
          ? <Note>No signal, cancel, terminate or reset on these runs.</Note>
          : (
            <ul className={cn(ROWS, 'text-[12px]')}>
              {taken.map((a) => (
                <li key={a.name} className='px-4 py-2'>
                  <div className='flex flex-wrap items-center gap-2'>
                    <span className='font-medium capitalize text-content'>{a.action}{a.signal ? ` ${a.signal}` : ''}</span>
                    <StatusBadge kind={a.phase === 'Refused' ? 'failed' : a.phase === 'Pending' ? 'progressing' : 'healthy'}>{a.phase}</StatusBadge>
                    {a.workflowId
                      ? <button type='button' className='font-mono text-content-muted underline-offset-2 hover:text-content hover:underline' onClick={() => onOpen({ workflowId: a.workflowId! })}>{a.workflowId}</button>
                      : null}
                    <span className='ml-auto text-content-subtle'>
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
  if (defs.isLoading) return <RowsSkeleton rows={3} />
  if (defs.data && !defs.data.installed) {
    return <EmptyState compact title='Schedules are not available on this cluster' description='The control plane does not serve DurableWorkflows here, so nothing can declare a schedule.' />
  }
  if (defs.data?.denied) return <Note tone='warn'>You may not list DurableWorkflows in {worker.namespace}.</Note>
  if (!rows.length) {
    return (
      <EmptyState
        compact
        title='No schedule starts this worker’s workflows'
        description={
          <>
            A schedule is declared in a DurableWorkflow’s <span className='font-mono'>spec.schedules</span> whose tasks start{' '}
            {worker.types.map((t) => t.name).join(', ') || 'one of these types'} on <span className='font-mono'>{worker.taskQueue}</span>.
          </>
        }
        action={<AppLink className={LINK_BUTTON} href='/platform?section=workflows'>Open Workflows</AppLink>}
      />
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
      <ul className={ROWS}>
        {rows.map((r) => {
          const t = triggerNow(r)
          const paused = r.server ? r.server.paused : r.declaredPaused
          const why = !t.ok ? t.reason : !canRun.allowed ? `Starting a run needs create durableruns in ${worker.namespace}.` : undefined
          return (
            <li key={r.id} className='space-y-1.5 px-4 py-3 text-[12px]' data-schedule={r.id}>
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

/** The failures window: the BFF's default is 7 days, which sends no `since` (and keeps the cache key it always had). */
const FAILURE_RANGES = [['24h', 'Last 24 hours'], ['', 'Last 7 days'], ['30d', 'Last 30 days']] as const

function FailuresTab({ worker, now, onOpen, range: rangeProp, onFilter }: {
  worker: WorkerView
  now: number
  onOpen(r: { workflowId: string; runId?: string }): void
  range?: string
  onFilter?(patch: { range?: string }): void
}) {
  const [local, setLocal] = useState('')
  const range = FAILURE_RANGES.some(([v]) => v === (rangeProp ?? local)) ? (rangeProp ?? local) : ''
  const q = useFailedRuns(worker, true, sinceOf(range, now))
  const sc = useScorecards(true)
  const groups = useMemo(() => groupFailures(failuresOfWorker(q.data?.runs ?? [], worker)), [q.data, worker])
  const score = useMemo(() => durableScore(sc.data, worker.application), [sc.data, worker.application])
  const total = groups.reduce((a, g) => a + g.count, 0)
  return (
    <div className='space-y-6'>
      <Section
        title={`Failures since ${q.data?.since ? new Date(q.data.since).toLocaleDateString() : '7 days ago'}`}
        actions={
          <Select controlSize='sm' wrapperClassName='w-40' value={range} onChange={(e) => (onFilter ? onFilter({ range: e.currentTarget.value }) : setLocal(e.currentTarget.value))} aria-label='Window'>
            {FAILURE_RANGES.map(([v, label]) => <option key={v || '7d'} value={v}>{label}</option>)}
          </Select>
        }
      >
        {q.isLoading
          ? <RowsSkeleton />
          : q.error
          ? <Note tone='warn'>{q.error instanceof Error ? q.error.message : String(q.error)}</Note>
          : !groups.length
          ? <EmptyState compact title='No failures in this window' description={`No run on ${worker.taskQueue} failed, timed out or was terminated.`} />
          : (
            <>
              <p className='text-[12px] text-content-muted'>
                {total} run{total === 1 ? '' : 's'} in {groups.length} cause{groups.length === 1 ? '' : 's'}.
                {q.data?.truncated ? ' Only the most recent are read; the CLI lists them all.' : ''}
              </p>
              <ul className={ROWS}>{groups.map((g) => <FailureCard key={g.cause.key} g={g} onOpen={onOpen} />)}</ul>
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
    <li className='px-4 py-3 text-[12px]' data-cause={g.cause.kind}>
      <button type='button' className='flex w-full flex-wrap items-center gap-2 text-left' onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className='rounded bg-rose-500/10 px-1.5 font-semibold tabular-nums text-rose-700 dark:text-rose-300'>{g.count}</span>
        <span className='font-medium text-content'>{g.cause.title}</span>
        {g.cause.nonRetryable ? <StatusBadge kind='info'>non-retryable</StatusBadge> : null}
        <span className='ml-auto flex items-center gap-2 text-content-subtle'>
          {g.last ? `last ${formatRelative(g.last)}` : ''}
          <svg width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='currentColor' strokeWidth='2' strokeLinecap='round' strokeLinejoin='round' aria-hidden className={cn('transition-transform', open && 'rotate-180')}><path d='m6 9 6 6 6-6' /></svg>
        </span>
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
          <ul className='mt-2 divide-y divide-edge-subtle border-t border-edge-subtle'>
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
  if (loading) return <RowsSkeleton rows={3} />
  if (error) return <Note tone='warn'>The scorecard could not be read: {error instanceof Error ? error.message : String(error)}</Note>
  if (score.state === 'no-scorer') return <Note>The platform scorer is not configured on this cluster. {link}</Note>
  if (score.state === 'not-scored') return <Note>The scorer has not graded {application} yet. {link}</Note>
  return (
    <div className='space-y-2'>
      <div className={cn(CARD, 'flex flex-wrap items-center gap-3 px-4 py-3 text-[12px]')}>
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
          <ul className={cn(ROWS, 'text-[12px]')}>
            {score.signals.map((s) => (
              <li key={s.name} className='flex items-start gap-3 px-4 py-2' data-signal={s.name}>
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
          ? <Note>The Temporal package is not installed on this cluster: there are no DurableRun objects to read.</Note>
          : req.data?.runs.denied
          ? <Note tone='warn'>You may not list DurableRuns in {worker.namespace}.</Note>
          : req.isLoading
          ? <RowsSkeleton rows={3} />
          : runs.length === 0
          ? <EmptyState compact title='No runs started through the platform yet' description='A run a person starts here, or from a schedule, is a DurableRun; the ones waiting on a decision step can be approved or rejected here.' />
          : (
            <ul className={ROWS}>
              {runs.map((r) => <RunRow key={r.name} run={r} worker={worker} canDecide={canDecide.allowed} />)}
            </ul>
          )}
      </Section>
      <Section title='Decisions'>
        {req.data?.approvals.denied
          ? <Note tone='warn'>You may not list DurableApprovals in {worker.namespace}.</Note>
          : approvals.length === 0
          ? <Note>No decisions taken on this worker’s runs.</Note>
          : <ul className={ROWS}>{approvals.map((a) => <ApprovalRow key={a.name} a={a} />)}</ul>}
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
    <li className='px-4 py-2.5 text-[12px]'>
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
  const submit = (step: string, comment: string) => {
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
  return <DecisionDialog workflowId={run.workflowId ?? run.name} type={run.type} steps={steps} decision={decision} busy={mutate.isPending} onClose={onDone} onDecide={submit} />
}

function ApprovalRow({ a }: { a: ApprovalView }) {
  const badge = approvalBadge(a)
  return (
    <li className='px-4 py-2.5 text-[12px]'>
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
