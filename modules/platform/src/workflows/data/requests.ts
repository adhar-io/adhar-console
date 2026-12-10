import { kube } from '@adhar/api-clients/k8s'
import { DURABLE_APPROVALS, DURABLE_RUN_ACTIONS, DURABLE_RUNS, SELF_SUBJECT_REVIEWS } from './gvr.ts'
import type { TemporalScope } from './temporal.ts'

/**
 * Every action on a Temporal run is a Kubernetes REQUEST OBJECT created
 * through the gateway as the signed-in user (design 0029 §4.4, §8.7): a
 * `DurableRun` starts one, a `DurableApproval` decides an approval node, a
 * `DurableRunAction` signals, cancels, terminates or resets. The namespace's
 * interpreter carries it to Temporal and writes `status.phase`. Nothing here
 * calls Temporal and nothing goes through the BFF.
 *
 * `spec.actor` is the caller exactly as the API server authenticated them —
 * admission policy P5 refuses any other username or any other SET of groups —
 * so it comes from a SelfSubjectReview, never from the session. Builders are
 * pure and tested in `requests_test.ts`.
 */

export interface Actor {
  username: string
  groups: string[]
}

export type RequestPhase = 'Pending' | 'Accepted' | 'Refused' | 'Done'

export interface RequestStatus {
  phase?: RequestPhase
  reason?: string
  message?: string
  workflowId?: string
  runId?: string
  temporalNamespace?: string
  settledAt?: string
}

export interface RequestObject<S = Record<string, unknown>> {
  apiVersion: string
  kind: 'DurableRun' | 'DurableApproval' | 'DurableRunAction'
  metadata: { name?: string; generateName?: string; namespace: string; labels?: Record<string, string>; uid?: string; creationTimestamp?: string }
  spec: S & { actor: Actor }
  status?: RequestStatus
}

export interface RunRefLite {
  scope: TemporalScope
  workflowId: string
  runId?: string
}

export const REASON_MAX = 2048
export const COMMENT_MAX = 2048
const API_VERSION = 'workflows.adhar.io/v1alpha1'
const CREATED_BY = { 'adhar.io/created-by': 'adhar-console' }

/** The caller from a SelfSubjectReview (`status.userInfo`), or null when it names nobody. */
export function actorFromReview(review: unknown): Actor | null {
  const u = (review as { status?: { userInfo?: { username?: unknown; groups?: unknown } } } | null)?.status?.userInfo
  if (typeof u?.username !== 'string' || !u.username) return null
  const groups = Array.isArray(u.groups) ? u.groups.filter((g): g is string => typeof g === 'string') : []
  return { username: u.username, groups }
}

/** A DNS-1123 `generateName` stem from anything (a workflow id may carry `/`, `:`, capitals). */
export function nameStem(s: string, suffix: string): string {
  const stem = s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'run'
  return `${stem}-${suffix}-`
}

const actorOf = (a: Actor): Actor => ({ username: a.username, groups: [...a.groups] })
const runOf = (r: RunRefLite) => ({ scope: r.scope, workflowId: r.workflowId, ...(r.runId ? { runId: r.runId } : {}) })
const clip = (s: string | undefined, max: number) => (s ?? '').trim().slice(0, max)

/* ─────────────────────────── builders ─────────────────────────── */

export type RunStart =
  | { kind: 'canvas'; definition: string; specHash: string; parameters?: Record<string, string> }
  | { kind: 'code'; type: string; taskQueue?: string; input?: Record<string, unknown> }

/** A new run: of a DurableWorkflow (canvas, pinned to the spec hash the person saw) or a code-first type. */
export function buildDurableRun(o: { namespace: string; actor: Actor; start: RunStart }): RequestObject {
  const s = o.start
  if (s.kind === 'canvas' && !/^sha256:[0-9a-f]{64}$/.test(s.specHash)) throw new Error('A run must name the spec hash of the definition it starts.')
  const spec = s.kind === 'canvas'
    ? { definition: { name: s.definition, specHash: s.specHash }, ...(s.parameters && Object.keys(s.parameters).length ? { parameters: { ...s.parameters } } : {}) }
    : { workflow: { type: s.type, ...(s.taskQueue ? { taskQueue: s.taskQueue } : {}) }, ...(s.input ? { input: s.input } : {}) }
  return {
    apiVersion: API_VERSION,
    kind: 'DurableRun',
    metadata: { generateName: nameStem(s.kind === 'canvas' ? s.definition : s.type, 'run'), namespace: o.namespace, labels: { ...CREATED_BY } },
    spec: { actor: actorOf(o.actor), ...spec },
  }
}

export function buildApproval(o: { namespace: string; actor: Actor; run: RunRefLite; node: string; decision: 'approve' | 'reject'; comment?: string }): RequestObject {
  const comment = clip(o.comment, COMMENT_MAX)
  return {
    apiVersion: API_VERSION,
    kind: 'DurableApproval',
    metadata: { generateName: nameStem(o.run.workflowId, o.decision), namespace: o.namespace, labels: { ...CREATED_BY } },
    spec: { actor: actorOf(o.actor), run: runOf(o.run), node: o.node, decision: o.decision, ...(comment ? { comment } : {}) },
  }
}

export type RunAction =
  | { action: 'cancel' }
  | { action: 'terminate' }
  | { action: 'signal'; name: string; payload?: Record<string, unknown> }
  | { action: 'reset'; to: 'first' | 'last-completed' | 'event'; eventId?: number; excludeSignals?: boolean }

export function buildRunAction(o: { namespace: string; actor: Actor; run: RunRefLite; act: RunAction; reason?: string }): RequestObject {
  const a = o.act
  const reason = clip(o.reason, REASON_MAX)
  if (a.action === 'reset' && a.to === 'event' && !(Number.isInteger(a.eventId) && a.eventId! > 0)) throw new Error('A reset to an event names that event.')
  if (a.action === 'signal' && !a.name.trim()) throw new Error('A signal needs a name.')
  const extra = a.action === 'signal'
    ? { signal: { name: a.name.trim(), ...(a.payload ? { payload: a.payload } : {}) } }
    : a.action === 'reset'
    ? { reset: { to: a.to, ...(a.to === 'event' ? { eventId: a.eventId } : {}), ...(a.excludeSignals ? { excludeSignals: true } : {}) } }
    : {}
  return {
    apiVersion: API_VERSION,
    kind: 'DurableRunAction',
    metadata: { generateName: nameStem(o.run.workflowId, a.action), namespace: o.namespace, labels: { ...CREATED_BY } },
    spec: { actor: actorOf(o.actor), run: runOf(o.run), action: a.action, ...extra, ...(reason ? { reason } : {}) },
  }
}

/* ─────────────────────────── status ─────────────────────────── */

export const isSettled = (s: RequestStatus | undefined) => s?.phase === 'Accepted' || s?.phase === 'Refused' || s?.phase === 'Done'

/** What to tell the person about a request (the approval card's "Refused: <reason>"). */
export function describeRequest(s: RequestStatus | undefined): { tone: 'ok' | 'refused' | 'waiting'; text: string } {
  if (s?.phase === 'Refused') return { tone: 'refused', text: `Refused: ${s.message || s.reason || 'no reason given'}` }
  if (s?.phase === 'Accepted' || s?.phase === 'Done') return { tone: 'ok', text: s.phase === 'Done' ? 'Done' : 'Accepted' }
  return { tone: 'waiting', text: 'Waiting for the namespace interpreter to pick it up' }
}

/* ─────────────────────────── requests (as the user) ─────────────────────────── */

export interface RequestDeps {
  create<T>(gvr: typeof DURABLE_RUNS | typeof DURABLE_APPROVALS | typeof DURABLE_RUN_ACTIONS | typeof SELF_SUBJECT_REVIEWS, namespace: string | undefined, body: unknown): Promise<T>
  get<T>(gvr: typeof DURABLE_RUNS | typeof DURABLE_APPROVALS | typeof DURABLE_RUN_ACTIONS, namespace: string, name: string): Promise<T>
  sleep(ms: number): Promise<void>
}

const realDeps = (cluster?: string): RequestDeps => ({
  create: (gvr, ns, body) => kube.create(gvr, ns, body, { cluster }),
  get: (gvr, ns, name) => kube.get(gvr, ns, name, { cluster }),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
})

/** Who the API server says the caller is — the actor P5 will compare. */
export async function whoAmI(deps: RequestDeps): Promise<Actor> {
  const review = await deps.create(SELF_SUBJECT_REVIEWS, undefined, { apiVersion: 'authentication.k8s.io/v1', kind: 'SelfSubjectReview' })
  const actor = actorFromReview(review)
  if (!actor) throw new Error('The API server did not say who you are (SelfSubjectReview returned no user).')
  return actor
}

const GVR_OF = { DurableRun: DURABLE_RUNS, DurableApproval: DURABLE_APPROVALS, DurableRunAction: DURABLE_RUN_ACTIONS } as const

/**
 * Create a request and follow it until the interpreter settles it (or the
 * budget runs out — then it is still Pending, which the caller says).
 */
export async function submitRequest(build: (actor: Actor) => RequestObject, opts: { cluster?: string; followMs?: number; deps?: RequestDeps } = {}): Promise<RequestObject> {
  const deps = opts.deps ?? realDeps(opts.cluster)
  const actor = await whoAmI(deps)
  const body = build(actor)
  const gvr = GVR_OF[body.kind]
  let obj = await deps.create<RequestObject>(gvr, body.metadata.namespace, body)
  const budget = opts.followMs ?? 15_000
  for (let waited = 0; !isSettled(obj.status) && waited < budget && obj.metadata.name; waited += 1000) {
    await deps.sleep(1000)
    obj = await deps.get<RequestObject>(gvr, body.metadata.namespace, obj.metadata.name)
  }
  return obj
}

export const startDurableRun = (namespace: string, start: RunStart, opts: { cluster?: string; followMs?: number } = {}) =>
  submitRequest((actor) => buildDurableRun({ namespace, actor, start }), opts)

export const decideDurable = (namespace: string, run: RunRefLite, node: string, decision: 'approve' | 'reject', comment: string | undefined, opts: { cluster?: string } = {}) =>
  submitRequest((actor) => buildApproval({ namespace, actor, run, node, decision, comment }), opts)

export const actOnRun = (namespace: string, run: RunRefLite, act: RunAction, reason: string | undefined, opts: { cluster?: string } = {}) =>
  submitRequest((actor) => buildRunAction({ namespace, actor, run, act, reason }), opts)
