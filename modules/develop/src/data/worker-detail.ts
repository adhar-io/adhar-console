import { useEffect, useMemo, useState } from 'react'
import { keepPreviousData, useInfiniteQuery, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { useWatchSignal } from '@adhar/shell-ui'
import { watchOf } from './functions.ts'
import { WORKERS_KEY } from './workers.ts'
import type { WorkerCell, WorkerView } from './workers-model.ts'
import {
  describeRun,
  getNamespaceLabels,
  getRunHistory,
  getScorecards,
  getTaskQueue,
  getWorkerMetrics,
  historyStreamUrl,
  listAppDeployments,
  listDurableWorkflows,
  listFailedRuns,
  listNamespaceEvents,
  listRunActions,
  listServerSchedules,
  listWorkerRuns,
  submitRequest,
  whoAmI,
} from './worker-detail-api.ts'
import { type HistoryEvent, mergeEvents, readEvents } from './durable-history-model.ts'
import {
  DURABLE_RUN_ACTIONS_GVR,
  DURABLE_WORKFLOWS_GVR,
  isLivePoller,
  namespaceScope,
  type RequestObj,
  versionRows,
  workerDeployment,
  workerSchedules,
} from './worker-detail-model.ts'

/**
 * A durable worker's page, the hooks (design 0029 §8.7–§8.9). Requests are
 * `worker-detail-api.ts`; what is made of them is `worker-detail-model.ts`.
 * Temporal reads are polled (the BFF has no watch); Kubernetes request objects
 * are kept live by apiserver watches, so an action the interpreter settles
 * turns from Pending to Accepted or Refused on screen.
 */

const SIGNAL = { fallbackMs: 60_000, throttleMs: 2_000 }
const DETAIL = [...WORKERS_KEY, 'detail'] as const
const LIVE_MS = 15_000
const EVENTS_WATCH = { group: '', version: 'v1', resource: 'events', namespaced: true } as const

/** Who the API server says the caller is (the actor of every request; the groups the prod gate reads). */
export function useCaller() {
  return useQuery({ queryKey: [...DETAIL, 'whoami'], queryFn: whoAmI, staleTime: 5 * 60_000, retry: 1 })
}

/** The namespace's tier and organisation, as P5 reads them (the env name stands in when unreadable). */
export function useNamespaceScope(namespace: string, env: string) {
  const q = useQuery({ queryKey: [...DETAIL, 'ns', namespace], queryFn: () => getNamespaceLabels(namespace), staleTime: 5 * 60_000, retry: 1 })
  return useMemo(() => ({ ...namespaceScope(q.data, env), read: q.data != null, loading: q.isLoading }), [q.data, q.isLoading, env])
}

/** The worker's task queue, both kinds, polled. A client polls nothing, so nothing is asked. */
export function useTaskQueues(w: WorkerView) {
  const enabled = w.mode === 'worker' && Boolean(w.taskQueue)
  const [workflow, activity] = useQueries({
    queries: (['workflow', 'activity'] as const).map((type) => ({
      queryKey: [...DETAIL, 'queue', w.namespace, w.taskQueue, type],
      queryFn: () => getTaskQueue(w.namespace, w.taskQueue, type),
      enabled,
      refetchInterval: LIVE_MS,
      placeholderData: keepPreviousData,
      retry: 1,
    })),
  })
  return { workflow, activity }
}

/** Schedule-to-start p95 and scrape health, from the worker's own SDK metrics. */
export function useWorkerMetrics(w: WorkerView) {
  return useQuery({
    queryKey: [...DETAIL, 'metrics', w.namespace, w.name],
    queryFn: () => getWorkerMetrics(w.namespace, w.name),
    enabled: w.mode === 'worker',
    refetchInterval: 60_000,
    retry: false,
  })
}

/**
 * The build each environment runs: per environment, the worker Deployment's
 * image and readiness, and the builds its live pollers report.
 */
export function useEnvVersions(cells: readonly WorkerCell[], now: number) {
  const deps = useQueries({
    queries: cells.map((c) => ({
      queryKey: [...DETAIL, 'deployments', c.worker.namespace, c.worker.application],
      queryFn: () => listAppDeployments(c.worker.namespace, c.worker.application),
      staleTime: 30_000,
      retry: 1,
    })),
  })
  const queues = useQueries({
    queries: cells.map((c) => ({
      queryKey: [...DETAIL, 'queue', c.worker.namespace, c.worker.taskQueue, 'workflow'],
      queryFn: () => getTaskQueue(c.worker.namespace, c.worker.taskQueue, 'workflow'),
      enabled: c.worker.mode === 'worker' && Boolean(c.worker.taskQueue),
      refetchInterval: LIVE_MS,
      retry: 1,
    })),
  })
  const rows = useMemo(
    () =>
      versionRows(cells.map((c, i) => ({
        env: c.env,
        namespace: c.worker.namespace,
        deployment: workerDeployment(deps[i]?.data?.items ?? [], c.worker.application),
        queue: queues[i]?.data ?? null,
        now,
      }))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cells, now, ...deps.map((d) => d.data), ...queues.map((q) => q.data)],
  )
  return {
    rows,
    loading: deps.some((d) => d.isLoading),
    denied: cells.filter((_, i) => deps[i]?.data?.denied).map((c) => c.env),
    queueErrors: cells.flatMap((
      c,
      i,
    ) => (queues[i]?.error ? [`${c.env}: ${queues[i].error instanceof Error ? queues[i].error.message : String(queues[i].error)}`] : [])),
  }
}

/** The worker's runs on its task queue, newest first, page by page. */
export function useWorkerRuns(w: WorkerView, filter: { status?: string; type?: string; since?: string }) {
  return useInfiniteQuery({
    // `since` joins the key only when set, so a list without a window keeps the key it always had.
    queryKey: [...DETAIL, 'runs', w.namespace, w.taskQueue, filter.status ?? '', filter.type ?? '', ...(filter.since ? [filter.since] : [])],
    queryFn: ({ pageParam }) => listWorkerRuns(w.namespace, { taskQueue: w.taskQueue, ...filter, ...(pageParam ? { pageToken: pageParam } : {}) }),
    initialPageParam: '' as string,
    getNextPageParam: (last) => last.nextPageToken || undefined,
    enabled: Boolean(w.taskQueue),
    refetchInterval: LIVE_MS,
    retry: false,
  })
}

/** Failed, timed-out and terminated runs on the queue, each with how it ended (7 days by default). */
export function useFailedRuns(w: WorkerView, enabled: boolean, since?: string) {
  return useQuery({
    queryKey: [...DETAIL, 'failures', w.namespace, w.taskQueue, ...(since ? [since] : [])],
    queryFn: () => listFailedRuns(w.namespace, { taskQueue: w.taskQueue, ...(since ? { since } : {}) }),
    placeholderData: keepPreviousData,
    enabled: enabled && Boolean(w.taskQueue),
    staleTime: 60_000,
    retry: false,
  })
}

/** The DurableRunActions in the namespace, live. */
export function useRunActions(namespace: string) {
  const key = [...DETAIL, 'actions', namespace]
  const signal = useWatchSignal(watchOf(DURABLE_RUN_ACTIONS_GVR, { namespace }), [key], SIGNAL)
  return useQuery({ queryKey: key, queryFn: () => listRunActions(namespace), refetchInterval: signal, placeholderData: keepPreviousData, retry: 1 })
}

/** The schedules that start the worker's types: declared (DurableWorkflows, live) beside Temporal's (`<ns>.adhar`). */
export function useWorkerSchedules(w: WorkerView, enabled: boolean) {
  const key = [...DETAIL, 'definitions', w.namespace]
  const signal = useWatchSignal(enabled ? watchOf(DURABLE_WORKFLOWS_GVR, { namespace: w.namespace }) : null, [key], SIGNAL)
  const defs = useQuery({ queryKey: key, queryFn: () => listDurableWorkflows(w.namespace), enabled, refetchInterval: signal, retry: 1 })
  const server = useQuery({
    queryKey: [...DETAIL, 'schedules', w.namespace],
    queryFn: () => listServerSchedules(w.namespace),
    enabled: enabled && Boolean(defs.data?.items.length),
    refetchInterval: 30_000,
    retry: false,
  })
  const rows = useMemo(() => workerSchedules(defs.data?.items ?? [], server.data ?? null, w), [defs.data, server.data, w])
  return { rows, defs, server }
}

/** The worker Deployment of one environment, whole (rollout, containers, what they are configured with). */
export function useWorkerDeployment(w: WorkerView, enabled: boolean) {
  return useQuery({
    queryKey: [...DETAIL, 'deployments', w.namespace, w.application],
    queryFn: () => listAppDeployments(w.namespace, w.application),
    enabled,
    staleTime: 30_000,
    retry: 1,
  })
}

/** The namespace's Kubernetes events, live. */
export function useNamespaceEvents(namespace: string, enabled: boolean) {
  const key = [...DETAIL, 'events', namespace]
  const signal = useWatchSignal(enabled ? watchOf(EVENTS_WATCH, { namespace }) : null, [key], { fallbackMs: 60_000, throttleMs: 5_000 })
  return useQuery({ queryKey: key, queryFn: () => listNamespaceEvents(namespace), enabled, refetchInterval: signal, placeholderData: keepPreviousData, retry: false })
}

/** How many list rows are asked for their pollers at once: each is one BFF call. */
export const LIST_POLLER_CAP = 30

/**
 * For the list: who polls each ready worker's task queue right now (the same
 * read, and cache, as the worker's page). Ready on the platform is not serving;
 * this is what tells them apart. Capped, and refreshed once a minute.
 */
export function useListPollers(cells: readonly WorkerCell[]) {
  const asked = useMemo(
    () => cells.filter((c) => c.worker.mode === 'worker' && c.worker.health === 'ready' && c.worker.taskQueue).slice(0, LIST_POLLER_CAP),
    [cells],
  )
  const results = useQueries({
    queries: asked.map((c) => ({
      queryKey: [...DETAIL, 'queue', c.worker.namespace, c.worker.taskQueue, 'workflow'],
      queryFn: () => getTaskQueue(c.worker.namespace, c.worker.taskQueue, 'workflow'),
      refetchInterval: 60_000,
      staleTime: 30_000,
      retry: false,
    })),
  })
  return useMemo(() => {
    const now = Date.now()
    const out = new Map<string, { pollers: number; backlog?: number }>()
    asked.forEach((c, i) => {
      const q = results[i]?.data
      if (q) out.set(c.worker.key, { pollers: q.pollers.filter((p) => isLivePoller(p, now)).length, ...(q.stats?.backlog !== undefined ? { backlog: q.stats.backlog } : {}) })
    })
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asked, ...results.map((r) => r.data)])
}

export function useScorecards(enabled: boolean) {
  return useQuery({ queryKey: [...DETAIL, 'scorecards'], queryFn: getScorecards, enabled, staleTime: 5 * 60_000, retry: false })
}

/** One run as Temporal describes it, polled while it runs. */
export function useRunDescribe(namespace: string, workflowId: string, runId?: string) {
  return useQuery({
    queryKey: [...DETAIL, 'run', namespace, workflowId, runId ?? '-'],
    queryFn: () => describeRun(namespace, workflowId, runId),
    refetchInterval: (q) => (q.state.data && q.state.data.status !== 'Running' ? false : 5_000),
    retry: false,
  })
}

export interface HistoryState {
  events: HistoryEvent[]
  live: boolean
  truncated: boolean
  error?: string
  ended?: string
  loading: boolean
}

/**
 * A run's history: one read for a closed run; for a live one, the BFF's shared
 * SSE stream (a snapshot, then deltas), merged by event id.
 */
export function useRunHistory(namespace: string, workflowId: string, runId: string | undefined, running: boolean): HistoryState {
  const [state, setState] = useState<HistoryState>({ events: [], live: false, truncated: false, loading: true })
  const key = `${namespace}/${workflowId}/${runId ?? ''}/${running}`
  useEffect(() => {
    if (!runId) return
    let cancelled = false
    setState({ events: [], live: running, truncated: false, loading: true })
    if (!running || typeof EventSource === 'undefined') {
      getRunHistory(namespace, workflowId, runId).then(
        (h) => !cancelled && setState({ events: readEvents(h.events), live: false, truncated: h.truncated, loading: false }),
        (e) => !cancelled && setState({ events: [], live: false, truncated: false, loading: false, error: e instanceof Error ? e.message : String(e) }),
      )
      return () => {
        cancelled = true
      }
    }
    const es = new EventSource(historyStreamUrl(namespace, workflowId, runId))
    es.addEventListener('events', (m) => {
      try {
        const d = JSON.parse((m as MessageEvent).data) as { events?: unknown[]; snapshot?: boolean; truncated?: boolean }
        const batch = readEvents(d.events ?? [])
        setState((s) => ({ ...s, events: mergeEvents(s.events, batch, d.snapshot === true), truncated: s.truncated || d.truncated === true, loading: false }))
      } catch { /* a malformed frame is skipped */ }
    })
    es.addEventListener('end', (m) => {
      let reason = 'closed'
      try {
        reason = (JSON.parse((m as MessageEvent).data) as { reason?: string }).reason ?? reason
      } catch { /* keep the default */ }
      setState((s) => ({ ...s, live: false, ended: reason, loading: false }))
      es.close()
    })
    es.onerror = () => setState((s) => (s.ended ? s : { ...s, loading: false }))
    return () => {
      cancelled = true
      es.close()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  return state
}

/**
 * Create a request object as the caller (DurableRunAction or DurableRun) and
 * follow it until the interpreter settles it; then refresh what it changes.
 */
export function useSubmitRequest(namespace: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (build: Parameters<typeof submitRequest>[0]): Promise<RequestObj> => submitRequest(build),
    onSettled: () => {
      qc.invalidateQueries({ queryKey: [...DETAIL, 'actions', namespace] })
      qc.invalidateQueries({ queryKey: [...DETAIL, 'runs', namespace] })
      qc.invalidateQueries({ queryKey: [...DETAIL, 'run', namespace] })
      qc.invalidateQueries({ queryKey: [...WORKERS_KEY, 'requests', namespace] })
    },
  })
}
