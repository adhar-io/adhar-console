import { activityRows, type ActivityOutcome, type HistoryEvent } from './history.ts'
import { type TemporalTab, temporalTabs } from './temporal-run-model.ts'

/**
 * The Logs tab of a durable run (design 0029 §8.7, T2): where a step's output
 * lives, derived from the run's history alone. Pure; tested in
 * `temporal-logs_test.ts`.
 *
 * The interpreter runs a container, script or HTTP step as ONE Kubernetes Job
 * per user attempt, in the run's own namespace (adhar
 * `platform/workflows/durable/job.go`, `BuildJob`). The Job and its pod carry
 *
 *   adhar.io/durable-run      sha256(workflowId)[:10]
 *   adhar.io/durable-node     sha256(nodePath)[:10]
 *   adhar.io/durable-attempt  the user attempt
 *
 * where nodePath is the activity id without its `@<attempt>` — fan-out items
 * (`[i]`), loops (`#n`) and compensations (`~compensate`) each have their own.
 * Labels are hashes because ids and paths are not label values; the hash is
 * the same `durable.ShortHash` (hex SHA-256 prefix) on both sides. The Job is
 * deleted an hour after it finishes (`TTLSecondsAfterFinished: 3600`), so a
 * pod's log is read live while it exists and from Loki after.
 *
 * A delegation step (`adhar.step.argo`) is an Argo Workflow named
 * `da-sha256(wid \0 nodePath)[:10]` (`ArgoWorkflowName`) in the same namespace:
 * its logs are that run's. A code workflow, and a canvas step that starts one
 * (`adhar.step.codeworkflow`), runs inside the team's worker process — there
 * is no pod of the step's own.
 */

export const DURABLE_JOB_LABEL = {
  run: 'adhar.io/durable-run',
  node: 'adhar.io/durable-node',
  attempt: 'adhar.io/durable-attempt',
} as const

/** The interpreter's step activity types (durable/interpreter.go, argo.go). */
export const STEP_ACTIVITY = {
  job: 'adhar.step.job',
  argo: 'adhar.step.argo',
  code: 'adhar.step.codeworkflow',
} as const

/** The step's own container in the Job's pod (the init container `adhar-wrap` only installs the wrapper). */
export const STEP_CONTAINER = 'main'

/** `TTLSecondsAfterFinished` of a step Job. */
export const STEP_JOB_TTL_MS = 3_600_000

export type StepKind = keyof typeof STEP_ACTIVITY

export interface StepAttempt {
  activityId: string
  kind: StepKind
  /** The activity id without `@<attempt>`: what the node label hashes. */
  nodePath: string
  /** The graph node (the task name). */
  task: string
  item?: number
  userAttempt: number
  compensate: boolean
  outcome: ActivityOutcome
  scheduledAt?: string
  startedAt?: string
  closedAt?: string
}

const KIND_OF: Record<string, StepKind> = Object.fromEntries(Object.entries(STEP_ACTIVITY).map(([k, v]) => [v, k as StepKind]))

/** Every step attempt of the run, in the order the interpreter scheduled them. */
export function stepAttempts(events: readonly HistoryEvent[]): StepAttempt[] {
  return activityRows(events).flatMap((r) => {
    const kind = KIND_OF[r.activityType]
    if (!kind || !r.node) return []
    return [{
      activityId: r.activityId,
      kind,
      nodePath: r.activityId.replace(/@\d+$/, ''),
      task: r.node.task,
      ...(r.node.item !== undefined ? { item: r.node.item } : {}),
      userAttempt: r.node.userAttempt,
      compensate: r.node.compensate,
      outcome: r.outcome,
      ...(r.scheduledAt ? { scheduledAt: r.scheduledAt } : {}),
      ...(r.startedAt ? { startedAt: r.startedAt } : {}),
      ...(r.closedAt ? { closedAt: r.closedAt } : {}),
    }]
  })
}

/** The tasks that ran a step, first-scheduled first (the tab's step picker). */
export function stepTasks(attempts: readonly StepAttempt[]): string[] {
  return [...new Set(attempts.map((a) => a.task))]
}

/** The attempts of one task, newest first: the default is the latest. */
export function attemptsOf(attempts: readonly StepAttempt[], task: string): StepAttempt[] {
  return attempts.filter((a) => a.task === task).reverse()
}

/** "attempt 2 · item 3 · compensation" */
export function attemptLabel(a: StepAttempt): string {
  return [`attempt ${a.userAttempt + 1}`, a.item !== undefined ? `item ${a.item}` : null, a.compensate ? 'compensation' : null].filter(Boolean).join(' · ')
}

/** `durable.ShortHash`: the first `n` hex digits of SHA-256. */
export async function shortHash(s: string, n = 10): Promise<string> {
  const sum = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))
  return [...sum].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, n)
}

/** The label selector of every step pod of one run (one list per run, matched per attempt below). */
export async function runPodSelector(workflowId: string): Promise<string> {
  return `${DURABLE_JOB_LABEL.run}=${await shortHash(workflowId)}`
}

/** The labels a step attempt's pod carries. */
export async function attemptLabels(workflowId: string, a: Pick<StepAttempt, 'nodePath' | 'userAttempt'>): Promise<Record<string, string>> {
  return {
    [DURABLE_JOB_LABEL.run]: await shortHash(workflowId),
    [DURABLE_JOB_LABEL.node]: await shortHash(a.nodePath),
    [DURABLE_JOB_LABEL.attempt]: String(a.userAttempt),
  }
}

/** `durable.JobName`: the Job of one user attempt (its pods are `<job>-<suffix>`). */
export async function stepJobName(workflowId: string, a: Pick<StepAttempt, 'nodePath' | 'userAttempt'>): Promise<string> {
  return `d-${await shortHash(`${workflowId}\x00${a.nodePath}\x00${a.userAttempt}`)}`
}

/** `durable.ArgoWorkflowName`: the Argo Workflow a delegation step submitted. */
export async function delegatedWorkflowName(workflowId: string, nodePath: string): Promise<string> {
  return `da-${await shortHash(`${workflowId}\x00${nodePath}`)}`
}

export interface StepPod {
  metadata: { name: string; labels?: Record<string, string>; creationTimestamp?: string }
  status?: { phase?: string }
}

/** The pods of one attempt, newest first (the Job runs one; a node restart may leave a second). */
export function podsOfAttempt<P extends StepPod>(pods: readonly P[], labels: Record<string, string>): P[] {
  return pods
    .filter((p) => Object.entries(labels).every(([k, v]) => p.metadata.labels?.[k] === v))
    .sort((a, b) => (b.metadata.creationTimestamp ?? '').localeCompare(a.metadata.creationTimestamp ?? ''))
}

/** Why an attempt has no pod to read, in the tab's words. */
export function noPodReason(a: StepAttempt, now: number): string {
  if (a.outcome === 'Scheduled') return 'The interpreter has not picked this attempt up yet.'
  if (a.outcome === 'Running') return 'No pod yet: the Job has not created one, or the scheduler is still finding room.'
  const closed = a.closedAt ? Date.parse(a.closedAt) : NaN
  if (Number.isFinite(closed) && now - closed >= STEP_JOB_TTL_MS) return 'Its Job was removed an hour after the attempt finished, so its log is only in Loki.'
  return 'Its pod is gone (deleted, or the attempt never started one), so its log is only in Loki.'
}

/** A Grafana Explore link to the attempt's pod log in Loki. */
export function lokiExploreUrl(grafana: string, namespace: string, jobName: string): string | undefined {
  if (!grafana) return undefined
  const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const panes = {
    a: {
      datasource: 'loki',
      queries: [{ refId: 'A', datasource: { type: 'loki', uid: 'loki' }, expr: `{namespace="${esc(namespace)}",pod=~"${esc(jobName)}-.*"}` }],
      range: { from: 'now-7d', to: 'now' },
    },
  }
  return `${grafana.replace(/\/$/, '')}/explore?schemaVersion=1&orgId=1&panes=${encodeURIComponent(JSON.stringify(panes))}`
}

/* ─────────────────────────── the tab row ─────────────────────────── */

export type RunViewTab = TemporalTab | 'logs'

/**
 * The run view's tabs: the model's, with Logs after Timeline — for code runs
 * too, where it says why there is nothing to read rather than going missing.
 */
export function runViewTabs(interpreter: boolean): Array<{ id: RunViewTab; label: string }> {
  const tabs: Array<{ id: RunViewTab; label: string }> = [...temporalTabs(interpreter)]
  const at = tabs.findIndex((t) => t.id === 'timeline')
  tabs.splice(at < 0 ? tabs.length : at + 1, 0, { id: 'logs', label: 'Logs' })
  return tabs
}
