import { type ReactNode, useState } from 'react'
import { Badge, Button, CONSOLE_PERMISSIONS, consoleCheck, Field, Modal, StatusBadge, type StatusKind, Textarea, useCan, useToast } from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import { activeBlackout, type ChaosSettings } from '../data/catalogue.ts'
import { setSafety, useInvalidateGameDays } from '../data/hooks.ts'
import { PHASE_LABEL, type RunPhase } from '../data/runs.ts'

/** Shared pieces of the game-day views. */

export const PHASE_KIND: Record<RunPhase, StatusKind> = {
  pending: 'unknown',
  preflight: 'progressing',
  running: 'progressing',
  checkpoint: 'paused',
  stopping: 'paused',
  passed: 'healthy',
  failed: 'failed',
  aborted: 'paused',
  error: 'failed',
}

export function RunBadge({ phase, live }: { phase: RunPhase; live?: boolean }) {
  return <StatusBadge kind={PHASE_KIND[phase]} pulse={live}>{PHASE_LABEL[phase]}</StatusBadge>
}

const DOT: Record<RunPhase, string> = {
  pending: 'bg-slate-300',
  preflight: 'bg-sky-400',
  running: 'bg-sky-500',
  checkpoint: 'bg-amber-400',
  stopping: 'bg-amber-500',
  passed: 'bg-emerald-500',
  failed: 'bg-rose-600',
  aborted: 'bg-amber-500',
  error: 'bg-rose-400',
}

/** The last runs of a plan as dots, oldest left: the plan list's "sparkline". */
export function VerdictDots({ phases }: { phases: readonly RunPhase[] }) {
  if (!phases.length) return <span className="text-[11px] text-content-subtle">never run</span>
  return (
    <span className="inline-flex items-center gap-1" aria-label={`last runs: ${[...phases].reverse().join(', ')}`}>
      {[...phases].reverse().map((p, i) => <span key={i} title={PHASE_LABEL[p]} className={cn('size-2.5 rounded-full', DOT[p])} />)}
    </span>
  )
}

export function Kpi({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: 'good' | 'bad' | 'warn' }) {
  return (
    <div className="rounded-xl border border-edge-default bg-surface-raised p-3">
      <div className="text-[11px] font-semibold uppercase tracking-wider text-content-subtle">{label}</div>
      <div className={cn('mt-1 text-xl font-semibold tabular-nums', tone === 'good' ? 'text-emerald-600' : tone === 'bad' ? 'text-rose-600' : tone === 'warn' ? 'text-amber-600' : 'text-content')}>{value}</div>
      {sub ? <div className="mt-0.5 truncate text-[11px] text-content-muted">{sub}</div> : null}
    </div>
  )
}

/** One glyph per tab: the row reads by shape as well as by word. */
export function TabIcon({ d }: { d: string }) {
  return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={d} /></svg>
}

export function Section({ title, sub, right, children, className }: { title: ReactNode; sub?: ReactNode; right?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn('rounded-xl border border-edge-default bg-surface-raised p-3.5 sm:p-4', className)}>
      <div className="mb-2.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <h3 className="text-[12.5px] font-semibold text-content">{title}</h3>
        {sub ? <span className="min-w-0 truncate text-[11px] text-content-subtle">{sub}</span> : null}
        {right ? <span className="ml-auto">{right}</span> : null}
      </div>
      {children}
    </section>
  )
}

/** chaosSafetyLever (design §6.4) — the same check the BFF makes. */
export const SAFETY_LEVER_CHECK = consoleCheck(CONSOLE_PERMISSIONS.chaosSafetyLever)

/**
 * The platform safety lever and the active blackout, as a banner. Engaging
 * asks for a reason; the people who may pull it see the button.
 */
export function LeverBanner({ settings, compact }: { settings: ChaosSettings | undefined; compact?: boolean }) {
  const canPull = useCan(SAFETY_LEVER_CHECK)
  const [open, setOpen] = useState(false)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const toast = useToast()
  const invalidate = useInvalidateGameDays()
  if (!settings) return null
  const engaged = settings.lever === 'engaged'
  const blackout = activeBlackout(settings, Date.now())
  const submit = async (lever: 'engaged' | 'released') => {
    setBusy(true)
    try {
      await setSafety(lever === 'engaged' ? { safetyLever: 'engaged', reason: reason.trim() } : { safetyLever: 'released' })
      toast.success(lever === 'engaged' ? 'Safety lever engaged: every game day stops.' : 'Safety lever released.')
      setOpen(false)
      setReason('')
      invalidate()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  if (!engaged && !blackout && compact) return null
  return (
    <>
      <div
        role={engaged ? 'alert' : undefined}
        className={cn(
          'flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-[12.5px]',
          engaged ? 'border-transparent bg-rose-50 text-rose-800 dark:bg-rose-500/10 dark:text-rose-200' : blackout ? 'border-transparent bg-amber-50 text-amber-900 dark:bg-amber-500/10 dark:text-amber-200' : 'border-edge-default bg-surface-raised text-content-muted',
        )}
      >
        <span className="font-semibold">{engaged ? 'Safety lever ENGAGED' : blackout ? 'Blackout' : 'Safety lever released'}</span>
        <span className="min-w-0 flex-1 truncate">
          {engaged
            ? `${settings.reason || 'no reason given'}${settings.by ? ` — ${settings.by}` : ''}${settings.at ? `, ${formatRelative(settings.at)}` : ''}. No game day can start; running ones are stopped.`
            : blackout
            ? `${blackout.reason || 'change freeze'} until ${new Date(blackout.to).toLocaleString()}. Starts are refused.`
            : 'Game days may start.'}
        </span>
        {canPull ? (
          engaged
            ? <Button size="xs" variant="secondary" disabled={busy} onClick={() => void submit('released')}>Release</Button>
            : <Button size="xs" variant="danger" onClick={() => setOpen(true)}>Engage lever</Button>
        ) : null}
      </div>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="Engage the safety lever"
        description="Every running game day aborts within seconds and reverts its faults; no new one can start until the lever is released."
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
            <Button variant="danger" disabled={busy || !reason.trim()} onClick={() => void submit('engaged')}>Engage</Button>
          </>
        }
      >
        <Field label="Reason" required hint="shown to everyone">
          <Textarea rows={3} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Customer-facing incident in progress" />
        </Field>
      </Modal>
    </>
  )
}

export const VERDICT_TONE: Record<string, 'emerald' | 'rose' | 'amber' | 'slate'> = { passed: 'emerald', failed: 'rose', aborted: 'amber', error: 'rose' }

export function VerdictBadge({ verdict }: { verdict?: string }) {
  if (!verdict) return <Badge tone="slate">no verdict</Badge>
  return <Badge tone={VERDICT_TONE[verdict] ?? 'slate'}>{verdict}</Badge>
}

export function fmtSeconds(s: number | undefined): string {
  if (s === undefined || !Number.isFinite(s)) return '—'
  if (s < 60) return `${Math.round(s)}s`
  if (s < 3600) return `${Math.floor(s / 60)}m${s % 60 ? ` ${Math.round(s % 60)}s` : ''}`
  return `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`
}
