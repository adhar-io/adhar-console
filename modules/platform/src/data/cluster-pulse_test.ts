import { assertEquals } from 'jsr:@std/assert@1'
import {
  capacityOf,
  clusterCreated,
  healthChecks,
  namespaceRows,
  nodeRows,
  podResources,
  type PulseNode,
  type PulsePod,
  restartLeaders,
  workloadRows,
} from './cluster-pulse.ts'

const node = (name: string, opts: { ready?: boolean; cordoned?: boolean; kubelet?: string; role?: string; pressure?: string } = {}): PulseNode => ({
  metadata: { name, labels: opts.role ? { [`node-role.kubernetes.io/${opts.role}`]: '' } : {} },
  spec: { unschedulable: opts.cordoned },
  status: {
    allocatable: { cpu: '4', memory: '8Gi', pods: '110' },
    conditions: [
      { type: 'Ready', status: opts.ready === false ? 'False' : 'True' },
      ...(opts.pressure ? [{ type: opts.pressure, status: 'True' }] : []),
    ],
    nodeInfo: { kubeletVersion: opts.kubelet ?? 'v1.31.2' },
  },
})

const pod = (name: string, opts: {
  ns?: string
  node?: string
  phase?: string
  cpu?: string
  mem?: string
  cpuLim?: string
  initCpu?: string
  restarts?: number
  waiting?: string
  lastTerminated?: string
  ready?: boolean
} = {}): PulsePod => ({
  metadata: { name, namespace: opts.ns ?? 'apps' },
  spec: {
    nodeName: opts.node ?? 'n1',
    containers: [{ name: 'app', resources: { requests: { cpu: opts.cpu ?? '0', memory: opts.mem ?? '0' }, limits: { cpu: opts.cpuLim ?? '0' } } }],
    initContainers: opts.initCpu ? [{ name: 'init', resources: { requests: { cpu: opts.initCpu } } }] : [],
  },
  status: {
    phase: opts.phase ?? 'Running',
    conditions: [{ type: 'Ready', status: opts.ready === false ? 'False' : 'True' }],
    containerStatuses: [{
      name: 'app',
      restartCount: opts.restarts ?? 0,
      state: opts.waiting ? { waiting: { reason: opts.waiting } } : {},
      lastState: opts.lastTerminated ? { terminated: { reason: opts.lastTerminated } } : {},
    }],
  },
})

Deno.test('podResources takes the larger of summed containers and the largest init container', () => {
  assertEquals(podResources(pod('a', { cpu: '250m' })).cpuReq, 0.25)
  assertEquals(podResources(pod('a', { cpu: '250m', initCpu: '1' })).cpuReq, 1)
})

Deno.test('capacityOf counts only active pods and reports usage only with a sample', () => {
  const cap = capacityOf(
    [node('n1'), node('n2')],
    [pod('a', { cpu: '500m', mem: '1Gi', cpuLim: '2' }), pod('done', { cpu: '3', phase: 'Succeeded' })],
  )
  assertEquals(cap.cpu.allocatable, 8)
  assertEquals(cap.cpu.requested, 0.5)
  assertEquals(cap.cpu.limits, 2)
  assertEquals(cap.cpu.used, undefined)
  assertEquals(cap.memory.requested, 1024 ** 3)
  assertEquals(cap.pods, { allocatable: 220, count: 1 })

  const live = capacityOf([node('n1')], [], [{ metadata: { name: 'n1' }, usage: { cpu: '1500m', memory: '2Gi' } }])
  assertEquals(live.cpu.used, 1.5)
})

Deno.test('nodeRows puts unhealthy nodes first and splits requests per node', () => {
  const rows = nodeRows(
    [node('a'), node('b', { ready: false }), node('c', { role: 'control-plane', pressure: 'DiskPressure' })],
    [pod('p1', { node: 'a', cpu: '2' }), pod('p2', { node: 'c', cpu: '1' })],
  )
  assertEquals(rows.map((r) => r.name), ['b', 'a', 'c'])
  assertEquals(rows[1].cpu.requested, 2)
  assertEquals(rows[2].roles, ['control-plane'])
  assertEquals(rows[2].pressure, ['DiskPressure'])
  assertEquals(rows[0].roles, ['worker'])
})

Deno.test('healthChecks finds failures hidden inside Running pods', () => {
  const checks = healthChecks({
    nodes: [node('n1'), node('old', { kubelet: 'v1.29.0', cordoned: true })],
    pods: [
      pod('crash', { waiting: 'CrashLoopBackOff', restarts: 9 }),
      pod('pull', { waiting: 'ImagePullBackOff' }),
      pod('oom', { lastTerminated: 'OOMKilled' }),
      pod('slow', { ready: false }),
      pod('job-pod', { phase: 'Succeeded', ready: false }),
    ],
    deployments: [
      { metadata: { name: 'web', namespace: 'apps' }, spec: { replicas: 3 }, status: { readyReplicas: 1 } },
      { metadata: { name: 'idle', namespace: 'apps' }, spec: { replicas: 0 }, status: {} },
    ],
    serverVersion: 'v1.31.2',
  })
  const failing = Object.fromEntries(checks.filter((c) => c.items.length).map((c) => [c.id, c.items.map((i) => i.note ? `${i.name}:${i.note}` : i.name)]))
  assertEquals(failing, {
    'crash-loop': ['crash:app'],
    'image-pull': ['pull:ImagePullBackOff'],
    oom: ['oom:app'],
    'not-ready': ['slow'],
    'restart-churn': ['crash:9 restarts'],
    'under-replicated': ['web:1/3'],
    cordoned: ['old'],
    'kubelet-skew': ['old:v1.29.0'],
  })
  assertEquals(checks.length, 17)
})

Deno.test('namespaceRows sorts by attention, then size', () => {
  const rows = namespaceRows([
    pod('a', { ns: 'big' }),
    pod('b', { ns: 'big' }),
    pod('c', { ns: 'small', phase: 'Pending' }),
  ])
  assertEquals(rows.map((r) => [r.namespace, r.pods, r.attention]), [['small', 1, 1], ['big', 2, 0]])
})

Deno.test('restartLeaders ranks containers and carries the reason', () => {
  const rows = restartLeaders([pod('a', { restarts: 2 }), pod('b', { restarts: 7, lastTerminated: 'OOMKilled' }), pod('c')], 5)
  assertEquals(rows.map((r) => [r.pod, r.restarts, r.reason]), [['b', 7, 'OOMKilled'], ['a', 2, undefined]])
})

Deno.test('workloadRows skips kinds that did not load and treats scaled-to-zero as healthy', () => {
  const rows = workloadRows({
    deployments: [
      { metadata: { name: 'web' }, spec: { replicas: 2 }, status: { readyReplicas: 2 } },
      { metadata: { name: 'zero' }, spec: { replicas: 0 } },
    ],
    jobs: [{ metadata: { name: 'migrate' }, status: { failed: 1 } }],
    cronJobs: [{ metadata: { name: 'nightly' }, spec: { suspend: true } }],
  })
  assertEquals(rows.map((r) => [r.label, r.healthy, r.total]), [['Deployments', 2, 2], ['Jobs', 0, 1], ['CronJobs', 0, 1]])
})

Deno.test('clusterCreated is the oldest namespace', () => {
  assertEquals(
    clusterCreated([
      { metadata: { name: 'b', creationTimestamp: '2026-03-01T00:00:00Z' } },
      { metadata: { name: 'kube-system', creationTimestamp: '2025-11-20T00:00:00Z' } },
    ]),
    '2025-11-20T00:00:00Z',
  )
})
