import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type AccessCheck, canResource } from '@adhar/shell-ui'
import { abortPromotionPatch, abortVerificationPatch, type RawEvent, type RawPromotionFull, type RawStageFull, reverifyPatch } from './kargo-detail.ts'

/**
 * Raw Kargo reads and annotation actions for the Stages screen, through the
 * console's Kubernetes gateway (`/api/k8s`, the signed-in user's RBAC) — the
 * same path the flattened lists in `delivery.ts` use. Query keys start with
 * `['kargo', <resource>]`, so the screen's existing watch signals refresh them.
 *
 * Actions, each one annotation in a JSON merge patch (Kargo's documented
 * mechanism, checked against v1.12):
 *   - re-run verification:  Stage     `kargo.akuity.io/reverify: <verification id>`
 *   - abort verification:   Stage     `kargo.akuity.io/abort: <verification id>`
 *   - abort promotion:      Promotion `kargo.akuity.io/abort: {"action":"terminate"}`
 */

const API = '/api/k8s/apis/kargo.akuity.io/v1alpha1'
const ns = (project: string) => `${API}/namespaces/${encodeURIComponent(project)}`

class GatewayError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: 'include', ...init, headers: { accept: 'application/json', ...(init?.headers ?? {}) } })
  const text = await res.text()
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`.trim()
    try {
      const body = JSON.parse(text) as { message?: string }
      if (body?.message) message = body.message
    } catch { /* not JSON: the status line is the message */ }
    throw new GatewayError(message, res.status)
  }
  return (text ? JSON.parse(text) : undefined) as T
}

const mergePatch = (url: string, body: unknown) =>
  request<unknown>(url, { method: 'PATCH', headers: { 'content-type': 'application/merge-patch+json' }, body: JSON.stringify(body) })

/** Every Stage of one Kargo project, unflattened — spec, freight history, verification ids. */
export function useStagesRaw(project: string | undefined) {
  return useQuery({
    queryKey: ['kargo', 'stages', 'raw', project],
    queryFn: async () => (await request<{ items?: RawStageFull[] }>(`${ns(project!)}/stages?limit=500`)).items ?? [],
    enabled: !!project,
    staleTime: 5_000,
  })
}

/** One Promotion with its steps. Polled while it is still running. */
export function usePromotionRaw(project: string | undefined, name: string | undefined, running: boolean) {
  return useQuery({
    queryKey: ['kargo', 'promotions', 'raw', project, name],
    queryFn: () => request<RawPromotionFull>(`${ns(project!)}/promotions/${encodeURIComponent(name!)}`),
    enabled: !!project && !!name,
    refetchInterval: running ? 4_000 : false,
  })
}

/** The project namespace's recent events (Kargo records its own there). */
export function useProjectEvents(project: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['kargo', 'events', project],
    queryFn: async () => (await request<{ items?: RawEvent[] }>(`/api/k8s/api/v1/namespaces/${encodeURIComponent(project!)}/events?limit=500`)).items ?? [],
    enabled: !!project && enabled,
    refetchInterval: 30_000,
  })
}

function useKargoAction<V>(fn: (v: V) => Promise<unknown>) {
  const qc = useQueryClient()
  return useMutation({ mutationFn: fn, onSuccess: () => qc.invalidateQueries({ queryKey: ['kargo'] }) })
}

export function useReverify() {
  return useKargoAction(({ project, stage, verificationId }: { project: string; stage: string; verificationId: string }) =>
    mergePatch(`${ns(project)}/stages/${encodeURIComponent(stage)}`, reverifyPatch(verificationId)))
}

export function useAbortVerification() {
  return useKargoAction(({ project, stage, verificationId }: { project: string; stage: string; verificationId: string }) =>
    mergePatch(`${ns(project)}/stages/${encodeURIComponent(stage)}`, abortVerificationPatch(verificationId)))
}

/** Abort a running or queued promotion with Kargo's `terminate` request. */
export function useTerminatePromotion() {
  return useKargoAction(({ project, promotion }: { project: string; promotion: string }) =>
    mergePatch(`${ns(project)}/promotions/${encodeURIComponent(promotion)}`, abortPromotionPatch()))
}

/** Can the signed-in user read Kargo stages at all? Tells "no access" from "nothing there". */
export const kargoListStagesCheck = (project?: string): AccessCheck =>
  canResource({ group: 'kargo.akuity.io', resource: 'stages', namespaced: true }, 'list', { namespace: project })
