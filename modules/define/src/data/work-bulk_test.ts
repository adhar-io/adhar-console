import { assertEquals } from 'jsr:@std/assert@1'
import { type BulkIssue, planBulk, requestCount, retryAfterSeconds, runBulk } from './work-bulk.ts'

const mk = (id: string, extra: Partial<BulkIssue> = {}): BulkIssue => ({
  id, project: 'p1', state: 's-todo', priority: 'none', assignees: [], labels: [], cycle: null, module: null, ...extra,
})
const ISSUES = [
  mk('a', { assignees: ['u1'], labels: ['bug'], cycle: 'c1', module: 'm1', state: 's-done' }),
  mk('b', { priority: 'high', cycle: null }),
  mk('c', { project: 'p2', assignees: ['u1', 'u2'], labels: ['bug', 'ui'], cycle: 'c9' }),
]

Deno.test('state and priority patches skip unchanged items', () => {
  const p = planBulk(ISSUES, { kind: 'priority', priority: 'high' })
  assertEquals(p.patches.map((x) => [x.id, x.patch]), [['a', { priority: 'high' }], ['c', { priority: 'high' }]])
  assertEquals(p.skipped.map((s) => s.id), ['b'])
  const s = planBulk(ISSUES, { kind: 'state', state: 's-todo' }, { stateProject: () => 'p1' })
  assertEquals(s.patches.map((x) => x.id), ['a'])
  assertEquals(s.skipped.map((x) => [x.id, x.reason]), [['b', 'already in that state'], ['c', 'that state belongs to another project']])
})

Deno.test('assignee / label add, remove and set', () => {
  assertEquals(planBulk(ISSUES, { kind: 'assignees', mode: 'add', ids: ['u2'] }).patches.map((x) => [x.id, x.patch.assignees]), [['a', ['u1', 'u2']], ['b', ['u2']]])
  assertEquals(planBulk(ISSUES, { kind: 'assignees', mode: 'remove', ids: ['u1'] }).patches.map((x) => [x.id, x.patch.assignees]), [['a', []], ['c', ['u2']]])
  assertEquals(planBulk(ISSUES, { kind: 'assignees', mode: 'set', ids: [] }).patches.map((x) => x.id), ['a', 'c'])
  assertEquals(planBulk(ISSUES, { kind: 'labels', mode: 'add', ids: ['bug'] }).patches.map((x) => [x.id, x.patch.labels]), [['b', ['bug']]])
})

Deno.test('sprint moves batch into one POST per project+cycle; clearing removes from the old one', () => {
  const p = planBulk(ISSUES, { kind: 'cycle', cycle: 'c1' })
  assertEquals(p.cycleAdd, [{ project: 'p1', cycle: 'c1', ids: ['b'] }, { project: 'p2', cycle: 'c1', ids: ['c'] }])
  assertEquals(p.skipped.map((s) => s.id), ['a'])
  const clear = planBulk(ISSUES, { kind: 'cycle', cycle: null })
  assertEquals(clear.cycleRemove, [{ project: 'p1', cycle: 'c1', id: 'a' }, { project: 'p2', cycle: 'c9', id: 'c' }])
  assertEquals(requestCount(clear), 2)
})

Deno.test('epic moves remove the old module then add to the new one', () => {
  const p = planBulk(ISSUES, { kind: 'module', module: 'm2' })
  assertEquals(p.moduleRemove, [{ project: 'p1', module: 'm1', id: 'a' }])
  assertEquals(p.moduleAdd, [{ project: 'p1', module: 'm2', ids: ['a', 'b'] }, { project: 'p2', module: 'm2', ids: ['c'] }])
})

Deno.test('estimates go through the mapping client; archive only done/cancelled', () => {
  const e = planBulk(ISSUES, { kind: 'estimate', value: 3 })
  assertEquals(e.patches.every((x) => x.via === 'mapped'), true)
  const a = planBulk(ISSUES, { kind: 'archive' }, { stateGroup: (s) => (s === 's-done' ? 'completed' : 'unstarted') })
  assertEquals(a.archive, [{ project: 'p1', id: 'a' }])
  assertEquals(a.skipped.length, 2)
})

Deno.test('retryAfterSeconds reads DRF throttle messages', () => {
  assertEquals(retryAfterSeconds({ status: 429, body: { detail: 'Request was throttled. Expected available in 37 seconds.' } }), 37)
  assertEquals(retryAfterSeconds({ status: 429, body: {} }), 60)
  assertEquals(retryAfterSeconds({ status: 500 }), undefined)
})

Deno.test('runBulk: order, 429 wait-and-retry, per-item failures', async () => {
  const plan = planBulk(ISSUES, { kind: 'module', module: 'm2' })
  plan.patches.push({ id: 'z', project: 'p1', patch: { priority: 'low' }, via: 'raw' })
  const log: string[] = []
  let throttled = false
  const sleeps: number[] = []
  const res = await runBulk(plan, {
    patch: (p) => {
      log.push(`patch ${p.id}`)
      return Promise.reject(new Error('boom'))
    },
    cycleAdd: () => Promise.resolve(),
    cycleRemove: () => Promise.resolve(),
    moduleAdd: (_p, m, ids) => {
      log.push(`add ${m} ${ids.join(',')}`)
      if (!throttled) {
        throttled = true
        return Promise.reject({ status: 429, body: { detail: 'Expected available in 2 seconds.' } })
      }
      return Promise.resolve()
    },
    moduleRemove: (_p, m, id) => {
      log.push(`remove ${m} ${id}`)
      return Promise.resolve()
    },
    archive: () => Promise.resolve(),
    remove: () => Promise.resolve(),
  }, { concurrency: 1, sleep: (ms) => (sleeps.push(ms), Promise.resolve()) })
  assertEquals(log[0], 'remove m1 a')
  assertEquals(sleeps, [2250])
  assertEquals(res.ok, 4) // a removed, a+b added (after retry), c added
  assertEquals(res.failed.map((f) => f.ids), [['z']])
})

Deno.test('bulk dates skip unchanged items and ones that would end before they start', () => {
  const items = [mk('a', { target_date: '2026-10-09' }), mk('b', { start_date: '2026-10-12' }), mk('c')]
  const due = planBulk(items, { kind: 'date', field: 'target_date', value: '2026-10-09' })
  assertEquals(due.patches.map((x) => [x.id, x.patch]), [['c', { target_date: '2026-10-09' }]])
  assertEquals(due.skipped.map((s) => [s.id, s.reason]), [['a', 'already that date'], ['b', 'the due date would be before its start']])
  const clear = planBulk(items, { kind: 'date', field: 'target_date', value: null })
  assertEquals(clear.patches.map((x) => [x.id, x.patch]), [['a', { target_date: null }]])
  const start = planBulk(items, { kind: 'date', field: 'start_date', value: '2026-10-10' })
  assertEquals(start.skipped.map((s) => s.id), ['a'])
  assertEquals(start.patches.map((x) => x.id), ['b', 'c'])
})

Deno.test('bulk re-parent refuses loops, self and other projects; delete takes every item', () => {
  const items = [mk('a', { parent: 'p' }), mk('b'), mk('p'), mk('g'), mk('x', { project: 'p2' })]
  // `p` is the new parent; `g` is p's own parent, so g cannot go under p.
  const plan = planBulk(items, { kind: 'parent', parent: 'p', parentProject: 'p1', ancestors: ['g'] })
  assertEquals(plan.patches.map((x) => [x.id, x.patch]), [['b', { parent: 'p' }]])
  assertEquals(plan.skipped.map((s) => [s.id, s.reason]), [
    ['a', 'already under that item'],
    ['p', 'an item cannot be its own parent'],
    ['g', 'the new parent is one of its own sub-items'],
    ['x', 'the parent is in another project'],
  ])
  const detach = planBulk(items, { kind: 'parent', parent: null })
  assertEquals(detach.patches.map((x) => [x.id, x.patch]), [['a', { parent: null }]])
  const del = planBulk(items, { kind: 'delete' })
  assertEquals([del.remove.length, requestCount(del)], [5, 5])
})

Deno.test('runBulk: runs tasks together, but every removal finishes before an addition starts', async () => {
  // Epic move: a leaves m1, all three join m2 (a sprint move plans no removal; Plane moves it).
  const plan = planBulk(ISSUES, { kind: 'module', module: 'm2' })
  plan.patches.push({ id: 'b', project: 'p1', patch: { priority: 'low' }, via: 'raw' }, { id: 'c', project: 'p2', patch: { priority: 'low' }, via: 'raw' })
  let inFlight = 0
  let peak = 0
  let removing = 0
  const overlaps: string[] = []
  const slow = async (what: string, removal: boolean) => {
    if (!removal && removing > 0) overlaps.push(what)
    if (removal) removing++
    peak = Math.max(peak, ++inFlight)
    await new Promise((r) => setTimeout(r, 5))
    inFlight--
    if (removal) removing--
  }
  const res = await runBulk(plan, {
    patch: (p) => slow(`patch ${p.id}`, false),
    cycleAdd: () => Promise.resolve(),
    cycleRemove: () => Promise.resolve(),
    moduleAdd: (_p, m) => slow(`add ${m}`, false),
    moduleRemove: (_p, m) => slow(`remove ${m}`, true),
    archive: () => Promise.resolve(),
    remove: () => Promise.resolve(),
  })
  assertEquals(overlaps, [])
  assertEquals(res.failed, [])
  // No two-at-a-time ceiling: the two additions and two patches ran together.
  assertEquals(peak >= 3, true, `peak ${peak}`)
})
