/**
 * The Platform Dashboard's derived signals — pure functions over the objects
 * the dashboard's live lists already hold. No requests, no metrics-server
 * dependency (usage is folded in only when a sample is present), so every
 * number here is testable from a fixture and identical to what the apiserver
 * returned.
 *
 * Kept out of the view so the arithmetic that decides "is this cluster
 * healthy" and "how full is it" has tests, and so two panels can never
 * compute the same thing two ways.
 */
import { parseQuantity } from './format.ts'

/* ─────────── minimal object shapes ─────────── */

export interface Meta {
  name: string
  namespace?: string
  creationTimestamp?: string
  labels?: Record<string, string>
}

interface Condition {
  type: string
  status: string
}

interface Resources {
  requests?: Record<string, string>
  limits?: Record<string, string>
}

export interface PulseNode {
  metadata: Meta
  spec?: { unschedulable?: boolean; taints?: Array<{ key: string; effect?: string }> }
  status?: {
    allocatable?: Record<string, string>
    capacity?: Record<string, string>
    conditions?: Condition[]
    nodeInfo?: {
      kubeletVersion?: string
      containerRuntimeVersion?: string
      osImage?: string
      architecture?: string
    }
  }
}

export interface PulseContainerStatus {
  name?: string
  ready?: boolean
  restartCount?: number
  state?: { waiting?: { reason?: string } }
  lastState?: { terminated?: { reason?: string; finishedAt?: string } }
}

export interface PulsePod {
  metadata: Meta
  spec?: {
    nodeName?: string
    containers?: Array<{ name?: string; resources?: Resources }>
    initContainers?: Array<{ name?: string; resources?: Resources }>
    overhead?: Record<string, string>
  }
  status?: {
    phase?: string
    conditions?: Condition[]
    containerStatuses?: PulseContainerStatus[]
  }
}

export interface PulseWorkload {
  metadata: Meta
  spec?: { replicas?: number; suspend?: boolean }
  status?: {
    replicas?: number
    readyReplicas?: number
    availableReplicas?: number
    desiredNumberScheduled?: number
    numberReady?: number
    active?: number | unknown[]
    succeeded?: number
    failed?: number
    lastScheduleTime?: string
  }
}

export interface PulsePvc {
  metadata: Meta
  spec?: { resources?: { requests?: { storage?: string } } }
  status?: { phase?: string; capacity?: { storage?: string } }
}

export interface UsageSample {
  metadata: { name: string; namespace?: string }
  usage?: { cpu?: string; memory?: string }
  containers?: Array<{ usage?: { cpu?: string; memory?: string } }>
}

/** An object a check or a row points at — rendered as a link into Explore. */
export interface ObjectRef {
  /** Explore kind (qualified resource name: `pods`, `nodes`, `deployments.apps`). */
  kind: string
  name: string
  namespace?: string
  /** Extra context shown after the name (`v1.30.2`, `3/5 ready`). */
  note?: string
}

/* ─────────── basics ─────────── */

export function isNodeReady(node: PulseNode): boolean {
  return (node.status?.conditions ?? []).some((c) => c.type === 'Ready' && c.status === 'True')
}

/** Pods that hold node resources: everything not finished. */
function isActivePod(p: PulsePod): boolean {
  const phase = p.status?.phase
  return phase !== 'Succeeded' && phase !== 'Failed'
}

/**
 * What the scheduler reserves for a pod: the larger of the summed app
 * containers and the largest init container (they run one at a time, before
 * the app containers), plus the RuntimeClass overhead.
 */
export function podResources(p: PulsePod): { cpuReq: number; memReq: number; cpuLim: number; memLim: number } {
  const sum = (key: 'requests' | 'limits', res: string) =>
    (p.spec?.containers ?? []).reduce((acc, c) => acc + parseQuantity(c.resources?.[key]?.[res]), 0)
  const maxInit = (key: 'requests' | 'limits', res: string) =>
    (p.spec?.initContainers ?? []).reduce((acc, c) => Math.max(acc, parseQuantity(c.resources?.[key]?.[res])), 0)
  const overhead = (res: string) => parseQuantity(p.spec?.overhead?.[res])
  const eff = (key: 'requests' | 'limits', res: string) => Math.max(sum(key, res), maxInit(key, res)) + overhead(res)
  return {
    cpuReq: eff('requests', 'cpu'),
    memReq: eff('requests', 'memory'),
    cpuLim: eff('limits', 'cpu'),
    memLim: eff('limits', 'memory'),
  }
}

/* ─────────── capacity ─────────── */

export interface Meter {
  /** Allocatable across ready + not-ready nodes. */
  allocatable: number
  requested: number
  limits: number
  /** Live usage, or undefined when metrics-server answered nothing. */
  used?: number
}

export interface Capacity {
  cpu: Meter
  memory: Meter
  pods: { allocatable: number; count: number }
}

/**
 * Cluster capacity: allocatable vs what active pods reserve (requests), what
 * they may burst to (limits), and — only with a metrics sample — what they use.
 * Requests are what the scheduler packs against, so they answer "can I deploy
 * more" even on a cluster with no metrics-server.
 */
export function capacityOf(nodes: PulseNode[], pods: PulsePod[], nodeUsage?: UsageSample[]): Capacity {
  let cpuAlloc = 0
  let memAlloc = 0
  let podAlloc = 0
  for (const n of nodes) {
    const a = n.status?.allocatable ?? {}
    cpuAlloc += parseQuantity(a.cpu)
    memAlloc += parseQuantity(a.memory)
    podAlloc += parseQuantity(a.pods)
  }
  let cpuReq = 0
  let memReq = 0
  let cpuLim = 0
  let memLim = 0
  let podCount = 0
  for (const p of pods) {
    if (!isActivePod(p)) continue
    podCount++
    const r = podResources(p)
    cpuReq += r.cpuReq
    memReq += r.memReq
    cpuLim += r.cpuLim
    memLim += r.memLim
  }
  const hasUsage = Array.isArray(nodeUsage) && nodeUsage.length > 0
  let cpuUsed = 0
  let memUsed = 0
  for (const m of nodeUsage ?? []) {
    cpuUsed += parseQuantity(m.usage?.cpu)
    memUsed += parseQuantity(m.usage?.memory)
  }
  return {
    cpu: { allocatable: cpuAlloc, requested: cpuReq, limits: cpuLim, used: hasUsage ? cpuUsed : undefined },
    memory: { allocatable: memAlloc, requested: memReq, limits: memLim, used: hasUsage ? memUsed : undefined },
    pods: { allocatable: Math.round(podAlloc), count: podCount },
  }
}

/** `part / whole` as a whole percentage; 0 when there is no whole. Not clamped. */
export function pct(part: number, whole: number): number {
  return whole > 0 ? Math.round((part / whole) * 100) : 0
}

/* ─────────── nodes ─────────── */

export interface NodeRow {
  name: string
  ready: boolean
  cordoned: boolean
  roles: string[]
  pressure: string[]
  kubelet?: string
  created?: string
  cpu: Meter
  memory: Meter
  pods: { allocatable: number; count: number }
}

const PRESSURE = ['MemoryPressure', 'DiskPressure', 'PIDPressure', 'NetworkUnavailable'] as const

/** One row per node: its share of requests and (when sampled) usage. */
export function nodeRows(nodes: PulseNode[], pods: PulsePod[], nodeUsage?: UsageSample[]): NodeRow[] {
  const byNode = new Map<string, PulsePod[]>()
  for (const p of pods) {
    const n = p.spec?.nodeName
    if (!n || !isActivePod(p)) continue
    const list = byNode.get(n)
    if (list) list.push(p)
    else byNode.set(n, [p])
  }
  const usage = new Map((nodeUsage ?? []).map((m) => [m.metadata.name, m]))
  return nodes
    .map((n) => {
      const name = n.metadata.name
      const cap = capacityOf([n], byNode.get(name) ?? [], usage.has(name) ? [usage.get(name)!] : undefined)
      const conditions = n.status?.conditions ?? []
      return {
        name,
        ready: isNodeReady(n),
        cordoned: n.spec?.unschedulable === true,
        roles: rolesOf(n.metadata.labels),
        pressure: PRESSURE.filter((t) => conditions.some((c) => c.type === t && c.status === 'True')),
        kubelet: n.status?.nodeInfo?.kubeletVersion,
        created: n.metadata.creationTimestamp,
        cpu: cap.cpu,
        memory: cap.memory,
        pods: cap.pods,
      }
    })
    // Problems first, then the fullest — the rows worth reading on top.
    .sort((a, b) =>
      Number(a.ready && !a.cordoned) - Number(b.ready && !b.cordoned) ||
      pct(b.cpu.requested, b.cpu.allocatable) - pct(a.cpu.requested, a.cpu.allocatable) ||
      a.name.localeCompare(b.name)
    )
}

function rolesOf(labels: Record<string, string> | undefined): string[] {
  const prefix = 'node-role.kubernetes.io/'
  const roles = Object.keys(labels ?? {})
    .filter((k) => k.startsWith(prefix))
    .map((k) => k.slice(prefix.length))
    .filter(Boolean)
  return roles.length ? roles.sort() : ['worker']
}

/* ─────────── namespaces ─────────── */

export interface NamespaceRow {
  namespace: string
  pods: number
  running: number
  /** Pending, Failed, crash-looping or Running-not-ready pods. */
  attention: number
  restarts: number
  cpuReq: number
  memReq: number
}

export function namespaceRows(pods: PulsePod[]): NamespaceRow[] {
  const rows = new Map<string, NamespaceRow>()
  for (const p of pods) {
    const ns = p.metadata.namespace ?? '(cluster)'
    let row = rows.get(ns)
    if (!row) {
      row = { namespace: ns, pods: 0, running: 0, attention: 0, restarts: 0, cpuReq: 0, memReq: 0 }
      rows.set(ns, row)
    }
    row.pods++
    const phase = p.status?.phase
    if (phase === 'Running') row.running++
    if (podNeedsAttention(p)) row.attention++
    for (const c of p.status?.containerStatuses ?? []) row.restarts += c.restartCount ?? 0
    if (isActivePod(p)) {
      const r = podResources(p)
      row.cpuReq += r.cpuReq
      row.memReq += r.memReq
    }
  }
  return [...rows.values()].sort((a, b) => b.attention - a.attention || b.pods - a.pods || a.namespace.localeCompare(b.namespace))
}

function podNeedsAttention(p: PulsePod): boolean {
  const phase = p.status?.phase
  if (phase === 'Pending' || phase === 'Failed' || phase === 'Unknown') return true
  if ((p.status?.containerStatuses ?? []).some((c) => WAITING_BAD.has(c.state?.waiting?.reason ?? ''))) return true
  if (phase === 'Running') {
    const ready = (p.status?.conditions ?? []).find((c) => c.type === 'Ready')
    if (ready && ready.status !== 'True') return true
  }
  return false
}

const WAITING_BAD = new Set(['CrashLoopBackOff', 'ImagePullBackOff', 'ErrImagePull', 'CreateContainerConfigError', 'CreateContainerError', 'InvalidImageName'])

/* ─────────── restarts ─────────── */

export interface RestartRow {
  pod: string
  namespace?: string
  container: string
  restarts: number
  /** Why it last stopped (`OOMKilled`, `Error`) or why it is waiting now. */
  reason?: string
  since?: string
}

/** The containers that restart most — the churn a pod phase never shows. */
export function restartLeaders(pods: PulsePod[], limit: number): RestartRow[] {
  const rows: RestartRow[] = []
  for (const p of pods) {
    for (const c of p.status?.containerStatuses ?? []) {
      const n = c.restartCount ?? 0
      if (n <= 0) continue
      rows.push({
        pod: p.metadata.name,
        namespace: p.metadata.namespace,
        container: c.name ?? '—',
        restarts: n,
        reason: c.state?.waiting?.reason || c.lastState?.terminated?.reason,
        since: c.lastState?.terminated?.finishedAt,
      })
    }
  }
  return rows.sort((a, b) => b.restarts - a.restarts || a.pod.localeCompare(b.pod)).slice(0, limit)
}

/* ─────────── workloads ─────────── */

export interface WorkloadRow {
  /** Platform section the row links to. */
  section: string
  label: string
  total: number
  healthy: number
  /** What "healthy" means for the kind, in a few words. */
  healthyLabel: string
  /** Objects that are not healthy, for the row's tooltip and links. */
  unhealthy: ObjectRef[]
}

/**
 * Health per workload kind. Scaled to zero counts as healthy (nothing is
 * expected to run) — the same rule the health checks apply, so the two never
 * disagree on one page.
 */
export function workloadRows(input: {
  deployments?: PulseWorkload[]
  statefulSets?: PulseWorkload[]
  daemonSets?: PulseWorkload[]
  jobs?: PulseWorkload[]
  cronJobs?: PulseWorkload[]
}): WorkloadRow[] {
  const replicas = (section: string, label: string, kind: string, list: PulseWorkload[] | undefined): WorkloadRow | null => {
    if (!list) return null
    const unhealthy = list.filter((w) => (w.status?.readyReplicas ?? 0) < (w.spec?.replicas ?? 0))
    return {
      section,
      label,
      total: list.length,
      healthy: list.length - unhealthy.length,
      healthyLabel: 'at desired replicas',
      unhealthy: unhealthy.map((w) => ({
        kind,
        name: w.metadata.name,
        namespace: w.metadata.namespace,
        note: `${w.status?.readyReplicas ?? 0}/${w.spec?.replicas ?? 0} ready`,
      })),
    }
  }
  const rows: Array<WorkloadRow | null> = [
    replicas('deployments', 'Deployments', 'deployments.apps', input.deployments),
    replicas('statefulsets', 'StatefulSets', 'statefulsets.apps', input.statefulSets),
  ]
  if (input.daemonSets) {
    const unhealthy = input.daemonSets.filter((d) => (d.status?.numberReady ?? 0) < (d.status?.desiredNumberScheduled ?? 0))
    rows.push({
      section: 'daemonsets',
      label: 'DaemonSets',
      total: input.daemonSets.length,
      healthy: input.daemonSets.length - unhealthy.length,
      healthyLabel: 'ready on every node',
      unhealthy: unhealthy.map((d) => ({
        kind: 'daemonsets.apps',
        name: d.metadata.name,
        namespace: d.metadata.namespace,
        note: `${d.status?.numberReady ?? 0}/${d.status?.desiredNumberScheduled ?? 0} ready`,
      })),
    })
  }
  if (input.jobs) {
    const failed = input.jobs.filter(isFailedJob)
    rows.push({
      section: 'jobs',
      label: 'Jobs',
      total: input.jobs.length,
      healthy: input.jobs.length - failed.length,
      healthyLabel: 'succeeded or running',
      unhealthy: failed.map((j) => ({ kind: 'jobs.batch', name: j.metadata.name, namespace: j.metadata.namespace, note: 'failed' })),
    })
  }
  if (input.cronJobs) {
    const suspended = input.cronJobs.filter((c) => c.spec?.suspend === true)
    rows.push({
      section: 'cronjobs',
      label: 'CronJobs',
      total: input.cronJobs.length,
      healthy: input.cronJobs.length - suspended.length,
      healthyLabel: 'scheduling (not suspended)',
      unhealthy: suspended.map((c) => ({ kind: 'cronjobs.batch', name: c.metadata.name, namespace: c.metadata.namespace, note: 'suspended' })),
    })
  }
  return rows.filter((r): r is WorkloadRow => r !== null)
}

export function isFailedJob(j: PulseWorkload): boolean {
  return (j.status?.failed ?? 0) > 0 && !(j.status?.succeeded ?? 0)
}

/* ─────────── pod phases ─────────── */

export type PodPhase = 'Running' | 'Pending' | 'Succeeded' | 'Failed' | 'Unknown'

export function podPhases(pods: PulsePod[]): Record<PodPhase, number> {
  const out: Record<PodPhase, number> = { Running: 0, Pending: 0, Succeeded: 0, Failed: 0, Unknown: 0 }
  for (const p of pods) {
    const phase = p.status?.phase ?? 'Unknown'
    if (phase in out) out[phase as PodPhase]++
    else out.Unknown++
  }
  return out
}

/* ─────────── health checks ─────────── */

export type Severity = 'critical' | 'warning'

export interface HealthCheck {
  id: string
  label: string
  severity: Severity
  /** What the signal means and what it usually indicates. */
  hint: string
  items: ObjectRef[]
}

/** Restart count at which churn stops being noise. */
export const RESTART_CHURN_THRESHOLD = 5

/**
 * Every check the dashboard runs, failing or not, in a stable order. The view
 * shows failing checks with their objects and folds the passing ones into a
 * line, so a healthy cluster is one short card rather than sixteen zeros.
 *
 * A crash-looping container, a pod failing readiness and an OOMKill all leave
 * the pod `Running` — the container statuses are where they show, and those
 * are on the pods the dashboard already holds.
 */
export function healthChecks(input: {
  nodes: PulseNode[]
  pods?: PulsePod[]
  deployments?: PulseWorkload[]
  statefulSets?: PulseWorkload[]
  jobs?: PulseWorkload[]
  pvcs?: PulsePvc[]
  serverVersion?: string
}): HealthCheck[] {
  const nodeRef = (n: PulseNode, note?: string): ObjectRef => ({ kind: 'nodes', name: n.metadata.name, note })
  const podRef = (p: PulsePod, note?: string): ObjectRef => ({ kind: 'pods', name: p.metadata.name, namespace: p.metadata.namespace, note })
  const withCondition = (type: string) =>
    input.nodes.filter((n) => (n.status?.conditions ?? []).some((c) => c.type === type && c.status === 'True')).map((n) => nodeRef(n))

  const crashLoop = new Map<string, ObjectRef>()
  const imagePull = new Map<string, ObjectRef>()
  const configErr = new Map<string, ObjectRef>()
  const oom = new Map<string, ObjectRef>()
  const churn = new Map<string, ObjectRef>()
  const notReady: ObjectRef[] = []
  const pending: ObjectRef[] = []
  const failed: ObjectRef[] = []
  for (const p of input.pods ?? []) {
    const key = `${p.metadata.namespace ?? ''}/${p.metadata.name}`
    const phase = p.status?.phase
    if (phase === 'Pending') pending.push(podRef(p))
    if (phase === 'Failed') failed.push(podRef(p))
    for (const c of p.status?.containerStatuses ?? []) {
      const waiting = c.state?.waiting?.reason ?? ''
      if (waiting === 'CrashLoopBackOff') crashLoop.set(key, podRef(p, c.name))
      if (waiting === 'ImagePullBackOff' || waiting === 'ErrImagePull' || waiting === 'InvalidImageName') imagePull.set(key, podRef(p, waiting))
      if (waiting === 'CreateContainerConfigError' || waiting === 'CreateContainerError') configErr.set(key, podRef(p, waiting))
      if (c.lastState?.terminated?.reason === 'OOMKilled') oom.set(key, podRef(p, c.name))
      if ((c.restartCount ?? 0) >= RESTART_CHURN_THRESHOLD) {
        const prev = churn.get(key)
        const n = c.restartCount ?? 0
        if (!prev || Number(prev.note?.split(' ')[0]) < n) churn.set(key, podRef(p, `${n} restarts`))
      }
    }
    // A completed Job pod is legitimately not Ready — only Running pods count.
    if (phase === 'Running') {
      const ready = (p.status?.conditions ?? []).find((c) => c.type === 'Ready')
      if (ready && ready.status !== 'True') notReady.push(podRef(p))
    }
  }

  const under: ObjectRef[] = []
  for (const [kind, list] of [['deployments.apps', input.deployments], ['statefulsets.apps', input.statefulSets]] as const) {
    for (const w of list ?? []) {
      const desired = w.spec?.replicas ?? 0
      const ready = w.status?.readyReplicas ?? 0
      if (desired > 0 && ready < desired) {
        under.push({ kind, name: w.metadata.name, namespace: w.metadata.namespace, note: `${ready}/${desired}` })
      }
    }
  }

  const control = minorOf(input.serverVersion)
  const skew = control === null ? [] : input.nodes
    .filter((n) => {
      const m = minorOf(n.status?.nodeInfo?.kubeletVersion)
      return m !== null && m !== control
    })
    .map((n) => nodeRef(n, n.status?.nodeInfo?.kubeletVersion))

  const checks: HealthCheck[] = [
    {
      id: 'node-not-ready',
      label: 'Not-ready nodes',
      severity: 'critical',
      hint: 'The kubelet is not reporting Ready. Pods on these nodes are not being scheduled or are being evicted.',
      items: input.nodes.filter((n) => !isNodeReady(n)).map((n) => nodeRef(n)),
    },
    {
      id: 'crash-loop',
      label: 'Crash looping',
      severity: 'critical',
      hint: 'Containers in CrashLoopBackOff. The pod phase stays Running, so these never count as failed pods.',
      items: [...crashLoop.values()],
    },
    {
      id: 'image-pull',
      label: 'Image pull failing',
      severity: 'critical',
      hint: 'A missing tag, a private registry without a pull secret, or a registry the node does not trust.',
      items: [...imagePull.values()],
    },
    {
      id: 'config-error',
      label: 'Container config errors',
      severity: 'critical',
      hint: 'The container cannot be created — usually a missing ConfigMap, Secret or key it mounts or reads.',
      items: [...configErr.values()],
    },
    {
      id: 'oom',
      label: 'OOMKilled',
      severity: 'critical',
      hint: 'The last exit was OOMKilled: the memory limit is below what the process needs.',
      items: [...oom.values()],
    },
    {
      id: 'pod-failed',
      label: 'Failed pods',
      severity: 'critical',
      hint: 'Terminated without success and not restarted. They stay until deleted or fixed.',
      items: failed,
    },
    {
      id: 'job-failed',
      label: 'Failed jobs',
      severity: 'critical',
      hint: 'Jobs with a failed pod and no success — a migration, backup or batch run that did not complete.',
      items: (input.jobs ?? []).filter(isFailedJob).map((j) => ({ kind: 'jobs.batch', name: j.metadata.name, namespace: j.metadata.namespace })),
    },
    {
      id: 'memory-pressure',
      label: 'Memory pressure',
      severity: 'warning',
      hint: 'The kubelet is reclaiming memory and will evict the lowest-priority pods on these nodes.',
      items: withCondition('MemoryPressure'),
    },
    {
      id: 'disk-pressure',
      label: 'Disk pressure',
      severity: 'warning',
      hint: 'Image garbage collection is running; new image pulls on these nodes will fail.',
      items: withCondition('DiskPressure'),
    },
    {
      id: 'pid-pressure',
      label: 'PID pressure',
      severity: 'warning',
      hint: 'These nodes are near their process limit and cannot start new containers.',
      items: withCondition('PIDPressure'),
    },
    {
      id: 'pod-pending',
      label: 'Pending pods',
      severity: 'warning',
      hint: 'Admitted but not placed — no node fits the request, or a volume cannot be attached.',
      items: pending,
    },
    {
      id: 'not-ready',
      label: 'Running, not ready',
      severity: 'warning',
      hint: 'Failing a readiness probe, so these pods receive no Service traffic.',
      items: notReady,
    },
    {
      id: 'restart-churn',
      label: 'Restart churn',
      severity: 'warning',
      hint: `Containers with ${RESTART_CHURN_THRESHOLD} or more restarts — often a probe that is too tight.`,
      items: [...churn.values()],
    },
    {
      id: 'under-replicated',
      label: 'Under-replicated',
      severity: 'warning',
      hint: 'Deployments and StatefulSets with fewer ready replicas than desired — degraded, still serving.',
      items: under,
    },
    {
      id: 'pvc-unbound',
      label: 'Unbound volume claims',
      severity: 'warning',
      hint: 'No matching volume, a missing StorageClass, or the CSI driver’s attach limit reached.',
      items: (input.pvcs ?? [])
        .filter((p) => p.status?.phase !== 'Bound')
        .map((p) => ({ kind: 'persistentvolumeclaims', name: p.metadata.name, namespace: p.metadata.namespace, note: p.status?.phase })),
    },
    {
      id: 'cordoned',
      label: 'Cordoned nodes',
      severity: 'warning',
      hint: 'Marked unschedulable. Expected during an upgrade or drain; otherwise capacity is missing.',
      items: input.nodes.filter((n) => n.spec?.unschedulable === true).map((n) => nodeRef(n)),
    },
    {
      id: 'kubelet-skew',
      label: 'Kubelet version skew',
      severity: 'warning',
      hint: 'The kubelet minor version differs from the control plane — a half-finished upgrade or a stale node image.',
      items: skew,
    },
  ]
  return checks
}

/** `v1.37.0+abc` → 37. Null when the string is not a recognisable version. */
export function minorOf(v: string | undefined): number | null {
  const m = /^v?(\d+)\.(\d+)/.exec((v ?? '').trim())
  return m ? Number(m[2]) : null
}

/** Oldest namespace's creation time — the closest thing to the cluster's birthday. */
export function clusterCreated(namespaces: Array<{ metadata: Meta }> | undefined): string | undefined {
  let oldest: string | undefined
  for (const n of namespaces ?? []) {
    const t = n.metadata.creationTimestamp
    if (t && (!oldest || t < oldest)) oldest = t
  }
  return oldest
}
