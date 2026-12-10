import { assert, assertEquals } from 'jsr:@std/assert@1'
import type { NotificationDoc } from './notify.ts'
import { BridgeConsumer, type BridgeRecord, type ConsumerDeps, durableApprovalOf, handleRecords, runApprovalConsumer } from './bus-consumer.ts'

/**
 * T5-C2 (design 0029 §11.6): a durable approval the interpreter put on the
 * bus reaches the approvers who may see it — decided from the event's
 * namespace — and nobody else; Argo's approvals are the recorder's.
 */

/** What the interpreter publishes (adhar platform/workflows/durable/events.go emit + interpreter.go approve). */
const temporalAsk = (over: Record<string, unknown> = {}, data: Record<string, unknown> = {}) => ({
  specversion: '1.0',
  id: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
  source: '/adhar/adhar/durable-interpreter/shop-dev',
  type: 'io.adhar.workflow.approval.requested',
  subject: 'shop-dev/release-42/0b9b5c5e-run/approve-prod',
  time: '2026-12-10T10:00:00Z',
  engine: 'temporal',
  data: { node: 'approve-prod', approvers: ['release-managers', 'user:bob'], forbidSelfApproval: true, timeout: '24h0m0s', namespace: 'shop-dev', workflowId: 'release-42', runId: '0b9b5c5e-run', submitter: 'ana', definition: 'release', ...data },
  ...over,
})

function world(over: Partial<ConsumerDeps> = {}) {
  const sent: Array<{ tenant: string; doc: NotificationDoc }> = []
  const logs: string[] = []
  const deps: ConsumerDeps = {
    emit: (tenant, doc) => {
      sent.push({ tenant, doc })
      return Promise.resolve()
    },
    tenantOf: (ns) => (ns.startsWith('shop') ? 'acme' : 'default'),
    teamGroupOf: (ns) => (ns === 'shop-dev' ? 'ws-team-acme.payments' : undefined),
    usersByName: (names) => Promise.resolve(names.includes('bob') ? ['u-bob'] : []),
    groupMembers: (groups) => Promise.resolve(groups.flatMap((g) => (g === 'release-managers' ? ['u-rm'] : g === 'ws-team-acme.payments' ? ['u-p1', 'u-p2'] : []))),
    now: () => Date.parse('2026-12-10T10:00:05Z'),
    log: (m) => logs.push(m),
    ...over,
  }
  return { deps, sent, logs }
}

Deno.test('a durable approval notifies its named approvers in the namespace\'s organisation, deep-linked, keyed by the event id', async () => {
  const w = world()
  const r = await handleRecords([{ topic: 'adhar.workflow', partition: 0, offset: 7, value: temporalAsk() }], w.deps)
  assertEquals(r, { notified: 1, skipped: 0 })
  const { tenant, doc } = w.sent[0]
  assertEquals(tenant, 'acme')
  assertEquals(doc.audience, ['u-rm', 'u-bob'])
  assertEquals(doc.key, 'durable-approval:a1b2c3d4e5f60718293a4b5c6d7e8f90')
  assertEquals(doc.href, '/platform?section=workflow-runs&run=temporal%3Ashop-dev%2Fcanvas%2Frelease-42%2F0b9b5c5e-run&node=approve-prod')
  assert(doc.description?.includes('the submitter may not approve'))
})

Deno.test('Argo approvals, other types and malformed events are not this consumer\'s', async () => {
  assertEquals(durableApprovalOf(temporalAsk({ engine: 'argo' })), null)
  assertEquals(durableApprovalOf(temporalAsk({ engine: undefined })), null)
  assertEquals(durableApprovalOf(temporalAsk({ type: 'io.adhar.workflow.approval.decided' })), null)
  assertEquals(durableApprovalOf(temporalAsk({ subject: '../x/y/z' })), null)
  assertEquals(durableApprovalOf(temporalAsk({ subject: 'Not_A_Namespace/w/r/n' }, { namespace: undefined })), null, 'the subject alone must name a namespace')
  // A namespace in the subject and a different one in data routes nowhere.
  assertEquals(durableApprovalOf(temporalAsk({}, { namespace: 'other-prod' })), null)
  assertEquals(durableApprovalOf(temporalAsk({}, { runId: undefined })), null)
  const w = world()
  assertEquals(await handleRecords([{ value: 'not json' }, { value: temporalAsk({ engine: 'argo' }) }], w.deps), { notified: 0, skipped: 2 })
})

Deno.test('no approvers named: the namespace\'s team, never the whole organisation; nobody resolving sends nothing', async () => {
  const w = world()
  await handleRecords([{ value: temporalAsk({}, { approvers: [] }) }], w.deps)
  assertEquals(w.sent[0].doc.audience, ['u-p1', 'u-p2'])
  // Named approvers that resolve to nobody: not widened to the tenant.
  const n = world({ usersByName: () => Promise.resolve([]), groupMembers: () => Promise.resolve([]) })
  assertEquals(await handleRecords([{ value: temporalAsk() }], n.deps), { notified: 0, skipped: 1 })
  assertEquals(n.sent.length, 0)
  // A team whose group is empty: not widened either.
  const e = world({ groupMembers: () => Promise.resolve([]) })
  await handleRecords([{ value: temporalAsk({}, { approvers: [] }) }], e.deps)
  assertEquals(e.sent.length, 0)
  // A namespace with no team at all: the organisation (no audience = its members).
  const o = world({ teamGroupOf: () => undefined })
  await handleRecords([{ value: temporalAsk({}, { approvers: [] }) }], o.deps)
  assertEquals(o.sent[0].doc.audience, undefined)
  assertEquals(o.sent[0].tenant, 'acme')
})

/* ─────────── the bridge's consumer API ─────────── */

function bridge(records: BridgeRecord[][], statuses: Record<string, number> = {}) {
  const calls: Array<{ method: string; path: string; body?: unknown; accept?: string }> = []
  let poll = 0
  const f = ((url: string, init: RequestInit) => {
    const u = new URL(url)
    const method = init.method ?? 'GET'
    calls.push({ method, path: u.pathname + u.search, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}), accept: (init.headers as Record<string, string>).accept })
    const key = `${method} ${u.pathname.replace(/\/instances\/[^/]+/, '/instances/I')}`
    if (statuses[key]) return Promise.resolve(new Response('{}', { status: statuses[key] }))
    if (method === 'GET') return Promise.resolve(Response.json(records[poll++] ?? []))
    return Promise.resolve(new Response(null, { status: 204 }))
  }) as typeof fetch
  return { calls, f }
}

Deno.test('the consumer creates, subscribes to adhar.workflow, polls in json format and commits the next offsets', async () => {
  const b = bridge([[{ topic: 'adhar.workflow', partition: 0, offset: 3, value: temporalAsk() }, { topic: 'adhar.workflow', partition: 0, offset: 4, value: {} }, { topic: 'adhar.workflow', partition: 2, offset: 9, value: {} }]])
  const c = new BridgeConsumer({ bridgeUrl: 'http://bridge:8080/', fetch: b.f, instance: 'console-1' })
  const w = world()
  let polls = 0
  await runApprovalConsumer(c, w.deps, () => polls++ >= 1, () => Promise.resolve())
  assertEquals(b.calls.map((x) => `${x.method} ${x.path.split('?')[0]}`), [
    'POST /consumers/adhar-console-approvals',
    'POST /consumers/adhar-console-approvals/instances/console-1/subscription',
    'GET /consumers/adhar-console-approvals/instances/console-1/records',
    'POST /consumers/adhar-console-approvals/instances/console-1/offsets',
    'DELETE /consumers/adhar-console-approvals/instances/console-1',
  ])
  assertEquals(b.calls[0].body, { name: 'console-1', format: 'json', 'auto.offset.reset': 'latest', 'enable.auto.commit': false })
  assertEquals(b.calls[1].body, { topics: ['adhar.workflow'] })
  assertEquals(b.calls[2].accept, 'application/vnd.kafka.json.v2+json')
  assertEquals(b.calls[3].body, { offsets: [{ topic: 'adhar.workflow', partition: 0, offset: 5 }, { topic: 'adhar.workflow', partition: 2, offset: 10 }] })
  assertEquals(w.sent.length, 1)
})

Deno.test('an expired instance is opened again; a bridge error backs off and the loop goes on', async () => {
  const b = bridge([], { 'GET /consumers/adhar-console-approvals/instances/I/records': 404 })
  const c = new BridgeConsumer({ bridgeUrl: 'http://b', fetch: b.f, instance: 'i' })
  assertEquals(await c.poll(), [])
  await c.poll().catch(() => {})
  assertEquals(b.calls.filter((x) => x.method === 'POST' && x.path === '/consumers/adhar-console-approvals').length, 2, 'reopened after the 404')
  const down = bridge([], { 'POST /consumers/adhar-console-approvals': 503 })
  const d = new BridgeConsumer({ bridgeUrl: 'http://b', fetch: down.f, instance: 'i' })
  const w = world()
  const slept: number[] = []
  let n = 0
  await runApprovalConsumer(d, w.deps, () => n++ >= 3, (ms) => (slept.push(ms), Promise.resolve()))
  assertEquals(slept, [5_000, 10_000, 20_000])
  assert(w.logs[0].includes('503'))
})
