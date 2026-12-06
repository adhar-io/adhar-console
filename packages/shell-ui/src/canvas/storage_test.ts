import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { type CanvasDoc, type CanvasNode, type CanvasOp, emptyCanvas } from './model.ts'
import { type CanvasStorage, type CanvasSync, localCanvasStorage } from './storage.ts'
import { createCanvasStore } from './store.ts'

class MemKV {
  data = new Map<string, string>()
  quota = Infinity
  getItem(k: string) { return this.data.get(k) ?? null }
  setItem(k: string, v: string) {
    const used = [...this.data.entries()].filter(([key]) => key !== k).reduce((n, [, x]) => n + x.length, 0)
    if (used + v.length > this.quota) throw new DOMException('full', 'QuotaExceededError')
    this.data.set(k, v)
  }
  removeItem(k: string) { this.data.delete(k) }
}

const note = (id: string): CanvasNode => ({ id, kind: 'note', text: id, color: 'yellow', x: 0, y: 0 })
const withNote = (threadId: string, id = 'n'): CanvasDoc => ({ ...emptyCanvas(threadId), nodes: [note(id)] })

Deno.test('local storage round-trips a canvas per thread and skips empty ones', async () => {
  const kv = new MemKV()
  const s = localCanvasStorage(kv)
  await s.save(withNote('t1'))
  await s.save(emptyCanvas('t2'))
  assertEquals((await s.load('t1'))?.nodes.map((n) => n.id), ['n'])
  assertEquals(await s.load('t2'), null)
  assertEquals([...kv.data.keys()].filter((k) => k.includes('t2')), [])
  await s.remove('t1')
  assertEquals(await s.load('t1'), null)
})

Deno.test('local storage evicts the least recently saved canvas past its limit', async () => {
  const kv = new MemKV()
  const s = localCanvasStorage(kv, 2)
  await s.save(withNote('a'))
  await s.save(withNote('b'))
  await s.save(withNote('a', 'n2')) // a is now the most recent
  await s.save(withNote('c'))
  assertEquals(await s.load('b'), null)
  assert(await s.load('a'))
  assert(await s.load('c'))
})

Deno.test('a full quota evicts the oldest canvas and retries instead of losing the save', async () => {
  const kv = new MemKV()
  const s = localCanvasStorage(kv)
  await s.save(withNote('old'))
  kv.quota = [...kv.data.values()].reduce((n, v) => n + v.length, 0) + 40
  await s.save(withNote('new'))
  assert(await s.load('new'))
  assertEquals(await s.load('old'), null)
})

Deno.test('local storage survives a corrupt entry', async () => {
  const kv = new MemKV()
  kv.setItem('adhar.assist.canvas.v1.t', '{broken')
  assertEquals(await localCanvasStorage(kv).load('t'), null)
})

function memStorage(): CanvasStorage & { saved: Map<string, CanvasDoc> } {
  const saved = new Map<string, CanvasDoc>()
  return {
    saved,
    load: (id) => Promise.resolve(saved.get(id) ?? null),
    save: (doc) => { saved.set(doc.threadId, doc); return Promise.resolve() },
    remove: (id) => { saved.delete(id); return Promise.resolve() },
  }
}

Deno.test('store: dispatch is one undo step, persists, and redo restores', async () => {
  const mem = memStorage()
  const store = createCanvasStore({ storage: () => mem, sync: () => null, debounceMs: 0 })
  store.get('t')
  await store.flush()
  store.dispatch('t', [{ op: 'add', nodes: [note('a')] }, { op: 'add', nodes: [note('b')] }])
  assertEquals(store.get('t').doc.nodes.length, 2)
  await store.flush()
  assertEquals(mem.saved.get('t')?.nodes.length, 2)
  store.undo('t')
  assertEquals(store.get('t').doc.nodes.length, 0)
  assert(store.get('t').canRedo)
  store.redo('t')
  assertEquals(store.get('t').doc.nodes.map((n) => n.id), ['a', 'b'])
  await store.flush()
})

Deno.test('store: edits made before the saved canvas loads are kept on top of it', async () => {
  const mem = memStorage()
  mem.saved.set('t', withNote('t', 'saved'))
  const store = createCanvasStore({ storage: () => mem, sync: () => null, debounceMs: 0 })
  store.dispatch('t', { op: 'add', nodes: [note('early')] })
  await store.flush()
  const snap = store.get('t')
  assert(snap.loaded)
  assertEquals(snap.doc.nodes.map((n) => n.id).sort(), ['early', 'saved'])
  assertEquals(snap.canUndo, false, 'pre-load history cannot undo into an empty canvas')
  await store.flush()
  assertEquals(mem.saved.get('t')?.nodes.length, 2)
})

Deno.test('store: local ops are published, remote ops applied without echo or undo', async () => {
  const published: CanvasOp[][] = []
  let deliver: ((ops: CanvasOp[], origin: string) => void) | undefined
  const sync: CanvasSync = {
    join: (_id, onRemote) => { deliver = onRemote; return () => { deliver = undefined } },
    publish: (_id, ops) => void published.push(ops),
  }
  const store = createCanvasStore({ storage: () => memStorage(), sync: () => sync, debounceMs: 0 })
  store.dispatch('t', { op: 'add', nodes: [note('mine')] })
  assertEquals(published.length, 1)
  deliver!([{ op: 'add', nodes: [note('theirs')] }], 'peer')
  assertEquals(published.length, 1, 'remote ops are not echoed')
  assertEquals(store.get('t').doc.nodes.map((n) => n.id), ['mine', 'theirs'])
  store.undo('t')
  assertEquals(store.get('t').doc.nodes.map((n) => n.id), [], 'undo restores the state before my last local op')
  await store.forget('t')
  assertEquals(deliver, undefined, 'forget leaves the sync channel')
  await store.flush()
})
