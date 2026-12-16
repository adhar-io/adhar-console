import { type AccessCheck, CONSOLE_PERMISSIONS, consoleCheck } from '@adhar/auth/server'
import type { Scope } from './temporal.ts'

/**
 * `/api/workflows/temporal/*`: the routes and, in ONE table, the authorization
 * question each asks (design 0029 §8.9).
 *
 * Order in every route: path validated here → signed in (session, or a CLI
 * bearer per D-11) → ONE SelfSubjectAccessReview as the user, chosen by
 * `temporalCheckFor` → the namespace carries `adhar.io/temporal-namespace`
 * (else 404) → `tns` derived from `:ns` and `:scope` by `temporalNamespaceOf`
 * and nothing else → token exchange → the Temporal read.
 *
 * URLs carry the KUBERNETES namespace, never a Temporal one: a caller cannot
 * name `other.adhar` or `temporal-system`, because the Temporal namespace is
 * computed from a DNS-1123 label and a two-value scope.
 */

export const DURABLE_GROUP = 'workflows.adhar.io'

/** The namespace label the TemporalNamespace composition sets. */
export const TEMPORAL_NS_LABEL = 'adhar.io/temporal-namespace'

export type TemporalRoute =
  | { op: 't.capabilities' }
  | { op: 't.runs.list'; namespace: string; scope: Scope }
  | { op: 't.runs.count'; namespace: string; scope: Scope }
  | { op: 't.run.get'; namespace: string; scope: Scope; workflowId: string; runId?: string }
  | { op: 't.run.history'; namespace: string; scope: Scope; workflowId: string; runId?: string }
  | { op: 't.run.query'; namespace: string; scope: Scope; workflowId: string; runId?: string; query: string }
  | { op: 't.schedules.list'; namespace: string }
  | { op: 't.schedule.get'; namespace: string; scheduleId: string }
  | { op: 't.taskqueue.get'; namespace: string; scope: Scope; taskQueue: string }
  | { op: 't.failures'; namespace: string; scope: Scope }
  | { op: 't.worker.metrics'; namespace: string; worker: string }
  | { op: 't.lint' }
  | { op: 't.engine' }

export type TemporalRouteMatch = { route: TemporalRoute } | { error: 'not_found' | 'method_not_allowed' | 'invalid_path'; detail: string }

const DNS1123 = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
export const isNamespace = (s: string | undefined): s is string => typeof s === 'string' && DNS1123.test(s)
const isScope = (s: string | undefined): s is Scope => s === 'canvas' || s === 'code'
/** Temporal run ids are UUIDs. */
const isRunId = (s: string | undefined): s is string => typeof s === 'string' && /^[0-9a-fA-F-]{8,64}$/.test(s)
/** Query names a run declares: identifiers, `adhar.state` included. */
const isQueryName = (s: string | undefined): s is string => typeof s === 'string' && /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/.test(s)
/** Task queue and schedule ids: printable, no slash or whitespace, bounded. */
const isIdent = (s: string | undefined): s is string => typeof s === 'string' && /^[A-Za-z0-9_.:@+-]{1,255}$/.test(s)

/** A workflow id is free text in Temporal: URL-decoded, at most 1000 bytes, no control characters. */
export const MAX_WORKFLOW_ID_BYTES = 1000
export function isWorkflowId(s: string | undefined): s is string {
  if (typeof s !== 'string' || s.length === 0) return false
  if (new TextEncoder().encode(s).length > MAX_WORKFLOW_ID_BYTES) return false
  // deno-lint-ignore no-control-regex
  return !/[\u0000-\u001f\u007f]/.test(s)
}

function decode(p: string): string | null {
  try {
    return decodeURIComponent(p)
  } catch {
    return null
  }
}

/**
 * `subpath` is what follows `/api/workflows/temporal` (raw, still encoded).
 * The workflow id is ONE encoded segment that may decode to anything (slashes
 * included); every other segment must decode without a slash.
 */
export function matchTemporalRoute(method: string, subpath: string): TemporalRouteMatch {
  const m = method.toUpperCase()
  const raw = subpath.replace(/^\/+|\/+$/g, '').split('/').filter((p) => p.length > 0)
  const parts: string[] = []
  for (const p of raw) {
    const d = decode(p)
    if (d === null) return { error: 'invalid_path', detail: 'The path is not valid.' }
    parts.push(d)
  }
  const want = (ok: string, route: TemporalRoute): TemporalRouteMatch => m === ok ? { route } : { error: 'method_not_allowed', detail: `Use ${ok}.` }
  const invalid = (what: string): TemporalRouteMatch => ({ error: 'invalid_path', detail: `${what} is not valid.` })
  const noSlash = (i: number) => !parts[i]?.includes('/')

  const [a, b, c, d, e, f, g] = parts
  if (parts.length === 1 && a === 'capabilities') return want('GET', { op: 't.capabilities' })
  if (parts.length === 1 && a === 'lint') return want('POST', { op: 't.lint' })
  if (parts.length === 1 && a === 'engine') return want('GET', { op: 't.engine' })
  if (!a) return { error: 'not_found', detail: 'Unknown Temporal endpoint.' }
  if (!noSlash(0) || !isNamespace(a)) return invalid('The namespace')

  if (b === 'schedules') {
    if (parts.length === 2) return want('GET', { op: 't.schedules.list', namespace: a })
    if (parts.length === 3 && noSlash(2) && isIdent(c)) return want('GET', { op: 't.schedule.get', namespace: a, scheduleId: c })
    return parts.length === 3 ? invalid('The schedule id') : { error: 'not_found', detail: 'Unknown schedules endpoint.' }
  }
  // A DurableWorker's own telemetry (fixed PromQL): `/:ns/workers/:name/metrics`.
  if (b === 'workers') {
    if (parts.length === 4 && d === 'metrics' && noSlash(2) && isNamespace(c)) return want('GET', { op: 't.worker.metrics', namespace: a, worker: c })
    return parts.length === 4 ? invalid('The worker name') : { error: 'not_found', detail: 'Unknown workers endpoint.' }
  }
  if (!noSlash(1) || !isScope(b)) return parts.length < 2 ? { error: 'not_found', detail: 'Name a scope: canvas or code.' } : invalid('The scope (canvas or code)')
  const scope = b
  if (c === 'task-queues') {
    if (parts.length === 4 && noSlash(3) && isIdent(d)) return want('GET', { op: 't.taskqueue.get', namespace: a, scope, taskQueue: d })
    return invalid('The task queue name')
  }
  if (c === 'failures' && parts.length === 3) return want('GET', { op: 't.failures', namespace: a, scope })
  if (c !== 'runs') return { error: 'not_found', detail: 'Unknown Temporal endpoint.' }
  if (parts.length === 3) return want('GET', { op: 't.runs.list', namespace: a, scope })
  if (parts.length === 4 && d === 'count') return want('GET', { op: 't.runs.count', namespace: a, scope })
  if (!isWorkflowId(d)) return invalid('The workflow id')
  // `/runs/<wid>/-/…` (the browser) and `/runs/<wid>/latest/…` (the CLI,
  // adhar platform/workflows/bff.go runPath) name the latest run of an id.
  const latest = e === undefined || e === '-' || e === 'latest'
  const runId = latest ? undefined : e
  if (!latest && (!noSlash(4) || !isRunId(e))) return invalid('The run id')
  const base = { namespace: a, scope, workflowId: d, ...(runId ? { runId } : {}) }
  if (parts.length === 4 || parts.length === 5) return want('GET', { op: 't.run.get', ...base })
  if (parts.length === 6 && f === 'history') return want('GET', { op: 't.run.history', ...base })
  if (parts.length === 7 && f === 'query') {
    if (!noSlash(6) || !isQueryName(g)) return invalid('The query name')
    return want('GET', { op: 't.run.query', ...base, query: g })
  }
  return { error: 'not_found', detail: 'Unknown run endpoint.' }
}

const durable = (verb: string, namespace: string, resource = 'durableruns'): AccessCheck => ({ verb, group: DURABLE_GROUP, resource, namespace })

/**
 * Route → the ONE SelfSubjectAccessReview (as the user). `null` = signed in is
 * enough. `t.lint` is decided from the body (`create durableworkflows` in the
 * body's namespace) by `lintCheck`.
 */
export function temporalCheckFor(route: TemporalRoute): AccessCheck | null {
  switch (route.op) {
    case 't.capabilities':
      return null
    case 't.runs.list':
    case 't.runs.count':
    case 't.failures':
      return durable('list', route.namespace)
    case 't.run.get':
    case 't.run.history':
    case 't.run.query':
    case 't.taskqueue.get':
    case 't.worker.metrics':
      return durable('get', route.namespace)
    case 't.schedules.list':
    case 't.schedule.get':
      return durable('list', route.namespace, 'durableworkflows')
    case 't.lint':
      return null
    case 't.engine':
      return consoleCheck(CONSOLE_PERMISSIONS.workflowsAdmin)
  }
}

export function lintCheck(namespace: string): AccessCheck {
  return durable('create', namespace, 'durableworkflows')
}

/**
 * The Temporal namespace of a Kubernetes namespace and scope — the ONLY way a
 * `tns` is produced: canvas runs live in the interpreter's `<ns>.adhar`, code-
 * first runs in `<ns>` (§4.3). Schedules are the interpreter's (§4.5).
 */
export function temporalNamespaceOf(namespace: string, scope: Scope): string {
  if (!isNamespace(namespace)) throw new Error(`not a Kubernetes namespace: ${namespace}`)
  return scope === 'canvas' ? `${namespace}.adhar` : namespace
}

/** Every route that reaches Temporal names a Kubernetes namespace. */
export function namespaceOfRoute(route: TemporalRoute): string | undefined {
  return 'namespace' in route ? route.namespace : undefined
}
