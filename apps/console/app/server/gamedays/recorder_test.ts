import { assert, assertEquals } from 'jsr:@std/assert@1'
import { resetPlatformDomain } from '@adhar/utils'
import type { NotificationDoc } from '../notify.ts'
import { annotationsFor, GameDayRecorder, notificationFor, type RecorderDeps, type RecorderStore, reportLink, runLink } from './recorder.ts'
import { type GameDayReport, REPORT_KIND, runEvents, type WfLike } from './report-model.ts'
import { FINISHED } from './testdata.ts'

function harness(runs: WfLike[]) {
  const docs = new Map<string, unknown>()
  const store: RecorderStore = {
    get: <T>(k: string, id: string) => Promise.resolve(docs.has(`${k}/${id}`) ? { data: structuredClone(docs.get(`${k}/${id}`)) as T } : null),
    put: (k, id, d) => (docs.set(`${k}/${id}`, structuredClone(d)), Promise.resolve(d)),
    query: <T>(k: string) => Promise.resolve({ items: [...docs.entries()].filter(([x]) => x.startsWith(`${k}/`)).map(([, v]) => ({ data: v as T })), total: 0 }),
  }
  const emitted: Array<{ tenant: string; doc: NotificationDoc }> = []
  const annotated: string[] = []
  let issue: 'open' | 'closed' = 'open'
  const deps: RecorderDeps = {
    listRuns: () => Promise.resolve(runs),
    store: () => Promise.resolve(store),
    emit: (tenant, doc) => (emitted.push({ tenant, doc }), Promise.resolve()),
    tenantOf: () => Promise.resolve('acme'),
    audience: (ps, roles) => Promise.resolve(ps.filter((p) => !roles || roles.includes(p.role)).map((p) => `id-${p.user}`)),
    alerts: () => Promise.resolve([]),
    catalogue: () => Promise.resolve({ blast: {}, hypotheses: {} }),
    annotate: (r) => (annotated.push(r.id), Promise.resolve()),
    issueState: () => Promise.resolve(issue),
    now: () => Date.parse('2026-12-01T11:00:00Z'),
    log: () => {},
  }
  return { deps, docs, emitted, annotated, setIssue: (s: 'open' | 'closed') => (issue = s) }
}

Deno.test('a finished run is frozen once, annotated once, and its transitions notified once', async () => {
  const h = harness([FINISHED])
  const rec = new GameDayRecorder(h.deps)
  await rec.tick()
  await rec.tick()
  const report = h.docs.get(`${REPORT_KIND}/shop.gameday-checkout-x7k2p`) as GameDayReport
  assertEquals(report.status, 'draft')
  assertEquals(h.annotated, ['shop.gameday-checkout-x7k2p'])
  assertEquals(h.emitted.map((e) => e.doc.key), ['u-1:started', 'u-1:completed'])
  assertEquals(h.emitted[0].tenant, 'acme')
  assertEquals(h.emitted[0].doc.audience, ['id-ana'])
})

Deno.test('an existing report is never rebuilt (its owner may be editing it)', async () => {
  const h = harness([FINISHED])
  h.docs.set(`${REPORT_KIND}/shop.gameday-checkout-x7k2p`, { id: 'shop.gameday-checkout-x7k2p', summary: 'edited by the owner', actionItems: [], participants: [], status: 'draft', recordedAt: '2026-12-01T10:41:00Z' })
  await new GameDayRecorder(h.deps).tick()
  assertEquals((h.docs.get(`${REPORT_KIND}/shop.gameday-checkout-x7k2p`) as GameDayReport).summary, 'edited by the owner')
  assertEquals(h.annotated, [])
})

Deno.test('a waiting checkpoint notifies approvers and owner, keyed by its node', () => {
  const running: WfLike = { ...FINISHED, status: { phase: 'Running', startedAt: 'x', nodes: { d: { ...FINISHED.status!.nodes!.d, phase: 'Running', finishedAt: undefined } } } }
  const cp = runEvents(running).find((e) => e.type === 'checkpoint')!
  const n = notificationFor(cp, running, 'now')
  assertEquals(n.roles, ['approver', 'owner'])
  assertEquals(n.doc.key, 'u-1:cp:d')
  assert(n.doc.href?.includes('gameday=shop%2Fgameday-checkout-x7k2p'))
})

Deno.test('action-item state syncs into the report without breaking its hash', async () => {
  const h = harness([FINISHED])
  const rec = new GameDayRecorder(h.deps)
  await rec.tick()
  const key = `${REPORT_KIND}/shop.gameday-checkout-x7k2p`
  const r = h.docs.get(key) as GameDayReport
  r.actionItems.push({ id: 'a1', title: 't', tracker: 'gitea', url: 'https://g/shop/cart/issues/1', ref: 'shop/cart#1', state: 'open', createdBy: 'ana', createdAt: 'z', due: '2026-11-01' })
  h.docs.set(key, r)
  h.setIssue('closed')
  await new GameDayRecorder(h.deps).tick()
  assertEquals((h.docs.get(key) as GameDayReport).actionItems[0].state, 'closed')
})

Deno.test('Grafana annotations: one for the run, one per fault window, tagged gameday', () => {
  const h = harness([FINISHED])
  void h
  const r = { id: 'x', plan: 'checkout', run: 'r1', environment: 'test', targets: ['cart'], verdict: 'failed', window: { start: '2026-12-01T10:00:00Z', end: '2026-12-01T10:40:00Z' },
    hypotheses: [{ stage: 'one-pod', stageIndex: 1, scenario: 'pod-delete-one', app: 'cart', verdict: 'Pass', startedAt: '2026-12-01T10:06:00Z', endedAt: '2026-12-01T10:07:00Z' }] } as unknown as GameDayReport
  const a = annotationsFor(r)
  assertEquals(a.length, 2)
  assert(a.every((x) => x.tags[0] === 'gameday' && x.tags.includes('r1') && x.tags.includes('test')))
  assertEquals(a[1].timeEnd! - a[1].time, 60_000)
})

Deno.test('notification links are absolute: CONSOLE_PUBLIC_URL, else the console derived from the platform domain', () => {
  const keys = ['CONSOLE_PUBLIC_URL', 'AUTH_PUBLIC_URL', 'ADHAR_CONSOLE_URL', 'ADHAR_DOMAIN']
  const saved = Object.fromEntries(keys.map((k) => [k, Deno.env.get(k)]))
  try {
    for (const k of keys) Deno.env.delete(k)
    Deno.env.set('ADHAR_DOMAIN', 'adhar.localtest.me:8443')
    resetPlatformDomain()
    assertEquals(runLink('shop', 'gd-1'), 'https://console.adhar.localtest.me:8443/deliver?section=chaos&tab=gamedays&gameday=shop%2Fgd-1')
    Deno.env.set('CONSOLE_PUBLIC_URL', 'https://ops.example.com/')
    assertEquals(reportLink('shop.gd-1'), 'https://ops.example.com/deliver?section=chaos&tab=gamedays&gdreport=shop.gd-1')
  } finally {
    for (const k of keys) saved[k] === undefined ? Deno.env.delete(k) : Deno.env.set(k, saved[k]!)
    resetPlatformDomain()
  }
})
