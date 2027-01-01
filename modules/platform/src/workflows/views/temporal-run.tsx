import { lazy, type ReactNode, Suspense, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { kube } from '@adhar/api-clients/k8s'
import { Badge, consoleCheck, CONSOLE_PERMISSIONS, EmptyState, StatusBadge, Tabs, useCan, useToolPublicUrl } from '@adhar/shell-ui'
import { cn, formatAbsolute, formatRelative } from '@adhar/utils'
import { YamlView } from '../../components/yaml-view.tsx'
import { toYaml } from '../../data/manifest-yaml.ts'
import type { Capabilities } from '../data/api.ts'
import { DURABLE_RUNS, DURABLE_WORKERS } from '../data/gvr.ts'
import { decodedAttrs, durableRunGraph, nodeStates, type NodeState, startSnapshot, timelineRows, type TimelineRow } from '../data/history.ts'
import { useIsPlatformStaff, useNow, useWorkflowCluster } from '../data/hooks.ts'
import { elapsedMs, shortDuration } from '../data/nodes.ts'
import type { RequestObject } from '../data/requests.ts'
import { useInterpreterState, useTemporalHistory, useTemporalRun } from '../data/temporal-hooks.ts'
import { declaredSignals, INTERPRETER_TYPE, retryOf, type SignalDecl } from '../data/temporal-run-model.ts'
import { type RunViewTab, runViewTabs } from '../data/temporal-logs.ts'
import { formatTemporalRef, isClosed, type TemporalRun, type TemporalRunRef } from '../data/temporal.ts'
import { TemporalApprovalCard } from './approval-card.tsx'
import { Drawer, ErrorNote, Loading, withTabIcons } from './common.tsx'
import { HistoryTab } from './history-tab.tsx'
import { QueriesTab } from './queries-tab.tsx'
import { TemporalLogsTab } from './temporal-logs-tab.tsx'
import { TemporalRunActions } from './temporal-run-actions.tsx'
import { TemporalStatusBadge, temporalStatusKind } from './temporal-runs.tsx'

/**
 * The Temporal run view (design 0029 §8.7). Interpreter runs open on the
 * Graph — the same WorkflowCanvas in run mode, fed FROM HISTORY and mapped by
 * activity id, for live and closed runs alike; code-first runs open on
 * History. Every read is the user's (exchanged token through the BFF); every
 * action a request object created as the user.
 */

const WorkflowCanvas = lazy(() => import('../canvas/workflow-canvas.tsx'))

export interface TemporalRunViewProps {
  runRef: TemporalRunRef
  tab?: string
  node?: string
  caps: Capabilities
  onClose(): void
  onParams(p: { tab?: string; node?: string; run?: string }): void
}

export function TemporalRunView({ runRef, tab, node, onClose, onParams }: TemporalRunViewProps) {
  const ref = { namespace: runRef.namespace, scope: runRef.scope, workflowId: runRef.workflowId, ...(runRef.runId ? { runId: runRef.runId } : {}) }
  const d = useTemporalRun(ref)
  const run = d.data?.run
  const running = Boolean(run && !isClosed(run))
  const interpreter = run ? run.type === INTERPRETER_TYPE : runRef.scope === 'canvas'
  const history = useTemporalHistory(ref, run?.runId, running)
  const interp = useInterpreterState({ ...ref, ...(run?.runId ? { runId: run.runId } : {}) }, Boolean(run && interpreter), running)
  const tabs = runViewTabs(interpreter)
  const active = (tabs.some((t) => t.id === tab) ? tab : interpreter ? 'graph' : 'history') as RunViewTab
  const now = useNow(running)
  const staff = useIsPlatformStaff()
  const admin = useCan(consoleCheck(CONSOLE_PERMISSIONS.workflowsAdmin))
  const temporalUi = useToolPublicUrl('temporal')
  const [resetEventId, setResetEventId] = useState<number | undefined>(undefined)
  const catalog = useWorkerCatalog(run && !interpreter ? run.namespace : undefined)

  const snapshot = useMemo(() => startSnapshot(history.events), [history.events])
  const states = useMemo(() => nodeStates(history.events), [history.events])
  const awaiting = useMemo(() => new Set(interp.state?.pendingApprovals.map((a) => a.node) ?? []), [interp.state])
  const graph = useMemo(() => durableRunGraph(snapshot, states, awaiting), [snapshot, states, awaiting])
  const codeType = run && !interpreter ? catalog.data?.find((t) => t.name === run.type) : undefined
  const signals: SignalDecl[] = interpreter ? declaredSignals(snapshot?.spec as { signals?: unknown } | undefined) : (codeType?.signals ?? [])
  const queries = interpreter ? ['adhar.state'] : (codeType?.queries ?? [])
  const retry = run ? retryOf(run, interpreter, snapshot, history.events) : undefined
  const tns = runRef.scope === 'canvas' ? `${runRef.namespace}.adhar` : runRef.namespace

  return (
    <Drawer
      widthKey="workflow-run"
      eyebrow={<span className="inline-flex items-center gap-1.5">Durable run · {runRef.namespace} <Badge>Temporal</Badge></span>}
      title={runRef.workflowId}
      badge={run ? <TemporalStatusBadge run={run} /> : null}
      onClose={onClose}
      actions={
        <>
          {run ? (
            <TemporalRunActions
              run={run}
              signals={signals}
              waitingSignals={interp.state?.waitingSignals}
              retry={retry}
              resetEventId={resetEventId}
              onSettled={() => void d.refetch()}
              onStarted={(req: RequestObject) => {
                const wid = req.status?.workflowId
                if (wid) onParams({ run: formatTemporalRef({ namespace: runRef.namespace, scope: runRef.scope, workflowId: wid }), tab: undefined, node: undefined })
              }}
            />
          ) : null}
          {staff && temporalUi && run ? (
            <a
              className="inline-flex h-8 items-center rounded-md px-2 text-xs text-content-muted hover:bg-surface-sunken hover:text-content"
              href={`${temporalUi}/namespaces/${encodeURIComponent(tns)}/workflows/${encodeURIComponent(run.workflowId)}/${encodeURIComponent(run.runId)}/history`}
              target="_blank"
              rel="noreferrer"
            >
              Open in Temporal UI ↗
            </a>
          ) : null}
        </>
      }
    >
      {d.isLoading ? <Loading label="Loading the run…" /> : d.error ? <ErrorNote title="Could not read this run" error={d.error} /> : !run ? (
        <div className="p-6"><EmptyState title="Temporal does not know this run" description="It may have passed its namespace's retention, or the id is wrong." /></div>
      ) : (
        <div className="space-y-4 p-4 sm:p-5">
          <TemporalRunHeader run={run} now={now} snapshotName={snapshot?.name} submitter={snapshot?.submitter ?? run.submitter} pending={d.data?.pendingActivities.length ?? 0} />
          <Tabs tabs={withTabIcons(tabs)} value={active} onChange={(t) => onParams({ tab: t })} ariaLabel="Run views">
            {() => (
              <div className="pt-3">
                {active === 'graph' ? (
                  history.loading && !history.events.length ? <Loading label="Reading the run's history…" /> : graph.nodes.length === 0 ? (
                    <EmptyState compact title="No steps yet" description="The interpreter has not started a step." />
                  ) : (
                    <div className="space-y-3">
                      <Suspense fallback={<Loading label="Loading the graph…" />}>
                        <WorkflowCanvas mode="run" graph={graph} now={now} selected={node ?? null} onSelect={(id) => onParams({ node: id === node ? undefined : id })} />
                      </Suspense>
                      {node ? (
                        <TemporalNodePanel
                          task={node}
                          state={states.get(node)}
                          now={now}
                          approval={interp.state?.pendingApprovals.find((a) => a.node === node)}
                          run={run}
                          submitter={interp.state?.submitter ?? snapshot?.submitter}
                          onDecided={() => void d.refetch()}
                          onLogs={() => onParams({ tab: 'logs' })}
                        />
                      ) : (
                        <p className="text-xs text-content-subtle">Select a step to see its attempts and outcome; its output is on the Logs tab.</p>
                      )}
                    </div>
                  )
                ) : null}
                {active === 'history' ? (
                  <HistoryTab
                    history={history}
                    canReset={admin}
                    onResetTo={(id) => setResetEventId(id)}
                  />
                ) : null}
                {active === 'timeline' ? <TemporalTimeline rows={timelineRows(history.events)} now={now} /> : null}
                {active === 'logs' ? (
                  <TemporalLogsTab
                    run={run}
                    events={history.events}
                    interpreter={interpreter}
                    node={node}
                    onNode={(n) => onParams({ node: n })}
                    onOpenArgoRun={(ns, name) => onParams({ run: `${ns}/${name}`, tab: 'logs', node: undefined })}
                  />
                ) : null}
                {active === 'io' ? <TemporalIO events={history.events} snapshot={snapshot} /> : null}
                {active === 'queries' ? <QueriesTab runRef={{ ...ref, runId: run.runId }} queries={queries} /> : null}
                {active === 'yaml' ? <TemporalYaml run={run} raw={d.data?.raw} /> : null}
              </div>
            )}
          </Tabs>
        </div>
      )}
    </Drawer>
  )
}

/* ─────────────────────────── helpers ─────────────────────────── */

interface CatalogType {
  name: string
  signals: SignalDecl[]
  queries: string[]
}

/** Code-first types the namespace's DurableWorkers declare (signals, queries) — read as the user. */
function useWorkerCatalog(namespace: string | undefined) {
  const { cluster } = useWorkflowCluster()
  return useQuery({
    queryKey: ['workflows', 'temporal', 'catalog', cluster, namespace],
    enabled: Boolean(namespace),
    staleTime: 60_000,
    retry: false,
    queryFn: async (): Promise<CatalogType[]> => {
      const list = await kube.list<{ status?: { catalog?: { workflowTypes?: Array<{ name?: string; signals?: unknown[]; queries?: Array<{ name?: string }> }> } } }>(DURABLE_WORKERS, { namespace, cluster })
      return (list.items ?? []).flatMap((w) => w.status?.catalog?.workflowTypes ?? []).flatMap((t) =>
        t.name ? [{ name: t.name, signals: declaredSignals({ signals: t.signals }), queries: (t.queries ?? []).map((q) => q.name ?? '').filter(Boolean) }] : []
      )
    },
  })
}

function Meta({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] font-medium uppercase tracking-wide text-content-subtle">{label}</dt>
      <dd className="mt-0.5 min-w-0 text-content">{children}</dd>
    </div>
  )
}

function TemporalRunHeader({ run, now, snapshotName, submitter, pending }: { run: TemporalRun; now: number; snapshotName?: string; submitter?: string; pending: number }) {
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-2 rounded-xl border border-edge-default bg-surface-raised p-4 text-sm sm:grid-cols-4">
      <Meta label={run.type === INTERPRETER_TYPE ? 'Definition' : 'Workflow type'}>
        <span className="font-mono text-[13px]">{run.type === INTERPRETER_TYPE ? snapshotName ?? run.definition ?? '—' : run.type}</span>
        {run.taskQueue ? <div className="truncate font-mono text-[11px] text-content-subtle">queue {run.taskQueue}</div> : null}
      </Meta>
      <Meta label="Submitted by">{submitter ?? <span className="text-content-subtle">unknown</span>}</Meta>
      <Meta label={isClosed(run) ? 'Duration' : 'Elapsed'}>
        {shortDuration(elapsedMs(run.startTime, run.closeTime, now))}
        {run.startTime ? <div className="text-[11px] text-content-subtle" title={formatAbsolute(run.startTime)}>started {formatRelative(run.startTime)}</div> : null}
      </Meta>
      <Meta label="Run">
        <span className="font-mono text-[11px]">{run.runId.slice(0, 13)}</span>
        {run.historyLength ? <div className="text-[11px] text-content-subtle">{run.historyLength} events{pending ? ` · ${pending} activities pending` : ''}</div> : null}
      </Meta>
      {run.parent ? <Meta label="Parent"><span className="font-mono text-[12px]">{run.parent.workflowId}</span></Meta> : null}
      {run.awaiting ? <Meta label="Waiting for"><StatusBadge kind="paused">{run.awaiting}</StatusBadge></Meta> : null}
    </dl>
  )
}

function TemporalNodePanel({ task, state, now, approval, run, submitter, onDecided, onLogs }: {
  task: string
  state: NodeState | undefined
  now: number
  approval?: { node: string; approvers: string[]; forbidSelfApproval: boolean }
  run: TemporalRun
  submitter?: string
  onDecided(): void
  onLogs(): void
}) {
  return (
    <div className="space-y-3 rounded-xl border border-edge-default bg-surface-raised p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold text-content">{task}</h3>
        <StatusBadge kind={approval ? 'paused' : state ? temporalStatusKind(state.phase === 'Succeeded' ? 'Completed' : state.phase === 'Failed' ? 'Failed' : state.phase === 'Running' ? 'Running' : 'Canceled') : 'unknown'}>
          {approval ? 'Waiting for approval' : state?.phase ?? 'Not started'}
        </StatusBadge>
        {state && state.attempts > 1 ? <Badge>{state.attempts} attempts</Badge> : null}
        {state?.fanOut ? <Badge>{state.fanOut.succeeded}/{state.fanOut.total} items</Badge> : null}
        <span className="ml-auto text-xs text-content-subtle tabular-nums">{shortDuration(elapsedMs(state?.startedAt, state?.finishedAt, now))}</span>
        {state ? <button type="button" className="text-xs text-brand-700 hover:underline dark:text-brand-300" onClick={onLogs}>Logs</button> : null}
      </div>
      {state?.message ? <p className="text-xs text-content-muted">{state.message}</p> : null}
      {state?.compensation ? <p className="text-xs text-content-muted">Compensation: {state.compensation.toLowerCase()}</p> : null}
      {approval ? (
        <TemporalApprovalCard
          namespace={run.namespace}
          run={{ scope: run.scope, workflowId: run.workflowId, runId: run.runId }}
          node={approval.node}
          approvers={approval.approvers}
          forbidSelfApproval={approval.forbidSelfApproval}
          submitter={submitter}
          onDecided={onDecided}
        />
      ) : null}
    </div>
  )
}

function TemporalTimeline({ rows, now }: { rows: TimelineRow[]; now: number }) {
  const ms = (t?: string) => (t ? Date.parse(t) : NaN)
  const timed = rows.filter((r) => Number.isFinite(ms(r.start)))
  if (!timed.length) return <EmptyState compact title="Nothing has started yet" />
  const start = Math.min(...timed.map((r) => ms(r.start)))
  const end = Math.max(...timed.map((r) => (Number.isFinite(ms(r.end)) ? ms(r.end) : now)), start + 1)
  const span = end - start
  return (
    <div className="space-y-1 rounded-xl border border-edge-default bg-surface-raised p-3" role="table" aria-label="Run timeline">
      {timed.map((r) => {
        const s = ms(r.start)
        const e = Number.isFinite(ms(r.end)) ? ms(r.end) : now
        return (
          <div key={r.id} role="row" className="grid grid-cols-[minmax(8rem,16rem)_1fr_4.5rem] items-center gap-2 text-xs">
            <span role="cell" className="truncate font-mono text-content-muted" title={r.detail ? `${r.label} — ${r.detail}` : r.label}>{r.label}</span>
            <span role="cell" className="relative h-4 rounded bg-surface-sunken">
              <span
                className={cn('absolute inset-y-0 rounded', r.status === 'ok' ? 'bg-emerald-500' : r.status === 'failed' ? 'bg-rose-500' : r.status === 'canceled' ? 'bg-amber-500' : 'bg-indigo-500')}
                style={{ left: `${((s - start) / span) * 100}%`, width: `${Math.max(0.6, ((e - s) / span) * 100)}%` }}
              />
            </span>
            <span role="cell" className="text-right tabular-nums text-content-subtle">{shortDuration(e - s)}</span>
          </div>
        )
      })}
    </div>
  )
}

function TemporalIO({ events, snapshot }: { events: Parameters<typeof startSnapshot>[0]; snapshot: ReturnType<typeof startSnapshot> }) {
  const started = events.find((e) => e.type === 'WorkflowExecutionStarted')
  const closed = [...events].reverse().find((e) => /^WorkflowExecution(Completed|Failed|Canceled|Terminated|TimedOut|ContinuedAsNew)$/.test(e.type))
  const block = (title: string, v: unknown) => (
    <section className="space-y-1">
      <h4 className="text-xs font-medium text-content-muted">{title}</h4>
      <pre className="max-h-72 overflow-auto rounded-xl border border-edge-default bg-surface-raised p-3 font-mono text-[11px] text-content-muted">{JSON.stringify(v, null, 2)}</pre>
    </section>
  )
  return (
    <div className="space-y-3">
      {snapshot?.parameters ? block('Parameters', snapshot.parameters) : null}
      {started ? block('Start input', decodedAttrs(started).input ?? null) : null}
      {closed ? block(closed.type.replace('WorkflowExecution', 'Outcome: '), decodedAttrs(closed)) : <p className="text-xs text-content-subtle">The run has not finished.</p>}
      {snapshot?.spec ? block(`Snapshot${snapshot.specHash ? ` (${snapshot.specHash.slice(0, 15)}…)` : ''}`, snapshot.spec) : null}
    </div>
  )
}

/** The DurableRun that started this run (if it was started by one), and Temporal's own description. */
function TemporalYaml({ run, raw }: { run: TemporalRun; raw: unknown }) {
  const { cluster } = useWorkflowCluster()
  const req = useQuery({
    queryKey: ['workflows', 'temporal', 'durablerun', cluster, run.namespace, run.workflowId],
    retry: false,
    staleTime: 30_000,
    queryFn: async () => {
      const list = await kube.list<RequestObject>(DURABLE_RUNS, { namespace: run.namespace, cluster })
      const hit = (list.items ?? []).find((o) => o.status?.workflowId === run.workflowId)
      if (!hit) return null
      const { managedFields: _m, ...metadata } = hit.metadata as RequestObject['metadata'] & { managedFields?: unknown }
      return { ...hit, metadata }
    },
  })
  return (
    <div className="space-y-4">
      <section className="space-y-1">
        <h4 className="text-xs font-medium text-content-muted">DurableRun</h4>
        {req.isLoading ? <Loading label="Looking for the request…" /> : req.data ? <YamlView value={toYaml(req.data as unknown as Record<string, unknown>)} ariaLabel="DurableRun" /> : (
          <p className="text-xs text-content-subtle">{req.error ? 'You cannot list DurableRuns here.' : 'No DurableRun in this namespace started this run (a schedule, a parent workflow or a code client did).'}</p>
        )}
      </section>
      <section className="space-y-1">
        <h4 className="text-xs font-medium text-content-muted">DescribeWorkflowExecution</h4>
        <YamlView value={toYaml((raw ?? {}) as Record<string, unknown>)} ariaLabel="Temporal description" />
      </section>
    </div>
  )
}
