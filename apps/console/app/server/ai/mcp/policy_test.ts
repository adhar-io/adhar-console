import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { defaultMode, effectivePolicy, parsePolicyInput, PolicyStore, policyKey, type StoredPolicy } from './policy.ts'
import { handleMcp, type McpHandlerDeps } from './handlers.ts'
import { McpRegistry } from './registry.ts'
import { fakeMcp } from './fake_mcp_test_util.ts'
import { memoryAiStore } from '../history-store.ts'
import type { AiCaller } from '../caller.ts'
import type { AiAuditEvent } from '../audit.ts'

Deno.test('defaults from annotations: read-only auto, everything else approval', () => {
  assertEquals(defaultMode({ readOnlyHint: true }, true), { mode: 'auto', reason: 'read-only' })
  assertEquals(defaultMode({ readOnlyHint: true, destructiveHint: true }, true), { mode: 'approval', reason: 'destructive' })
  assertEquals(defaultMode({ destructiveHint: true }, true), { mode: 'approval', reason: 'destructive' })
  assertEquals(defaultMode({ readOnlyHint: false, destructiveHint: false }, true), { mode: 'approval', reason: 'write-or-unannotated' })
  assertEquals(defaultMode(undefined, true), { mode: 'approval', reason: 'write-or-unannotated' })
  // Annotations from a server not trusted for them cannot buy auto.
  assertEquals(defaultMode({ readOnlyHint: true }, false), { mode: 'approval', reason: 'untrusted-server' })
})

Deno.test('effective policy: admin override wins; server-wide switch disables', () => {
  const stored = new Map<string, StoredPolicy>()
  const dflt = effectivePolicy(stored, 's', 'read', { readOnlyHint: true }, true, true)
  assertEquals([dflt.enabled, dflt.mode, dflt.source, dflt.agents], [true, 'auto', 'default', ['*']])
  assertEquals(effectivePolicy(stored, 's', 'read', { readOnlyHint: true }, true, false).enabled, false)

  stored.set(policyKey('s', 'read'), { server: 's', tool: 'read', enabled: true, mode: 'approval', agents: ['sre'] })
  const own = effectivePolicy(stored, 's', 'read', { readOnlyHint: true }, true, true)
  assertEquals([own.mode, own.source, own.agents, own.defaults.mode], ['approval', 'admin', ['sre'], 'auto'])

  stored.set(policyKey('s', '*'), { server: 's', tool: '*', enabled: false, mode: 'approval', agents: ['*'] })
  const off = effectivePolicy(stored, 's', 'read', { readOnlyHint: true }, true, true)
  assertEquals([off.enabled, off.serverDisabled], [false, true])
})

Deno.test('policy input is validated field by field', () => {
  const agents = ['sre', 'security']
  assertEquals(parsePolicyInput({ server: 's', tool: 't', enabled: true, mode: 'auto', agents: ['sre'] }, agents), {
    ok: true,
    value: { server: 's', tool: 't', enabled: true, mode: 'auto', agents: ['sre'] },
  })
  assertEquals(parsePolicyInput({ server: 's', tool: 't', enabled: true, agents: ['adhar-ai'] }, agents).ok, false)
  assertEquals(parsePolicyInput({ server: 's', tool: 't', enabled: 'yes' }, agents).ok, false)
  assertEquals(parsePolicyInput({ server: 'S_1', tool: 't', enabled: true }, agents).ok, false)
  assertEquals(parsePolicyInput({ server: 's', tool: 't', enabled: true, mode: 'yolo' }, agents).ok, false)
  const wild = parsePolicyInput({ server: 's', tool: 't', enabled: true, agents: ['sre', '*'] }, agents)
  assert(wild.ok && wild.value.agents.length === 1 && wild.value.agents[0] === '*')
})

/* ─────────────── HTTP: admin-only writes, audited ─────────────── */

const caller = (id: string): AiCaller => ({ id, email: `${id}@x.io`, name: id, tenant: 't1', org: 'acme', groups: [] })

function deps(admin: boolean, audits: AiAuditEvent[], store = memoryAiStore()): Partial<McpHandlerDeps> {
  const fake = fakeMcp({ era: 'modern', tools: [{ name: 'read_issue', annotations: { readOnlyHint: true } }, { name: 'close_issue', annotations: { destructiveHint: true } }] })
  const registry = new McpRegistry({
    configs: () => ({ servers: [{ id: 'tickets', name: 'Tickets', url: 'http://mcp.test/mcp', auth: 'user', trustAnnotations: true }], errors: [] }),
    fetch: fake.fetch,
    now: Date.now,
  })
  const policies = new PolicyStore(() => Promise.resolve(store))
  return {
    caller: () => Promise.resolve(caller(admin ? 'admin' : 'dev')),
    bearer: () => Promise.resolve('tok'),
    isPlatformAdmin: () => Promise.resolve(admin),
    registry: () => registry,
    policies: () => policies,
    audit: (e) => audits.push(e),
  }
}

const put = (body: unknown) => new Request('http://c/api/ai/mcp/policy', { method: 'PUT', body: JSON.stringify(body) })

Deno.test('non-admins can see tools and policy but not read or change overrides', async () => {
  const audits: AiAuditEvent[] = []
  const d = deps(false, audits)
  const res = await handleMcp(new Request('http://c/api/ai/mcp'), '', d)
  assertEquals(res.status, 200)
  const body = await res.json() as { canManage: boolean; tools: Array<{ name: string; policy: { mode: string } }> }
  assertEquals(body.canManage, false)
  assertEquals(body.tools.map((t) => [t.name, t.policy.mode]), [['read_issue', 'auto'], ['close_issue', 'approval']])

  assertEquals((await handleMcp(put({ server: 'tickets', tool: 'close_issue', enabled: true, mode: 'auto' }), '/policy', d)).status, 403)
  assertEquals((await handleMcp(new Request('http://c/api/ai/mcp/policy'), '/policy', d)).status, 403)
  assertEquals(audits.length, 0)
})

Deno.test('admins change policy; the change is stored, applied and audited', async () => {
  const audits: AiAuditEvent[] = []
  const store = memoryAiStore()
  const d = deps(true, audits, store)
  const res = await handleMcp(put({ server: 'tickets', tool: 'close_issue', enabled: false, agents: ['sre'] }), '/policy', d)
  assertEquals(res.status, 200)
  assertEquals(audits.length, 1)
  assertEquals(audits[0].type, 'mcp.policy.changed')
  assertEquals(audits[0].actor.id, 'admin')
  assertEquals(audits[0].mcp?.tool, 'close_issue')

  const list = await (await handleMcp(new Request('http://c/api/ai/mcp'), '', d)).json() as { tools: Array<{ name: string; policy: { enabled: boolean; source: string } }> }
  const closed = list.tools.find((t) => t.name === 'close_issue')!
  assertEquals([closed.policy.enabled, closed.policy.source], [false, 'admin'])

  assertEquals((await handleMcp(put({ server: 'nope', tool: 'x', enabled: true }), '/policy', d)).status, 404)
  assertEquals((await handleMcp(put({ server: 'tickets', tool: 'x', enabled: 'no' }), '/policy', d)).status, 400)

  const reset = await handleMcp(new Request('http://c/api/ai/mcp/policy?server=tickets&tool=close_issue', { method: 'DELETE' }), '/policy', d)
  assertEquals(((await reset.json()) as { removed: boolean }).removed, true)
  assertEquals(audits.at(-1)?.mcp?.policy, { reset: true })
})

Deno.test('no database: policy writes say so instead of pretending', async () => {
  const d = { ...deps(true, []), policies: () => new PolicyStore(() => Promise.resolve(null)) }
  assertEquals((await handleMcp(put({ server: 'tickets', tool: 'close_issue', enabled: false }), '/policy', d)).status, 503)
})

Deno.test('no servers configured: an honest empty answer', async () => {
  const d = { ...deps(false, []), registry: () => new McpRegistry({ configs: () => ({ servers: [], errors: [] }), now: Date.now }) }
  const body = await (await handleMcp(new Request('http://c/api/ai/mcp'), '', d)).json() as { configured: boolean; tools: unknown[] }
  assertEquals([body.configured, body.tools.length], [false, 0])
})
