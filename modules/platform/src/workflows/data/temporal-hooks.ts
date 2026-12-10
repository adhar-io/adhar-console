import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { type HistoryEvent, readEvents } from './history.ts'
import { describeTemporalRun, getTemporalHistory, historyStreamUrl, isClosed, queryTemporalRun, type TemporalRunRef } from './temporal.ts'

/**
 * The Temporal run view's data (design 0029 §8.7): the execution, its history
 * (one fetch for a closed run, the BFF's shared SSE stream for a live one),
 * and `adhar.state` for interpreter runs. Every read is the user's, through
 * `/api/workflows/temporal/*`.
 */

type Ref = Omit<TemporalRunRef, 'engine'>

export function useTemporalRun(ref: Ref) {
  return useQuery({
    queryKey: ['workflows', 'temporal', 'run', ref.namespace, ref.scope, ref.workflowId, ref.runId ?? '-'],
    queryFn: () => describeTemporalRun(ref),
    refetchInterval: (q) => (q.state.data && isClosed(q.state.data.run) ? false : 5000),
    retry: false,
  })
}

export interface HistoryState {
  events: HistoryEvent[]
  live: boolean
  truncated: boolean
  error?: string
  /** Why a live stream ended (`forbidden`, `closed`, …). */
  ended?: string
  loading: boolean
}

/** Merge a batch into the list by event id (a snapshot replaces, a delta appends). */
export function mergeEvents(prev: HistoryEvent[], batch: HistoryEvent[], snapshot: boolean): HistoryEvent[] {
  if (snapshot) return batch
  const seen = new Set(prev.map((e) => e.id))
  const add = batch.filter((e) => !seen.has(e.id))
  return add.length ? [...prev, ...add].sort((a, b) => a.id - b.id) : prev
}

export function useTemporalHistory(ref: Ref, runId: string | undefined, running: boolean): HistoryState {
  const [state, setState] = useState<HistoryState>({ events: [], live: false, truncated: false, loading: true })
  const key = `${ref.namespace}/${ref.scope}/${ref.workflowId}/${runId ?? ''}/${running}`
  useEffect(() => {
    if (!runId) return
    let cancelled = false
    setState({ events: [], live: running, truncated: false, loading: true })
    if (!running || typeof EventSource === 'undefined') {
      getTemporalHistory({ ...ref, runId }).then(
        (h) => !cancelled && setState({ events: readEvents(h.events), live: false, truncated: h.truncated, loading: false }),
        (e) => !cancelled && setState({ events: [], live: false, truncated: false, loading: false, error: e instanceof Error ? e.message : String(e) }),
      )
      return () => {
        cancelled = true
      }
    }
    const es = new EventSource(historyStreamUrl({ ...ref, runId }))
    es.addEventListener('events', (m) => {
      try {
        const d = JSON.parse((m as MessageEvent).data) as { events?: unknown[]; snapshot?: boolean; truncated?: boolean }
        const batch = readEvents(d.events ?? [])
        setState((s) => ({ ...s, events: mergeEvents(s.events, batch, d.snapshot === true), truncated: s.truncated || d.truncated === true, loading: false }))
      } catch { /* a malformed frame is skipped; the next one carries on */ }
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
  }, [key])
  return state
}

/** Interpreter state (`adhar.state`): pending approvals and waiting signals for the overlay. */
export interface InterpreterState {
  pendingApprovals: Array<{ node: string; approvers: string[]; forbidSelfApproval: boolean }>
  waitingSignals: string[]
  submitter?: string
}

export function readInterpreterState(raw: unknown): InterpreterState | null {
  if (!raw || typeof raw !== 'object' || (raw as { rejected?: boolean }).rejected) return null
  const r = raw as { pendingApprovals?: unknown[]; waitingSignals?: unknown[]; submitter?: unknown }
  return {
    pendingApprovals: (Array.isArray(r.pendingApprovals) ? r.pendingApprovals : []).flatMap((p) => {
      const a = p as { node?: unknown; approvers?: unknown; forbidSelfApproval?: unknown }
      return typeof a?.node === 'string' ? [{ node: a.node, approvers: Array.isArray(a.approvers) ? a.approvers.filter((x): x is string => typeof x === 'string') : [], forbidSelfApproval: a.forbidSelfApproval === true }] : []
    }),
    waitingSignals: (Array.isArray(r.waitingSignals) ? r.waitingSignals : []).filter((x): x is string => typeof x === 'string'),
    ...(typeof r.submitter === 'string' ? { submitter: r.submitter } : {}),
  }
}

export function useInterpreterState(ref: Ref, enabled: boolean, running: boolean) {
  const q = useQuery({
    queryKey: ['workflows', 'temporal', 'state', ref.namespace, ref.workflowId, ref.runId ?? '-'],
    queryFn: () => queryTemporalRun(ref, 'adhar.state'),
    enabled,
    refetchInterval: running ? 5000 : false,
    retry: false,
  })
  return useMemo(() => ({ state: readInterpreterState(q.data), error: q.error, loading: q.isLoading }), [q.data, q.error, q.isLoading])
}
