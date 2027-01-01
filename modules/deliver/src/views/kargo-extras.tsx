import { type ReactNode, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button, DrawerWidenButton, Modal, Spinner, StatusBadge, type StatusKind, useDrawerWidth, useToast } from '@adhar/shell-ui'
import { cn, formatAbsolute, formatRelative } from '@adhar/utils'
import { kargo } from '@adhar/api-clients'
import { usePromotionRaw, useProjectEvents } from '../data/kargo-api.ts'
import {
  actorLabel,
  describeSources,
  formatDuration,
  type FreightHistoryEntry,
  freightJourney,
  type JourneyState,
  kargoErrorKind,
  promotionMs,
  promotionSteps,
  type StageConfig,
  stageEvents,
  stepProgress,
  type StepStatus,
} from '../data/kargo-detail.ts'
import { inAppLink } from '../data/nav.ts'

/**
 * Pieces the Kargo Stages screen adds around its pipeline: the stage drawer's
 * Configuration / History / Events tabs, a promotion's step list, the freight
 * drawer with its journey through the chain, and the confirm dialog every
 * write goes through.
 */

/* ─────────── icons (one per tab, none shared) ─────────── */

const path: Record<string, ReactNode> = {
  overview: <><circle cx="12" cy="12" r="9" /><path d="M12 8v4l2.5 2.5" /></>,
  config: <><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0" /><circle cx="16" cy="6" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="18" cy="18" r="2" /></>,
  history: <><path d="M3 12a9 9 0 1 0 3-6.7" /><path d="M3 4v4h4" /><path d="M12 7v5l3 2" /></>,
  events: <><path d="M6 8a6 6 0 0 1 12 0c0 7 3 8 3 8H3s3-1 3-8" /><path d="M10 20a2 2 0 0 0 4 0" /></>,
  copy: <><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V6a2 2 0 0 1 2-2h9" /></>,
  chevron: <path d="m9 6 6 6-6 6" />,
  auto: <path d="M13 2 4 14h7l-1 8 9-12h-7l1-8Z" />,
  hand: <path d="M8 12V5a1.5 1.5 0 0 1 3 0v6M11 10V4a1.5 1.5 0 0 1 3 0v6M14 10V6a1.5 1.5 0 0 1 3 0v8a6 6 0 0 1-6 6h-1a5 5 0 0 1-4-2l-3-4a1.5 1.5 0 0 1 2.4-1.8L8 14" />,
}

export function KIcon({ name, size = 13, className }: { name: keyof typeof path | string; size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden className={className}>
      {path[name]}
    </svg>
  )
}

/* ─────────── confirm ─────────── */

export interface ConfirmRequest {
  title: string
  body: ReactNode
  confirmLabel: string
  danger?: boolean
  /** Toast shown when the request is accepted. */
  done: string
  run(): Promise<unknown>
}

/** One dialog for every write: says what will happen, runs it, reports in a toast. */
export function ConfirmAction({ request, onClose }: { request: ConfirmRequest; onClose(): void }) {
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const go = async () => {
    setBusy(true)
    try {
      await request.run()
      toast.success(request.done)
      onClose()
    } catch (e) {
      toast.error(`${request.title.replace(/\?$/, '')} failed`, { description: e instanceof Error ? e.message : undefined })
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      open
      onClose={onClose}
      title={request.title}
      footer={
        <>
          <Button size="sm" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button size="sm" variant={request.danger ? 'danger' : 'primary'} onClick={go} loading={busy}>{request.confirmLabel}</Button>
        </>
      }
    >
      <div className="text-[13px] leading-relaxed text-content-muted">{request.body}</div>
    </Modal>
  )
}

/* ─────────── small shared bits ─────────── */

export function AutoBadge({ auto, className }: { auto: boolean | undefined; className?: string }) {
  if (auto === undefined) return null
  return (
    <span
      title={auto ? 'Auto-promotion is on: Kargo promotes new eligible freight into this stage by itself (project promotion policy).' : 'Auto-promotion is off: freight enters this stage only when someone promotes it.'}
      className={cn('inline-flex shrink-0 items-center gap-1 rounded-full bg-surface-sunken px-1.5 py-0.5 text-[10px] font-medium text-content-muted', className)}
    >
      <KIcon name={auto ? 'auto' : 'hand'} size={10} /> {auto ? 'Auto' : 'Manual'}
    </span>
  )
}

export function CopyText({ value, label }: { value: string; label: string }) {
  const toast = useToast()
  return (
    <button
      type="button"
      aria-label={`Copy ${label}`}
      title={`Copy ${label}`}
      onClick={() => void navigator.clipboard?.writeText(value).then(() => toast.success(`${label} copied`), () => toast.error('Clipboard is blocked'))}
      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-content-subtle hover:bg-surface-sunken hover:text-content"
    >
      <KIcon name="copy" size={11} />
    </button>
  )
}

function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section>
      <div className="mb-1 flex items-center gap-2">
        <h3 className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">{title}</h3>
        {aside ? <div className="ml-auto">{aside}</div> : null}
      </div>
      {children}
    </section>
  )
}

const Mono = ({ children, title }: { children: ReactNode; title?: string }) => (
  <code title={title} className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[11px] font-semibold text-content">{children}</code>
)

const PROMO_KIND: Record<string, StatusKind> = { Succeeded: 'healthy', Running: 'progressing', Pending: 'info', Failed: 'failed', Errored: 'failed', Aborted: 'paused', Unknown: 'unknown' }
const STEP_KIND: Record<StepStatus, StatusKind> = { Succeeded: 'healthy', Running: 'progressing', Failed: 'failed', Errored: 'failed', Aborted: 'paused', Skipped: 'unknown', Pending: 'info' }
const VERIFY_KIND = (phase: string): StatusKind =>
  phase === 'Successful' ? 'healthy' : phase === 'Failed' || phase === 'Error' ? 'failed' : phase === 'Running' || phase === 'Pending' ? 'progressing' : phase === 'Aborted' ? 'paused' : 'unknown'

/* ─────────── drawer tabs ─────────── */

export type StageTab = 'overview' | 'config' | 'history' | 'events'

export function StageTabs({ value, onChange }: { value: StageTab; onChange(t: StageTab): void }) {
  const tabs: Array<[StageTab, string, string]> = [['overview', 'Overview', 'overview'], ['config', 'Configuration', 'config'], ['history', 'History', 'history'], ['events', 'Events', 'events']]
  return (
    <div role="tablist" aria-label="Stage details" className="flex gap-1 overflow-x-auto">
      {tabs.map(([id, label, icon]) => (
        <button
          key={id}
          type="button"
          role="tab"
          aria-selected={value === id}
          onClick={() => onChange(id)}
          className={cn('inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium', value === id ? 'bg-brand-500/10 text-brand-800 dark:text-brand-200' : 'text-content-muted hover:bg-surface-sunken hover:text-content')}
        >
          <KIcon name={icon} size={12} /> {label}
        </button>
      ))}
    </div>
  )
}

/** What the stage is set up to do: where freight may come from, how it is promoted, how it is verified. */
export function StageConfigTab({ config, loading, error }: { config: StageConfig; loading: boolean; error: unknown }) {
  if (loading) return <div className="flex items-center gap-2 text-[12px] text-content-muted"><Spinner size={12} /> Loading the stage’s configuration…</div>
  if (error) return <p className="text-[12px] text-content-muted">The stage’s configuration couldn’t be read{kargoErrorKind(error) === 'forbidden' ? ' with your access' : ''}.</p>
  return (
    <div className="space-y-4">
      <Section title="Promotion into this stage" aside={<AutoBadge auto={config.autoPromotion} />}>
        <p className="text-[12px] text-content-muted">
          {config.autoPromotion === undefined
            ? 'This Kargo does not report whether auto-promotion is on for the stage.'
            : config.autoPromotion
              ? 'Automatic: Kargo promotes new eligible freight as soon as it is available (project promotion policy).'
              : 'Manual: freight enters only when someone promotes it. Auto-promotion is off in the project’s promotion policy.'}
        </p>
      </Section>

      <Section title={`Requested freight (${config.requested.length})`}>
        {config.requested.length === 0 ? (
          <p className="text-[12px] text-content-muted">The stage requests no freight, so nothing can be promoted into it.</p>
        ) : (
          <ul className="divide-y divide-edge-subtle">
            {config.requested.map((r) => (
              <li key={r.origin} className="py-1.5 first:pt-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Mono>{r.origin}</Mono>
                  {r.selectionPolicy ? <span className="text-[10px] text-content-subtle" title="How auto-promotion picks freight">{r.selectionPolicy === 'MatchUpstream' ? 'matches upstream' : 'newest first'}</span> : null}
                </div>
                <div className="mt-0.5 text-[11px] text-content-muted">
                  Accepted {describeSources(r)}{r.soak ? `, after soaking ${r.soak}` : ''}.
                </div>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title={`Promotion steps (${config.steps.length})`} aside={config.vars ? <span className="text-[10px] text-content-subtle">{config.vars} variable{config.vars === 1 ? '' : 's'}</span> : undefined}>
        {config.steps.length === 0 ? (
          <p className="text-[12px] text-content-muted">No promotion steps are defined: a promotion only records the freight as current.</p>
        ) : (
          <ol className="space-y-1">
            {config.steps.map((s) => (
              <li key={s.index} className="flex items-center gap-2 text-[12px]">
                <span className="w-4 shrink-0 text-right text-[10px] tabular-nums text-content-subtle">{s.index + 1}</span>
                <span className="truncate font-mono text-[11px] text-content">{s.uses}</span>
                {s.alias !== `step-${s.index}` ? <span className="truncate text-[10px] text-content-subtle">as {s.alias}</span> : null}
                {s.continueOnError ? <span className="ml-auto shrink-0 text-[10px] text-content-subtle" title="The promotion carries on if this step fails">continues on error</span> : null}
              </li>
            ))}
          </ol>
        )}
      </Section>

      <Section title="Verification">
        {config.verification ? (
          <div className="space-y-1 text-[12px] text-content-muted">
            <div>After each promotion Kargo runs {config.verification.templates.length === 1 ? 'this analysis' : 'these analyses'}:</div>
            <div className="flex flex-wrap gap-1">{config.verification.templates.map((t) => <Mono key={t}>{t}</Mono>)}</div>
            {config.verification.args ? <div className="text-[11px] text-content-subtle">{config.verification.args} argument{config.verification.args === 1 ? '' : 's'} passed in</div> : null}
          </div>
        ) : (
          <p className="text-[12px] text-content-muted">None configured: freight counts as verified here as soon as the stage is healthy.</p>
        )}
      </Section>

      {config.lastHandledRefresh ? (
        <Section title="Last refresh handled">
          <span className="text-[12px] text-content-muted" title={config.lastHandledRefresh}>{Number.isFinite(Date.parse(config.lastHandledRefresh)) ? formatRelative(config.lastHandledRefresh) : config.lastHandledRefresh}</span>
        </Section>
      ) : null}
    </div>
  )
}

/** A promotion's steps, fetched when the row is opened and polled while it runs. */
export function PromotionSteps({ project, name, running }: { project: string; name: string; running: boolean }) {
  const q = usePromotionRaw(project, name, running)
  if (q.isLoading) return <div className="flex items-center gap-2 py-1 text-[11px] text-content-muted"><Spinner size={11} /> Loading steps…</div>
  if (q.isError) {
    const kind = kargoErrorKind(q.error)
    return <p className="py-1 text-[11px] text-content-muted">{kind === 'not-installed' ? 'Kargo no longer has this promotion (it was garbage-collected).' : kind === 'forbidden' ? 'You can’t read this promotion’s steps.' : 'The steps couldn’t be loaded.'}</p>
  }
  const steps = promotionSteps(q.data)
  if (!steps.length) return <p className="py-1 text-[11px] text-content-muted">This promotion defines no steps.</p>
  const p = stepProgress(steps)
  return (
    <div>
      <div className="mb-1 text-[10px] text-content-subtle">{p.done} of {p.total} steps done{p.failed ? ` · ${p.failed} failed` : ''}</div>
      <ol className="space-y-1">
        {steps.map((s) => (
          <li key={s.index} className="text-[11px]">
            <div className="flex items-center gap-2">
              <span className="w-4 shrink-0 text-right text-[10px] tabular-nums text-content-subtle">{s.index + 1}</span>
              <StatusBadge kind={STEP_KIND[s.status]}>{s.status}</StatusBadge>
              <span className="min-w-0 truncate font-mono text-content" title={s.alias}>{s.uses === 'unknown' ? s.alias : s.uses}</span>
              {s.errors > 1 ? <span className="shrink-0 text-[10px] text-content-subtle">{s.errors} attempts failed</span> : null}
              <span className="ml-auto shrink-0 tabular-nums text-content-subtle" title={s.startedAt ? formatAbsolute(s.startedAt) : undefined}>{formatDuration(s.ms)}</span>
            </div>
            {s.message ? <div className="ml-6 mt-0.5 whitespace-pre-wrap break-words text-content-muted">{s.message}</div> : null}
          </li>
        ))}
      </ol>
    </div>
  )
}

/** Freight the stage has held, each with its verifications, then every promotion into it with steps on demand. */
export function StageHistoryTab({
  history,
  promotions,
  freightLabel,
  onOpenFreight,
  onAbort,
}: {
  history: FreightHistoryEntry[]
  promotions: kargo.Promotion[]
  freightLabel(id: string): string
  onOpenFreight(id: string): void
  onAbort?(p: kargo.Promotion): void
}) {
  const [open, setOpen] = useState<string | null>(null)
  const now = Date.now()
  return (
    <div className="space-y-4">
      <Section title={`Promotions (${promotions.length})`}>
        {promotions.length === 0 ? (
          <p className="text-[12px] text-content-muted">Nothing has been promoted into this stage yet.</p>
        ) : (
          <ul className="divide-y divide-edge-subtle">
            {promotions.map((p) => {
              const running = p.phase === 'Running' || p.phase === 'Pending'
              const isOpen = open === p.name
              return (
                <li key={p.name} className="py-1.5 first:pt-0">
                  <div className="flex items-center gap-2">
                    <button type="button" aria-expanded={isOpen} aria-label={`${isOpen ? 'Hide' : 'Show'} steps of ${p.name}`} onClick={() => setOpen(isOpen ? null : p.name)} className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-content-subtle hover:bg-surface-sunken hover:text-content">
                      <KIcon name="chevron" size={12} className={cn('transition-transform', isOpen && 'rotate-90')} />
                    </button>
                    <StatusBadge kind={PROMO_KIND[p.phase] ?? 'unknown'}>{p.phase}</StatusBadge>
                    <button type="button" onClick={() => onOpenFreight(p.freight)} className="min-w-0 truncate font-mono text-[11px] text-content hover:underline" title={p.freight}>{freightLabel(p.freight)}</button>
                    <span className="ml-auto shrink-0 text-[10px] text-content-subtle" title={formatAbsolute(p.created)}>{formatRelative(p.created)} · {formatDuration(promotionMs(p, now))}</span>
                    {running && onAbort ? <Button size="xs" variant="secondary" onClick={() => onAbort(p)}>Abort</Button> : null}
                  </div>
                  <div className="ml-7 mt-0.5 truncate text-[10px] text-content-subtle" title={p.name}>{actorLabel(p.actor)} · {p.name}</div>
                  {p.message && !isOpen ? <div className="ml-7 mt-0.5 line-clamp-2 text-[11px] text-content-muted">{p.message}</div> : null}
                  {isOpen ? <div className="ml-7 mt-1.5 rounded-lg bg-surface-sunken/60 p-2"><PromotionSteps project={p.project} name={p.name} running={running} />{p.message ? <div className="mt-1.5 whitespace-pre-wrap break-words text-[11px] text-content-muted">{p.message}</div> : null}</div> : null}
                </li>
              )
            })}
          </ul>
        )}
      </Section>

      <Section title={`Freight history (${history.length})`}>
        {history.length === 0 ? (
          <p className="text-[12px] text-content-muted">The stage has not held any freight yet.</p>
        ) : (
          <ol className="space-y-2">
            {history.map((h, i) => (
              <li key={i} className="rounded-lg bg-surface-sunken/60 p-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[10px] font-medium text-content-subtle">{i === 0 ? 'Now' : `${i} back`}</span>
                  {h.items.map((it) => (
                    <button key={`${it.origin}-${it.freight}`} type="button" onClick={() => onOpenFreight(it.freight)} title={it.freight} className="rounded bg-surface-raised px-1.5 py-0.5 font-mono text-[11px] font-semibold text-content hover:underline">
                      {freightLabel(it.freight)}
                    </button>
                  ))}
                </div>
                {h.verifications.length ? (
                  <ul className="mt-1.5 space-y-1">
                    {h.verifications.map((v, j) => (
                      <li key={v.id ?? j} className="text-[11px]">
                        <div className="flex items-center gap-2">
                          <StatusBadge kind={VERIFY_KIND(v.phase)}>verify · {v.phase}</StatusBadge>
                          {v.actor ? <span className="truncate text-content-subtle">by {actorLabel(v.actor)}</span> : null}
                          <span className="ml-auto shrink-0 text-[10px] text-content-subtle" title={v.startTime ? formatAbsolute(v.startTime) : undefined}>
                            {v.finishTime ?? v.startTime ? formatRelative((v.finishTime ?? v.startTime)!) : ''}
                            {v.startTime && v.finishTime ? ` · ${formatDuration(Date.parse(v.finishTime) - Date.parse(v.startTime))}` : ''}
                          </span>
                        </div>
                        {v.message ? <div className="mt-0.5 text-content-muted">{v.message}</div> : null}
                        {v.analysisRun ? <div className="mt-0.5 truncate font-mono text-[10px] text-content-subtle" title="Argo Rollouts AnalysisRun">{v.analysisRun.namespace}/{v.analysisRun.name}</div> : null}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className="mt-1 text-[11px] text-content-subtle">No verification was run.</div>
                )}
              </li>
            ))}
          </ol>
        )}
      </Section>
    </div>
  )
}

/** What Kargo and Kubernetes recorded about the stage and the promotions into it. */
export function StageEventsTab({ project, stage, promotionNames }: { project: string; stage: string; promotionNames: string[] }) {
  const q = useProjectEvents(project, true)
  if (q.isLoading) return <div className="flex items-center gap-2 text-[12px] text-content-muted"><Spinner size={12} /> Loading events…</div>
  if (q.isError) return <p className="text-[12px] text-content-muted">{kargoErrorKind(q.error) === 'forbidden' ? `You can’t read events in the ${project} namespace.` : 'Events couldn’t be loaded.'}</p>
  const events = stageEvents(q.data ?? [], stage, promotionNames)
  if (!events.length) return <p className="text-[12px] text-content-muted">No events for this stage. Kubernetes keeps events for about an hour.</p>
  return (
    <ul className="divide-y divide-edge-subtle">
      {events.map((e) => (
        <li key={e.id} className="py-1.5 text-[11px] first:pt-0">
          <div className="flex items-center gap-2">
            <StatusBadge kind={e.warning ? 'degraded' : 'info'}>{e.warning ? 'Warning' : 'Normal'}</StatusBadge>
            <span className="min-w-0 truncate font-medium text-content">{e.reason}</span>
            {e.count > 1 ? <span className="shrink-0 text-[10px] text-content-subtle">×{e.count}</span> : null}
            <span className="ml-auto shrink-0 text-[10px] text-content-subtle" title={e.at ? formatAbsolute(e.at) : undefined}>{e.at ? formatRelative(e.at) : ''}</span>
          </div>
          <div className="mt-0.5 break-words text-content-muted">{e.message}</div>
          <div className="mt-0.5 truncate text-[10px] text-content-subtle">{e.object}{e.actor ? ` · ${actorLabel(e.actor)}` : ''}</div>
        </li>
      ))}
    </ul>
  )
}

/* ─────────── freight drawer ─────────── */

const JOURNEY: Record<JourneyState, { kind: StatusKind; label: string }> = {
  live: { kind: 'healthy', label: 'Live' },
  promoting: { kind: 'progressing', label: 'Promoting' },
  verified: { kind: 'info', label: 'Verified' },
  approved: { kind: 'paused', label: 'Approved' },
  failed: { kind: 'failed', label: 'Promotion failed' },
  'not-yet': { kind: 'unknown', label: 'Not here yet' },
}

/**
 * One freight: what it carries and where it stands in every stage of the
 * chain, with promote / approve next to the stage they act on.
 */
export function FreightDrawer({
  freight: f,
  stages,
  promotions,
  onClose,
  onOpenStage,
  onPromote,
  onApprove,
  chaosLink,
}: {
  freight: kargo.Freight
  /** In chain order. */
  stages: kargo.Stage[]
  promotions: kargo.Promotion[]
  onClose(): void
  onOpenStage(name: string): void
  /** Absent when RBAC does not allow it. */
  onPromote?(stage: kargo.Stage): void
  onApprove?(): void
  chaosLink?: ReactNode
}) {
  const width = useDrawerWidth('deliver.freight', { base: 'max-w-[440px]' })
  const journey = freightJourney(f, stages, promotions)
  const mine = promotions.filter((p) => p.freight === f.id)
  const commit = f.commits?.[0]
  return createPortal(
    <div className="fixed inset-0 z-[60]" role="dialog" aria-modal="false" aria-label={`Freight ${kargo.freightDisplayName(f)}`}>
      <button type="button" aria-label="Close freight details" onClick={onClose} className="absolute inset-0 h-full w-full cursor-default bg-scrim/40 backdrop-blur-[2px]" />
      <aside className={cn('absolute inset-y-0 right-0 flex w-full flex-col border-l border-edge-default bg-surface-raised', width.className)}>
        <header className="shrink-0 border-b border-edge-default px-5 py-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold text-content">{kargo.freightDisplayName(f)}</div>
              <div className="flex items-center gap-1 text-[11px] text-content-subtle">
                <span className="truncate font-mono" title={f.id}>{f.id.slice(0, 20)}</span>
                <CopyText value={f.id} label="Freight id" />
              </div>
            </div>
            <div className="-mr-1 flex shrink-0 items-center gap-0.5">
              <DrawerWidenButton wide={width.wide} onToggle={width.toggle} size="sm" />
              <button type="button" onClick={onClose} aria-label="Close (Esc)" className="flex h-7 w-7 items-center justify-center rounded-md text-content-muted hover:bg-surface-sunken hover:text-content">✕</button>
            </div>
          </div>
          <div className="mt-1 text-[11px] text-content-muted" title={formatAbsolute(f.created)}>
            {f.warehouse ? `From warehouse ${f.warehouse} · ` : ''}created {formatRelative(f.created)}{f.alias ? ` · alias ${f.alias}` : ''}
          </div>
        </header>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-[12px]">
          <Section title="Where it stands">
            {journey.length === 0 ? (
              <p className="text-content-muted">No stage in this project requests freight from {f.warehouse ? `warehouse ${f.warehouse}` : 'its warehouse'}.</p>
            ) : (
              <ol>
                {journey.map((stop, i) => {
                  const stage = stages.find((s) => s.name === stop.stage && s.project === f.project)
                  const j = JOURNEY[stop.state]
                  const canPromoteHere = !!onPromote && !!stage && stop.state !== 'live' && stop.state !== 'promoting' && !stage.currentPromotion
                  return (
                    <li key={stop.stage} className="relative flex gap-3 pb-3 last:pb-0">
                      {i < journey.length - 1 ? <span aria-hidden className="absolute left-[5px] top-4 h-full w-px bg-edge-default" /> : null}
                      <span aria-hidden className={cn('relative mt-1 h-[11px] w-[11px] shrink-0 rounded-full border-2 border-surface-raised', stop.state === 'not-yet' ? 'bg-edge-strong' : 'bg-content-muted')} />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button type="button" onClick={() => onOpenStage(stop.stage)} className="text-[12.5px] font-semibold text-content hover:underline">{stop.stage}</button>
                          <StatusBadge kind={j.kind}>{j.label}</StatusBadge>
                          {canPromoteHere ? <Button size="xs" variant="secondary" className="ml-auto" onClick={() => onPromote!(stage!)}>Promote here…</Button> : null}
                        </div>
                        {stop.promotion ? (
                          <div className="mt-0.5 text-[11px] text-content-muted" title={formatAbsolute(stop.promotion.created)}>
                            {stop.promotion.phase === 'Succeeded' ? 'Promoted' : `Promotion ${stop.promotion.phase.toLowerCase()}`} {formatRelative(stop.promotion.created)} · {actorLabel(stop.promotion.actor)}
                          </div>
                        ) : null}
                      </div>
                    </li>
                  )
                })}
              </ol>
            )}
          </Section>

          <Section title="Artifacts">
            <div className="space-y-1 font-mono text-[11px]">
              {f.images.map((img, i) => (
                <div key={`i-${i}`} className="flex items-center gap-1">
                  <span className="min-w-0 break-all text-content-muted">{img.repoURL.replace(/^https?:\/\//, '')}:<span className="text-content">{img.tag}</span></span>
                  <CopyText value={`${img.repoURL.replace(/^https?:\/\//, '')}${img.digest ? `@${img.digest}` : `:${img.tag}`}`} label={img.digest ? 'Image digest reference' : 'Image reference'} />
                </div>
              ))}
              {(f.commits ?? []).map((c, i) => (
                <div key={`c-${i}`}>
                  <div className="flex items-center gap-1">
                    <span className="min-w-0 break-all text-content-muted">{c.repoURL.replace(/^https?:\/\//, '')}@<span className="text-content">{c.id.slice(0, 8)}</span>{c.branch ? ` (${c.branch})` : ''}</span>
                    <CopyText value={c.id} label="Commit SHA" />
                  </div>
                  {c.message ? <div className="font-sans text-content-muted">{c.message.split('\n')[0]}</div> : null}
                </div>
              ))}
              {(f.charts ?? []).map((c, i) => <div key={`h-${i}`} className="break-all text-content-muted">{c.repoURL.replace(/^https?:\/\//, '')} {c.name ?? ''}@<span className="text-content">{c.version}</span></div>)}
              {!f.images.length && !(f.commits ?? []).length && !(f.charts ?? []).length ? <span className="font-sans text-content-muted">This freight carries no artifacts.</span> : null}
            </div>
            <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
              {commit && /^[0-9a-f]{40}$/i.test(commit.id) && f.warehouse ? (
                <a {...inAppLink(`/deliver?section=flow&app=${encodeURIComponent(`${f.project}/${f.warehouse}`)}&commit=${commit.id}`)} className="text-[11px] font-medium text-brand-700 hover:underline dark:text-brand-300">Follow this commit in Delivery Flow</a>
              ) : null}
              {chaosLink}
            </div>
          </Section>

          <Section title={`Promotions of this freight (${mine.length})`}>
            {mine.length === 0 ? <p className="text-content-muted">It has not been promoted anywhere yet.</p> : (
              <ul className="space-y-1">
                {mine.slice(0, 12).map((p) => (
                  <li key={p.name} className="flex items-center gap-2">
                    <StatusBadge kind={PROMO_KIND[p.phase] ?? 'unknown'}>{p.phase}</StatusBadge>
                    <button type="button" onClick={() => onOpenStage(p.stage)} className="truncate text-[12px] font-medium text-content hover:underline">{p.stage}</button>
                    <span className="ml-auto shrink-0 text-[10px] text-content-subtle" title={formatAbsolute(p.created)}>{formatRelative(p.created)}</span>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </div>

        {onApprove ? (
          <footer className="flex shrink-0 items-center justify-end gap-1.5 border-t border-edge-default px-5 py-3">
            <Button size="sm" variant="secondary" onClick={onApprove}>Approve for a stage…</Button>
          </footer>
        ) : null}
      </aside>
    </div>,
    document.body,
  )
}
