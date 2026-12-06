import type { KubeObject, Pod } from '@adhar/api-clients/k8s'
import { cellText, conditionTimeline, deriveStatus, type PrinterColumn } from './explore.ts'

/**
 * What Platform's drawers tell Adhar AI, and how they word the approval card
 * for what it asks to do (see `useAssistReadable` / `useAssistAction`).
 *
 * Pure so the risk and wording rules are tested; the drawers pass in what
 * they already hold and reuse their own mutations for the work.
 */

export type Risk = 'read' | 'write' | 'destructive'

const clip = (s: string | undefined, n = 240) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s)

/* ─────────── Pod ─────────── */

type PodLike = Pick<Pod, 'metadata' | 'spec' | 'status'>

/** The pod's controller (ReplicaSet, StatefulSet, Job, Node for a static pod…), if any. */
export function podController(pod: PodLike): { kind: string; name: string } | undefined {
  const o = pod.metadata.ownerReferences?.find((r) => r.controller) ?? pod.metadata.ownerReferences?.[0]
  return o ? { kind: o.kind, name: o.name } : undefined
}

/** One container's state in a few words: `running`, `waiting: CrashLoopBackOff`, `terminated: Error (exit 1)`. */
function stateText(state: Record<string, unknown> | undefined): string | undefined {
  const [name, data] = Object.entries(state ?? {})[0] ?? []
  if (!name) return undefined
  const d = (data ?? {}) as { reason?: string; exitCode?: number }
  const why = [d.reason, typeof d.exitCode === 'number' ? `exit ${d.exitCode}` : undefined].filter(Boolean).join(', ')
  return why ? `${name}: ${why}` : name
}

/** The pod open in the drawer, as the agent should see it — no env values, no secrets. */
export function podFacts(pod: PodLike) {
  const statusOf = (list: Pod['status']['containerStatuses'], name: string) => list?.find((s) => s.name === name)
  const container = (init: boolean) => (c: Pod['spec']['containers'][number]) => {
    const s = statusOf(init ? pod.status.initContainerStatuses : pod.status.containerStatuses, c.name)
    return {
      name: c.name,
      image: c.image,
      ready: s?.ready ?? false,
      restarts: s?.restartCount ?? 0,
      state: stateText(s?.state),
      lastState: stateText(s?.lastState),
      ...(init ? { init: true } : {}),
    }
  }
  const containers = [...(pod.spec.initContainers ?? []).map(container(true)), ...pod.spec.containers.map(container(false))]
  const owner = podController(pod)
  return {
    pod: `${pod.metadata.namespace ?? ''}/${pod.metadata.name}`,
    phase: pod.status.phase,
    reason: pod.status.reason,
    message: clip(pod.status.message),
    node: pod.spec.nodeName,
    podIP: pod.status.podIP,
    qosClass: pod.status.qosClass,
    owner: owner ? `${owner.kind}/${owner.name}` : undefined,
    restarts: containers.reduce((n, c) => n + c.restarts, 0),
    containers,
    // Only the conditions that are not True explain anything.
    failingConditions: (pod.status.conditions ?? [])
      .filter((c) => c.status !== 'True')
      .map((c) => ({ type: c.type, status: c.status, reason: c.reason, message: clip(c.message, 200) })),
    started: pod.status.startTime,
  }
}

/**
 * Deleting a pod its controller re-creates is a restart; deleting a pod
 * nothing owns removes it for good.
 */
export function podDeleteRisk(pod: PodLike): Risk {
  return podController(pod) ? 'write' : 'destructive'
}

/** "Delete pod shop/checkout-7d9c — its ReplicaSet checkout-7d9c will start a replacement." */
export function podDeleteSummary(pod: PodLike, mode: 'restart' | 'delete'): string {
  const ref = `${pod.metadata.namespace ?? ''}/${pod.metadata.name}`
  const owner = podController(pod)
  const verb = mode === 'restart' ? 'Restart pod' : 'Delete pod'
  if (!owner) return `${verb} ${ref} — nothing owns it, so it is gone for good and will not come back.`
  if (owner.kind === 'Node') return `${verb} ${ref} — a static pod; the kubelet on ${owner.name} re-creates its mirror.`
  if (owner.kind === 'Job') return `${verb} ${ref} — its Job ${owner.name} starts a new pod if the job is not finished; work in progress is lost.`
  return `${verb} ${ref} — its ${owner.kind} ${owner.name} will start a replacement${mode === 'restart' ? '' : ' (a brief gap if it is the only replica)'}.`
}

/* ─────────── Any object (Explore) ─────────── */

interface KindLike {
  group: string
  version: string
  kind: string
  name: string
  namespaced: boolean
}

/**
 * The object open in the Explore drawer. Deliberately metadata only: a
 * Secret's values (and the last-applied annotation, which carries them) never
 * leave the page.
 */
export function exploreFacts(obj: KubeObject, kind: KindLike, printer?: { columns: PrinterColumn[]; cells?: unknown[] }) {
  const m = obj.metadata
  const status = deriveStatus(obj)
  const isSecret = kind.group === '' && kind.name === 'secrets'
  const summary: Record<string, string> = {}
  for (const c of printer?.columns ?? []) {
    const v = cellText(printer?.cells?.[c.index])
    if (v) summary[c.name] = v
  }
  const meta = m as KubeObject['metadata'] & { finalizers?: string[]; deletionTimestamp?: string }
  return {
    kind: kind.kind,
    apiVersion: kind.group ? `${kind.group}/${kind.version}` : kind.version,
    namespace: kind.namespaced ? m.namespace : undefined,
    name: m.name,
    status: status ? { text: status.text, tone: status.tone, detail: clip(status.detail) } : undefined,
    summary: Object.keys(summary).length ? summary : undefined,
    conditions: conditionTimeline(obj).slice(0, 8).map((c) => ({ type: c.type, status: c.status, reason: c.reason, message: clip(c.message, 200) })),
    owners: m.ownerReferences?.map((o) => `${o.kind}/${o.name}`),
    labels: m.labels,
    finalizers: meta.finalizers,
    terminatingSince: meta.deletionTimestamp,
    created: m.creationTimestamp,
    ...(isSecret ? { dataKeys: Object.keys({ ...((obj as { data?: object }).data ?? {}), ...((obj as { stringData?: object }).stringData ?? {}) }) } : {}),
  }
}

/** What deleting this object takes with it — the line on the approval card. */
export function exploreDeleteSummary(obj: KubeObject, kind: KindLike): string {
  const m = obj.metadata as KubeObject['metadata'] & { finalizers?: string[]; deletionTimestamp?: string }
  const ref = `${kind.kind} ${kind.namespaced && m.namespace ? `${m.namespace}/` : ''}${m.name}`
  if (m.deletionTimestamp) return `Delete ${ref} — it is already terminating; this only asks again.`
  const parts = [`Delete ${ref}`]
  if (kind.group === '' && kind.name === 'namespaces') parts.push('every object in the namespace is deleted with it')
  else if (kind.group === 'apiextensions.k8s.io' && kind.name === 'customresourcedefinitions') parts.push('every custom resource of that kind, in every namespace, is deleted with it')
  else if (kind.group === '' && kind.name === 'persistentvolumeclaims') parts.push("its volume's data may be lost, depending on the reclaim policy")
  else {
    const owner = m.ownerReferences?.find((o) => (o as { controller?: boolean }).controller)
    parts.push(owner ? `its ${owner.kind} ${owner.name} will likely re-create it` : 'foreground deletion: objects it owns are removed first')
  }
  if (m.finalizers?.length) parts.push(`it stays Terminating until ${m.finalizers.join(', ')} finish`)
  return `${parts.join(' — ')}. This cannot be undone.`
}

/**
 * Let React commit a state change (a tab switch, a drawer opening) before an
 * action returns, so what it mounts is on screen — and registered — by the
 * time the assistant's next step reads the page.
 */
export function afterRender(ms = 80): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
