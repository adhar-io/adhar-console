import { kube } from '@adhar/api-clients/k8s'
import { readScheduleDecl, type ScheduleDecl } from './cron.ts'
import { ANNOTATION, DURABLE_WORKERS, DURABLE_WORKFLOWS } from './gvr.ts'
import { listTemporalRuns, type TemporalRun } from './temporal.ts'

/**
 * The catalogue's Temporal half (design 0029 §8.8): `DurableWorkflow` objects
 * (canvas definitions, read through the gateway as the user), the code-first
 * types the namespace's DurableWorkers declare, and the last outcomes of each
 * from `ListWorkflowExecutions` with a server-built query — also as the user.
 * Pure readers are tested in `temporal-catalog_test.ts`.
 */

export interface DurableParam {
  name: string
  value?: string
  enum?: string[]
  description?: string
}

export interface DurableCatalogEntry {
  key: string
  engine: 'temporal'
  kind: 'canvas' | 'code'
  namespace: string
  name: string
  title?: string
  description?: string
  /** canvas: `adhar.io/spec-hash` — what a run started from here pins (DefinitionChanged otherwise). */
  specHash?: string
  parameters: DurableParam[]
  /** code: the task queue and the declaring DurableWorker. */
  taskQueue?: string
  worker?: string
  /** canvas: the definition declares schedules (shown read-only in Schedules). */
  schedules: number
  /** canvas: those declarations, parsed (malformed entries dropped, as the interpreter refuses them). */
  scheduleDecls?: ScheduleDecl[]
}

type DurableWorkflowObj = {
  metadata: { name: string; namespace?: string; annotations?: Record<string, string> }
  spec?: { arguments?: { parameters?: Array<{ name?: string; value?: string; default?: string; enum?: string[]; description?: string }> }; schedules?: unknown[] }
}

/** Workflows → Workers, opened on the worker that runs a code-first type; undefined for a canvas definition or no worker. */
export function workerHref(e: Pick<DurableCatalogEntry, 'kind' | 'namespace' | 'worker'>): string | undefined {
  if (e.kind !== 'code' || !e.worker) return undefined
  return `/platform?section=temporal-workers&worker=${encodeURIComponent(`${e.namespace}/${e.worker}`)}`
}

const SPEC_HASH = /^sha256:[0-9a-f]{64}$/

export function readDurableWorkflow(o: DurableWorkflowObj, namespace: string): DurableCatalogEntry {
  const a = o.metadata.annotations ?? {}
  const hash = a[ANNOTATION.specHash]
  return {
    key: `temporal/canvas/${namespace}/${o.metadata.name}`,
    engine: 'temporal',
    kind: 'canvas',
    namespace,
    name: o.metadata.name,
    ...(a[ANNOTATION.title] ? { title: a[ANNOTATION.title] } : {}),
    ...(a[ANNOTATION.description] ? { description: a[ANNOTATION.description] } : {}),
    ...(hash && SPEC_HASH.test(hash) ? { specHash: hash } : {}),
    parameters: (o.spec?.arguments?.parameters ?? []).flatMap((p) =>
      p?.name ? [{ name: p.name, ...((p.value ?? p.default) !== undefined ? { value: p.value ?? p.default } : {}), ...(p.enum?.length ? { enum: [...p.enum] } : {}), ...(p.description ? { description: p.description } : {}) }] : []
    ),
    schedules: Array.isArray(o.spec?.schedules) ? o.spec.schedules.length : 0,
    ...(Array.isArray(o.spec?.schedules) && o.spec.schedules.length ? { scheduleDecls: o.spec.schedules.flatMap((d) => readScheduleDecl(d) ?? []) } : {}),
  }
}

type WorkerObj = { metadata: { name: string }; status?: { catalog?: { taskQueue?: string; workflowTypes?: Array<{ name?: string; description?: string }> } } }

export function readWorkerTypes(workers: WorkerObj[], namespace: string): DurableCatalogEntry[] {
  return workers.flatMap((w) =>
    (w.status?.catalog?.workflowTypes ?? []).flatMap((t) =>
      t.name
        ? [{
          key: `temporal/code/${namespace}/${t.name}`,
          engine: 'temporal' as const,
          kind: 'code' as const,
          namespace,
          name: t.name,
          ...(t.description ? { description: t.description } : {}),
          parameters: [],
          ...(w.status?.catalog?.taskQueue ? { taskQueue: w.status.catalog.taskQueue } : {}),
          worker: w.metadata.name,
          schedules: 0,
        }]
        : []
    )
  )
}

const statusOf = (e: unknown): number | undefined => (e as { status?: number } | null)?.status

export interface DurableCatalog {
  entries: DurableCatalogEntry[]
  /** Namespaces whose objects the caller may not list (403), or where the CRDs are not served (404). */
  denied: string[]
}

export async function loadDurableCatalog(namespaces: readonly string[], cluster?: string): Promise<DurableCatalog> {
  const denied: string[] = []
  const per = await Promise.all(namespaces.map(async (ns) => {
    const read = async <T>(gvr: typeof DURABLE_WORKFLOWS | typeof DURABLE_WORKERS): Promise<T[]> => {
      try {
        return (await kube.list<T>(gvr, { namespace: ns, cluster })).items ?? []
      } catch (e) {
        if (statusOf(e) === 403 || statusOf(e) === 404) {
          if (statusOf(e) === 403 && !denied.includes(ns)) denied.push(ns)
          return []
        }
        throw e
      }
    }
    const [wfs, workers] = await Promise.all([read<DurableWorkflowObj>(DURABLE_WORKFLOWS), read<WorkerObj>(DURABLE_WORKERS)])
    return [...wfs.map((o) => readDurableWorkflow(o, ns)), ...readWorkerTypes(workers, ns)]
  }))
  return { entries: per.flat().sort((a, b) => a.name.localeCompare(b.name) || a.namespace.localeCompare(b.namespace)), denied }
}

/** The last outcomes of one entry, newest first (canvas by AdharDefinition, code by WorkflowType). */
export async function recentOutcomes(e: DurableCatalogEntry, limit = 10): Promise<TemporalRun[]> {
  const page = await listTemporalRuns(e.namespace, e.kind, e.kind === 'canvas' ? { definition: e.name } : { type: e.name })
  return page.items.slice(0, limit)
}

/** Seven-day success rate of closed runs, or undefined with none. */
export function successRate(runs: readonly TemporalRun[], now: number): number | undefined {
  const week = runs.filter((r) => r.status !== 'Running' && r.closeTime && now - Date.parse(r.closeTime) <= 7 * 86_400_000)
  if (!week.length) return undefined
  return week.filter((r) => r.status === 'Completed').length / week.length
}

/** The Temporal namespaces the catalogue reads: the caller's labelled ones, narrowed to the top-bar namespace when one is chosen. */
export function temporalNamespacesInScope(labelled: readonly string[], scope: { only?: string }): string[] {
  if (scope.only) return labelled.includes(scope.only) ? [scope.only] : []
  return [...labelled]
}
