/**
 * The game-day report as a PDF (design 0026 §8.7, "Finalize … writes the
 * PDF") — the report's sections, in order, drawn with the console's own
 * dependency-free PDF writer (`@adhar/utils/pdf`), the same one the chaos and
 * performance reports use. No new dependency. Pure: returns bytes.
 *
 * Loaded on demand by the view, so it costs nothing until someone downloads.
 */

import { type Cell, coverBand, facts, footers, kpis, Layout, MUTED, PdfDocument, table, tone, utc, WHITE } from '@adhar/utils/pdf'
import type { GameDayReport } from '../../../../../apps/console/app/server/gamedays/report-model.ts'

type Tone = 'good' | 'bad' | 'warn' | 'none'

const VERDICT_TONE: Record<GameDayReport['verdict'], Tone> = { passed: 'good', failed: 'bad', aborted: 'warn', error: 'none' }
const H_TONE: Record<string, Tone> = { Pass: 'good', Fail: 'bad', Error: 'warn', NotRun: 'none' }
const RETRO: Array<[keyof GameDayReport['retro'], string]> = [
  ['wentWell', 'What went well'],
  ['wentPoorly', 'What went poorly'],
  ['surprises', 'Surprises'],
  ['runbookEffectiveness', 'Runbook effectiveness'],
  ['learnings', 'Learnings'],
]

export interface GameDayPdfMeta {
  generatedAt: string
  generatedBy?: string
  /** Earlier reports of the same plan, newest first, for section 10. */
  previous?: Array<Pick<GameDayReport, 'run' | 'verdict' | 'score' | 'window'>>
}

export function gameDayReportPdf(r: GameDayReport, meta: GameDayPdfMeta): Uint8Array {
  const title = r.displayName ?? r.plan
  const doc = new PdfDocument({ title: `Game Day Report — ${title}`, subject: `${r.run} in ${r.environment ?? r.namespace}`, author: meta.generatedBy ?? 'Adhar Console' })
  doc.addPage()
  coverBand(doc, 120)
  doc.text('GAME DAY REPORT', 40, 34, { font: 'bold', size: 9, color: WHITE })
  doc.text(title.slice(0, 70), 40, 52, { font: 'bold', size: 20, color: WHITE })
  doc.text(`${r.run} · ${r.environment ?? r.namespace} · ${r.status === 'final' ? 'FINAL' : 'DRAFT'}`, 40, 82, { size: 10, color: WHITE })
  const L = new Layout(doc)
  L.y = 140

  // 1. header
  L.section('Header')
  facts(L, [
    { label: 'Plan', value: `${r.plan}${r.planGeneration ? ` @ generation ${r.planGeneration}` : ''}` },
    { label: 'Run', value: r.run, mono: true },
    { label: 'Environment', value: `${r.environment ?? '—'} (namespace ${r.namespace})` },
    { label: 'Targets', value: r.targets.join(', ') || '—' },
    { label: 'Window', value: `${utc(r.window.start)} → ${utc(r.window.end)}` },
    { label: 'Participants', value: r.participants.map((p) => `${p.role}: ${p.user ?? p.group ?? '—'}${p.briefed === false ? ' (unbriefed)' : ''}`).join('; ') || '—' },
    ...(r.platform ? [{ label: 'Platform', value: Object.entries(r.platform).map(([k, v]) => `${k} ${v}`).join(', ') }] : []),
    ...(r.dryRun ? [{ label: 'Mode', value: 'Rehearsal (dry run): no fault was injected.' }] : []),
  ])

  // 2. executive summary
  L.section('Executive summary')
  kpis(L, [
    { value: r.verdict.toUpperCase(), label: 'verdict', color: tone(VERDICT_TONE[r.verdict]) },
    { value: r.score.total !== undefined ? String(r.score.total) : '—', label: 'score (0–100)', color: tone(r.score.total === undefined ? 'none' : r.score.total >= 80 ? 'good' : r.score.total >= 60 ? 'warn' : 'bad') },
    { value: `${r.hypotheses.filter((h) => h.verdict === 'Pass').length}/${r.hypotheses.filter((h) => h.verdict !== 'NotRun').length}`, label: 'hypotheses held', color: tone('none') },
    { value: String(r.actionItems.length), label: 'action items', color: tone('none') },
  ])
  L.para(r.summary || 'No summary written.', { size: 10 })
  if (r.abortReason) L.para(`Aborted: ${r.abortReason}`, { size: 9, color: tone('warn') })

  // 3. hypotheses × results
  L.section('Hypotheses and results')
  if (r.hypotheses.length) {
    table(L, [{ title: 'Stage / fault', width: 4 }, { title: 'Probe', width: 1.2 }, { title: 'Recovery', width: 1.4 }, { title: 'Result', width: 1.5 }], r.hypotheses.map((h): Cell[] => [
      { text: `${h.stage}: ${h.scenario} → ${h.app}`, ...(h.hypothesis ? { sub: h.hypothesis } : {}) },
      { text: h.probeSuccess !== undefined ? `${h.probeSuccess}%` : '—', mono: true },
      { text: h.recoverySeconds !== undefined ? `${h.recoverySeconds}s${h.recoveryObjectiveSeconds !== undefined ? ` / ${h.recoveryObjectiveSeconds}s` : ''}` : '—', mono: true },
      { text: '', pill: { tone: H_TONE[h.verdict], label: h.verdict === 'Pass' ? 'Held' : h.verdict === 'Fail' ? 'Broke' : h.verdict === 'NotRun' ? 'Not run' : 'Error' } },
    ]))
  } else L.para('No fault ran.')

  // 4. detection and response
  L.section('Detection and response')
  if (r.detection.length) {
    table(L, [{ title: 'Alert', width: 3 }, { title: 'Expected within', width: 1.6 }, { title: 'Fired after', width: 1.6 }, { title: 'Result', width: 1.5 }], r.detection.map((d): Cell[] => [
      { text: d.alert, ...(d.severity ? { sub: d.severity } : {}) },
      { text: d.expectedWithinSeconds !== undefined ? `${d.expectedWithinSeconds}s` : d.expected ? 'any time' : 'not expected', mono: true },
      { text: d.firedAfterSeconds !== undefined ? `${d.firedAfterSeconds}s` : 'did not fire', mono: true },
      { text: '', pill: d.expected ? { tone: d.met ? 'good' : 'bad', label: d.met ? 'Detected' : 'Missed' } : { tone: 'warn', label: 'Unexpected' } },
    ]))
  } else L.para('No alert expectations were declared and no alert fired in the window.')

  // 5. steady state & SLO (the numbers the run measured; charts live in the console)
  L.section('Steady state and SLO')
  const parts = r.score.parts
  facts(L, [
    { label: 'Preflight', value: r.preflight ? (r.preflight.passed ? 'Passed: steady state held before injection.' : `Refused${r.preflight.message ? `: ${r.preflight.message}` : ''}`) : 'Not recorded' },
    { label: 'Score parts', value: (['hypotheses', 'detection', 'recovery', 'slo', 'process'] as const).map((k) => `${k} ${parts[k] !== undefined ? Math.round(parts[k]! * 100) : 'n/a'}`).join(' · ') },
  ])

  // 6. timeline
  L.section('Timeline')
  if (r.timeline.length) {
    table(L, [{ title: 'Time (UTC)', width: 1.6 }, { title: 'What happened', width: 6 }], r.timeline.slice(0, 200).map((t): Cell[] => [
      { text: t.at.slice(11, 19), mono: true },
      { text: t.text, ...(t.by || t.tags?.length ? { sub: [t.by, ...(t.tags ?? [])].filter(Boolean).join(' · ') } : {}) },
    ]))
  } else L.para('No timeline was recorded.')

  // 7. checkpoints and aborts
  L.section('Checkpoint decisions and aborts')
  if (r.checkpoints.length) {
    table(L, [{ title: 'Before stage', width: 1.2 }, { title: 'Question', width: 4 }, { title: 'Decision', width: 2.2 }], r.checkpoints.map((c): Cell[] => [
      { text: String(c.stage), mono: true },
      { text: c.question ?? '—', ...(c.note ? { sub: c.note } : {}) },
      { text: c.decision ? `${c.decision}${c.approver ? ` — ${c.approver}` : ''}${c.late ? ' (late)' : ''}` : 'no decision (timed out)' },
    ]))
  } else L.para('The plan had no checkpoints.')

  // 8. retrospective
  L.section('Retrospective')
  for (const [k, label] of RETRO) {
    L.h3(label)
    L.para(r.retro[k] || '—', { size: 9.5 })
  }

  // 9. action items
  L.section('Action items')
  if (r.actionItems.length) {
    table(L, [{ title: 'Item', width: 4 }, { title: 'Tracker', width: 2 }, { title: 'State', width: 1.4 }], r.actionItems.map((a): Cell[] => [
      { text: a.title, sub: a.url },
      { text: `${a.tracker} ${a.ref}`, mono: true },
      { text: '', pill: { tone: a.state === 'closed' ? 'good' : 'warn', label: a.state ?? 'open' } },
    ]))
  } else L.para('No action items.')

  // 10. comparison with previous runs
  L.section('Comparison with previous runs')
  if (meta.previous?.length) {
    table(L, [{ title: 'Run', width: 3 }, { title: 'When', width: 2.4 }, { title: 'Verdict', width: 1.4 }, { title: 'Score', width: 1 }], meta.previous.slice(0, 10).map((p): Cell[] => [
      { text: p.run, mono: true },
      { text: utc(p.window.start) },
      { text: '', pill: { tone: VERDICT_TONE[p.verdict], label: p.verdict } },
      { text: p.score.total !== undefined ? String(p.score.total) : '—', mono: true },
    ]))
  } else L.para('This is the plan\'s first recorded run.')

  // 11. appendix
  L.section('Appendix')
  for (const a of r.addenda) L.para(`Addendum ${utc(a.at)} by ${a.by}: ${a.text}`, { size: 9 })
  L.para(r.sha256 ? `SHA-256 of the finalized report: ${r.sha256}` : 'Draft — not finalized, so not hashed.', { size: 8.5, color: MUTED })
  if (r.snapshot) L.para(`Plan snapshot: ${JSON.stringify(r.snapshot).slice(0, 3000)}`, { size: 7, color: MUTED, font: 'mono' })

  footers(doc, `Game Day Report · ${title} · ${r.run} · ${r.status === 'final' ? `final ${utc(r.finalizedAt)}` : 'draft'} · generated ${utc(meta.generatedAt)}${meta.generatedBy ? ` by ${meta.generatedBy}` : ''}`)
  return doc.output()
}
