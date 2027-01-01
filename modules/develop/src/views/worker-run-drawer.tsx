import { type ComponentProps, type ComponentType, useMemo, useState } from 'react'
import {
  Button,
  canResource,
  Checkbox,
  CONSOLE_PERMISSIONS,
  consoleCheck,
  EmptyState,
  SearchInput,
  StatusBadge,
  type TabDef,
  Tabs,
  useAccessReview,
  useToast,
  useToolPublicUrl,
} from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import { CloseButton, Drawer } from '../components/list-kit.tsx'
import { Facts, Note, Section } from './function-bits.tsx'
import { DURABLE_RUNS_GVR, workerDashboardUrl, type WorkerView } from '../data/workers-model.ts'
import { type HistoryState, useCaller, useNamespaceScope, useRunDescribe, useRunHistory, useSubmitRequest } from '../data/worker-detail.ts'
import {
  barSpan,
  eventSummary,
  replayAt,
  resetPointAtOrBefore,
  type RunStart,
  runStart,
  type TimelineRow,
  timelineRows,
} from '../data/durable-history-model.ts'
import {
  actionGate,
  type ActionKind,
  buildCodeRun,
  buildRunAction,
  DURABLE_RUN_ACTIONS_GVR,
  fullRunHref,
  type Gate,
  type RequestObj,
  type RunAction,
  type RunStatus,
  typeOfRun,
} from '../data/worker-detail-model.ts'
import { ConfirmDialog, ResetDialog, SignalDialog } from './worker-run-dialogs.tsx'
import { filterHistory, formatDuration, isFailureEvent, pendingActivities, runDuration, runFacts, runOutcome } from '../data/worker-insight-model.ts'
import { CARD, Icon, ROWS, RowsSkeleton } from './worker-detail-extra.tsx'

/**
 * Develop → Durable workers → one run (design 0029 §8.7): its history (one read
 * when closed, the BFF's shared stream while it runs), a timeline of what ran,
 * a REPLAY that steps through the history event by event, and its input.
 *
 * Every action is a request object created AS THE USER — signal, cancel,
 * terminate and reset a `DurableRunAction`, "start again" a `DurableRun` —
 * offered only where `actionGate` says admission and the design would let it
 * through, and settled by the namespace's interpreter, never by this page.
 */

export type RunTab = 'history' | 'timeline' | 'pending' | 'replay' | 'input'

const TABS: TabDef<RunTab>[] = [
  { id: 'history', label: 'History' },
  { id: 'timeline', label: 'Timeline' },
  { id: 'pending', label: 'Pending' },
  { id: 'replay', label: 'Replay' },
  { id: 'input', label: 'Input and result' },
]

export type DrawerFrame = ComponentType<ComponentProps<typeof Drawer>>

const STATUS_BADGE: Record<string, 'healthy' | 'progressing' | 'failed' | 'paused' | 'unknown' | 'info'> = {
  Running: 'progressing',
  Completed: 'healthy',
  Failed: 'failed',
  TimedOut: 'failed',
  Terminated: 'failed',
  Canceled: 'paused',
  ContinuedAsNew: 'info',
}

export function runStatusBadge(status: string | undefined) {
  return <StatusBadge kind={STATUS_BADGE[status ?? ''] ?? 'unknown'}>{status ?? 'Unknown'}</StatusBadge>
}

export function WorkerRunDrawer({ worker, env, workflowId, runId, tab, onTab, onClose, Frame = Drawer }: {
  worker: WorkerView
  env: string
  workflowId: string
  runId?: string
  tab?: string
  onTab(t: RunTab): void
  onClose(): void
  Frame?: DrawerFrame
}) {
  const ns = worker.namespace
  const desc = useRunDescribe(ns, workflowId, runId)
  const rid = runId ?? desc.data?.runId
  const status = (desc.data?.status ?? (desc.isLoading ? undefined : 'Unknown')) as RunStatus | undefined
  const history = useRunHistory(ns, workflowId, rid, status === 'Running')
  const current: RunTab = TABS.some((t) => t.id === tab) ? (tab as RunTab) : 'history'
  const [cursor, setCursor] = useState<number | null>(null)
  const start = useMemo(() => runStart(history.events), [history.events])
  const grafana = useToolPublicUrl('grafana')
  const dashboard = workerDashboardUrl(grafana, { application: worker.application, namespace: ns })
  const toast = useToast()
  const facts = useMemo(() => runFacts(desc.data?.raw), [desc.data?.raw])
  const pending = useMemo(() => pendingActivities(desc.data?.raw), [desc.data?.raw])
  const outcome = useMemo(() => runOutcome(history.events), [history.events])
  const startedAt = facts.start ?? history.events[0]?.time
  const closedAt = facts.close ?? outcome?.at
  const took = runDuration({ ...(startedAt ? { start: startedAt } : {}), ...(closedAt ? { close: closedAt } : {}) }, Date.now())
  const tabs = useMemo(
    () => TABS.map((t) => (t.id === 'pending' && pending.length ? { ...t, badge: { kind: 'progressing' as const, value: pending.length } } : t)),
    [pending.length],
  )
  const copyId = () => {
    const c = globalThis.navigator?.clipboard
    const failed = () => toast.error('Could not copy the workflow id', { description: 'The browser refused access to the clipboard.' })
    if (!c) return failed()
    c.writeText(workflowId).then(() => toast.success('Workflow id copied'), failed)
  }

  return (
    <Frame
      onClose={onClose}
      width='max-w-5xl'
      widthId='develop.worker.run'
      header={
        <div className='space-y-2'>
          <div className='flex items-start justify-between gap-3'>
            <div className='min-w-0'>
              <div className='flex flex-wrap items-center gap-2'>
                <h2 className='truncate font-mono text-lg font-semibold tracking-tight text-content'>{workflowId}</h2>
                <button type='button' onClick={copyId} aria-label='Copy the workflow id' title='Copy the workflow id' className='flex h-6 w-6 shrink-0 items-center justify-center rounded text-content-subtle hover:bg-surface-sunken hover:text-content'>
                  <Icon size={13}><rect x='9' y='9' width='11' height='11' rx='2' /><path d='M5 15V6a2 2 0 0 1 2-2h9' /></Icon>
                </button>
                {status ? runStatusBadge(status) : null}
                {history.live ? <StatusBadge kind='info'>live</StatusBadge> : null}
              </div>
              <div className='mt-0.5 truncate text-[12px] text-content-subtle'>
                {[desc.data?.type ?? start?.type ?? null, rid ? `run ${rid}` : null, `${env} · ${ns}`].filter(Boolean).join(' · ')}
              </div>
              <div className='mt-0.5 flex flex-wrap gap-x-3 text-[12px] text-content-muted' data-run-facts=''>
                {startedAt ? <span title={startedAt}>started {formatRelative(startedAt)}</span> : null}
                {took !== undefined ? <span>{status === 'Running' ? 'running for' : 'took'} {formatDuration(took)}</span> : null}
                {facts.historyLength ?? history.events.length ? <span>{facts.historyLength ?? history.events.length} events</span> : null}
                {facts.parent ? <span>child of <span className='font-mono'>{facts.parent}</span></span> : null}
              </div>
            </div>
            <CloseButton onClick={onClose} />
          </div>
          <div className='flex flex-wrap items-center gap-2'>
            {status
              ? (
                <RunActions
                  worker={worker}
                  env={env}
                  run={{ workflowId, ...(rid ? { runId: rid } : {}), status, type: desc.data?.type ?? start?.type ?? '' }}
                  start={start}
                  historyLoading={history.loading}
                  resetEventId={cursor !== null ? resetPointAtOrBefore(history.events, cursor) : undefined}
                />
              )
              : null}
            <span className='ml-auto flex gap-2 text-[12px]'>
              <a className='underline' href={fullRunHref(ns, { workflowId, ...(rid ? { runId: rid } : {}) })}>Full run view</a>
              {dashboard ? <a className='underline' href={dashboard} target='_blank' rel='noreferrer'>Worker dashboard</a> : null}
            </span>
          </div>
        </div>
      }
    >
      {desc.isError && !desc.data
        ? <Note tone='warn'>{desc.error instanceof Error ? desc.error.message : String(desc.error)}</Note>
        : (
          <Tabs<RunTab> ariaLabel='Run' value={current} onChange={onTab} tabs={tabs}>
            {(t) => (
              <div className='pt-4'>
                {t === 'history'
                  ? (
                    <HistoryTab
                      h={history}
                      onReplay={(id) => {
                        setCursor(id)
                        onTab('replay')
                      }}
                    />
                  )
                  : t === 'timeline'
                  ? <TimelineTab h={history} />
                  : t === 'pending'
                  ? <PendingTab items={pending} running={status === 'Running'} loading={desc.isLoading} />
                  : t === 'replay'
                  ? <ReplayTab h={history} cursor={cursor} onCursor={setCursor} />
                  : <InputTab start={start} loading={history.loading} outcome={outcome} running={status === 'Running'} />}
              </div>
            )}
          </Tabs>
        )}
    </Frame>
  )
}

/* ─────────────────────────── actions ─────────────────────────── */

type Dialog = null | 'signal' | 'cancel' | 'terminate' | 'reset' | 'retry'

function RunActions({ worker, env, run, start, historyLoading, resetEventId }: {
  worker: WorkerView
  env: string
  run: { workflowId: string; runId?: string; status: RunStatus; type: string }
  start: RunStart | null
  historyLoading: boolean
  resetEventId?: number
}) {
  const ns = worker.namespace
  const toast = useToast()
  const caller = useCaller()
  const scope = useNamespaceScope(ns, env)
  const access = useAccessReview([
    canResource(DURABLE_RUN_ACTIONS_GVR, 'create', { namespace: ns }),
    canResource(DURABLE_RUNS_GVR, 'create', { namespace: ns }),
    consoleCheck(CONSOLE_PERMISSIONS.workflowsAdmin),
  ])
  const [createAction, createRun, workflowsAdmin] = access.results
  const submit = useSubmitRequest(ns)
  const [dialog, setDialog] = useState<Dialog>(null)
  const decl = typeOfRun(worker, run)
  const signals = decl?.signals ?? []
  const gate = (action: ActionKind): Gate =>
    actionGate({
      action,
      run,
      tier: scope.loading ? undefined : scope.tier,
      ...(scope.org ? { org: scope.org } : {}),
      caller: caller.isLoading ? undefined : caller.data ?? null,
      can: { createAction, createRun, workflowsAdmin },
      signals: signals.length,
      retryable: start ? !start.opaqueInput : historyLoading ? undefined : false,
    })

  const send = (label: string, build: Parameters<typeof submit.mutate>[0]) => {
    setDialog(null)
    submit.mutate(build, {
      onSuccess: (req: RequestObj) => {
        const ph = req.status?.phase
        if (ph === 'Refused') toast.error(`${label} refused`, { description: req.status?.message ?? req.status?.reason ?? 'The interpreter refused it.' })
        else if (ph === 'Accepted' || ph === 'Done') {
          toast.success(`${label} carried out`, { description: req.status?.workflowId ?? `${run.workflowId} · recorded as you` })
        } else toast.info(`${label} requested`, { description: 'The interpreter has not picked it up yet; it shows under Actions taken when it does.' })
      },
      onError: (e) => toast.error(`${label} was not accepted`, { description: e instanceof Error ? e.message : String(e) }),
    })
  }
  const act = (label: string, a: RunAction, reason?: string) =>
    send(
      label,
      (actor) =>
        buildRunAction({
          namespace: ns,
          actor,
          run: { workflowId: run.workflowId, ...(run.runId ? { runId: run.runId } : {}) },
          act: a,
          ...(reason ? { reason } : {}),
        }),
    )

  const buttons: Array<{ action: ActionKind; label: string; variant: 'secondary' | 'ghost' | 'danger'; show: boolean }> = [
    { action: 'signal', label: 'Signal…', variant: 'secondary', show: run.status === 'Running' },
    { action: 'cancel', label: 'Cancel…', variant: 'secondary', show: run.status === 'Running' },
    { action: 'retry', label: run.status === 'Completed' ? 'Run again…' : 'Start again…', variant: 'secondary', show: run.status !== 'Running' },
    { action: 'terminate', label: 'Terminate…', variant: 'danger', show: run.status === 'Running' },
    { action: 'reset', label: 'Reset…', variant: 'danger', show: true },
  ]
  return (
    <div className='flex flex-wrap items-center gap-1.5'>
      {buttons.filter((b) => b.show).map((b) => {
        const g = gate(b.action)
        return (
          <Button
            key={b.action}
            size='sm'
            variant={g.allowed ? b.variant : 'ghost'}
            disabled={!g.allowed || submit.isPending}
            title={g.allowed ? undefined : g.reason}
            data-action={b.action}
            data-allowed={g.allowed ? 'true' : 'false'}
            onClick={() => setDialog(b.action)}
          >
            {b.label}
          </Button>
        )
      })}
      {submit.isPending ? <span className='text-[11px] text-content-subtle'>Waiting for the interpreter…</span> : null}

      {dialog === 'signal'
        ? (
          <SignalDialog
            signals={signals}
            schemas={worker.schemas}
            onClose={() => setDialog(null)}
            onSend={(name, payload) => act(`Signal ${name}`, { action: 'signal', name, ...(payload ? { payload } : {}) })}
          />
        )
        : null}
      {dialog === 'cancel'
        ? (
          <ConfirmDialog
            title={`Cancel ${run.workflowId}?`}
            body='Cancel is graceful: the workflow sees the cancellation, and its compensation and cleanup still run.'
            action='Cancel run'
            reasonOptional
            onClose={() => setDialog(null)}
            onConfirm={(reason) => act('Cancel', { action: 'cancel' }, reason)}
          />
        )
        : null}
      {dialog === 'terminate'
        ? (
          <ConfirmDialog
            title={`Terminate ${run.workflowId}?`}
            body='Terminate stops the run at once: no cleanup, no compensation. Cancel is the safe way to end a run.'
            action='Terminate'
            danger
            typedName={run.workflowId}
            needsReason
            onClose={() => setDialog(null)}
            onConfirm={(reason) => act('Terminate', { action: 'terminate' }, reason)}
          />
        )
        : null}
      {dialog === 'reset'
        ? (
          <ResetDialog
            workflowId={run.workflowId}
            initialEventId={resetEventId}
            onClose={() => setDialog(null)}
            onConfirm={(choice, reason) => act('Reset', choice, reason)}
          />
        )
        : null}
      {dialog === 'retry'
        ? (
          <ConfirmDialog
            title={`Start ${run.type || 'the workflow'} again?`}
            body={`A new run of ${run.type} on ${worker.taskQueue}, with the input this run started with${
              start?.input ? '' : ' (none)'
            }. The run is a new DurableRun in your name; this one is left as it is.`}
            action='Start again'
            onClose={() => setDialog(null)}
            onConfirm={() =>
              send('Start again', (actor) =>
                buildCodeRun({
                  namespace: ns,
                  actor,
                  type: run.type || start?.type || '',
                  taskQueue: start?.taskQueue ?? worker.taskQueue,
                  ...(start?.input ? { input: start.input } : {}),
                }))}
          />
        )
        : null}
    </div>
  )
}

/* ─────────────────────────── History ─────────────────────────── */

/** What to show instead of the history while it is read, or when there is none. */
function historyGate(h: HistoryState) {
  if (h.error) return <Note tone='warn'>{h.error}</Note>
  if (h.loading && !h.events.length) return <RowsSkeleton rows={6} />
  if (!h.events.length) return <EmptyState compact title='No history to show' description='Temporal returned no events for this run.' />
  return null
}

function HistoryTab({ h, onReplay }: { h: HistoryState; onReplay(id: number): void }) {
  const [q, setQ] = useState('')
  const [failures, setFailures] = useState(false)
  const [open, setOpen] = useState<number | null>(null)
  const shown = useMemo(() => filterHistory(h.events, { q, failures, summary: eventSummary }), [h.events, q, failures])
  const waiting = historyGate(h)
  if (waiting) return waiting
  const failing = h.events.filter(isFailureEvent).length
  return (
    <div className='space-y-3'>
      {h.truncated
        ? (
          <Note tone='warn'>
            The history is longer than the console reads; the newest events are not shown. The CLI reads it whole: adhar workflow history.
          </Note>
        )
        : null}
      {h.ended && h.ended !== 'closed' ? <Note tone='warn'>The live stream ended: {h.ended}.</Note> : null}
      <div className='flex flex-wrap items-center gap-3'>
        <SearchInput value={q} onChange={setQ} placeholder='Search events…' label='Search the history' block={false} shortcut='' className='w-full sm:w-72' />
        <Checkbox checked={failures} onChange={(e) => setFailures(e.currentTarget.checked)} label={`Failures only${failing ? ` (${failing})` : ''}`} />
      </div>
      {shown.length
        ? (
          <ol className={cn(ROWS, 'text-[12px]')}>
            {shown.map((e) => (
              <li key={e.id} data-event={e.type}>
                <div className='flex items-baseline gap-3 px-3 py-1.5'>
                  <span className='w-10 shrink-0 text-right font-mono tabular-nums text-content-subtle'>{e.id}</span>
                  <button
                    type='button'
                    aria-expanded={open === e.id}
                    onClick={() => setOpen(open === e.id ? null : e.id)}
                    title='Show the event’s attributes'
                    className={cn(
                      'w-40 shrink-0 truncate text-left font-mono underline-offset-2 hover:underline sm:w-64',
                      /Failed|TimedOut|Terminated/.test(e.type) ? 'text-rose-700 dark:text-rose-300' : 'text-content',
                    )}
                  >
                    {e.type}
                  </button>
                  <span className='min-w-0 flex-1 truncate text-content-muted' title={eventSummary(e)}>{eventSummary(e)}</span>
                  <span className='hidden shrink-0 text-content-subtle sm:inline' title={e.time}>{e.time ? formatRelative(e.time) : ''}</span>
                  <button type='button' className='shrink-0 text-[11px] underline' onClick={() => onReplay(e.id)}>Replay to here</button>
                </div>
                {open === e.id
                  ? (
                    <div className='space-y-1 px-3 pb-2 pl-16'>
                      {e.principal ? <div className='text-[11px] text-content-subtle'>Requested by {e.principal}</div> : null}
                      <pre className='max-h-72 overflow-auto rounded-md bg-surface-sunken p-3 text-[11px]'>{JSON.stringify(e.attrs, null, 2)}</pre>
                    </div>
                  )
                  : null}
              </li>
            ))}
          </ol>
        )
        : (
          <EmptyState
            compact
            title='No event matches'
            description='Nothing in this history matches the search.'
            action={<Button size='sm' onClick={() => (setQ(''), setFailures(false))}>Clear filters</Button>}
          />
        )}
    </div>
  )
}

/* ─────────────────────────── Pending ─────────────────────────── */

function PendingTab({ items, running, loading }: { items: ReturnType<typeof pendingActivities>; running: boolean; loading: boolean }) {
  if (loading) return <RowsSkeleton rows={3} />
  if (!items.length) {
    return (
      <EmptyState
        compact
        title='No activity is pending'
        description={running
          ? 'The run is waiting on something else: a timer, a signal, an update or a child workflow. The timeline shows which.'
          : 'The run has closed; nothing is open.'}
      />
    )
  }
  return (
    <ul className={cn(ROWS, 'text-[12px]')}>
      {items.map((a) => (
        <li key={a.id} className='space-y-0.5 px-4 py-2.5' data-pending={a.id}>
          <div className='flex flex-wrap items-center gap-2'>
            <span className='font-mono text-[13px] text-content'>{a.type}</span>
            <StatusBadge kind={a.state === 'Started' ? 'progressing' : a.state === 'CancelRequested' ? 'paused' : 'info'}>{a.state}</StatusBadge>
            <span className={cn(a.attempt > 1 ? 'font-medium text-amber-700 dark:text-amber-300' : 'text-content-subtle')}>
              attempt {a.attempt}{a.maxAttempts ? ` of ${a.maxAttempts}` : ''}
            </span>
            <span className='ml-auto text-content-subtle'>
              {[`id ${a.id}`, a.scheduled ? `scheduled ${formatRelative(a.scheduled)}` : null, a.lastHeartbeat ? `heartbeat ${formatRelative(a.lastHeartbeat)}` : null].filter(Boolean).join(' · ')}
            </span>
          </div>
          {a.lastFailure ? <div className='font-mono text-[11px] text-rose-700 [overflow-wrap:anywhere] dark:text-rose-300'>Last failure: {a.lastFailure}</div> : null}
        </li>
      ))}
    </ul>
  )
}

/* ─────────────────────────── Timeline ─────────────────────────── */

const BAR: Record<TimelineRow['status'], string> = {
  running: 'bg-sky-500',
  ok: 'bg-emerald-500',
  failed: 'bg-rose-500',
  timeout: 'bg-amber-500',
  canceled: 'bg-slate-400',
  point: 'bg-violet-500',
}

function TimelineTab({ h }: { h: HistoryState }) {
  const rows = useMemo(() => timelineRows(h.events), [h.events])
  const waiting = historyGate(h)
  if (waiting) return waiting
  const from = Date.parse(h.events[0]?.time ?? '')
  const lastT = Date.parse(h.events.at(-1)?.time ?? '')
  const to = h.live ? Math.max(Date.now(), lastT) : lastT
  if (!rows.length) return <Note>Nothing ran yet: no activity, timer, child workflow, signal or update in this history.</Note>
  return (
    <div className={cn(CARD, 'space-y-1.5 p-4 text-[12px]')}>
      {rows.map((r) => {
        const span = Number.isFinite(from) && Number.isFinite(to) ? barSpan(r, from, to) : { left: 0, width: 0 }
        return (
          <div key={r.key} className='grid grid-cols-[9rem_1fr] items-center gap-3 sm:grid-cols-[14rem_1fr]' data-status={r.status}>
            <div className='min-w-0'>
              <div className='truncate font-mono text-content' title={r.label}>{r.label}{r.attempt && r.attempt > 1 ? ` · attempt ${r.attempt}` : ''}</div>
              {r.detail ? <div className='truncate text-[11px] text-content-subtle' title={r.detail}>{r.detail}</div> : null}
            </div>
            <div className='relative h-3 rounded bg-surface-sunken' title={`${r.status} · events ${r.startId}${r.endId ? `–${r.endId}` : ''}`}>
              <div
                className={cn('absolute top-0 h-3 rounded', BAR[r.status])}
                style={{ left: `${span.left * 100}%`, width: r.status === 'point' ? '3px' : `max(3px, ${span.width * 100}%)` }}
              />
            </div>
          </div>
        )
      })}
    </div>
  )
}

/* ─────────────────────────── Replay ─────────────────────────── */

function ReplayTab({ h, cursor, onCursor }: { h: HistoryState; cursor: number | null; onCursor(id: number): void }) {
  const events = h.events
  const at = cursor ?? events.at(-1)?.id ?? 0
  const state = useMemo(() => replayAt(events, at), [events, at])
  const waiting = historyGate(h)
  if (waiting) return waiting
  const idx = Math.max(0, state.index)
  const step = (d: number) => onCursor(events[Math.min(events.length - 1, Math.max(0, idx + d))].id)
  const resetPoint = resetPointAtOrBefore(events, at)
  return (
    <div className='space-y-4'>
      <div className='space-y-2'>
        <div className='flex items-center gap-2'>
          <Button size='xs' variant='ghost' onClick={() => onCursor(events[0].id)} disabled={idx === 0}>⏮</Button>
          <Button size='xs' variant='ghost' onClick={() => step(-1)} disabled={idx === 0} aria-label='Previous event'>◀</Button>
          <input
            type='range'
            min={0}
            max={events.length - 1}
            value={idx}
            onChange={(e) => onCursor(events[Number(e.currentTarget.value)].id)}
            className='flex-1'
            aria-label='Replay position'
          />
          <Button size='xs' variant='ghost' onClick={() => step(1)} disabled={idx >= events.length - 1} aria-label='Next event'>▶</Button>
          <Button size='xs' variant='ghost' onClick={() => onCursor(events[events.length - 1].id)} disabled={idx >= events.length - 1}>⏭</Button>
        </div>
        <div className='text-[12px] text-content-muted'>
          After event <span className='font-mono text-content'>{state.at}</span> of {events.at(-1)?.id}
          {state.event
            ? (
              <>
                : <span className='font-mono text-content'>{state.event.type}</span> {eventSummary(state.event)}
              </>
            )
            : null}
          {state.time ? <span className='text-content-subtle'>· {state.time}</span> : null}
        </div>
      </div>
      <Facts
        rows={[
          ['Phase', runStatusBadge(state.phase)],
          [
            'Activities',
            `${state.completedActivities} completed · ${state.failedActivities} failed · ${state.openActivities.length} open${
              state.retries ? ` · ${state.retries} retries` : ''
            }`,
          ],
          [
            'Open activities',
            state.openActivities.length
              ? state.openActivities.map((a) => `${a.label}${a.started ? ` (attempt ${a.attempt ?? 1})` : ' (scheduled)'}`).join(', ')
              : undefined,
          ],
          ['Timers', state.openTimers.join(', ') || undefined],
          ['Child workflows', state.openChildren.join(', ') || undefined],
          ['Signals received', state.signals.map((x) => x.name).join(', ') || undefined],
          ['Updates', state.updates.map((u) => `${u.name}${u.done ? '' : ' (open)'}`).join(', ') || undefined],
          ['Workflow task failures', state.workflowTaskFailures || undefined],
          ['Cancel requested', state.cancelRequested ? 'yes' : undefined],
          ['Closed with', state.closedWith],
        ]}
      />
      <p className='text-[11px] text-content-subtle'>
        {resetPoint
          ? (
            <>
              A reset to this point would replay up to workflow task <span className='font-mono'>{resetPoint}</span>{' '}
              (the last completed one at or before it) and run the rest again; Reset… in the header uses it.
            </>
          )
          : 'No workflow task had completed by this point: a reset here can only start over.'}
      </p>
    </div>
  )
}

/* ─────────────────────────── Input ─────────────────────────── */

const OUTCOME_TITLE = {
  completed: 'Completed',
  failed: 'Failed',
  'timed-out': 'Timed out',
  terminated: 'Terminated',
  canceled: 'Canceled',
  continued: 'Continued as new',
} as const

function InputTab({ start, loading, outcome, running }: { start: RunStart | null; loading: boolean; outcome: ReturnType<typeof runOutcome>; running: boolean }) {
  if (!start && loading) return <RowsSkeleton rows={3} />
  return (
    <div className='space-y-5'>
      {start
        ? <Facts rows={[['Workflow type', start.type], ['Task queue', start.taskQueue], ['Started by', start.identity]]} />
        : <Note>The start event is not in the history read.</Note>}
      {start
        ? (
          <Section title='Input'>
            {start.opaqueInput
              ? <Note>The input is not plain JSON (binary, or encoded by a codec), so it cannot be shown or reused here.</Note>
              : start.input
              ? <pre className='max-h-96 overflow-auto rounded-lg bg-surface-sunken p-3 text-[12px]'>{JSON.stringify(start.input, null, 2)}</pre>
              : <Note>The run started with no input.</Note>}
          </Section>
        )
        : null}
      <Section title='Result'>
        {!outcome
          ? <Note>{running ? 'The run has not closed yet.' : 'The closing event is not in the history read.'}</Note>
          : (
            <div className='space-y-2' data-outcome={outcome.kind}>
              <div className='flex flex-wrap items-center gap-2 text-[12px]'>
                <StatusBadge kind={outcome.kind === 'completed' ? 'healthy' : outcome.kind === 'continued' ? 'info' : outcome.kind === 'canceled' ? 'paused' : 'failed'}>
                  {OUTCOME_TITLE[outcome.kind]}
                </StatusBadge>
                {outcome.at ? <span className='text-content-subtle' title={outcome.at}>{formatRelative(outcome.at)}</span> : null}
                {outcome.detail ? <span className='text-content-muted [overflow-wrap:anywhere]'>{outcome.detail}</span> : null}
              </div>
              {outcome.kind === 'completed'
                ? outcome.opaqueResult
                  ? <Note>The result is not plain JSON (binary, or encoded by a codec), so it cannot be shown here.</Note>
                  : outcome.result !== undefined
                  ? <pre className='max-h-96 overflow-auto rounded-lg bg-surface-sunken p-3 text-[12px]'>{JSON.stringify(outcome.result, null, 2)}</pre>
                  : <Note>The run completed with no result.</Note>
                : null}
              {outcome.failure?.length
                ? (
                  <ol className={cn(ROWS, 'text-[12px]')}>
                    {outcome.failure.map((f, i) => (
                      <li key={i} className='space-y-0.5 px-4 py-2'>
                        <div className='flex flex-wrap items-center gap-2'>
                          <span className='text-content-subtle'>{i === 0 ? 'Failed with' : 'Caused by'}</span>
                          {f.type ? <span className='font-mono font-medium text-content'>{f.type}</span> : null}
                          {f.source ? <span className='text-content-muted'>{f.source}</span> : null}
                          {f.nonRetryable ? <StatusBadge kind='info'>non-retryable</StatusBadge> : null}
                        </div>
                        <div className='font-mono text-[11px] text-rose-700 [overflow-wrap:anywhere] dark:text-rose-300'>{f.message}</div>
                      </li>
                    ))}
                  </ol>
                )
                : null}
            </div>
          )}
      </Section>
    </div>
  )
}
