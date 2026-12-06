import { assertEquals } from 'jsr:@std/assert@1'
import {
  addTombstones,
  applySync,
  EMPTY_META,
  type HistoryIO,
  ownerDecision,
  planSync,
  type SyncMeta,
  syncHistory,
} from './history-sync.ts'

type T = { id: string; updatedAt: string; title?: string }
const at = (d: number) => new Date(Date.UTC(2026, 11, d)).toISOString()
const th = (id: string, d: number, title = id): T => ({ id, updatedAt: at(d), title })

function fakeServer(owner: string, initial: T[] = [], opts: { down?: boolean; failPut?: boolean } = {}) {
  const rows = new Map(initial.map((x) => [x.id, x]))
  const calls: string[] = []
  const io: HistoryIO<T> = {
    list: () => Promise.resolve(opts.down ? null : { owner, threads: [...rows.values()].map(({ id, updatedAt }) => ({ id, updatedAt })) }),
    get: (id) => {
      calls.push(`get ${id}`)
      return Promise.resolve(rows.get(id) ?? null)
    },
    put: (x) => {
      calls.push(`put ${x.id}`)
      if (opts.failPut) return Promise.resolve(false)
      rows.set(x.id, x)
      return Promise.resolve(true)
    },
    del: (id) => {
      calls.push(`del ${id}`)
      rows.delete(id)
      return Promise.resolve(true)
    },
  }
  return { io, rows, calls }
}

Deno.test('planSync: newer side wins per thread; local-only is pushed; server-only is fetched', () => {
  const local = [th('a', 5), th('b', 1), th('c', 3)]
  const remote = [th('a', 4), th('b', 2), th('d', 6)]
  const plan = planSync(local, remote, EMPTY_META, 20)
  assertEquals(plan.push.sort(), ['a', 'c'])
  assertEquals(plan.fetch.sort(), ['b', 'd'])
  assertEquals(plan.dropLocal, [])
})

Deno.test('planSync: a synced thread missing on the server was deleted elsewhere; an unsynced one is pushed', () => {
  const plan = planSync([th('gone', 3), th('new', 4)], [], { ...EMPTY_META, synced: ['gone'] }, 20)
  assertEquals(plan.dropLocal, ['gone'])
  assertEquals(plan.push, ['new'])
})

Deno.test('planSync: tombstones are deleted remotely and never fetched back', () => {
  const plan = planSync([], [th('x', 9)], addTombstones(EMPTY_META, ['x']), 20)
  assertEquals(plan.deleteRemote, ['x'])
  assertEquals(plan.fetch, [])
})

Deno.test('planSync: downloads are bounded by max (newest first); uploads are not', () => {
  const remote = Array.from({ length: 30 }, (_, i) => th(`r${i}`, i + 1))
  const local = [th('only-here', 0)]
  const plan = planSync(local, remote, EMPTY_META, 20)
  assertEquals(plan.fetch.length, 20)
  assertEquals(plan.fetch[0], 'r29')
  assertEquals(plan.push, ['only-here'])
})

Deno.test('applySync merges into the CURRENT list, newest first, capped', () => {
  const current = [th('a', 2, 'local-a'), th('b', 5, 'local-b-newer'), th('drop', 1)]
  const merged = applySync(current, [th('a', 3, 'server-a'), th('b', 4, 'server-b-older'), th('z', 9)], ['drop'], 3)
  assertEquals(merged.map((x) => x.title), ['z', 'local-b-newer', 'server-a'])
})

Deno.test('ownerDecision: adopt on first sync, switch when someone else signed in', () => {
  assertEquals(ownerDecision(null, 'u1'), 'adopt')
  assertEquals(ownerDecision('u1', 'u1'), 'same')
  assertEquals(ownerDecision('u1', 'u2'), 'switch')
})

Deno.test('syncHistory: server unavailable → null, nothing local is lost or changed', async () => {
  const s = fakeServer('u1', [], { down: true })
  assertEquals(await syncHistory([th('a', 1)], EMPTY_META, s.io, 20), null)
  assertEquals(s.calls, [])
})

Deno.test('syncHistory: first sync adopts legacy local threads into the account', async () => {
  const s = fakeServer('u1', [th('srv', 4)])
  const out = await syncHistory([th('legacy', 2)], EMPTY_META, s.io, 20)
  assertEquals(s.rows.has('legacy'), true)
  assertEquals(out?.fetched.map((x) => x.id), ['srv'])
  assertEquals(out?.meta.owner, 'u1')
  assertEquals(out?.meta.synced.sort(), ['legacy', 'srv'])
})

Deno.test('syncHistory: a failed upload keeps the thread local and unsynced (retried next time)', async () => {
  const s = fakeServer('u1', [], { failPut: true })
  const out = await syncHistory([th('a', 1)], { ...EMPTY_META, owner: 'u1' }, s.io, 20)
  assertEquals(out?.dropLocal, [])
  assertEquals(out?.meta.synced, [])
  const merged = applySync([th('a', 1)], out!.fetched, out!.dropLocal, 20)
  assertEquals(merged.map((x) => x.id), ['a'])
})

Deno.test('syncHistory: another user’s cache is dropped, never pushed into this account', async () => {
  const s = fakeServer('bob', [th('bobs', 3)])
  const meta: SyncMeta = { owner: 'alice', synced: ['alices'], tombstones: [] }
  const out = await syncHistory([th('alices', 5)], meta, s.io, 20)
  assertEquals(s.calls.filter((c) => c.startsWith('put')), [])
  assertEquals(s.rows.has('alices'), false)
  assertEquals(out?.switched, true)
  assertEquals(out?.meta, { owner: 'bob', synced: ['bobs'], tombstones: [] })
  const merged = applySync([th('alices', 5)], out!.fetched, out!.dropLocal, 20)
  assertEquals(merged.map((x) => x.id), ['bobs'])
})

Deno.test('syncHistory: an offline delete is replayed and its tombstone cleared', async () => {
  const s = fakeServer('u1', [th('x', 1), th('y', 2)])
  const meta = addTombstones({ ...EMPTY_META, owner: 'u1', synced: ['x', 'y'] }, ['x'])
  const out = await syncHistory([th('y', 2)], meta, s.io, 20)
  assertEquals(s.rows.has('x'), false)
  assertEquals(out?.meta.tombstones, [])
  assertEquals(out?.meta.synced.includes('x'), false)
})
