import { useMemo, useState } from 'react'
import { gitea, plane } from '@adhar/api-clients'
import { Badge, Button, EmptyState, Field, Input, Modal, Select, Skeleton, Textarea, useOptionalUser, usePlaneWorkspace, useToast, useToolPublicUrl } from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import { ChaosDrawer } from '../../views/chaos-run-canvas.tsx'
import { addAddendum, editReport, finalizeReport, type GameDayReport, linkActionItem, useInvalidateGameDays, useReport } from '../data/hooks.ts'
import { fmtSeconds, Section, VerdictBadge } from './ui.tsx'

const giteaClient = gitea.GiteaClient.auto({ tool: 'gitea' })
const planeClient = plane.PlaneClient.auto({ tool: 'plane' })

const RETRO: Array<[keyof GameDayReport['retro'], string]> = [
  ['wentWell', 'What went well'],
  ['wentPoorly', 'What went poorly'],
  ['surprises', 'Surprises'],
  ['runbookEffectiveness', 'Runbook effectiveness'],
  ['learnings', 'Learnings'],
]

function download(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1_000)
}

/**
 * The game-day report (design 0026 §8.7): frozen by the recorder when the run
 * ends, edited as a draft (summary, retro), then FINALIZED by the plan owner —
 * after which it is immutable (SHA-256 over its canonical content) and only
 * addenda and action-item links may be added.
 */
export function ReportDrawer({ id, onClose, onCompare, onOpenRun }: { id: string; onClose(): void; onCompare?(other: string): void; onOpenRun?(ns: string, run: string): void }) {
  const q = useReport(id)
  const r = q.data?.report
  const toast = useToast()
  const invalidate = useInvalidateGameDays()
  const user = useOptionalUser()
  const [busy, setBusy] = useState(false)
  const [addendum, setAddendum] = useState('')
  const [creating, setCreating] = useState<{ title: string; source?: { kind: 'note' | 'hypothesis' | 'retro'; ref: string } } | null>(null)
  const [compareWith, setCompareWith] = useState('')
  const final = r?.status === 'final'

  const act = async (f: () => Promise<unknown>, ok: string) => {
    setBusy(true)
    try {
      await f()
      toast.success(ok)
      invalidate()
      void q.refetch()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const pdf = async () => {
    if (!r) return
    try {
      const { gameDayReportPdf } = await import('../data/report-pdf.ts')
      const bytes = gameDayReportPdf(r, { generatedAt: new Date().toISOString(), generatedBy: user?.email || user?.name })
      download(`gameday-${r.namespace}-${r.run}.pdf`, new Blob([bytes as BlobPart], { type: 'application/pdf' }))
    } catch (e) {
      // The generator is a lazy chunk: a failed load used to fail silently.
      toast.error("Couldn't create the PDF", { description: (e as Error).message })
    }
  }

  return (
    <ChaosDrawer
      widthKey="gameday-report"
      eyebrow={r ? `Game-day report · ${r.namespace}/${r.plan}` : 'Game-day report'}
      title={r ? r.displayName || r.plan : id}
      badge={r ? <><VerdictBadge verdict={r.verdict} />{final ? <Badge tone="violet">final</Badge> : <Badge tone="amber">draft</Badge>}{r.dryRun ? <Badge tone="sky">rehearsal</Badge> : null}{q.data?.verified === false ? <Badge tone="rose">hash mismatch</Badge> : null}</> : null}
      onClose={onClose}
      actions={r
        ? (
          <>
            {onOpenRun ? <Button size="sm" variant="ghost" onClick={() => onOpenRun(r.namespace, r.run)}>Run</Button> : null}
            <Button size="sm" variant="secondary" onClick={() => void pdf()}>PDF</Button>
            {!final ? <Button size="sm" variant="primary" disabled={busy} onClick={() => void act(() => finalizeReport(id), 'Finalized: the report is now immutable.')}>Finalize</Button> : null}
          </>
        )
        : null}
    >
      <div className="space-y-3 p-4 sm:p-5">
        {q.isLoading ? <Skeleton height={300} /> : !r ? <EmptyState tone="error" title="Report not found" description={(q.error as Error | null)?.message ?? `No report ${id} yet: it is written when the run ends.`} /> : (
          <>
            <div className="grid gap-2 sm:grid-cols-4">
              <Fact label="Score" value={r.score.total !== undefined ? String(r.score.total) : '—'} />
              <Fact label="Window" value={r.window.start ? `${new Date(r.window.start).toLocaleString()}` : '—'} sub={r.window.start && r.window.end ? fmtSeconds((Date.parse(r.window.end) - Date.parse(r.window.start)) / 1000) : undefined} />
              <Fact label="Environment" value={r.environment ?? r.namespace} sub={r.targets.join(', ')} />
              <Fact label="Status" value={final ? 'final' : 'draft'} sub={final ? `${r.finalizedBy ?? ''} ${r.finalizedAt ? formatRelative(r.finalizedAt) : ''}` : r.updatedBy ? `edited by ${r.updatedBy}` : undefined} />
            </div>
            {r.abortReason ? <p className="rounded-lg bg-amber-50 px-3 py-2 text-[12.5px] text-amber-900 dark:bg-amber-500/10 dark:text-amber-100">Aborted: {r.abortReason}</p> : null}
            <Summary r={r} final={final} busy={busy} onSave={(summary) => void act(() => editReport(id, { summary }), 'Summary saved')} />
            <Section title="Hypotheses">
              <table className="w-full text-[12px]">
                <thead className="text-left text-content-subtle"><tr><th>Stage</th><th>Scenario → app</th><th>Verdict</th><th>Probe</th><th>Recovery</th><th /></tr></thead>
                <tbody>
                  {r.hypotheses.map((h, i) => (
                    <tr key={i} className="border-t border-edge-subtle">
                      <td className="py-1">{h.stageIndex}. {h.stage}</td>
                      <td title={h.hypothesis}>{h.scenario} → {h.app}</td>
                      <td><Badge tone={h.verdict === 'Pass' ? 'emerald' : h.verdict === 'Fail' ? 'rose' : 'slate'}>{h.verdict}</Badge></td>
                      <td>{h.probeSuccess !== undefined ? `${h.probeSuccess}%` : '—'}</td>
                      <td className={cn(h.recoveryObjectiveSeconds !== undefined && (h.recoverySeconds ?? 0) > h.recoveryObjectiveSeconds && 'text-rose-600')}>{fmtSeconds(h.recoverySeconds)}{h.recoveryObjectiveSeconds !== undefined ? ` / ${fmtSeconds(h.recoveryObjectiveSeconds)}` : ''}</td>
                      <td>{h.verdict === 'Fail' ? <Button size="xs" variant="ghost" onClick={() => setCreating({ title: `Fix: ${h.app} did not survive ${h.scenario}`, source: { kind: 'hypothesis', ref: `${h.stage}/${h.scenario}/${h.app}` } })}>+ action</Button> : null}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Section>
            <div className="grid gap-3 lg:grid-cols-2">
              <Section title="Detection">
                {r.detection.length === 0 ? <p className="text-[12px] text-content-subtle">No alert expected or fired.</p> : (
                  <ul className="space-y-1 text-[12px]">
                    {r.detection.map((d, i) => (
                      <li key={i} className="flex items-center gap-2">
                        <Badge tone={d.met === false ? 'rose' : d.firedAfterSeconds !== undefined ? 'emerald' : 'slate'}>{d.firedAfterSeconds !== undefined ? `after ${fmtSeconds(d.firedAfterSeconds)}` : 'did not fire'}</Badge>
                        <span className="font-medium text-content">{d.alert}</span>
                        {d.expected ? <span className="text-content-subtle">expected{d.expectedWithinSeconds !== undefined ? ` within ${fmtSeconds(d.expectedWithinSeconds)}` : ''}</span> : <span className="text-content-subtle">unexpected</span>}
                      </li>
                    ))}
                  </ul>
                )}
              </Section>
              <Section title="Checkpoints">
                {r.checkpoints.length === 0 ? <p className="text-[12px] text-content-subtle">None.</p> : (
                  <ul className="space-y-1 text-[12px]">
                    {r.checkpoints.map((c, i) => <li key={i}>Before stage {c.stage}: <b>{c.decision ?? 'no decision'}</b>{c.approver ? ` by ${c.approver}` : ''}{c.late ? ' (timed out)' : ''}{c.note ? ` — ${c.note}` : ''}</li>)}
                  </ul>
                )}
              </Section>
            </div>
            <Section title="Score" sub="hypotheses 40 · detection 20 · recovery 20 · SLO 10 · process 10, renormalised over what applies">
              <div className="flex flex-wrap gap-2 text-[12px]">
                {Object.entries(r.score.parts).map(([k, v]) => <Badge key={k} tone="slate">{k} {v === undefined ? 'n/a' : Math.round(v)}</Badge>)}
              </div>
            </Section>
            <Section title="Timeline">
              <ol className="max-h-72 space-y-1 overflow-y-auto text-[12px]">
                {r.timeline.map((t, i) => (
                  <li key={i} className="flex gap-2">
                    <span className="w-16 shrink-0 font-mono text-content-subtle">{new Date(t.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                    <span className="min-w-0 flex-1">{t.text}{t.by ? <span className="text-content-subtle"> — {t.by}</span> : null}{t.tags?.map((g) => <Badge key={g} tone="amber" className="ml-1">{g}</Badge>)}</span>
                    {t.kind === 'note' && t.tags?.includes('action') ? <Button size="xs" variant="ghost" onClick={() => setCreating({ title: t.text.slice(0, 120), source: { kind: 'note', ref: t.id ?? t.at } })}>+ action</Button> : null}
                  </li>
                ))}
              </ol>
            </Section>
            <Retro r={r} final={final} busy={busy} onSave={(retro) => void act(() => editReport(id, { retro }), 'Retro saved')} />
            <Section title="Action items" right={<Button size="xs" variant="secondary" onClick={() => setCreating({ title: '' })}>+ Action item</Button>}>
              {r.actionItems.length === 0 ? <p className="text-[12px] text-content-subtle">None yet. Items are created in the tracker as you, then linked here; their state is synced every 10 minutes.</p> : (
                <ul className="space-y-1 text-[12px]">
                  {r.actionItems.map((a) => (
                    <li key={a.id} className="flex flex-wrap items-center gap-2">
                      <Badge tone={a.state === 'closed' ? 'emerald' : 'amber'}>{a.state ?? 'open'}</Badge>
                      <a href={a.url} target="_blank" rel="noreferrer" className="font-medium text-brand-600 hover:underline">{a.title}</a>
                      <span className="text-content-subtle">{a.tracker} {a.ref}{a.owner ? ` · ${a.owner}` : ''}{a.due ? ` · due ${a.due}` : ''}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Section>
            {final
              ? (
                <Section title="Addenda" sub={`sha256 ${r.sha256?.slice(0, 16) ?? '?'}…`}>
                  <ul className="space-y-1 text-[12px]">{r.addenda.map((a, i) => <li key={i}><span className="text-content-subtle">{new Date(a.at).toLocaleString()} · {a.by}:</span> {a.text}</li>)}</ul>
                  <div className="mt-2 flex gap-2">
                    <Textarea rows={2} className="flex-1" value={addendum} maxLength={2000} onChange={(e) => setAddendum(e.target.value)} placeholder="The report is final; add a dated addendum instead of editing it." />
                    <Button size="sm" disabled={busy || !addendum.trim()} onClick={() => void act(async () => { await addAddendum(id, addendum.trim()); setAddendum('') }, 'Addendum added')}>Add</Button>
                  </div>
                </Section>
              )
              : null}
            {onCompare
              ? (
                <div className="flex items-end gap-2">
                  <Field label="Compare with report" hint="<namespace>.<run>"><Input value={compareWith} onChange={(e) => setCompareWith(e.target.value.trim())} /></Field>
                  <Button size="sm" variant="secondary" disabled={!compareWith} onClick={() => onCompare(compareWith)}>Compare</Button>
                </div>
              )
              : null}
          </>
        )}
      </div>
      {creating && r ? <ActionItemDialog report={r} initial={creating} onClose={() => setCreating(null)} onLinked={() => { setCreating(null); invalidate(); void q.refetch() }} /> : null}
    </ChaosDrawer>
  )
}

function Fact({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="rounded-xl border border-edge-default bg-surface-raised p-3">
      <div className="text-[11px] text-content-subtle">{label}</div>
      <div className="truncate text-[14px] font-semibold text-content">{value}</div>
      {sub ? <div className="truncate text-[11px] text-content-muted">{sub}</div> : null}
    </div>
  )
}

function Summary({ r, final, busy, onSave }: { r: GameDayReport; final: boolean; busy: boolean; onSave(s: string): void }) {
  const [text, setText] = useState(r.summary)
  return (
    <Section title="Summary" right={!final && text !== r.summary ? <Button size="xs" disabled={busy} onClick={() => onSave(text)}>Save</Button> : null}>
      {final ? <p className="whitespace-pre-wrap text-[12.5px] text-content">{r.summary}</p> : <Textarea rows={4} value={text} maxLength={5000} onChange={(e) => setText(e.target.value)} />}
    </Section>
  )
}

function Retro({ r, final, busy, onSave }: { r: GameDayReport; final: boolean; busy: boolean; onSave(retro: GameDayReport['retro']): void }) {
  const [retro, setRetro] = useState(r.retro)
  const changed = JSON.stringify(retro) !== JSON.stringify(r.retro)
  return (
    <Section title="Retro" right={!final && changed ? <Button size="xs" disabled={busy} onClick={() => onSave(retro)}>Save</Button> : null}>
      <div className="grid gap-2 sm:grid-cols-2">
        {RETRO.map(([k, label]) => (
          <Field key={k} label={label}>
            {final ? <p className="whitespace-pre-wrap text-[12.5px] text-content">{r.retro[k] || '—'}</p> : <Textarea rows={3} value={retro[k] ?? ''} maxLength={5000} onChange={(e) => setRetro({ ...retro, [k]: e.target.value })} />}
          </Field>
        ))}
      </div>
    </Section>
  )
}

/**
 * Create the item in the tracker AS THE USER (the tool proxy), then link it
 * to the report. The plan's `actionItems` names the tracker and the repo.
 */
function ActionItemDialog({ report, initial, onClose, onLinked }: { report: GameDayReport; initial: { title: string; source?: { kind: 'note' | 'hypothesis' | 'retro'; ref: string } }; onClose(): void; onLinked(): void }) {
  const snap = report.snapshot as { actionItems?: { tracker?: 'gitea' | 'plane'; repo?: string } } | undefined
  const slug = usePlaneWorkspace()
  const planeUrl = useToolPublicUrl('plane')
  const [tracker, setTracker] = useState<'gitea' | 'plane'>(snap?.actionItems?.tracker ?? 'gitea')
  const [repo, setRepo] = useState(snap?.actionItems?.repo ?? '')
  const [title, setTitle] = useState(initial.title)
  const [owner, setOwner] = useState('')
  const [due, setDue] = useState('')
  const [busy, setBusy] = useState(false)
  const toast = useToast()
  const body = useMemo(() => `From game day **${report.displayName ?? report.plan}** (${report.namespace}/${report.run}), verdict ${report.verdict}.\n\n${initial.source ? `Source: ${initial.source.kind} ${initial.source.ref}\n` : ''}`, [report, initial])
  const submit = async () => {
    setBusy(true)
    try {
      let url: string
      let ref: string
      if (tracker === 'gitea') {
        const [org, name] = repo.split('/')
        if (!org || !name) throw new Error('Name the repository as org/repo.')
        const issue = await giteaClient.createIssue(org, name, { title, body, ...(owner ? { assignees: [owner] } : {}) })
        url = issue.html_url ?? ''
        ref = `${org}/${name}#${issue.number}`
      } else {
        if (!slug || !repo) throw new Error('Name the Plane project.')
        const issue = await planeClient.createIssue(slug, repo, { name: title, description_html: `<p>${body.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c] as string))}</p>` } as never)
        url = `${planeUrl.replace(/\/$/, '')}/${slug}/projects/${repo}/issues/${issue.id}`
        ref = issue.sequence_id !== undefined ? `#${issue.sequence_id}` : issue.id
      }
      if (!/^https?:\/\//.test(url)) throw new Error('The tracker returned no link for the new item; link it by hand.')
      await linkActionItem(report.id, { title, tracker, url, ref, ...(owner ? { owner } : {}), ...(due ? { due } : {}), ...(initial.source ? { source: initial.source } : {}) })
      toast.success(`Created ${ref}`)
      onLinked()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      open
      onClose={onClose}
      title="New action item"
      description="Created in the tracker as you, then linked to this report."
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" disabled={busy || !title.trim() || !repo} onClick={() => void submit()}>Create</Button></>}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Tracker"><Select value={tracker} onChange={(e) => setTracker(e.target.value as 'gitea' | 'plane')} options={[{ value: 'gitea', label: 'Gitea issue' }, { value: 'plane', label: 'Plane work item' }]} /></Field>
        <Field label={tracker === 'gitea' ? 'Repository' : 'Plane project id'} hint={tracker === 'gitea' ? 'org/repo' : undefined}><Input value={repo} onChange={(e) => setRepo(e.target.value.trim())} /></Field>
        <Field label="Title" required className="sm:col-span-2"><Input value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} /></Field>
        <Field label="Owner" hint="username"><Input value={owner} onChange={(e) => setOwner(e.target.value.trim())} /></Field>
        <Field label="Due"><Input type="date" value={due} onChange={(e) => setDue(e.target.value)} /></Field>
      </div>
    </Modal>
  )
}

/** Two reports side by side: score, verdicts, and every hypothesis that changed. */
export function CompareDrawer({ a, b, onClose }: { a: string; b: string; onClose(): void }) {
  const ra = useReport(a)
  const rb = useReport(b)
  const A = ra.data?.report
  const B = rb.data?.report
  const rows = useMemo(() => {
    if (!A || !B) return []
    const key = (h: GameDayReport['hypotheses'][number]) => `${h.stage}/${h.scenario}/${h.app}`
    const keys = [...new Set([...A.hypotheses.map(key), ...B.hypotheses.map(key)])]
    return keys.map((k) => ({ k, a: A.hypotheses.find((h) => key(h) === k), b: B.hypotheses.find((h) => key(h) === k) }))
  }, [A, B])
  return (
    <ChaosDrawer widthKey="gameday-compare" title="Compare game days" eyebrow={`${a} ↔ ${b}`} onClose={onClose}>
      <div className="space-y-3 p-4 sm:p-5">
        {!A || !B ? <Skeleton height={200} /> : (
          <>
            <div className="grid grid-cols-2 gap-2">
              {[A, B].map((r) => <Fact key={r.id} label={`${r.run} · ${r.window.start ? new Date(r.window.start).toLocaleDateString() : ''}`} value={`${r.verdict} · score ${r.score.total ?? '—'}`} sub={r.status} />)}
            </div>
            <Section title="Hypotheses" sub={A.score.total !== undefined && B.score.total !== undefined ? `score ${B.score.total - A.score.total >= 0 ? '+' : ''}${B.score.total - A.score.total}` : undefined}>
              <table className="w-full text-[12px]">
                <thead className="text-left text-content-subtle"><tr><th>Hypothesis</th><th>{A.run}</th><th>{B.run}</th><th>Recovery</th></tr></thead>
                <tbody>
                  {rows.map(({ k, a: ha, b: hb }) => (
                    <tr key={k} className={cn('border-t border-edge-subtle', ha?.verdict !== hb?.verdict && 'bg-amber-50/60 dark:bg-amber-500/10')}>
                      <td className="py-1">{k}</td>
                      <td>{ha?.verdict ?? '—'}</td>
                      <td>{hb?.verdict ?? '—'}</td>
                      <td>{fmtSeconds(ha?.recoverySeconds)} → {fmtSeconds(hb?.recoverySeconds)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Section>
          </>
        )}
      </div>
    </ChaosDrawer>
  )
}
