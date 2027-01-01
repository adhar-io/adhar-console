import { kube } from '@adhar/api-clients/k8s'
import { actorFromReview, DURABLE_RUNS_GVR, SELF_SUBJECT_REVIEWS_GVR } from './workers-model.ts'
import type { EventIn } from './worker-insight-model.ts'
import {
  type Caller,
  type DeploymentLike,
  DEPLOYMENTS_GVR,
  DURABLE_RUN_ACTIONS_GVR,
  DURABLE_WORKFLOWS_GVR,
  type DurableRunActionObj,
  type DurableWorkflowObj,
  type FailedRunIn,
  gvrOfRequest,
  type QueueView,
  readRunSummaries,
  readTaskQueue,
  type RequestObj,
  type ScorecardLike,
  type WorkerMetrics,
  type WorkerRun,
} from './worker-detail-model.ts'

/**
 * A durable worker's page, the requests (design 0029 §8.7–§8.9). No React, so
 * each is tested against a fake `fetch` (`worker-detail-api_test.ts`).
 *
 * READS of Temporal go to the console's BFF (`/api/workflows/temporal/*`), which
 * asks one SSAR as the user and calls Temporal with the user's own exchanged
 * token; reads of Kubernetes go through the gateway as the user. WRITES are
 * request objects only — `DurableRunAction` and `DurableRun`, created through
 * the gateway as the user with `spec.actor` from a SelfSubjectReview. Nothing
 * here calls a Temporal write, and nothing posts to the BFF.
 */

const BASE = '/api/workflows/temporal'
const enc = encodeURIComponent

export class BffError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = 'BffError'
  }
}

async function bff<T>(path: string): Promise<T> {
  const res = await fetch(`${BASE}${path}`, { credentials: 'same-origin', headers: { accept: 'application/json' } })
  const text = await res.text()
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    // not JSON
  }
  if (!res.ok) {
    const b = (body ?? {}) as { error?: string; detail?: string }
    throw new BffError(res.status, b.error ?? 'error', b.detail ?? `HTTP ${res.status}`)
  }
  return body as T
}

const statusOf = (e: unknown): number | undefined => (e as { status?: number } | null)?.status

/* ─────────────────────────── Temporal reads (BFF, as the user) ─────────────────────────── */

export async function getTaskQueue(namespace: string, queue: string, type: 'workflow' | 'activity'): Promise<QueueView> {
  return readTaskQueue(await bff(`/${enc(namespace)}/code/task-queues/${enc(queue)}?type=${type}`))
}

export async function getWorkerMetrics(namespace: string, worker: string): Promise<WorkerMetrics> {
  return await bff<WorkerMetrics>(`/${enc(namespace)}/workers/${enc(worker)}/metrics`)
}

/** One page of the worker's code-first runs: on its task queue, newest first (Temporal's order). */
export async function listWorkerRuns(
  namespace: string,
  o: { taskQueue: string; status?: string; type?: string; since?: string; pageToken?: string },
): Promise<{ runs: WorkerRun[]; nextPageToken?: string }> {
  const q = new URLSearchParams({ taskQueue: o.taskQueue })
  if (o.status) q.set('status', o.status)
  if (o.type) q.set('type', o.type)
  if (o.since) q.set('since', o.since)
  if (o.pageToken) q.set('pageToken', o.pageToken)
  return readRunSummaries(await bff(`/${enc(namespace)}/code/runs?${q}`))
}

/** The runs on the queue that failed, timed out or were terminated, each with how it ended. */
export async function listFailedRuns(
  namespace: string,
  o: { taskQueue: string; since?: string },
): Promise<{ since?: string; runs: FailedRunIn[]; truncated?: boolean }> {
  const q = new URLSearchParams({ taskQueue: o.taskQueue })
  if (o.since) q.set('since', o.since)
  return await bff(`/${enc(namespace)}/code/failures?${q}`)
}

const runPath = (namespace: string, workflowId: string, runId?: string) => `/${enc(namespace)}/code/runs/${enc(workflowId)}/${runId ? enc(runId) : '-'}`

/** DescribeWorkflowExecution: the run as Temporal holds it. */
export async function describeRun(
  namespace: string,
  workflowId: string,
  runId?: string,
): Promise<{ status?: string; runId?: string; type?: string; raw: unknown }> {
  const raw = await bff<{ workflowExecutionInfo?: { status?: unknown; execution?: { runId?: unknown }; type?: { name?: unknown } } }>(
    runPath(namespace, workflowId, runId),
  )
  const info = raw?.workflowExecutionInfo
  const st = typeof info?.status === 'string' ? info.status.replace(/^WORKFLOW_EXECUTION_STATUS_/, '') : undefined
  const status = st ? st.toLowerCase().split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('').replace('Cancelled', 'Canceled') : undefined
  return {
    ...(status ? { status } : {}),
    ...(typeof info?.execution?.runId === 'string' ? { runId: info.execution.runId } : {}),
    ...(typeof info?.type?.name === 'string' && info.type.name ? { type: info.type.name } : {}),
    raw,
  }
}

/** A closed run's whole history, one read (the BFF pages it). */
export async function getRunHistory(namespace: string, workflowId: string, runId: string): Promise<{ events: unknown[]; truncated: boolean }> {
  const h = await bff<{ events?: unknown[]; truncated?: boolean }>(`${runPath(namespace, workflowId, runId)}/history`)
  return { events: Array.isArray(h?.events) ? h.events : [], truncated: h?.truncated === true }
}

/** A live run's history: the BFF's shared stream (one upstream long-poll per run, fanned out). */
export const historyStreamUrl = (namespace: string, workflowId: string, runId: string) => `${BASE}${runPath(namespace, workflowId, runId)}/history?follow=1`

/** The schedules Temporal holds in `<ns>.adhar` (the interpreter's), as the user. */
export async function listServerSchedules(namespace: string): Promise<unknown[]> {
  const page = await bff<{ schedules?: unknown[] }>(`/${enc(namespace)}/schedules`)
  return Array.isArray(page?.schedules) ? page.schedules : []
}

/* ─────────────────────────── Kubernetes reads (gateway, as the user) ─────────────────────────── */

export interface Listed<T> {
  items: T[]
  denied: boolean
  installed: boolean
}

async function listIn<T>(
  gvr: { group: string; version: string; resource: string; namespaced: boolean },
  namespace: string,
  labelSelector?: string,
): Promise<Listed<T>> {
  try {
    return { items: (await kube.list<T>(gvr, { namespace, ...(labelSelector ? { labelSelector } : {}) })).items, denied: false, installed: true }
  } catch (e) {
    if (statusOf(e) === 403) return { items: [], denied: true, installed: true }
    if (statusOf(e) === 404) return { items: [], denied: false, installed: false }
    throw e
  }
}

export const listDurableWorkflows = (namespace: string) => listIn<DurableWorkflowObj>(DURABLE_WORKFLOWS_GVR, namespace)
export const listRunActions = (namespace: string) => listIn<DurableRunActionObj>(DURABLE_RUN_ACTIONS_GVR, namespace)
/** The application's Deployments in one environment (the worker's image and readiness). */
export const listAppDeployments = (namespace: string, application: string) =>
  listIn<DeploymentLike>(DEPLOYMENTS_GVR, namespace, `adhar.io/application=${application}`)

const EVENTS_GVR = { group: '', version: 'v1', resource: 'events', namespaced: true } as const
/** The namespace's Kubernetes events (the page keeps the worker's own). */
export const listNamespaceEvents = (namespace: string) => listIn<EventIn>(EVENTS_GVR, namespace)

const NAMESPACES_GVR = { group: '', version: 'v1', resource: 'namespaces', namespaced: false } as const

/** A namespace's labels as the user may read them (`null`: they may not, or it is gone). */
export async function getNamespaceLabels(namespace: string): Promise<Record<string, string> | null> {
  try {
    const o = await kube.get<{ metadata?: { labels?: Record<string, string> } }>(NAMESPACES_GVR, undefined, namespace)
    return o?.metadata?.labels ?? {}
  } catch (e) {
    if (statusOf(e) === 403 || statusOf(e) === 404) return null
    throw e
  }
}

/** The platform scorer's results (`GET /api/scorecards`, read as the user). */
export async function getScorecards(): Promise<ScorecardLike> {
  const res = await fetch('/api/scorecards', { credentials: 'same-origin', headers: { accept: 'application/json' } })
  if (!res.ok) throw new Error(`scorecards: HTTP ${res.status}`)
  return (await res.json()) as ScorecardLike
}

/* ─────────────────────────── writes: request objects only ─────────────────────────── */

/** Who the API server says the caller is — the actor P5 compares, and the groups the prod gate reads. */
export async function whoAmI(): Promise<Caller> {
  const review = await kube.create(SELF_SUBJECT_REVIEWS_GVR, undefined, { apiVersion: 'authentication.k8s.io/v1', kind: 'SelfSubjectReview' })
  const a = actorFromReview(review)
  if (!a) throw new Error('The API server did not say who you are (SelfSubjectReview returned no user).')
  return { username: a.username, groups: a.groups ?? [] }
}

export const isSettled = (s: RequestObj['status']) => s?.phase === 'Accepted' || s?.phase === 'Refused' || s?.phase === 'Done'

/**
 * Create a request object AS THE USER and follow it until the namespace's
 * interpreter settles it (or the budget runs out; then it is still Pending,
 * which the caller says). The body is built from the caller the API server
 * names, so P5 admits it; anything P5 or RBAC refuses fails the create.
 */
export async function submitRequest(
  build: (actor: Caller) => RequestObj,
  opts: { followMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<RequestObj> {
  const actor = await whoAmI()
  const body = build(actor)
  const gvr = gvrOfRequest(body.kind)
  let obj = await kube.create<RequestObj>(gvr, body.metadata.namespace, body)
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const budget = opts.followMs ?? 15_000
  for (let waited = 0; !isSettled(obj.status) && waited < budget && obj.metadata.name; waited += 1000) {
    await sleep(1000)
    obj = await kube.get<RequestObj>(gvr, body.metadata.namespace, obj.metadata.name)
  }
  return obj
}

/** Exported for the contract test: the only GVRs a write here may name. */
export const WRITE_GVRS = [DURABLE_RUN_ACTIONS_GVR, DURABLE_RUNS_GVR] as const
