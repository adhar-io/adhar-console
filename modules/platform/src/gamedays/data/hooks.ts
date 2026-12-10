import { useMemo } from 'react'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { kube, type KubeObject } from '@adhar/api-clients/k8s'
import { listAcross } from '../../workflows/data/api.ts'
import { type Scope, useRun, useRuns, useWorkflowCluster } from '../../workflows/data/hooks.ts'
import type { GameDayReport, ScribeNote } from '../../../../../apps/console/app/server/gamedays/report-model.ts'
import { CATALOGUE_CONFIGMAP, CATALOGUE_NAMESPACE, type Catalogue, catalogueFrom, type ChaosSettings, parseSettings } from './catalogue.ts'
import { GAMEDAY_GVR, type GameDayXR, LABEL_PLAN } from './plan.ts'
import { type RunModel, runModel, type RunNode, type RunWorkflow } from './runs.ts'

/**
 * Game days' data layer. Plans are `GameDay` XRs (read as the user across the
 * scope the Workflows module already resolves — `useScope`), runs are the
 * Workflows labelled `adhar.io/gameday-plan` (the same live run hooks the
 * Workflows module uses, so compressed nodes are inflated there), and
 * everything that needs the BFF — start, abort, checkpoints, the lever,
 * notes, reports — goes through `/api/gamedays`.
 */

export class GameDaysApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}

export async function gd<T>(method: string, path: string, opts: { body?: unknown; cluster?: string; query?: Record<string, string> } = {}): Promise<T> {
  const q = new URLSearchParams(opts.query ?? {})
  if (opts.cluster) q.set('cluster', opts.cluster)
  const qs = q.toString()
  const res = await fetch(`/api/gamedays${path}${qs ? `?${qs}` : ''}`, {
    method,
    credentials: 'include',
    headers: { accept: 'application/json', ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  })
  const text = await res.text()
  let body: unknown
  try {
    body = text ? JSON.parse(text) : undefined
  } catch {
    body = text
  }
  if (!res.ok) {
    const b = (body && typeof body === 'object' ? body : {}) as { error?: string; detail?: string }
    throw new GameDaysApiError(res.status, b.error ?? String(res.status), b.detail ?? `${res.status} ${res.statusText}`)
  }
  return body as T
}

const enc = encodeURIComponent
const statusOf = (e: unknown) => (e as { status?: number } | null)?.status

export interface GameDayCaps {
  gamedays: boolean
  plans: boolean
  workflows: boolean
  litmus: boolean
  settings: boolean
  reports: boolean
}

/** What the platform has. `plans: false` = the GameDay XRD is absent: the MVP game days stay. */
export function useGameDayCaps() {
  return useQuery({ queryKey: ['gamedays', 'caps'], queryFn: () => gd<GameDayCaps>('GET', '/capabilities'), staleTime: 60_000, retry: 1 })
}

export function useSafety() {
  return useQuery({
    queryKey: ['gamedays', 'safety'],
    queryFn: async (): Promise<ChaosSettings> => {
      const s = await gd<Record<string, unknown>>('GET', '/safety')
      // The BFF's shape is the parsed view; re-read through the shared parser for one source of defaults.
      return parseSettings(s.present === false ? undefined : {
        safetyLever: String(s.lever ?? 'released'),
        ...(s.reason ? { reason: String(s.reason) } : {}),
        ...(s.by ? { by: String(s.by) } : {}),
        ...(s.at ? { at: String(s.at) } : {}),
        allowProductionGameDays: String(s.allowProductionGameDays ?? false),
        maxRunMinutes: String(s.maxRunMinutes ?? 240),
        maxConcurrentGameDays: String(s.maxConcurrentGameDays ?? 3),
        blackouts: JSON.stringify(s.blackouts ?? []),
      })
    },
    refetchInterval: 15_000,
    retry: 1,
  })
}

export function setSafety(body: Record<string, unknown>) {
  return gd<{ ok: true }>('PUT', '/safety', { body })
}

export function useCatalogue() {
  const { cluster, key } = useWorkflowCluster()
  return useQuery({
    queryKey: ['gamedays', 'catalogue', key],
    queryFn: async (): Promise<Catalogue> => {
      try {
        const cm = await kube.get<{ data?: Record<string, string> } & KubeObject>({ group: '', version: 'v1', resource: 'configmaps', namespaced: true }, CATALOGUE_NAMESPACE, CATALOGUE_CONFIGMAP, { cluster })
        return catalogueFrom(cm.data)
      } catch (e) {
        if (statusOf(e) === 403 || statusOf(e) === 404) return catalogueFrom(undefined)
        throw e
      }
    },
    staleTime: 5 * 60_000,
    retry: 1,
  })
}

/** Every plan in the scope. */
export function usePlans(scope: Scope, enabled = true) {
  const { cluster, key } = useWorkflowCluster()
  return useQuery({
    queryKey: ['gamedays', 'plans', key, scope.key],
    queryFn: () => listAcross<GameDayXR>(GAMEDAY_GVR, { namespaces: [...new Set(scope.namespaces.map((n) => n.namespace))], cluster, only: scope.only }),
    enabled: enabled && scope.ready,
    refetchInterval: 15_000,
    placeholderData: keepPreviousData,
    retry: 1,
  })
}

export function usePlan(namespace: string | undefined, name: string | undefined) {
  const { cluster, key } = useWorkflowCluster()
  return useQuery({
    queryKey: ['gamedays', 'plan', key, namespace, name],
    queryFn: () => kube.get<GameDayXR & KubeObject>(GAMEDAY_GVR, namespace!, name!, { cluster }),
    enabled: Boolean(namespace && name),
    refetchInterval: 5_000,
    retry: 1,
  })
}

/** Apply a plan as the user (server-side apply). */
export function applyPlan(xr: GameDayXR, cluster?: string): Promise<GameDayXR> {
  return kube.apply<GameDayXR & KubeObject>(xr as unknown as KubeObject, { cluster }) as Promise<GameDayXR>
}

export function deletePlan(namespace: string, name: string, cluster?: string) {
  return kube.delete(GAMEDAY_GVR, namespace, name, { cluster })
}

/** Every game-day run in the scope, as run models. */
export function useGameDayRuns(scope: Scope, enabled = true) {
  const q = useRuns(scope, LABEL_PLAN, enabled)
  const runs = useMemo(() => ((q.data as { items?: RunWorkflow[] } | undefined)?.items ?? []).map((w) => runModel(w)), [q.data])
  return { ...q, runs }
}

/** One run, live, with its nodes inflated. */
export function useGameDayRun(namespace: string | undefined, name: string | undefined) {
  const q = useRun(namespace, name)
  const model = useMemo(() => {
    const run = q.run as unknown as RunWorkflow | null
    if (!run) return undefined
    const nodes = (q.nodes as Record<string, RunNode> | null) ?? run.status?.nodes
    return runModel({ ...run, status: { ...(run.status ?? {}), ...(nodes ? { nodes } : {}) } })
  }, [q.run, q.nodes])
  return { ...q, model }
}

export function startPlan(namespace: string, name: string, dryRun?: boolean) {
  return gd<{ ok: true; run: { namespace: string; name: string } }>('POST', `/plans/${enc(namespace)}/${enc(name)}/start`, { body: dryRun ? { dryRun } : {} })
}

export function approveProduction(namespace: string, name: string) {
  return gd<{ ok: true }>('POST', `/plans/${enc(namespace)}/${enc(name)}/approve-production`, { body: {} })
}

export function abortRun(namespace: string, name: string, reason: string) {
  return gd<{ ok: true }>('POST', `/runs/${enc(namespace)}/${enc(name)}/abort`, { body: { reason } })
}

export function decideCheckpoint(namespace: string, name: string, nodeId: string, decision: 'proceed' | 'abort', note?: string) {
  return gd<{ ok: true }>('POST', `/runs/${enc(namespace)}/${enc(name)}/checkpoint`, { body: { nodeId, decision, ...(note ? { note } : {}) } })
}

export function useNotes(namespace: string | undefined, run: string | undefined, live: boolean) {
  return useQuery({
    queryKey: ['gamedays', 'notes', namespace, run],
    queryFn: async () => (await gd<{ items: ScribeNote[] }>('GET', `/runs/${enc(namespace!)}/${enc(run!)}/notes`)).items,
    enabled: Boolean(namespace && run),
    refetchInterval: live ? 5_000 : false,
    retry: 1,
  })
}

export function addNote(namespace: string, run: string, note: { text: string; tags?: string[]; image?: string }) {
  return gd<{ ok: true; note: ScribeNote }>('POST', `/runs/${enc(namespace)}/${enc(run)}/notes`, { body: note })
}

export type ReportSummary = Pick<GameDayReport, 'id' | 'plan' | 'displayName' | 'run' | 'namespace' | 'environment' | 'targets' | 'window' | 'verdict' | 'score' | 'status' | 'recordedAt' | 'finalizedAt'> & {
  actionItems: { open: number; total: number }
  hypotheses: Array<{ scenario: string; app: string; verdict: string }>
}

/** Reports of the namespaces in scope (one BFF call per namespace; each is RBAC-checked). */
export function useReports(namespaces: readonly string[], enabled = true) {
  return useQuery({
    queryKey: ['gamedays', 'reports', namespaces.join(',')],
    queryFn: async () => {
      const lists = await Promise.all(namespaces.map((ns) => gd<{ items: ReportSummary[] }>('GET', '/reports', { query: { namespace: ns } }).then((r) => r.items).catch(() => [] as ReportSummary[])))
      return lists.flat().sort((a, b) => b.recordedAt.localeCompare(a.recordedAt))
    },
    enabled: enabled && namespaces.length > 0,
    refetchInterval: 30_000,
    retry: 1,
  })
}

export function useReport(id: string | undefined) {
  return useQuery({
    queryKey: ['gamedays', 'report', id],
    queryFn: () => gd<{ report: GameDayReport; verified?: boolean }>('GET', `/reports/${enc(id!)}`),
    enabled: Boolean(id),
    retry: 1,
  })
}

export const editReport = (id: string, patch: { summary?: string; retro?: GameDayReport['retro'] }) => gd<{ report: GameDayReport }>('PUT', `/reports/${enc(id)}`, { body: patch })
export const finalizeReport = (id: string) => gd<{ report: GameDayReport }>('POST', `/reports/${enc(id)}/finalize`, { body: {} })
export const addAddendum = (id: string, text: string) => gd<{ report: GameDayReport }>('POST', `/reports/${enc(id)}/addenda`, { body: { text } })
export const linkActionItem = (id: string, item: { title: string; tracker: 'gitea' | 'plane'; url: string; ref: string; owner?: string; due?: string; source?: { kind: 'note' | 'hypothesis' | 'retro'; ref: string } }) =>
  gd<{ report: GameDayReport }>('POST', `/reports/${enc(id)}/action-items`, { body: item })

export function useInvalidateGameDays() {
  const qc = useQueryClient()
  return () => {
    void qc.invalidateQueries({ queryKey: ['gamedays'] })
    void qc.invalidateQueries({ queryKey: ['workflows', 'runs'] })
  }
}

export type { GameDayReport, RunModel, ScribeNote }
