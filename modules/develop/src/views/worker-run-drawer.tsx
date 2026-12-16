import { type ComponentProps, type ComponentType, useMemo, useState } from 'react'
import {
  Button,
  canResource,
  CONSOLE_PERMISSIONS,
  consoleCheck,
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

export type RunTab = 'history' | 'timeline' | 'replay' | 'input'

const TABS: TabDef<RunTab>[] = [
  { id: 'history', label: 'History' },
  { id: 'timeline', label: 'Timeline' },
  { id: 'replay', label: 'Replay' },
  { id: 'input', label: 'Input' },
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
                {status ? runStatusBadge(status) : null}
                {history.live ? <StatusBadge kind='info'>live</StatusBadge> : null}
              </div>
              <div className='mt-0.5 truncate text-[12px] text-content-subtle'>
                {[desc.data?.type ?? start?.type ?? null, rid ? `run ${rid}` : null, `${env} · ${ns}`].filter(Boolean).join(' · ')}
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
          <Tabs<RunTab> ariaLabel='Run' value={current} onChange={onTab} tabs={TABS}>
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
                  : t === 'replay'
                  ? <ReplayTab h={history} cursor={cursor} onCursor={setCursor} />
                  : <InputTab start={start} loading={history.loading} />}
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
  if (h.loading && !h.events.length) return <p className='py-4 text-[12px] text-content-subtle'>Reading the history…</p>
  if (!h.events.length) return <Note>No history to show.</Note>
  return null
}

function HistoryTab({ h, onReplay }: { h: HistoryState; onReplay(id: number): void }) {
  const waiting = historyGate(h)
  if (waiting) return waiting
  return (
    <div className='space-y-2'>
      {h.truncated
        ? (
          <Note tone='warn'>
            The history is longer than the console reads; the newest events are not shown. The CLI reads it whole: adhar workflow history.
          </Note>
        )
        : null}
      {h.ended && h.ended !== 'closed' ? <Note tone='warn'>The live stream ended: {h.ended}.</Note> : null}
      <ol className='divide-y divide-edge-default rounded-md border border-edge-default text-[12px]'>
        {h.events.map((e) => (
          <li key={e.id} className='flex items-baseline gap-3 px-3 py-1.5'>
            <span className='w-10 shrink-0 text-right font-mono tabular-nums text-content-subtle'>{e.id}</span>
            <span
              className={cn(
                'w-64 shrink-0 truncate font-mono',
                /Failed|TimedOut|Terminated/.test(e.type) ? 'text-rose-700 dark:text-rose-300' : 'text-content',
              )}
            >
              {e.type}
            </span>
            <span className='min-w-0 flex-1 truncate text-content-muted' title={eventSummary(e)}>{eventSummary(e)}</span>
            <span className='shrink-0 text-content-subtle' title={e.time}>{e.time ? formatRelative(e.time) : ''}</span>
            <button type='button' className='shrink-0 text-[11px] underline' onClick={() => onReplay(e.id)}>Replay to here</button>
          </li>
        ))}
      </ol>
    </div>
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
    <div className='space-y-1 text-[12px]'>
      {rows.map((r) => {
        const span = Number.isFinite(from) && Number.isFinite(to) ? barSpan(r, from, to) : { left: 0, width: 0 }
        return (
          <div key={r.key} className='grid grid-cols-[14rem_1fr] items-center gap-3' data-status={r.status}>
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

function InputTab({ start, loading }: { start: RunStart | null; loading: boolean }) {
  if (!start) return <p className='py-4 text-[12px] text-content-subtle'>{loading ? 'Reading the history…' : 'The start event is not in the history read.'}</p>
  return (
    <div className='space-y-3'>
      <Facts rows={[['Workflow type', start.type], ['Task queue', start.taskQueue], ['Started by', start.identity]]} />
      <Section title='Input'>
        {start.opaqueInput
          ? <Note>The input is not plain JSON (binary, or encoded by a codec), so it cannot be shown or reused here.</Note>
          : start.input
          ? <pre className='overflow-auto rounded-md bg-surface-sunken p-3 text-[12px]'>{JSON.stringify(start.input, null, 2)}</pre>
          : <p className='text-[12px] text-content-subtle'>The run started with no input.</p>}
      </Section>
    </div>
  )
}
