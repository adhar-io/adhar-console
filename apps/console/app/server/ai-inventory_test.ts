import { assertEquals } from 'jsr:@std/assert@1'
import { buildAiInventory, type InventoryInput, STUCK_AFTER_MS, type XrObject } from './ai-inventory.ts'

const NOW = Date.parse('2026-12-17T12:00:00Z')
const ago = (ms: number) => new Date(NOW - ms).toISOString()
const cond = (type: string, status: string, reason = '', message = '') => ({ type, status, reason, message })

function model(name: string, servedNames: string[], conditions: unknown[], created = ago(60 * 60_000)): XrObject {
  return {
    metadata: { name, namespace: 'models', creationTimestamp: created },
    spec: { parameters: { servedNames, displayName: `${name} display` } },
    status: { servedNames, engine: 'vllm', conditions },
  }
}

function workload(name: string, conditions: unknown[], created = ago(60 * 60_000)): XrObject {
  return {
    metadata: { name: `wl-${name}`, namespace: 'shop-dev', creationTimestamp: created },
    spec: { parameters: { name, team: 'web', project: 'shop', environment: 'dev' } },
    status: { modelsSummary: 'local/qwen', conditions },
  }
}

const READY = [cond('Synced', 'True'), cond('Ready', 'True')]

const base: InventoryInput = {
  gatewayModels: ['claude-sonnet', 'local/qwen'],
  defaultModel: 'claude-sonnet',
  fallbackModel: 'claude-haiku',
  consoleAgents: [{ id: 'sre', name: 'SRE', description: 'Diagnoses the cluster' }, { id: 'adhar-ai', name: 'Adhar AI', delegated: true }],
  servedModels: [model('qwen', ['local/qwen'], READY)],
  workloads: [workload('triage', READY)],
}

Deno.test('every model and agent is listed, the default first and the fallback marked even off the allowlist', () => {
  const { inventory, signals } = buildAiInventory(base, NOW)
  assertEquals(inventory.models.map((m) => [m.name, m.via, m.role ?? '', m.servedBy ?? '', m.state ?? '']), [
    ['claude-sonnet', 'gateway', 'default', '', ''],
    ['claude-haiku', 'gateway', 'fallback', '', ''],
    ['local/qwen', 'gateway', '', 'models/qwen', ''],
    ['local/qwen', 'served', '', '', 'ready'],
  ])
  assertEquals(inventory.agents.map((a) => [a.name, a.via, a.agentId ?? a.ref, a.state ?? '']), [
    ['SRE', 'console', 'sre', ''],
    ['Adhar AI', 'console', 'adhar-ai', ''],
    ['triage', 'workload', 'shop-dev/wl-triage', 'ready'],
  ])
  assertEquals(inventory.agents[2].description, 'team web · project shop · dev')
  assertEquals(inventory.agents[1].delegated, true)
  assertEquals(signals, [])
})

Deno.test('a failing model or agent workload is a high signal in the Models & agents area', () => {
  const failed = [cond('Synced', 'False', 'ReconcileError', 'cannot compose: no GPU node pool')]
  const { inventory, signals } = buildAiInventory({ ...base, servedModels: [model('qwen', ['local/qwen'], failed)], workloads: [workload('triage', failed)] }, NOW)
  assertEquals(inventory.models.find((m) => m.via === 'served')?.state, 'failed')
  assertEquals(signals.map((s) => [s.area, s.severity, s.title, s.href]), [
    ['models', 'high', 'Model local/qwen is failing', '/platform?section=models'],
    ['models', 'high', 'Agent workload triage is failing', '/platform?section=agent-workloads'],
  ])
  assertEquals(signals[0].description?.includes('no GPU node pool'), true)
})

Deno.test('not ready is a signal only once it has been stuck, never while it is still provisioning', () => {
  const creating = [cond('Synced', 'True'), cond('Ready', 'False', 'Creating')]
  const fresh = buildAiInventory({ ...base, servedModels: [model('qwen', ['local/qwen'], creating, ago(STUCK_AFTER_MS - 60_000))], workloads: [] }, NOW)
  assertEquals(fresh.inventory.models.find((m) => m.via === 'served')?.state, 'waiting')
  assertEquals(fresh.signals, [])
  const stuck = buildAiInventory({ ...base, servedModels: [model('qwen', ['local/qwen'], creating, ago(STUCK_AFTER_MS + 60_000))], workloads: [] }, NOW)
  assertEquals(stuck.signals.map((s) => [s.severity, s.title]), [['medium', 'Model local/qwen is not ready']])
})

Deno.test('an unreadable source (no access, no CRD) contributes nothing rather than failing the page', () => {
  const { inventory, signals } = buildAiInventory({ ...base, servedModels: null, workloads: null }, NOW)
  assertEquals(inventory.models.map((m) => m.name), ['claude-sonnet', 'claude-haiku', 'local/qwen'])
  assertEquals(inventory.models.every((m) => m.via === 'gateway' && !m.servedBy), true)
  assertEquals(inventory.agents.map((a) => a.via), ['console', 'console'])
  assertEquals(signals, [])
})
