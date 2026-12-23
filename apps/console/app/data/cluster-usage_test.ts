import { assertEquals } from 'jsr:@std/assert@1'
import { clusterUsage, NODE_USAGE_QUERIES } from './cluster-usage.ts'

const sample = (value: number) => [{ labels: {}, value }]

// The local Kind node, as measured on 2026-12-24.
const kindNode = { status: { allocatable: { cpu: '8', memory: '16496612Ki' } } }
const nodeExporter = {
  cpuUsed: sample(5.1),
  cpuTotal: sample(8),
  memUsed: sample(13_045_485_568),
  memTotal: sample(16_892_530_688),
}

Deno.test('a metrics API with no data falls back to node-exporter for CPU and memory', () => {
  // metrics-server registered but never ready: the list is empty, not absent.
  const u = clusterUsage([kindNode], [], nodeExporter)
  assertEquals(u.cpu, { used: 5.1, total: 8, source: 'node-exporter' })
  assertEquals(u.memory, { used: 13_045_485_568, total: 16_892_530_688, source: 'node-exporter' })
})

Deno.test('metrics-server wins whenever it answers', () => {
  const u = clusterUsage([kindNode], [{ usage: { cpu: '2500m', memory: '4Gi' } }], nodeExporter)
  assertEquals(u.cpu, { used: 2.5, total: 8, source: 'metrics-server' })
  assertEquals(u.memory, { used: 4 * 1024 ** 3, total: 16_496_612 * 1024, source: 'metrics-server' })
})

Deno.test('with neither source the gauges are omitted, never shown as zero', () => {
  assertEquals(clusterUsage([kindNode], []), { cpu: null, memory: null })
  // Prometheus up but node-exporter not scraped: empty vectors.
  assertEquals(clusterUsage([kindNode], [], { cpuUsed: [], cpuTotal: [], memUsed: [], memTotal: [] }), {
    cpu: null,
    memory: null,
  })
  // A usage with no capacity to divide by is not a gauge.
  assertEquals(clusterUsage([], [], { ...nodeExporter, cpuTotal: sample(0), memTotal: [] }), {
    cpu: null,
    memory: null,
  })
})

Deno.test('each dimension falls back on its own', () => {
  // Nodes not listed yet (no allocatable) while node-exporter has both.
  const u = clusterUsage([], [{ usage: { cpu: '1', memory: '1Gi' } }], nodeExporter)
  assertEquals(u.cpu?.source, 'node-exporter')
  assertEquals(u.memory?.source, 'node-exporter')
})

Deno.test('node-exporter queries count each node once and leave idle time out', () => {
  for (const q of [NODE_USAGE_QUERIES.cpuUsed, NODE_USAGE_QUERIES.memUsed, NODE_USAGE_QUERIES.memTotal]) {
    assertEquals(q.includes('max by (instance)'), true, q)
  }
  assertEquals(NODE_USAGE_QUERIES.cpuUsed.includes('mode!~"idle|iowait|steal"'), true)
  assertEquals(NODE_USAGE_QUERIES.cpuTotal.includes('count by (instance, cpu)'), true)
})
