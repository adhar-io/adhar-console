import type { PromSample } from './prom-instant.ts'
import { parseBytes, parseCpu } from './quantity.ts'

/**
 * Cluster-wide CPU and memory in use, from whichever source can answer.
 *
 * metrics-server (`metrics.k8s.io`) is the first choice: it is what
 * `kubectl top` reads and it measures against what the scheduler can
 * allocate. It gets its numbers by asking every kubelet for
 * `/metrics/resource`, and a busy kubelet is slow to answer: on a local Kind
 * node carrying the whole platform it took 47 s while metrics-server gives up
 * at 25 s, so the API had no data and the Overview's CPU and Memory gauges
 * disappeared without a word (2026-12-24).
 *
 * node-exporter reads `/proc` on each node and stays cheap under load, so its
 * series in Prometheus are the fallback. They describe the whole machine
 * (its CPUs and MemTotal), not the allocatable share, which is why the source
 * is carried along and shown.
 */

/**
 * Deduplicated per node (`max by (instance)`), like the storage queries: a
 * second scrape job over the same exporter must not double the cluster.
 */
export const NODE_USAGE_QUERIES = {
  cpuUsed:
    'sum(max by (instance) (sum by (instance, job) (rate(node_cpu_seconds_total{mode!~"idle|iowait|steal"}[5m]))))',
  cpuTotal: 'count(count by (instance, cpu) (node_cpu_seconds_total{mode="idle"}))',
  memUsed: 'sum(max by (instance) (node_memory_MemTotal_bytes - node_memory_MemAvailable_bytes))',
  memTotal: 'sum(max by (instance) (node_memory_MemTotal_bytes))',
} as const

export type NodeUsageSamples = Partial<Record<keyof typeof NODE_USAGE_QUERIES, PromSample[]>>

export type UsageSource = 'metrics-server' | 'node-exporter'

export interface UsageDimension {
  used: number
  total: number
  source: UsageSource
}

export interface ClusterUsage {
  cpu: UsageDimension | null
  memory: UsageDimension | null
}

interface NodeLike {
  status?: { allocatable?: Record<string, string> }
}

interface NodeMetricLike {
  usage?: { cpu?: string; memory?: string }
}

const first = (v: PromSample[] | undefined): number | null => {
  const n = v?.[0]?.value
  return typeof n === 'number' && Number.isFinite(n) ? n : null
}

function fromMetricsServer(
  nodes: NodeLike[],
  metrics: NodeMetricLike[],
  allocatable: (n: NodeLike) => number,
  usage: (m: NodeMetricLike) => number,
): UsageDimension | null {
  if (metrics.length === 0) return null
  const total = nodes.reduce((s, n) => s + allocatable(n), 0)
  if (total <= 0) return null
  return { used: metrics.reduce((s, m) => s + usage(m), 0), total, source: 'metrics-server' }
}

function fromNodeExporter(used: number | null, total: number | null): UsageDimension | null {
  if (used == null || total == null || total <= 0) return null
  return { used, total, source: 'node-exporter' }
}

export function clusterUsage(
  nodes: NodeLike[],
  nodeMetrics: NodeMetricLike[],
  prom?: NodeUsageSamples,
): ClusterUsage {
  return {
    cpu:
      fromMetricsServer(nodes, nodeMetrics, (n) => parseCpu(n.status?.allocatable?.cpu), (m) => parseCpu(m.usage?.cpu)) ??
        fromNodeExporter(first(prom?.cpuUsed), first(prom?.cpuTotal)),
    memory:
      fromMetricsServer(
        nodes,
        nodeMetrics,
        (n) => parseBytes(n.status?.allocatable?.memory),
        (m) => parseBytes(m.usage?.memory),
      ) ?? fromNodeExporter(first(prom?.memUsed), first(prom?.memTotal)),
  }
}

/** Tooltip for a gauge read from the fallback, so the number is never mistaken for `kubectl top`. */
export const NODE_EXPORTER_DETAIL =
  'metrics-server (metrics.k8s.io) has no data — usually a kubelet too busy to answer it in time — so this is read from node-exporter through Prometheus, against the whole machine rather than its allocatable share.'
