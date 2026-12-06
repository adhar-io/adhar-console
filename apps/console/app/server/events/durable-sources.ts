import { createdSince, get, type KubeObject, links, nameOf, nsOf, type Signal, type SignalContext, type Source } from './signal-kit.ts'

/**
 * Durable workflows (design 0029 §6.6, §8.7) as notifications. A person acts on
 * a Temporal run by CREATING a request object — a DurableRun (start), a
 * DurableApproval (approve / reject) or a DurableRunAction (signal, cancel,
 * terminate, reset) — and the interpreter of that namespace settles it:
 * `status.phase` Accepted, Refused (with a reason) or Done. A refusal is the
 * one outcome its author must hear about, because the object stays where they
 * left it and nothing else changes; a run that ended badly is the other.
 *
 * Everything else (Pending, Accepted, a run that succeeded) is the normal path
 * and stays out of the feed. The console ServiceAccount's grant on these kinds
 * is `console-event-watcher` in the platform repo
 * (`TestConsoleWatchedResourcesAreGranted`).
 */

const GROUP = 'workflows.adhar.io'

/** What a person would call the request. */
function subject(kind: 'run' | 'approval' | 'action', obj: KubeObject): string {
  if (kind === 'run') {
    return get<string>(obj, 'spec.workflow.type') ?? get<string>(obj, 'spec.definition.name') ?? nameOf(obj)
  }
  if (kind === 'approval') {
    const decision = get<string>(obj, 'spec.decision') ?? 'decision'
    return `${decision === 'reject' ? 'Rejection' : 'Approval'} of ${get<string>(obj, 'spec.node') ?? 'a step'}`
  }
  return `${get<string>(obj, 'spec.action') ?? 'Action'} on ${get<string>(obj, 'spec.run.workflowId') ?? 'a run'}`
}

/**
 * The signal for one durable request. Exported for the tests: the same pure
 * judgement for all three kinds, with the run's own outcome added for runs.
 */
export function durableSignal(kind: 'run' | 'approval' | 'action', obj: KubeObject, ctx?: SignalContext): Signal | null {
  const phase = get<string>(obj, 'status.phase') ?? ''
  const reason = get<string>(obj, 'status.reason') ?? ''
  const message = get<string>(obj, 'status.message') ?? ''
  const actor = get<string>(obj, 'spec.actor.username')
  const ns = nsOf(obj)
  const id = `${ns}/${nameOf(obj)}`
  const what = subject(kind, obj)
  const base = {
    source: 'platform' as const,
    href: links.durableWorkers(ns),
    target: { type: `durable${kind}`, id, label: what },
    ...(actor ? { actor: { id: actor, label: actor.replace(/^oidc:/, '') } } : {}),
  }
  const key = (state: string) => `durable:${kind}:${id}:${obj.metadata?.uid ?? ''}:${state}`
  // An object settled before the console started is history, not news.
  if (ctx?.previous === undefined && !createdSince(obj, ctx) && phase !== '') {
    const settledAt = Date.parse(get<string>(obj, 'status.settledAt') ?? '')
    if (Number.isNaN(settledAt) || settledAt < (ctx?.since ?? 0)) return null
  }
  if (phase === 'Refused') {
    return {
      signature: 'refused',
      doc: {
        ...base,
        kind: 'warning',
        severity: 'medium',
        title: `${what} refused`,
        description: [reason, message].filter(Boolean).join(': ') || 'The interpreter refused the request.',
        key: key('refused'),
        prompt: `My ${GROUP} ${kind} request ${id} was refused (${reason}${message ? `: ${message}` : ''}). Explain why and what to change.`,
      },
    }
  }
  if (kind === 'run' && phase === 'Done' && reason && reason !== 'Succeeded') {
    const failed = reason === 'Failed' || reason === 'TimedOut'
    return {
      signature: `done:${reason}`,
      doc: {
        ...base,
        kind: failed ? 'error' : 'warning',
        severity: failed ? 'high' : 'medium',
        title: `${what} ${reason === 'TimedOut' ? 'timed out' : reason.toLowerCase()}`,
        description: message || `Run ${get<string>(obj, 'status.workflowId') ?? nameOf(obj)} ended ${reason}.`,
        key: key(`done:${reason}`),
        ...(failed
          ? { prompt: `The durable run ${id} (workflow ${get<string>(obj, 'status.workflowId') ?? '?'}) ended ${reason}: ${message}. Find the failing step and tell me how to fix it.` }
          : {}),
      },
    }
  }
  return null
}

/* The literals stay on one line each: the platform repo parses group/version/resource from them. */
const durableRuns: Source = { id: 'durable-runs', group: 'workflows.adhar.io', version: 'v1alpha1', resource: 'durableruns', signal: (o, c) => durableSignal('run', o, c) }
const durableApprovals: Source = { id: 'durable-approvals', group: 'workflows.adhar.io', version: 'v1alpha1', resource: 'durableapprovals', signal: (o, c) => durableSignal('approval', o, c) }
const durableActions: Source = { id: 'durable-run-actions', group: 'workflows.adhar.io', version: 'v1alpha1', resource: 'durablerunactions', signal: (o, c) => durableSignal('action', o, c) }

export const DURABLE_SOURCES: Source[] = [durableRuns, durableApprovals, durableActions]
