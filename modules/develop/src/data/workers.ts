import { useMemo } from 'react'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useWatchSignal } from '@adhar/shell-ui'
import { watchOf } from './functions.ts'
import { decide, listApprovals, listDurableWorkers, listRuns } from './workers-api.ts'
import { DURABLE_APPROVALS_GVR, DURABLE_RUNS_GVR, DURABLE_WORKERS_GVR } from './workers-model.ts'

/**
 * Develop → Durable workers, the hooks. Requests are `workers-api.ts` (as the
 * user, through the gateway); the reading of them is `workers-model.ts`.
 */

const SIGNAL = { fallbackMs: 60_000, throttleMs: 2_000 }
export const WORKERS_KEY = ['workers'] as const

/** Every DurableWorker the caller can see, kept live by an apiserver watch. */
export function useWorkerList(candidates: readonly string[]) {
  const sorted = useMemo(() => [...new Set(candidates.filter(Boolean))].sort(), [candidates])
  const signal = useWatchSignal(watchOf(DURABLE_WORKERS_GVR), [[...WORKERS_KEY, 'list']], SIGNAL)
  return useQuery({
    queryKey: [...WORKERS_KEY, 'list', sorted.join(',')],
    queryFn: () => listDurableWorkers(sorted),
    refetchInterval: signal,
    placeholderData: keepPreviousData,
    retry: 1,
  })
}

/**
 * One environment's runs and approvals. Watched in that namespace, so a decision
 * the interpreter settles turns from Pending to Recorded (or Refused) on screen
 * without a reload.
 */
export function useWorkerRequests(namespace: string | undefined) {
  const key = [...WORKERS_KEY, 'requests', namespace ?? '']
  const runsSignal = useWatchSignal(namespace ? watchOf(DURABLE_RUNS_GVR, { namespace }) : null, [key], SIGNAL)
  const approvalsSignal = useWatchSignal(namespace ? watchOf(DURABLE_APPROVALS_GVR, { namespace }) : null, [key], SIGNAL)
  return useQuery({
    queryKey: key,
    enabled: Boolean(namespace),
    queryFn: async () => {
      const [runs, approvals] = await Promise.all([listRuns(namespace!), listApprovals(namespace!)])
      return { runs, approvals }
    },
    refetchInterval: typeof runsSignal === 'number' && typeof approvalsSignal === 'number' ? Math.min(runsSignal, approvalsSignal) : runsSignal || approvalsSignal,
    placeholderData: keepPreviousData,
    retry: 1,
  })
}

/** Approve or reject: one DurableApproval as the caller. */
export function useDecide(namespace: string | undefined) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: decide,
    onSettled: () => qc.invalidateQueries({ queryKey: [...WORKERS_KEY, 'requests', namespace ?? ''] }),
  })
}
