import { assert, assertEquals } from 'jsr:@std/assert@1'
import type { K8sIdentity } from '../k8s/gateway.ts'
import { FLUSH_INTERVAL_MS, type HistoryPage, HistoryHub, REAUTH_INTERVAL_MS, type StreamDeps, type Viewer } from './temporal-history.ts'
import { TemporalError } from './temporal.ts'

/**
 * Design 0029 §15.2 `temporal-history_test.ts`: one upstream poll per run
 * across viewers; each viewer re-authorised; fan-out at ≤ 2 Hz.
 */

const ana: K8sIdentity = { token: 'kc-ana', user: { id: 'u-ana', name: 'Ana', email: '' } }
const bo: K8sIdentity = { token: 'kc-bo', user: { id: 'u-bo', name: 'Bo', email: '' } }
const KEY = { tns: 'shop-dev.adhar', workflowId: 'order/42', runId: 'r-1' }

/** A controllable upstream: each page() call waits until the test resolves it. */
function world() {
  let now = 0
  const calls: Array<{ id: string; token?: string; resolve(p: HistoryPage): void; reject(e: unknown): void }> = []
  const ticks: Array<() => void> = []
  const deps: StreamDeps = {
    page: (id, token) => new Promise((resolve, reject) => calls.push({ id: id.user.id, token, resolve, reject })),
    now: () => now,
    every: (fn, ms) => {
      assertEquals(ms, FLUSH_INTERVAL_MS)
      ticks.push(fn)
      return () => {
        const i = ticks.indexOf(fn)
        if (i >= 0) ticks.splice(i, 1)
      }
    },
    sleep: () => Promise.resolve(),
  }
  return {
    hub: new HistoryHub(() => deps),
    calls,
    tick: () => ticks.forEach((t) => t()),
    advance: (ms: number) => (now += ms),
    ticks,
  }
}

function viewer(id: K8sIdentity, allowed = { ok: true }) {
  const got: Array<{ events: unknown[]; snapshot: boolean }> = []
  const ended: string[] = []
  let checks = 0
  const v: Viewer = {
    id,
    authorize: () => {
      checks++
      return Promise.resolve(allowed.ok)
    },
    send: (events, meta) => got.push({ events, snapshot: meta.snapshot }),
    end: (reason) => ended.push(reason),
  }
  return { v, got, ended, checks: () => checks }
}

const flushMicrotasks = () => new Promise((r) => setTimeout(r, 0))

Deno.test('two viewers of one run share ONE upstream long-poll', async () => {
  const w = world()
  const a = viewer(ana)
  const b = viewer(bo)
  w.hub.subscribe(KEY, a.v)
  w.hub.subscribe(KEY, b.v)
  await flushMicrotasks()
  assertEquals(w.calls.length, 1)
  assertEquals(w.calls[0].id, 'u-ana')
  w.calls[0].resolve({ events: [{ eventId: '1' }, { eventId: '2' }], nextPageToken: 't1' })
  await flushMicrotasks()
  assertEquals(w.calls.length, 2, 'the next long-poll, still one at a time')
  assertEquals(w.calls[1].token, 't1')
  assertEquals(w.hub.stream(KEY)?.subscribers, 2)
  assertEquals(w.ticks.length, 1, 'one flush timer per run, not per viewer')
})

Deno.test('events are batched to the flush tick (≤ 2 Hz), and a late viewer gets the snapshot', async () => {
  const w = world()
  const a = viewer(ana)
  w.hub.subscribe(KEY, a.v)
  await flushMicrotasks()
  w.calls[0].resolve({ events: [{ eventId: '1' }], nextPageToken: 't1' })
  await flushMicrotasks()
  w.calls[1].resolve({ events: [{ eventId: '2' }, { eventId: '3' }], nextPageToken: 't2' })
  await flushMicrotasks()
  assertEquals(a.got.length, 1, 'only the (empty) join snapshot until the tick')
  w.tick()
  assertEquals(a.got.length, 2)
  assertEquals(a.got[1].events.length, 3, 'three events, one message')
  w.tick()
  assertEquals(a.got.length, 2, 'nothing new, nothing sent')
  const b = viewer(bo)
  w.hub.subscribe(KEY, b.v)
  assertEquals(b.got[0], { events: [{ eventId: '1' }, { eventId: '2' }, { eventId: '3' }], snapshot: true })
})

Deno.test('each viewer is re-authorised every 60 s; one who fails is dropped, the other stays', async () => {
  const w = world()
  const a = viewer(ana)
  const bAllowed = { ok: true }
  const b = viewer(bo, bAllowed)
  w.hub.subscribe(KEY, a.v)
  w.hub.subscribe(KEY, b.v)
  await flushMicrotasks()
  w.tick()
  assertEquals(a.checks() + b.checks(), 0)
  w.advance(REAUTH_INTERVAL_MS)
  bAllowed.ok = false
  w.tick()
  await flushMicrotasks()
  assertEquals(a.checks(), 1)
  assertEquals(b.checks(), 1)
  assertEquals(b.ended, ['forbidden'])
  assertEquals(a.ended, [])
  assertEquals(w.hub.stream(KEY)?.subscribers, 1)
})

Deno.test('a Temporal refusal of the polling viewer drops them and the next viewer polls', async () => {
  const w = world()
  const a = viewer(ana)
  const b = viewer(bo)
  w.hub.subscribe(KEY, a.v)
  w.hub.subscribe(KEY, b.v)
  await flushMicrotasks()
  w.calls[0].reject(new TemporalError(403, 'temporal_forbidden', 'no'))
  await flushMicrotasks()
  assertEquals(a.ended, ['forbidden'])
  assertEquals(w.calls.length, 2)
  assertEquals(w.calls[1].id, 'u-bo', 'the poll continues as the remaining viewer, never as a service')
})

Deno.test('a closed run ends every stream; the last viewer leaving stops the poll', async () => {
  const w = world()
  const a = viewer(ana)
  w.hub.subscribe(KEY, a.v)
  await flushMicrotasks()
  w.calls[0].resolve({ events: [{ eventId: '9' }] }) // no continuation: closed
  await flushMicrotasks()
  assertEquals(a.ended, ['closed'])
  assert(a.got.some((g) => g.events.length === 1 && !g.snapshot))
  assertEquals(w.hub.size(), 0)

  const w2 = world()
  const leave = w2.hub.subscribe(KEY, viewer(ana).v)
  await flushMicrotasks()
  leave()
  assertEquals(w2.hub.size(), 0)
  assertEquals(w2.ticks.length, 0)
})
