import { assert, assertStringIncludes } from 'jsr:@std/assert@1'
import { buildReport, finalizeReport } from '../../../../../apps/console/app/server/gamedays/report-model.ts'
import { FINISHED } from '../../../../../apps/console/app/server/gamedays/testdata.ts'
import { gameDayReportPdf } from './report-pdf.ts'

Deno.test('the game-day PDF renders every section, the verdict and the hash', async () => {
  const draft = buildReport({ wf: FINISHED, notes: [{ id: 'n', at: '2026-12-01T10:08:00Z', by: 'sam', text: 'Pager went to the wrong rota' }], now: '2026-12-01T10:41:00Z' })
  const fin = await finalizeReport({ ...draft, retro: { learnings: 'Add a DB client timeout.' } }, 'ana', '2026-12-02T10:00:00Z')
  assert(fin.ok)
  const bytes = gameDayReportPdf(fin.report, { generatedAt: '2026-12-02T10:01:00Z', generatedBy: 'ana', previous: [{ run: 'gameday-checkout-old', verdict: 'passed', score: { parts: {}, total: 88 }, window: { start: '2026-11-01T10:00:00Z' } }] })
  const out = Array.from(bytes, (c) => String.fromCharCode(c)).join('')
  assert(out.startsWith('%PDF-1.4'))
  for (const s of ['GAME DAY REPORT', 'HEADER', 'EXECUTIVE SUMMARY', 'HYPOTHESES AND RESULTS', 'DETECTION AND RESPONSE', 'TIMELINE', 'CHECKPOINT DECISIONS', 'RETROSPECTIVE', 'ACTION ITEMS', 'COMPARISON WITH PREVIOUS RUNS', 'APPENDIX', 'FAILED', 'gameday-checkout-old', 'Add a DB client timeout', fin.report.sha256!, 'Page 1 of']) {
    assertStringIncludes(out, s)
  }
  assert(bytes.length < 300_000)
})

Deno.test('a draft PDF says it is a draft and carries no hash', () => {
  const draft = buildReport({ wf: FINISHED, now: '2026-12-01T10:41:00Z' })
  const out = Array.from(gameDayReportPdf(draft, { generatedAt: 'x' }), (c) => String.fromCharCode(c)).join('')
  assertStringIncludes(out, 'DRAFT')
  assertStringIncludes(out, 'not hashed')
})
