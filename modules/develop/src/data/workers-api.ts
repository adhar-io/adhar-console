import { kube } from '@adhar/api-clients/k8s'
import {
  type Actor,
  actorFromReview,
  buildApproval,
  DURABLE_APPROVALS_GVR,
  DURABLE_RUNS_GVR,
  DURABLE_WORKERS_GVR,
  type DurableApprovalObj,
  type DurableRunObj,
  type DurableWorkerXR,
  SELF_SUBJECT_REVIEWS_GVR,
} from './workers-model.ts'

/**
 * Develop → Durable workers, the requests (design 0029 §8.7, §8.9). No React,
 * so each is tested against a fake gateway (`workers-api_test.ts`). Every read
 * and the one write go through the console's Kubernetes gateway AS THE
 * SIGNED-IN USER: there is no BFF route and no Temporal call. A decision is a
 * DurableApproval the person creates; the namespace's interpreter carries it to
 * the run, and the admission policy P5 refuses it unless `spec.actor` is them.
 */

/** The HTTP status behind a gateway error (`K8sError.status`). */
const statusOf = (e: unknown): number | undefined => (e as { status?: number } | null)?.status

export interface WorkerList {
  items: DurableWorkerXR[]
  /** `cluster`: one cluster-wide list; `namespaces`: the caller may only list some. */
  scope: 'cluster' | 'namespaces'
  denied: string[]
  /** False when durableworkers.platform.adhar.io is not served (no control plane, or one that predates it). */
  installed: boolean
}

/** Every DurableWorker the caller may see: cluster-wide first, each candidate namespace when RBAC refuses that. */
export async function listDurableWorkers(candidates: readonly string[]): Promise<WorkerList> {
  try {
    return { items: (await kube.list<DurableWorkerXR>(DURABLE_WORKERS_GVR)).items, scope: 'cluster', denied: [], installed: true }
  } catch (e) {
    if (statusOf(e) === 404) return { items: [], scope: 'cluster', denied: [], installed: false }
    if (statusOf(e) !== 403) throw e
  }
  const sorted = [...new Set(candidates.filter(Boolean))].sort()
  const settled = await Promise.allSettled(sorted.map((namespace) => kube.list<DurableWorkerXR>(DURABLE_WORKERS_GVR, { namespace })))
  const items: DurableWorkerXR[] = []
  const denied: string[] = []
  let installed = true
  let failure: unknown
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') items.push(...r.value.items)
    else if (statusOf(r.reason) === 403) denied.push(sorted[i])
    else if (statusOf(r.reason) === 404) installed = false
    else failure ??= r.reason
  })
  if (failure && !items.length) throw failure
  return { items, scope: 'namespaces', denied, installed }
}

export interface Requests<T> {
  items: T[]
  /** False when the temporal package (its CRDs) is not installed. */
  installed: boolean
  /** The caller may not list them here. */
  denied: boolean
}

async function listIn<T>(gvr: typeof DURABLE_RUNS_GVR | typeof DURABLE_APPROVALS_GVR, namespace: string): Promise<Requests<T>> {
  try {
    return { items: (await kube.list<T>(gvr, { namespace })).items, installed: true, denied: false }
  } catch (e) {
    if (statusOf(e) === 404) return { items: [], installed: false, denied: false }
    if (statusOf(e) === 403) return { items: [], installed: true, denied: true }
    throw e
  }
}

/** The DurableRuns of one namespace (a worker's environment). */
export const listRuns = (namespace: string) => listIn<DurableRunObj>(DURABLE_RUNS_GVR, namespace)

/** The DurableApprovals of one namespace. */
export const listApprovals = (namespace: string) => listIn<DurableApprovalObj>(DURABLE_APPROVALS_GVR, namespace)

/** Who the API server says the caller is — the actor P5 will compare. */
export async function whoAmI(): Promise<Actor> {
  const review = await kube.create(SELF_SUBJECT_REVIEWS_GVR, undefined, {
    apiVersion: 'authentication.k8s.io/v1',
    kind: 'SelfSubjectReview',
  })
  const actor = actorFromReview(review)
  if (!actor) throw new Error('The API server did not say who you are (SelfSubjectReview returned no user).')
  return actor
}

/**
 * Approve or reject a decision step of a code-first run: one DurableApproval,
 * created as the caller, naming them as the actor. Returns the created object;
 * its `status.phase` is set later by the interpreter.
 */
export async function decide(o: {
  namespace: string
  run: { workflowId: string; runId?: string }
  node: string
  decision: 'approve' | 'reject'
  comment?: string
}): Promise<DurableApprovalObj> {
  const actor = await whoAmI()
  return kube.create<DurableApprovalObj>(DURABLE_APPROVALS_GVR, o.namespace, buildApproval({ ...o, actor }))
}
