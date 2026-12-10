import { assert, assertEquals } from 'jsr:@std/assert@1'
import {
  addAddendum,
  buildReport,
  canonicalJson,
  compareReports,
  editDraft,
  finalizeReport,
  hypothesisRef,
  linkActionItem,
  runEvents,
  runVerdict,
  syncActionItem,
  verifyReport,
  workingDaysBetween,
} from './report-model.ts'
import { FINISHED } from './testdata.ts'
import { runModel } from '../../../../../modules/platform/src/gamedays/data/runs.ts'

const draft = () => buildReport({
  wf: FINISHED,
  notes: [{ id: 'n1', at: '2026-12-01T10:08:00Z', by: 'sam', text: 'Pager went to the wrong rota', tags: ['surprise'] }],
  alerts: [{ alertname: 'CartPodRestarted', severity: 'warning', firedAt: '2026-12-01T10:07:10Z' }, { alertname: 'NodeDown', severity: 'critical', firedAt: '2026-12-01T10:20:00Z' }],
  blast: { 'pod-delete-one': 'low', 'network-latency': 'medium' },
  hypotheses: { 'pod-delete-one': 'One replica can go.' },
  now: '2026-12-01T10:41:00Z',
})

Deno.test('the draft carries hypotheses, checkpoints, detection, timeline and score', () => {
  const r = draft()
  assertEquals(r.id, 'shop.gameday-checkout-x7k2p')
  assertEquals(r.verdict, 'failed')
  assertEquals(r.planGeneration, '7')
  assertEquals(r.hypotheses.map((h) => [h.scenario, h.verdict, h.recoverySeconds]), [['pod-delete-one', 'Pass', 14], ['network-latency', 'Fail', undefined]])
  assertEquals(r.checkpoints, [{ stage: 2, question: 'Stage 1 held. Proceed?', decision: 'proceed', approver: 'ana', note: 'go', at: '2026-12-01T10:12:00Z', late: false }])
  assertEquals(r.detection[0], { alert: 'CartPodRestarted', expected: true, expectedWithinSeconds: 120, firedAfterSeconds: 70, severity: 'warning', met: true })
  assertEquals(r.detection[1].expected, false)
  // hypotheses 1/(1+2); detection 1 - 0.1 (one unexpected critical); recovery 1/1; slo 1.5× → 0.5
  assertEquals(r.score.parts, { hypotheses: 1 / 3, detection: 0.9, recovery: 1, slo: 0.5 })
  assertEquals(r.score.total, Math.round((100 * (40 / 3 + 18 + 20 + 5)) / 90))
  assert(r.timeline.some((t) => t.kind === 'note' && t.by === 'sam'))
  assert(r.summary.includes('most valuable'))
  assertEquals(r.status, 'draft')
})

Deno.test('the server parse agrees with the console run model (one fixture, two readers)', () => {
  const m = runModel(FINISHED as never)
  const r = draft()
  assertEquals(m.phase, r.verdict)
  assertEquals(m.stages.flatMap((s) => s.faults.map((f) => f.verdict ?? 'NotRun')), r.hypotheses.map((h) => h.verdict))
})

Deno.test('a finalized report is immutable: edits refused, hash verifies, addenda only', async () => {
  const edited = editDraft(draft(), { summary: 'Blameless summary.', retro: { learnings: 'Timeouts on the DB client.' } }, 'ana', '2026-12-02T09:00:00Z')
  assert(edited.ok)
  const fin = await finalizeReport(edited.report, 'ana', '2026-12-02T10:00:00Z')
  assert(fin.ok)
  const r = fin.report
  assertEquals(r.status, 'final')
  assertEquals(r.sha256?.length, 64)
  assert(await verifyReport(r))
  assertEquals(r.score.parts.process !== undefined, true)

  const again = editDraft(r, { summary: 'rewrite history' }, 'ana', '2026-12-03T00:00:00Z')
  assertEquals(again.ok, false)
  assertEquals(again.ok ? 0 : again.status, 409)
  assertEquals((await finalizeReport(r, 'ana', 'x')).ok, false)

  // Tampering with the stored content is detected.
  assertEquals(await verifyReport({ ...r, summary: 'tampered' }), false)
  assertEquals(await verifyReport({ ...r, hypotheses: r.hypotheses.map((h) => ({ ...h, verdict: 'Pass' as const })) }), false)

  // Addenda and action items stay live without breaking the hash.
  const add = addAddendum(r, 'Follow-up: the DB timeout fix shipped.', 'ana', '2026-12-05T00:00:00Z')
  assert(add.ok)
  const linked = linkActionItem(add.report, { title: 'Add DB client timeout', tracker: 'gitea', url: 'https://gitea/shop/cart/issues/12', ref: 'shop/cart#12' }, 'ana', 'z', 'ai1')
  assert(linked.ok)
  const synced = syncActionItem(linked.report, 'ai1', 'closed', 'z2')
  assert(await verifyReport(synced))
  assertEquals(addAddendum(draft(), 'x', 'a', 'b').ok, false)
})

Deno.test('the process score counts action items for failed hypotheses', async () => {
  const r = draft()
  const failed = r.hypotheses.find((h) => h.verdict === 'Fail')!
  const linked = linkActionItem(r, { title: 't', tracker: 'plane', url: 'https://plane/x', ref: 'X-1', source: { kind: 'hypothesis', ref: hypothesisRef(failed) } }, 'ana', 'z', 'ai')
  assert(linked.ok)
  const without = await finalizeReport(r, 'ana', '2026-12-02T10:00:00Z')
  const withItem = await finalizeReport(linked.report, 'ana', '2026-12-02T10:00:00Z')
  assert(without.ok && withItem.ok)
  assert(withItem.report.score.parts.process! > without.report.score.parts.process!)
})

Deno.test('action item links are validated and de-duplicated', () => {
  const r = draft()
  assertEquals(linkActionItem(r, { title: 't', tracker: 'jira', url: 'https://x', ref: 'r' }, 'a', 'b', 'c').ok, false)
  assertEquals(linkActionItem(r, { title: 't', tracker: 'gitea', url: 'javascript:alert(1)', ref: 'r' }, 'a', 'b', 'c').ok, false)
  const once = linkActionItem(r, { title: 't', tracker: 'gitea', url: 'https://g/1', ref: 'r' }, 'a', 'b', 'c')
  assert(once.ok)
  assertEquals(linkActionItem(once.report, { title: 't', tracker: 'gitea', url: 'https://g/1', ref: 'r' }, 'a', 'b', 'd').ok, false)
})

Deno.test('canonical JSON ignores key order', () => {
  assertEquals(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] }), canonicalJson({ a: [{ c: 3, d: 2 }], b: 1 }))
})

Deno.test('verdicts: an abort annotation wins over a pass', () => {
  assertEquals(runVerdict({ metadata: { name: 'x', annotations: { 'adhar.io/abort-reason': 'lever engaged' } }, status: { phase: 'Failed', finishedAt: 'z' } }), 'aborted')
  assertEquals(runVerdict({ metadata: { name: 'x' }, status: { phase: 'Error', finishedAt: 'z' } }), 'error')
})

Deno.test('transitions carry deterministic keys', () => {
  const ev = runEvents({ ...FINISHED, status: { ...FINISHED.status, finishedAt: undefined, phase: 'Running', nodes: { d: { ...FINISHED.status!.nodes!.d, phase: 'Running' } } } })
  assertEquals(ev.map((e) => e.key), ['u-1:started', 'u-1:cp:d'])
  assertEquals(runEvents(FINISHED).at(-1), { type: 'completed', key: 'u-1:completed', verdict: 'failed' })
})

Deno.test('working days skip weekends', () => {
  // Fri → next Fri = 5 working days
  assertEquals(workingDaysBetween('2026-12-04T10:00:00Z', '2026-12-11T10:00:00Z'), 5)
})

Deno.test('compare lines up hypotheses and the score delta', () => {
  const a = draft()
  const b = { ...draft(), id: 'b', score: { parts: {}, total: (a.score.total ?? 0) + 10 }, hypotheses: a.hypotheses.map((h) => ({ ...h, verdict: 'Pass' as const })) }
  const c = compareReports(a, b)
  assertEquals(c.scoreDelta, 10)
  assertEquals(c.hypotheses.filter((h) => h.changed).length, 1)
})
