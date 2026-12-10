import { decodedAttrs, type HistoryEvent, type StartSnapshot } from './history.ts'
import type { RunStart } from './requests.ts'
import type { TemporalRun } from './temporal.ts'

/**
 * The Temporal run view's pure decisions (design 0029 §8.7), kept out of the
 * view so they are tested without React or the YAML editor.
 */

/** A declared signal: the snapshot's `spec.signals` or a DurableWorker catalogue entry. */
export interface SignalDecl {
  name: string
  schema?: Record<string, unknown>
}

/** The interpreter's workflow type (platform/workflows/durable). */
export const INTERPRETER_TYPE = 'adhar.interpreter'

export type TemporalTab = 'graph' | 'history' | 'timeline' | 'io' | 'queries' | 'yaml'

export function temporalTabs(interpreter: boolean): Array<{ id: TemporalTab; label: string }> {
  return [
    ...(interpreter ? [{ id: 'graph' as const, label: 'Graph' }] : []),
    { id: 'history', label: 'History' },
    { id: 'timeline', label: 'Timeline' },
    { id: 'io', label: 'Inputs & outputs' },
    { id: 'queries', label: 'Queries' },
    { id: 'yaml', label: 'YAML' },
  ]
}

export function declaredSignals(spec: { signals?: unknown } | undefined): SignalDecl[] {
  const list = Array.isArray(spec?.signals) ? spec.signals : []
  return list.flatMap((s) => {
    const x = s as { name?: unknown; schema?: unknown }
    return typeof x?.name === 'string' && x.name ? [{ name: x.name, ...(x.schema && typeof x.schema === 'object' ? { schema: x.schema as Record<string, unknown> } : {}) }] : []
  })
}

/** "Start again with the same input" (§8.7): the snapshot's definition + parameters, or the code type + its start input. */
export function retryOf(run: TemporalRun, interpreter: boolean, snapshot: StartSnapshot | null, events: readonly HistoryEvent[]): RunStart | undefined {
  if (interpreter) {
    if (!snapshot?.name || !snapshot.specHash) return undefined
    return { kind: 'canvas', definition: snapshot.name, specHash: snapshot.specHash, ...(snapshot.parameters ? { parameters: snapshot.parameters } : {}) }
  }
  const started = events.find((e) => e.type === 'WorkflowExecutionStarted')
  if (!started) return undefined
  const input = decodedAttrs(started).input
  const first = Array.isArray(input) ? input[0] : input
  return { kind: 'code', type: run.type, ...(run.taskQueue ? { taskQueue: run.taskQueue } : {}), ...(first && typeof first === 'object' && !Array.isArray(first) ? { input: first as Record<string, unknown> } : {}) }
}

