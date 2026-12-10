import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { kube } from '@adhar/api-clients/k8s'
import { Badge, Button, canResource, EmptyState, LogConsole, useAccessReview, useLogStream, useToolPublicUrl } from '@adhar/shell-ui'
import type { HistoryEvent } from '../data/history.ts'
import { useWorkflowCluster } from '../data/hooks.ts'
import {
  attemptLabel,
  attemptLabels,
  attemptsOf,
  delegatedWorkflowName,
  lokiExploreUrl,
  noPodReason,
  podsOfAttempt,
  runPodSelector,
  type StepAttempt,
  STEP_CONTAINER,
  type StepPod,
  stepAttempts,
  stepJobName,
  stepTasks,
} from '../data/temporal-logs.ts'
import type { TemporalRun } from '../data/temporal.ts'
import { ErrorNote, Loading } from './common.tsx'

/**
 * The durable run's Logs tab (design 0029 §8.7, T2).
 *
 * A step's output is its pod's log, read exactly like Develop → Batch reads a
 * batch run's: the pods are LISTED through the gateway as the person, and the
 * log is STREAMED through the gateway as the person (`useLogStream`), so their
 * own `list pods` and `get pods/log` RBAC in the run's namespace is the API
 * server's to enforce. Nothing here holds a credential of its own, and the
 * Temporal BFF is not involved: Temporal has no logs, only results.
 *
 * Which pod: the history names every step attempt by its activity id; the
 * interpreter labels the attempt's Job and pod with hashes of the run id and
 * the node path (`data/temporal-logs.ts`). After the Job's one-hour TTL the
 * pod is gone and the tab says so, with a Loki link pinned to that Job.
 */

const PODS = { group: '', version: 'v1', resource: 'pods', namespaced: true } as const

export function TemporalLogsTab({ run, events, interpreter, node, onNode, onOpenArgoRun }: {
  run: TemporalRun
  events: readonly HistoryEvent[]
  interpreter: boolean
  /** The graph's selected node (a task name), shared with the Graph tab. */
  node?: string
  onNode(task: string): void
  onOpenArgoRun(namespace: string, name: string): void
}) {
  const attempts = useMemo(() => stepAttempts(events), [events])
  const tasks = useMemo(() => stepTasks(attempts), [attempts])
  if (!interpreter) {
    return (
      <EmptyState
        compact
        title="A code workflow has no step pods"
        description="Its workflow and activities run inside the team's worker process, so there is no pod per step to read. The worker's own logs are its Deployment's (Platform → Batch & Workflows → Durable workers)."
      />
    )
  }
  if (!tasks.length) return <EmptyState compact title="No step has run yet" description="Logs appear once the interpreter starts a container, script or HTTP step." />
  const task = node && tasks.includes(node) ? node : tasks[tasks.length - 1]
  return <StepLogs key={task} run={run} task={task} tasks={tasks} attempts={attemptsOf(attempts, task)} onNode={onNode} onOpenArgoRun={onOpenArgoRun} />
}

function StepLogs({ run, task, tasks, attempts, onNode, onOpenArgoRun }: {
  run: TemporalRun
  task: string
  tasks: string[]
  attempts: StepAttempt[]
  onNode(task: string): void
  onOpenArgoRun(namespace: string, name: string): void
}) {
  const [picked, setPicked] = useState<string | undefined>(undefined)
  const attempt = attempts.find((a) => a.activityId === picked) ?? attempts[0]
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <select className="h-8 rounded-md border border-edge-default bg-surface-raised px-2 text-xs" value={task} onChange={(e) => onNode(e.currentTarget.value)} aria-label="Step">
          {tasks.map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
        {attempts.length > 1 ? (
          <select className="h-8 rounded-md border border-edge-default bg-surface-raised px-2 text-xs" value={attempt.activityId} onChange={(e) => setPicked(e.currentTarget.value)} aria-label="Attempt">
            {attempts.map((a) => <option key={a.activityId} value={a.activityId}>{attemptLabel(a)} · {a.outcome}</option>)}
          </select>
        ) : <span className="text-content-subtle">{attemptLabel(attempt)} · {attempt.outcome}</span>}
      </div>
      {attempt.kind === 'code' ? (
        <EmptyState compact title="This step started a code workflow" description="A code workflow runs inside its team's worker process: the step has no pod of its own. Open the child run from the History tab; its worker's logs are its Deployment's." />
      ) : attempt.kind === 'argo' ? (
        <DelegatedStep run={run} attempt={attempt} onOpenArgoRun={onOpenArgoRun} />
      ) : (
        <JobStepLogs run={run} attempt={attempt} />
      )}
    </div>
  )
}

function DelegatedStep({ run, attempt, onOpenArgoRun }: { run: TemporalRun; attempt: StepAttempt; onOpenArgoRun(namespace: string, name: string): void }) {
  const name = useQuery({ queryKey: ['workflows', 'temporal', 'delegated', run.workflowId, attempt.nodePath], queryFn: () => delegatedWorkflowName(run.workflowId, attempt.nodePath), staleTime: Infinity })
  return (
    <EmptyState
      compact
      title="This step ran as an Argo workflow"
      description={name.data ? `Its logs are those of ${name.data} in ${run.namespace}, per step, in the Argo run view.` : 'Its logs are the Argo run’s.'}
      action={name.data ? <Button size="sm" onClick={() => onOpenArgoRun(run.namespace, name.data!)}>Open the Argo run</Button> : undefined}
    />
  )
}

function JobStepLogs({ run, attempt }: { run: TemporalRun; attempt: StepAttempt }) {
  const { cluster } = useWorkflowCluster()
  const grafana = useToolPublicUrl('grafana')
  const ns = run.namespace
  const live = attempt.outcome === 'Running' || attempt.outcome === 'Scheduled'
  const ids = useQuery({
    queryKey: ['workflows', 'temporal', 'step-ids', run.workflowId, attempt.activityId],
    staleTime: Infinity,
    queryFn: async () => ({ selector: await runPodSelector(run.workflowId), labels: await attemptLabels(run.workflowId, attempt), job: await stepJobName(run.workflowId, attempt) }),
  })
  const logs = useAccessReview(canResource(PODS, 'get', { namespace: ns, subresource: 'log' }))
  // One list per run as the person; their `list pods` decides. Re-read while the attempt runs.
  const pods = useQuery({
    queryKey: ['workflows', 'temporal', 'step-pods', cluster, ns, ids.data?.selector],
    enabled: Boolean(ids.data),
    retry: false,
    refetchInterval: live ? 5_000 : false,
    queryFn: () => kube.list<StepPod>(PODS, { namespace: ns, labelSelector: ids.data!.selector, cluster }),
  })
  const mine = useMemo(() => (ids.data && pods.data ? podsOfAttempt(pods.data.items ?? [], ids.data.labels) : []), [ids.data, pods.data])
  const sources = mine.slice(0, 1).filter((p) => p.status?.phase !== 'Pending').map((p) => ({ pod: p.metadata.name, container: STEP_CONTAINER, label: p.metadata.name }))
  const stream = useLogStream({ namespace: ns, cluster, sources, follow: live, tailLines: 2000, enabled: logs.allowed && sources.length > 0 })
  const loki = ids.data ? lokiExploreUrl(grafana, ns, ids.data.job) : undefined

  if (!ids.data || pods.isLoading) return <Loading label="Looking for the step’s pod…" />
  if (pods.error) {
    const status = (pods.error as { status?: number }).status
    return status === 403 ? <p className="text-xs text-amber-700 dark:text-amber-300">Reading step logs needs <span className="font-mono">list pods</span> in {ns}.</p> : <ErrorNote title="Could not list the step’s pods" error={pods.error} />
  }
  if (!mine.length) {
    return (
      <EmptyState
        compact
        title="No pod for this attempt"
        description={noPodReason(attempt, Date.now())}
        action={loki && !live ? <a className="text-xs text-brand-700 hover:underline dark:text-brand-300" href={loki} target="_blank" rel="noreferrer">Logs in Loki ↗</a> : undefined}
      />
    )
  }
  if (!logs.allowed && !logs.loading) return <p className="text-xs text-amber-700 dark:text-amber-300">Reading step logs needs <span className="font-mono">get pods/log</span> in {ns}.</p>
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-xs text-content-subtle">
        <span className="font-mono">{mine[0].metadata.name}</span>
        <Badge tone="emerald">live</Badge>
        {loki ? <a className="ml-auto text-brand-700 hover:underline dark:text-brand-300" href={loki} target="_blank" rel="noreferrer">Logs in Loki ↗</a> : null}
      </div>
      <LogConsole
        lines={stream.lines}
        status={mine[0].status?.phase === 'Pending' ? 'connecting' : stream.status}
        error={stream.error}
        reconnect={stream.reconnect}
        live={stream.status === 'streaming'}
        label={STEP_CONTAINER}
        filename={`${run.workflowId}-${attempt.task}-${attempt.userAttempt + 1}`}
        height="28rem"
        emptyMessage={mine[0].status?.phase === 'Pending' ? 'The pod has not started its container yet.' : 'No output from the step.'}
      />
    </div>
  )
}
