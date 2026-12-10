import { assert, assertEquals } from 'jsr:@std/assert@1'
import { type CloudEvent, eventError, EventBus, eventSource, hierarchyOfLabels, newEvent, topicFor } from './bus.ts'

/**
 * The console's publisher speaks the Go publisher's wire (adhar
 * platform/events/publisher.go, CONTRACT.md): the CloudEvent as the record
 * value, the subject as the key, one declared topic per domain — and it can
 * never hold up the caller.
 */

const ev = (n: number, over: Partial<CloudEvent> = {}): CloudEvent =>
  newEvent({ id: `id-${n}`, type: 'io.adhar.workflow.run.failed', subject: `shop-dev/nightly-${n}`, data: { n }, time: '2026-12-10T10:00:00Z', source: '/adhar/adhar/adhar-console', engine: 'argo', ...over })

function recorder(status = 200, hang = false) {
  const posts: Array<{ url: string; headers: Record<string, string>; body: unknown }> = []
  const f = ((url: string, init: RequestInit) => {
    posts.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) })
    if (hang) return new Promise((_r, reject) => init.signal?.addEventListener('abort', () => reject(new Error('timed out'))))
    return Promise.resolve(new Response('{}', { status }))
  }) as typeof fetch
  return { posts, f }
}

Deno.test('a record is the structured CloudEvent keyed by its subject, on its domain\'s topic', async () => {
  const r = recorder()
  const bus = new EventBus({ bridgeUrl: 'http://bridge:8080/', fetch: r.f, log: () => {} })
  const e = ev(1)
  bus.publish(e)
  await bus.flush()
  assertEquals(r.posts.length, 1)
  assertEquals(r.posts[0].url, 'http://bridge:8080/topics/adhar.workflow')
  assertEquals(r.posts[0].headers['content-type'], 'application/vnd.kafka.json.v2+json')
  assertEquals(r.posts[0].body, { records: [{ key: 'shop-dev/nightly-1', value: e }] })
  assertEquals(bus.stats(), { sent: 1, failed: 0, dropped: 0, queued: 0 })
})

Deno.test('opt-in: with no bridge URL nothing is sent, and that is a counted drop', async () => {
  const r = recorder()
  const bus = new EventBus({ bridgeUrl: '', fetch: r.f })
  bus.publish(ev(1))
  await bus.flush()
  assertEquals([r.posts.length, bus.stats().dropped], [0, 1])
})

Deno.test('the queue is bounded and drops the OLDEST; order is kept', async () => {
  const r = recorder()
  const bus = new EventBus({ bridgeUrl: 'http://b', fetch: r.f, capacity: 2, log: () => {} })
  for (let i = 1; i <= 4; i++) bus.publish(ev(i))
  await bus.flush()
  assertEquals(r.posts.map((p) => (p.body as { records: Array<{ key: string }> }).records[0].key), ['shop-dev/nightly-3', 'shop-dev/nightly-4'])
  assertEquals(bus.stats().dropped, 2)
  // A publish after the worker went idle starts it again.
  bus.publish(ev(5))
  await bus.flush()
  assertEquals(r.posts.length, 3)
})

Deno.test('a refusing or hung bridge costs a counter, never a throw', async () => {
  const refused = recorder(503)
  const a = new EventBus({ bridgeUrl: 'http://b', fetch: refused.f, log: () => {} })
  a.publish(ev(1))
  await a.flush()
  assertEquals(a.stats().failed, 1)
  const hung = recorder(200, true)
  const b = new EventBus({ bridgeUrl: 'http://b', fetch: hung.f, timeoutMs: 20, log: () => {} })
  b.publish(ev(1))
  b.publish(ev(2))
  await b.flush()
  assertEquals(b.stats(), { sent: 0, failed: 2, dropped: 0, queued: 0 })
})

Deno.test('only declared topics; a malformed event is never sent', async () => {
  assertEquals(topicFor('io.adhar.workflow.approval.requested'), 'adhar.workflow')
  assertEquals(topicFor('io.adhar.resilience.gameday.started'), 'adhar.resilience')
  assertEquals(topicFor('io.adhar.workflows.run.failed'), null, 'a typo would auto-create a topic')
  assertEquals(topicFor('io.adhar.workflow.run'), null)
  const r = recorder()
  const bus = new EventBus({ bridgeUrl: 'http://b', fetch: r.f, log: () => {} })
  bus.publish(ev(1, { type: 'io.adhar.nope.run.failed' }))
  bus.publish(ev(2, { id: '' }))
  bus.publish(ev(3, { time: 'yesterday' }))
  await bus.flush()
  assertEquals([r.posts.length, bus.stats().failed], [0, 3])
  assert(eventError(ev(4)) === null)
})

Deno.test('the envelope: extensions from the namespace, the source of this emitter', () => {
  const e = newEvent({ id: 'x', type: 'io.adhar.workflow.run.started', time: '2026-12-10T10:00:00Z', source: eventSource('adhar', ''), hierarchy: hierarchyOfLabels({ 'adhar.io/organisation': 'acme', 'adhar.io/project': 'shop', 'adhar.io/environment': 'dev', 'app': 'x' }), correlation: 'uid-1', engine: 'argo' })
  assertEquals(e, { specversion: '1.0', id: 'x', source: '/adhar/adhar/adhar-console', type: 'io.adhar.workflow.run.started', time: '2026-12-10T10:00:00Z', adharorganisation: 'acme', adharproject: 'shop', adharenvironment: 'dev', adharcorrelationid: 'uid-1', engine: 'argo' })
  assertEquals(eventSource('', ''), '/adhar/unknown/adhar-console')
  assertEquals(eventSource('adhar', '/custom'), '/custom')
})
