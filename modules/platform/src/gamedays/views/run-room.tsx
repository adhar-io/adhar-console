import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Badge, Button, Checkbox, EmptyState, Field, Modal, Skeleton, StatusBadge, Textarea, useOptionalUser, useToast } from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import { promInstant, scalarOf } from '../../data/prom.ts'
import { ChaosDrawer } from '../../views/chaos-run-canvas.tsx'
import { useNow } from '../../workflows/data/hooks.ts'
import { abortRun, addNote, decideCheckpoint, useGameDayRun, useInvalidateGameDays, useNotes, usePlan, useSafety } from '../data/hooks.ts'
import { holdsRole } from '../data/plan.ts'
import { checkpointRemaining, type RunModel, type StageRun, type StepPhase } from '../data/runs.ts'
import { preflightChecks, runEvents, type TimelineRow } from '../data/room.ts'
import { fmtSeconds, LeverBanner, RunBadge, Section } from './ui.tsx'

/**
 * The run room (design 0026 §8.8 surface 3): one live game day — the staged
 * graph, the checkpoint card, abort with a reason, the safety lever, guard
 * gauges, the alerts feed (detection), the scribe timeline, participants and
 * a blind-responder view.
 */
export function RunRoom({ namespace, run, onClose, onOpenReport }: { namespace: string; run: string; onClose(): void; onOpenReport?(id: string): void }) {
  const q = useGameDayRun(namespace, run)
  const m = q.model
  const plan = usePlan(namespace, m?.plan)
  const safety = useSafety()
  const user = useOptionalUser()
  const who = { username: user?.name, email: user?.email, groups: user?.groups }
  const params = m?.snapshot
  const unbriefed = Boolean(params?.participants?.some((p) => p.role === 'responder' && p.briefed === false && holdsRole({ ...params, participants: [p] }, ['responder'], who)))
  const [blindToggle, setBlind] = useState<boolean | null>(null)
  const blind = blindToggle ?? unbriefed
  const [aborting, setAborting] = useState(false)
  const envNamespace = plan.data?.status?.namespace

  return (
    <ChaosDrawer
      widthKey="gameday-run-room"
      base="max-w-6xl"
      eyebrow={blind ? 'Game day' : `Game day · ${namespace}/${m?.plan ?? '…'}`}
      title={blind ? 'Exercise in progress' : params?.displayName || m?.plan || run}
      badge={m ? <><RunBadge phase={m.phase} live={m.live} />{m.dryRun ? <Badge tone="sky">rehearsal</Badge> : null}</> : null}
      onClose={onClose}
      actions={
        <>
          <Checkbox label="Blind responder view" checked={blind} onChange={(e) => setBlind(e.target.checked)} disabled={unbriefed} />
          {m && !m.live && onOpenReport ? <Button size="sm" variant="secondary" onClick={() => onOpenReport(`${namespace}.${run}`)}>Report</Button> : null}
          {m?.live && !blind ? <Button size="sm" variant="danger" onClick={() => setAborting(true)}>Abort</Button> : null}
        </>
      }
    >
      <div className="space-y-3 p-4 sm:p-5">
        <LeverBanner settings={safety.data} compact />
        {q.isLoading && !m ? <Skeleton height={240} /> : !m ? <EmptyState tone="error" title="Run not found" description={`${namespace}/${run} could not be read.`} /> : (
          <>
            <Headline m={m} blind={blind} />
            {m.waiting && !blind ? <CheckpointCard m={m} canDecide={!params || holdsRole(params, ['approver', 'owner'], who)} /> : null}
            <StageGraph m={m} blind={blind} />
            <div className="grid gap-3 lg:grid-cols-2">
              {!blind ? <Guards m={m} envNamespace={envNamespace} /> : null}
              <AlertsFeed envNamespace={envNamespace} since={m.startedAt} live={m.live} />
              {!blind ? <Preflight m={m} /> : null}
              {!blind ? <Participants m={m} /> : null}
            </div>
            <Scribe m={m} blind={blind} />
          </>
        )}
      </div>
      {aborting && m ? <AbortDialog namespace={namespace} run={run} onClose={() => setAborting(false)} /> : null}
    </ChaosDrawer>
  )
}

function Headline({ m, blind }: { m: RunModel; blind: boolean }) {
  const now = useNow(m.live)
  const started = m.startedAt ? Date.parse(m.startedAt) : undefined
  const ended = m.finishedAt ? Date.parse(m.finishedAt) : m.live ? now : undefined
  const cur = m.stages.find((s) => s.faults.some((f) => f.phase === 'running') || s.recover?.phase === 'running')
  return (
    <div className="flex flex-wrap items-end gap-x-6 gap-y-2 rounded-xl border border-edge-default bg-surface-raised p-4">
      <div className="min-w-0 flex-1 basis-64">
        <div className="text-[11px] font-semibold uppercase tracking-wider text-content-subtle">{m.live ? 'Now' : 'Outcome'}</div>
        <div className="text-[15px] font-semibold text-content">
          {m.live
            ? m.waiting ? 'Waiting for a checkpoint decision' : cur ? (blind ? `Stage ${cur.index} in progress` : `Stage ${cur.index} · ${cur.name}`) : m.phase === 'preflight' ? 'Preflight checks' : 'Running'
            : m.abortReason ? `Aborted: ${m.abortReason}` : m.collect.verdict ?? m.phase}
        </div>
        {!blind && m.snapshot?.objective ? <p className="mt-0.5 text-[12px] text-content-muted">{m.snapshot.objective}</p> : null}
      </div>
      <Stat label="Elapsed" value={started && ended ? fmtSeconds((ended - started) / 1000) : '—'} />
      <Stat label="Stages" value={`${m.stages.filter((s) => s.verdict).length}/${m.stages.length}`} />
      {m.collect.score !== undefined ? <Stat label="Score" value={String(m.collect.score)} /> : null}
    </div>
  )
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-[11px] text-content-subtle">{label}</div>
      <div className="text-lg font-semibold tabular-nums text-content">{value}</div>
    </div>
  )
}

const STEP_TONE: Record<StepPhase, string> = {
  waiting: 'border-edge-default bg-surface-sunken text-content-subtle',
  running: 'border-sky-400 bg-sky-50 text-sky-800 animate-pulse dark:bg-sky-500/10 dark:text-sky-200',
  done: 'border-emerald-300 bg-emerald-50 text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-200',
  failed: 'border-rose-300 bg-rose-50 text-rose-800 dark:bg-rose-500/10 dark:text-rose-200',
  skipped: 'border-dashed border-edge-default text-content-subtle',
}

/** The staged graph, read-only: one column per stage, the checkpoint gate before it. */
function StageGraph({ m, blind }: { m: RunModel; blind: boolean }) {
  return (
    <Section title="Stages" sub={m.dryRun ? 'rehearsal — no fault is injected' : undefined}>
      <div className="flex gap-2 overflow-x-auto pb-1">
        <Chip phase={m.preflight.phase} label="Preflight" />
        {m.stages.map((s) => <StageColumn key={s.index} s={s} blind={blind} />)}
        <Chip phase={m.revert} label="Revert" />
        <Chip phase={m.collect.phase} label="Report" />
      </div>
    </Section>
  )
}

function Chip({ phase, label, sub }: { phase: StepPhase; label: string; sub?: string }) {
  return (
    <div className={cn('shrink-0 self-start rounded-lg border px-2.5 py-1.5 text-[11.5px]', STEP_TONE[phase])}>
      <div className="font-medium">{label}</div>
      {sub ? <div className="text-[10.5px] opacity-80">{sub}</div> : null}
    </div>
  )
}

function StageColumn({ s, blind }: { s: StageRun; blind: boolean }) {
  return (
    <div className="flex shrink-0 items-start gap-2">
      {s.checkpoint ? <Chip phase={s.checkpoint.phase} label="Checkpoint" sub={s.checkpoint.decision ? `${s.checkpoint.decision}${s.checkpoint.approver ? ` · ${s.checkpoint.approver}` : ''}` : undefined} /> : null}
      <div className={cn('min-w-44 rounded-xl border p-2', s.verdict === 'Fail' ? 'border-rose-300' : s.verdict === 'Pass' ? 'border-emerald-300' : 'border-edge-default')}>
        <div className="mb-1.5 flex items-center gap-1.5 text-[11.5px] font-semibold text-content">
          <span>{blind ? `Stage ${s.index}` : `${s.index}. ${s.name}`}</span>
          {s.verdict ? <Badge tone={s.verdict === 'Pass' ? 'emerald' : 'rose'}>{s.verdict}</Badge> : null}
        </div>
        <div className="space-y-1">
          {s.load ? <Chip phase={s.load.phase} label="Load" sub={s.load.summary} /> : null}
          {s.faults.map((f) => (
            <Chip
              key={f.task}
              phase={f.phase}
              label={blind ? `Fault ${f.index + 1}` : `${f.scenario ?? f.task} → ${f.app ?? '?'}`}
              sub={f.verdict ? `${f.verdict}${f.probeSuccess !== undefined ? ` · probe ${f.probeSuccess}%` : ''}` : undefined}
            />
          ))}
          {s.recover ? <Chip phase={s.recover.phase} label="Recovery" sub={s.recover.seconds !== undefined ? `${fmtSeconds(s.recover.seconds)}${s.recover.restored === false ? ' · not restored' : ''}` : undefined} /> : null}
        </div>
      </div>
    </div>
  )
}

function CheckpointCard({ m, canDecide }: { m: RunModel; canDecide: boolean }) {
  const cp = m.waiting!
  const now = useNow(true)
  const left = checkpointRemaining(cp, now)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const toast = useToast()
  const invalidate = useInvalidateGameDays()
  const decide = async (d: 'proceed' | 'abort') => {
    if (!cp.nodeId) return
    setBusy(true)
    try {
      await decideCheckpoint(m.namespace, m.name, cp.nodeId, d, note.trim() || undefined)
      toast.success(d === 'proceed' ? `Stage ${cp.stage} goes ahead` : 'Aborting the game day')
      invalidate()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div role="alert" className="rounded-xl border-2 border-amber-400 bg-amber-50 p-4 dark:bg-amber-500/10">
      <div className="flex flex-wrap items-baseline gap-2">
        <h3 className="text-[14px] font-semibold text-amber-900 dark:text-amber-100">Checkpoint before stage {cp.stage}</h3>
        {left !== undefined ? <span className={cn('ml-auto font-mono text-[13px] tabular-nums', left < 120 ? 'text-rose-700' : 'text-amber-800')}>{fmtSeconds(left)} until it aborts on its own</span> : null}
      </div>
      <p className="mt-1 text-[13px] text-amber-900 dark:text-amber-100">{cp.question || `Continue to stage ${cp.stage}?`}</p>
      {canDecide
        ? (
          <div className="mt-3 flex flex-wrap items-end gap-2">
            <Field label="Note (recorded in the report)" className="min-w-64 flex-1">
              <Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
            </Field>
            <Button variant="danger" disabled={busy || !cp.nodeId} onClick={() => void decide('abort')}>Abort</Button>
            <Button variant="primary" disabled={busy || !cp.nodeId} onClick={() => void decide('proceed')}>Proceed</Button>
          </div>
        )
        : <p className="mt-2 text-[12px] text-amber-800">Only the plan's approvers or owner decide. Silence aborts when the timer runs out.</p>}
    </div>
  )
}

function AbortDialog({ namespace, run, onClose }: { namespace: string; run: string; onClose(): void }) {
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const toast = useToast()
  const invalidate = useInvalidateGameDays()
  const submit = async () => {
    setBusy(true)
    try {
      await abortRun(namespace, run, reason.trim())
      toast.success('Aborting: faults are reverted before the run ends.')
      invalidate()
      onClose()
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
      title="Abort this game day"
      description="The run stops (Argo Stop, not Terminate), so the revert and report steps still run."
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="danger" disabled={busy || !reason.trim()} onClick={() => void submit()}>Abort</Button></>}
    >
      <Field label="Reason" required hint="goes into the report">
        <Textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
      </Field>
    </Modal>
  )
}

/** Steady-state SLIs and abort floors; live values for `promql` SLIs (their query is the plan's own). */
function Guards({ m, envNamespace }: { m: RunModel; envNamespace?: string }) {
  const slis = m.snapshot?.steadyState?.slis ?? []
  const floors = m.snapshot?.abortWhen ?? []
  const live = useQuery({
    queryKey: ['gamedays', 'guards', m.namespace, m.name, envNamespace],
    queryFn: async () => {
      const out: Record<string, number | undefined> = {}
      for (const s of slis) {
        if (s.kind !== 'promql' || !s.query || !envNamespace) continue
        out[s.name] = scalarOf(await promInstant(s.query.replaceAll('$NS', envNamespace)).catch(() => undefined))
      }
      return out
    },
    enabled: m.live && slis.some((s) => s.kind === 'promql'),
    refetchInterval: 10_000,
  })
  return (
    <Section title="Guard" sub={`guard step: ${m.guard}`}>
      {slis.length === 0 && floors.length === 0 ? <p className="text-[12px] text-content-subtle">This plan declares no steady state or abort floors; the guard watches the lever, blackouts and the run limit only.</p> : (
        <ul className="space-y-1.5">
          {slis.map((s) => {
            const v = live.data?.[s.name]
            const floor = floors.find((f) => f.sli === s.name)
            return (
              <li key={s.name} className="flex flex-wrap items-center gap-2 text-[12px]">
                <span className="font-medium text-content">{s.name}</span>
                <span className="text-content-subtle">{s.kind}{s.app ? ` · ${s.app}` : ''}</span>
                <span className="ml-auto font-mono tabular-nums text-content">{v !== undefined ? v.toFixed(2) : '—'}</span>
                <Badge tone="slate">objective {s.objective}</Badge>
                {floor ? <Badge tone="amber">abort {floor.below !== undefined ? `< ${floor.below}` : `> ${floor.above}`}{floor.for ? ` for ${floor.for}` : ''}</Badge> : null}
              </li>
            )
          })}
          {floors.filter((f) => !f.sli).map((f, i) => (
            <li key={i} className="text-[12px] text-content-muted">
              Abort when {f.alerts ? `a ${f.alerts.severity ?? 'critical'} alert fires` : f.errorBudgetConsumed ? `${f.errorBudgetConsumed} of the error budget is spent` : f.deploy ? 'a target is redeployed' : f.checkpointTimeout ? `a checkpoint waits ${f.checkpointTimeout}` : 'a condition holds'}
            </li>
          ))}
        </ul>
      )}
    </Section>
  )
}

/** Firing alerts in the environment since the run started: detection, measured from ALERTS. */
function AlertsFeed({ envNamespace, since, live }: { envNamespace?: string; since?: string; live: boolean }) {
  const q = useQuery({
    queryKey: ['gamedays', 'alerts', envNamespace],
    queryFn: () => promInstant(`ALERTS{alertstate="firing",namespace="${envNamespace}"}`),
    enabled: Boolean(envNamespace) && live,
    refetchInterval: 10_000,
  })
  return (
    <Section title="Alerts" sub={envNamespace ? `firing in ${envNamespace}` : 'environment namespace unknown'}>
      {!live ? <p className="text-[12px] text-content-subtle">The report records which expected alerts fired and how fast.</p> : q.error ? <p className="text-[12px] text-content-subtle">{(q.error as Error).message}</p> : (q.data ?? []).length === 0 ? (
        <p className="text-[12px] text-content-subtle">Nothing firing{since ? ` since ${formatRelative(since)}` : ''}.</p>
      ) : (
        <ul className="space-y-1">
          {(q.data ?? []).map((a, i) => (
            <li key={i} className="flex items-center gap-2 text-[12px]">
              <StatusBadge kind={a.metric.severity === 'critical' ? 'failed' : 'degraded'}>{a.metric.severity ?? 'alert'}</StatusBadge>
              <span className="font-medium text-content">{a.metric.alertname}</span>
              <span className="truncate text-content-subtle">{a.metric.pod ?? a.metric.deployment ?? ''}</span>
            </li>
          ))}
        </ul>
      )}
    </Section>
  )
}

function Preflight({ m }: { m: RunModel }) {
  const checks = useMemo(() => preflightChecks(m.preflight.result), [m.preflight.result])
  return (
    <Section title="Preflight" sub={m.preflight.phase}>
      {checks.length === 0 ? <p className="text-[12px] text-content-subtle">{m.preflight.message ?? (m.preflight.phase === 'waiting' ? 'Not started.' : 'No checklist reported.')}</p> : (
        <ul className="space-y-1">
          {checks.map((c) => (
            <li key={c.name} className="flex items-start gap-2 text-[12px]">
              <span className={c.ok ? 'text-emerald-600' : 'text-rose-600'} aria-label={c.ok ? 'passed' : 'failed'}>{c.ok ? '✓' : '✗'}</span>
              <span className="font-medium text-content">{c.name}</span>
              {c.message ? <span className="text-content-subtle">{c.message}</span> : null}
            </li>
          ))}
        </ul>
      )}
    </Section>
  )
}

function Participants({ m }: { m: RunModel }) {
  const ps = m.snapshot?.participants ?? []
  return (
    <Section title="Participants">
      {ps.length === 0 ? <p className="text-[12px] text-content-subtle">No roles named: anyone with the RBAC acts.</p> : (
        <ul className="flex flex-wrap gap-1.5">
          {ps.map((p, i) => <li key={i}><Badge tone={p.role === 'owner' ? 'brand' : p.role === 'approver' ? 'violet' : 'slate'}>{p.role}: {p.user ?? p.group}{p.briefed === false ? ' (unbriefed)' : ''}</Badge></li>)}
        </ul>
      )}
    </Section>
  )
}

const TAGS = ['surprise', 'runbook-gap', 'action'] as const

function Scribe({ m, blind }: { m: RunModel; blind: boolean }) {
  const notes = useNotes(m.namespace, m.name, m.live)
  const [text, setText] = useState('')
  const [tags, setTags] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const toast = useToast()
  const events = useMemo(() => runEvents(m, blind), [m, blind])
  const merged = useMemo(
    (): TimelineRow[] => [...events, ...(notes.data ?? []).map((n): TimelineRow => ({ at: n.at, text: n.text, by: n.by, tags: n.tags ?? [], note: true }))].sort((a, b) => a.at.localeCompare(b.at)),
    [events, notes.data],
  )
  const submit = async () => {
    setBusy(true)
    try {
      await addNote(m.namespace, m.name, { text: text.trim(), tags })
      setText('')
      setTags([])
      void notes.refetch()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Section title="Timeline" sub="run events and the scribe's notes">
      <ol className="space-y-1.5">
        {merged.map((e, i) => (
          <li key={i} className="flex gap-2 text-[12px]">
            <span className="w-16 shrink-0 font-mono text-content-subtle">{new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
            <span className={cn('min-w-0 flex-1', e.note ? 'text-content' : 'text-content-muted')}>
              {e.text}
              {e.by ? <span className="text-content-subtle"> — {e.by}</span> : null}
              {e.tags?.map((t) => <Badge key={t} tone={t === 'action' ? 'brand' : t === 'surprise' ? 'amber' : 'rose'} className="ml-1">{t}</Badge>)}
            </span>
          </li>
        ))}
      </ol>
      <div className="mt-3 flex flex-wrap items-end gap-2">
        <Textarea rows={2} className="min-w-64 flex-1" value={text} onChange={(e) => setText(e.target.value)} placeholder="What did you see? (recorded in the report)" maxLength={2000} />
        <div className="flex gap-1">
          {TAGS.map((t) => (
            <button key={t} type="button" aria-pressed={tags.includes(t)} onClick={() => setTags((x) => (x.includes(t) ? x.filter((y) => y !== t) : [...x, t]))} className={cn('rounded-full border px-2 py-0.5 text-[11px]', tags.includes(t) ? 'border-brand-500 text-brand-700' : 'border-edge-default text-content-subtle')}>
              {t}
            </button>
          ))}
        </div>
        <Button size="sm" disabled={busy || !text.trim()} onClick={() => void submit()}>Add note</Button>
      </div>
    </Section>
  )
}
