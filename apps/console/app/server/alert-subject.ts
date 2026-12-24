/**
 * What an Alertmanager alert is ABOUT, read from its labels — shared by the
 * notification feed (`alertmanager.ts`, `notification-feed.ts`) and the
 * support pipeline (`support/classify.ts`). Pure, no imports, so neither side
 * pulls in the other.
 */

export interface AlertSubject {
  kind: string
  name: string
  /** `<namespace>/<name>` for a namespaced object, else the name. */
  label: string
}

/** The workload labels kube-state-metrics' own series carry, most specific first. */
const WORKLOADS: Array<[string, string]> = [
  ['job_name', 'Job'],
  ['cronjob', 'CronJob'],
  ['deployment', 'Deployment'],
  ['statefulset', 'StatefulSet'],
  ['daemonset', 'DaemonSet'],
  ['horizontalpodautoscaler', 'HorizontalPodAutoscaler'],
  ['persistentvolumeclaim', 'PersistentVolumeClaim'],
  ['poddisruptionbudget', 'PodDisruptionBudget'],
  ['application', 'Application'],
]

/**
 * The Kubernetes object an alert is about, or null when it names none (a
 * budget, a quota, the API server).
 *
 * The trap is `pod`. Prometheus adds the SCRAPE TARGET's labels to every
 * series that lacks them, so a kube-state-metrics series about a Job or a
 * Deployment arrives with `pod` = the kube-state-metrics pod, and a
 * node-exporter series with the node-exporter pod: read first, every
 * KubeJobFailed in the feed was "Pod prometheus-kube-state-metrics-…". So the
 * workload labels win over `pod`, and a pod whose container IS the scrape job
 * (`container: kube-state-metrics`, `job: kube-state-metrics`) is the
 * exporter's own and names nothing. KubePodCrashLooping keeps its pod: its
 * container is the one crashing.
 */
export function alertSubject(labels: Record<string, string> | undefined): AlertSubject | null {
  const l = labels ?? {}
  const ns = l.namespace
  const scoped = (kind: string, name: string): AlertSubject => ({ kind, name, label: ns ? `${ns}/${name}` : name })
  for (const [key, kind] of WORKLOADS) if (l[key]) return scoped(kind, l[key])
  // prometheus-operator's resource alerts: `resource: Alertmanager`, `name: …`.
  if (l.resource && l.name) return scoped(l.resource, l.name)
  const exporterPod = !!l.pod && !!l.container && l.container === l.job
  if (l.pod && !exporterPod) return scoped('Pod', l.pod)
  if (l.node) return { kind: 'Node', name: l.node, label: l.node }
  // A node-exporter alert is about the machine it scrapes.
  if (exporterPod && l.instance) return { kind: 'Target', name: l.instance, label: l.instance }
  if (l.service) return scoped('Service', l.service)
  // TargetDown on a PodMonitor target carries nothing but the scrape job.
  if (l.job) return { kind: 'Scrape job', name: l.job, label: l.job }
  return null
}

/**
 * An annotation with the empty template holes taken out. The upstream rules
 * end every description with `on cluster {{ $labels.cluster }}`, and a
 * single-cluster platform has no `cluster` label, so every alert read
 * "… for longer than 15 minutes on cluster ." in the feed.
 */
/** The subject as a notification target type: `Pod` → `pod`, `Scrape job` → `scrape-job`. */
export function subjectType(s: AlertSubject): string {
  return s.kind.toLowerCase().replace(/\s+/g, '-')
}

export function cleanAnnotation(s: string | undefined): string | undefined {
  if (!s) return s
  return s.replace(/\s+on cluster\s*(?=[.,;:]|$)/g, '').trim()
}
