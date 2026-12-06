/**
 * The Kubernetes workload a catalog entity runs as. A Component's
 * `adhar.io/workload` annotation names its Deployment when that is not the
 * entity's name — and the paved-road templates ALSO stamp it with the KIND of
 * workload they scaffold (`function`, `batch`, `durable-worker`; design 0025,
 * 0029 §10.3). Read as a name, a Temporal worker's Metrics tab, Monitor link
 * and alerts looked for a Deployment called `durable-worker`. A kind is not a
 * name: the entity's own name is.
 */
export const WORKLOAD_KINDS: ReadonlySet<string> = new Set(['function', 'batch', 'durable-worker'])

export function workloadNameOf(annotations: Readonly<Record<string, string>> | undefined, fallback: string): string {
  const v = (annotations?.['adhar.io/workload'] ?? '').trim()
  return v && !WORKLOAD_KINDS.has(v) ? v : fallback
}
