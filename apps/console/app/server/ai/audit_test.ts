/**
 * The AI audit trail: shape-checked, identity attached server-side, admin-only
 * reads, and run start/finish recorded from the run's own event stream.
 */
import { assert, assertEquals } from 'jsr:@std/assert@1'
import {
  AI_AUDIT_KIND,
  AI_AUDIT_TENANT,
  type AiAuditEvent,
  type AuditDeps,
  AUDIT_LIMITS,
  auditQuery,
  boundArgs,
  handleAiAudit,
  observeRun,
  parseClientAuditEvent,
  recordAiAudit,
  resetAuditSweep,
} from './audit.ts'
import { memoryAiStore } from './history-store.ts'
import type { AiCaller } from './caller.ts'

const ALICE: AiCaller = { id: 'sub-alice', email: 'alice@example.test', name: 'Alice', tenant: 'acme', org: 'acme', groups: [] }
const ADMIN: AiCaller = { id: 'sub-root', email: 'root@example.test', name: 'Root', tenant: 'adhar', org: 'adhar', groups: ['platform-admin'] }

const APPROVAL = {
  type: 'approval.decided',
  threadId: 'thread_abc',
  toolCallId: 'call_1',
  action: 'scale_deployment',
  title: 'Scale checkout',
  risk: 'write',
  approved: true,
  args: { name: 'checkout', replicas: 3 },
}

function harness() {
  const store = memoryAiStore()
  let who: AiCaller | null = ALICE
  const deps: Partial<AuditDeps> = {
    caller: () => Promise.resolve(who),
    isPlatformAdmin: (c) => Promise.resolve(c.groups.includes('platform-admin')),
    store: () => Promise.resolve(store),
  }
  const call = async (method: string, body?: unknown, query = '', headers: Record<string, string> = {}) => {
    const req = new Request(`http://console.test/api/ai/audit${query}`, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    })
    const res = await handleAiAudit(req, deps)
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }
  const events = () => [...store.rows.values()].map((d) => d.data as AiAuditEvent)
  return { store, call, events, as: (c: AiCaller | null) => (who = c) }
}

Deno.test('audit POST: identity, tenant and time come from the session, never from the body', async () => {
  const h = harness()
  const forged = {
    ...APPROVAL,
    actor: { id: 'sub-root', email: 'root@example.test', name: 'Root' },
    org: { tenant: 'other', slug: 'other' },
    at: '2001-01-01T00:00:00.000Z',
    ip: '6.6.6.6',
  }
  const res = await h.call('POST', forged, '', { 'x-forwarded-for': '10.0.0.7, 10.0.0.1', 'user-agent': 'test-agent' })
  assertEquals(res.status, 202)
  const [e] = h.events()
  assertEquals(e.actor, { id: ALICE.id, email: ALICE.email, name: ALICE.name })
  assertEquals(e.org, { tenant: 'acme', slug: 'acme' })
  assertEquals(e.ip, '10.0.0.7')
  assertEquals(e.userAgent, 'test-agent')
  assert(e.at !== forged.at)
  assertEquals([e.type, e.action, e.approved, e.risk, e.threadId, e.toolCallId], ['approval.decided', 'scale_deployment', true, 'write', 'thread_abc', 'call_1'])
  assertEquals(e.args, { name: 'checkout', replicas: 3 })
  // Stored under the system tenant, as the caller.
  const [row] = h.store.rows.entries()
  assert(row[0].startsWith(`${AI_AUDIT_TENANT}\u0000${AI_AUDIT_KIND}\u0000`))
  assertEquals(row[1].createdBy, ALICE.id)
})

Deno.test('audit POST: only approval decisions, shape-checked', async () => {
  const h = harness()
  for (const bad of [
    null,
    [],
    { ...APPROVAL, type: 'run.finished' },
    { ...APPROVAL, action: 'Drop Table' },
    { ...APPROVAL, approved: 'yes' },
    { ...APPROVAL, threadId: '../x' },
    { ...APPROVAL, risk: 'catastrophic' },
    { ...APPROVAL, args: [1, 2] },
  ]) {
    assertEquals((await h.call('POST', bad ?? 'null')).status, 400, JSON.stringify(bad))
  }
  assertEquals(h.events().length, 0)
  h.as(null)
  assertEquals((await h.call('POST', APPROVAL)).status, 401)
})

Deno.test('parseClientAuditEvent keeps only known fields; boundArgs caps size', () => {
  const r = parseClientAuditEvent({ ...APPROVAL, extra: 'dropped', actor: 'me' })
  assert(r.ok)
  if (!r.ok) return
  assert(!('extra' in r.value) && !('actor' in r.value))
  const big = boundArgs({ blob: 'x'.repeat(AUDIT_LIMITS.maxArgsBytes + 1) })
  assertEquals(big.truncated, true)
  assertEquals(big.keys, ['blob'])
})

Deno.test('audit GET: platform admins only; filters run server-side', async () => {
  const h = harness()
  await h.call('POST', APPROVAL)
  await h.call('POST', { ...APPROVAL, approved: false, action: 'delete_pod' })

  assertEquals((await h.call('GET')).status, 403)
  h.as(ADMIN)
  const all = await h.call('GET')
  assertEquals(all.status, 200)
  assertEquals(all.body.total, 2)
  const declined = await h.call('GET', undefined, '?q=delete_pod')
  assertEquals((declined.body.items as AiAuditEvent[]).map((e) => e.approved), [false])
  const byUser = await h.call('GET', undefined, `?user=${encodeURIComponent(ALICE.email)}&type=approval.decided`)
  assertEquals(byUser.body.total, 2)
  const nobody = await h.call('GET', undefined, '?user=sub-nobody')
  assertEquals(nobody.body.total, 0)
})

Deno.test('auditQuery bounds the page and ignores unknown types', () => {
  const q = auditQuery(new URLSearchParams('limit=99999&offset=-4&type=bogus'))
  assertEquals([q.limit, q.offset, q.equals], [200, 0, []])
})

Deno.test('recordAiAudit sweeps events older than the retention window', async () => {
  resetAuditSweep()
  let now = Date.parse('2025-01-01T00:00:00.000Z')
  const store = memoryAiStore(() => new Date(now))
  const ev = (at: number): AiAuditEvent => ({
    type: 'run.started',
    at: new Date(at).toISOString(),
    actor: { id: 'u', email: 'u@x', name: 'U' },
    org: { tenant: 't', slug: null },
  })
  await recordAiAudit(ev(now), () => Promise.resolve(store))
  now += (AUDIT_LIMITS.retentionDays + 1) * 86_400_000
  await recordAiAudit(ev(now), () => Promise.resolve(store))
  assertEquals(store.rows.size, 1)
})

/* ─────────────── run observation ─────────────── */

function sse(events: Array<Record<string, unknown>>, opts: { split?: boolean } = {}): ReadableStream<Uint8Array> {
  const text = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')
  const bytes = new TextEncoder().encode(text)
  // Split mid-frame to prove the observer reassembles frames across chunks.
  const chunks = opts.split ? [bytes.slice(0, 37), bytes.slice(37, 101), bytes.slice(101)] : [bytes]
  return new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(ch)
      c.close()
    },
  })
}

const META = { caller: ALICE, threadId: 'thread_abc', runId: 'run_1', requestedAgent: 'adhar-ai', model: 'gpt-x' }

Deno.test('observeRun: passes bytes through untouched and records start + finish with tools, agent and outcome', async () => {
  const recorded: AiAuditEvent[] = []
  let t = 1000
  const events = [
    { type: 'RUN_STARTED', threadId: 'thread_abc', runId: 'run_1' },
    { type: 'STATE_SNAPSHOT', snapshot: { agent: { id: 'adhar-ai' }, plan: [] } },
    { type: 'STATE_DELTA', delta: [{ op: 'replace', path: '/agent', value: { id: 'sre' } }] },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: '"type":"RUN_ERROR" in text is not an error' },
    { type: 'TOOL_CALL_START', toolCallId: 'c1', toolCallName: 'list_pods' },
    { type: 'TOOL_CALL_START', toolCallId: 'c2', toolCallName: 'list_pods' },
    { type: 'TOOL_CALL_START', toolCallId: 'c3', toolCallName: 'navigate_to' },
    { type: 'RUN_FINISHED', threadId: 'thread_abc', runId: 'run_1', result: { status: 'awaiting_tool_result' } },
  ]
  const original = await new Response(sse(events)).text()
  const out = observeRun(sse(events, { split: true }), META, (e) => recorded.push(e), () => (t += 250))
  assertEquals(await new Response(out).text(), original)

  assertEquals(recorded.map((e) => e.type), ['run.started', 'run.finished'])
  const [start, fin] = recorded
  assertEquals(start.actor.id, ALICE.id)
  assertEquals([start.threadId, start.runId, start.model, start.agent?.requested], ['thread_abc', 'run_1', 'gpt-x', 'adhar-ai'])
  assertEquals(fin.tools, ['list_pods', 'navigate_to'])
  assertEquals(fin.toolCalls, 3)
  assertEquals(fin.agent, { requested: 'adhar-ai', answered: 'sre' })
  assertEquals(fin.outcome, 'awaiting_tool')
  assertEquals(fin.durationMs, 250)
})

Deno.test('observeRun: RUN_ERROR → error with the message; a stream that just ends → aborted', async () => {
  const a: AiAuditEvent[] = []
  await new Response(observeRun(sse([{ type: 'RUN_ERROR', message: 'provider 401' }]), META, (e) => a.push(e))).text()
  assertEquals([a[1].outcome, a[1].error], ['error', 'provider 401'])

  const b: AiAuditEvent[] = []
  await new Response(observeRun(sse([{ type: 'RUN_STARTED', threadId: 't', runId: 'r' }]), META, (e) => b.push(e))).text()
  assertEquals(b[1].outcome, 'aborted')
})

Deno.test('observeRun: the browser going away is recorded once, as aborted', async () => {
  const rec: AiAuditEvent[] = []
  const never = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'RUN_STARTED', threadId: 't', runId: 'r' })}\n\n`))
    },
  })
  const out = observeRun(never, META, (e) => rec.push(e))
  const reader = out.getReader()
  await reader.read()
  await reader.cancel('closed')
  assertEquals(rec.map((e) => [e.type, e.outcome]), [['run.started', undefined], ['run.finished', 'aborted']])
})
