import { type ReactNode, useId, useRef } from 'react'
import { createPortal } from 'react-dom'
import { DrawerWidenButton, EmptyState, StatusBadge, type StatusKind, useDrawerWidth, useOverlayDismiss } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import type { EngineChoice, Scope } from '../data/hooks.ts'
import { parseTemporalRef, type TemporalRunRef } from '../data/temporal.ts'
import { isFinished, phaseLabel, runStatus, type Workflow } from '../data/nodes.ts'

/**
 * Pieces every Workflows page uses: the phase badge, the four page states
 * (not installed / not allowed / empty / failed — each in its own words), the
 * drawer, and the scope line. No @xyflow here (chunks_test.ts).
 */

export function RunPhase({ run }: { run: Workflow }) {
  const kind = runStatus(run)
  return <StatusBadge kind={kind} pulse={!isFinished(run) && kind === 'progressing'}>{phaseLabel(run)}</StatusBadge>
}

export function PhaseBadge({ phase }: { phase: string }) {
  const kind: StatusKind = phase === 'Succeeded' ? 'healthy' : phase === 'Failed' || phase === 'Error' ? 'failed' : phase === 'Running' || phase === 'Pending' ? 'progressing' : 'unknown'
  return <StatusBadge kind={kind}>{phase}</StatusBadge>
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-12 text-sm text-content-subtle" aria-busy="true">
      <span className="inline-block size-3 animate-spin rounded-full border-2 border-edge-strong border-t-transparent" />
      {label}
    </div>
  )
}

export function ErrorNote({ title, error }: { title: string; error: unknown }) {
  const detail = error instanceof Error ? error.message : String(error ?? '')
  return <EmptyState compact tone="error" title={title} description={detail} />
}

export function ForbiddenNote({ what, namespaces }: { what: string; namespaces?: readonly string[] }) {
  return (
    <EmptyState
      compact
      title={`You cannot read ${what} here`}
      description={namespaces?.length ? `Your Kubernetes RBAC refuses ${what} in ${namespaces.join(', ')}. Ask a team admin to add you to the project's team.` : `Your Kubernetes RBAC refuses ${what} in this scope.`}
    />
  )
}

/** "Showing N namespaces" with the ones RBAC refused called out — partial, not empty. */
export function ScopeLine({ scope, mode, denied }: { scope: Scope; mode?: 'cluster' | 'namespaces'; denied?: readonly string[] }) {
  const n = scope.namespaces.length
  const text = mode === 'cluster' && !scope.only
    ? 'All namespaces you can read'
    : scope.only
    ? `Namespace ${scope.only}`
    : n
    ? `${n} namespace${n === 1 ? '' : 's'}: ${scope.namespaces.slice(0, 4).map((s) => s.namespace).join(', ')}${n > 4 ? `, +${n - 4}` : ''}`
    : 'No project namespaces found for you yet'
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-content-subtle">
      <span>{text}</span>
      {denied?.length ? <span className="text-amber-700 dark:text-amber-300">Not readable: {denied.join(', ')}</span> : null}
    </div>
  )
}

/** The console's side drawer: portalled to body, Esc + focus trap, widen mode. */
export function Drawer({ title, eyebrow, badge, actions, widthKey, onClose, children }: {
  title: ReactNode
  eyebrow?: ReactNode
  badge?: ReactNode
  actions?: ReactNode
  widthKey: string
  onClose(): void
  children: ReactNode
}) {
  const width = useDrawerWidth(widthKey, { base: 'max-w-5xl' })
  const panelRef = useRef<HTMLElement>(null)
  const titleId = useId()
  useOverlayDismiss(true, onClose, { focusRef: panelRef })
  if (typeof document === 'undefined') return null
  return createPortal(
    <div className="fixed inset-0 z-[60] flex justify-end" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <button type="button" aria-label="Close" className="absolute inset-0 bg-scrim/50" onClick={onClose} />
      <aside ref={panelRef} tabIndex={-1} className={cn('relative flex h-full w-full flex-col border-l border-edge-default bg-surface-app shadow-xl outline-none', width.className)}>
        <header className="flex shrink-0 flex-wrap items-start gap-x-3 gap-y-2 border-b border-edge-default bg-surface-raised px-4 py-3 sm:px-5">
          <div className="min-w-[12rem] flex-1">
            {eyebrow ? <div className="text-[11px] font-semibold uppercase tracking-wider text-content-subtle">{eyebrow}</div> : null}
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h2 id={titleId} className="min-w-0 truncate text-[15px] font-semibold text-content">{title}</h2>
              {badge}
            </div>
          </div>
          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            {actions}
            <DrawerWidenButton wide={width.wide} onToggle={width.toggle} />
            <button type="button" onClick={onClose} aria-label="Close" className="flex size-8 items-center justify-center rounded-md text-content-subtle hover:bg-surface-sunken hover:text-content">
              ✕
            </button>
          </div>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
      </aside>
    </div>,
    document.body,
  )
}

export type RunRef = { engine: 'argo'; namespace: string; name: string } | TemporalRunRef

/**
 * A run reference in the URL (§8.1): a bare `<namespace>/<name>` is Argo;
 * `temporal:<k8s-ns>/<canvas|code>/<urlenc wid>[/<runId>]` is Temporal.
 */
export function parseRunRef(ref: string | undefined): RunRef | undefined {
  if (!ref) return undefined
  if (ref.startsWith('temporal:')) return parseTemporalRef(ref)
  const i = ref.indexOf('/')
  if (i <= 0 || i === ref.length - 1) return undefined
  return { engine: 'argo', namespace: ref.slice(0, i), name: ref.slice(i + 1) }
}

/** The Engine facet (§8.1): shown only when both engines are installed. */
export function EngineFacet({ value, onChange }: { value: EngineChoice; onChange(v: EngineChoice): void }) {
  const opts: Array<{ id: EngineChoice; label: string }> = [{ id: 'argo', label: 'Argo' }, { id: 'temporal', label: 'Temporal' }, { id: 'both', label: 'Both' }]
  return (
    <div role="radiogroup" aria-label="Engine" className="inline-flex rounded-lg border border-edge-default bg-surface-raised p-0.5 text-xs">
      {opts.map((o) => (
        <button
          key={o.id}
          type="button"
          role="radio"
          aria-checked={value === o.id}
          onClick={() => onChange(o.id)}
          className={cn('rounded-md px-2.5 py-1', value === o.id ? 'bg-surface-sunken font-medium text-content' : 'text-content-subtle hover:text-content')}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

export function EngineBadge({ engine }: { engine: 'argo' | 'temporal' }) {
  return (
    <span className={cn('rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide', engine === 'temporal' ? 'bg-violet-500/10 text-violet-700 dark:text-violet-300' : 'bg-sky-500/10 text-sky-700 dark:text-sky-300')}>
      {engine === 'temporal' ? 'Temporal' : 'Argo'}
    </span>
  )
}

const TAB_GLYPH: Record<string, string> = {
  graph: 'M5 4h5v5H5zM14 15h5v5h-5zM7.5 9v4.5a4 4 0 0 0 4 4H14',
  history: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2',
  timeline: 'M4 6h9M8 12h12M4 18h7',
  logs: 'M4 5h16v14H4zM8 10l2.5 2L8 14M13 14h3',
  io: 'M4 8h13m0 0-3-3m3 3-3 3M20 16H7m0 0 3-3m-3 3 3 3',
  queries: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4',
  events: 'M13 3 5 13h6l-1 8 8-10h-6z',
  yaml: 'm8 8-4 4 4 4M16 8l4 4-4 4M13.5 5l-3 14',
  webhooks: 'M9 15a3.5 3.5 0 1 1-3-5.2M12 6.5a3.5 3.5 0 1 1 5.5 2.9M15 17.5a3.5 3.5 0 1 1-1-6.8M8 12l4-6M12 17h6',
  firings: 'M4 5h16v15H4zM4 10h16M9 3v4M15 3v4',
}

/** The glyph for a run or trigger tab, so every tab in a row carries its own icon. */
export function tabIcon(id: string): ReactNode {
  const d = TAB_GLYPH[id]
  if (!d) return undefined
  return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={d} /></svg>
}

/** `tabs` with each tab's icon filled in from `tabIcon`. */
export function withTabIcons<T extends { id: string }>(tabs: readonly T[]): Array<T & { icon?: ReactNode }> {
  return tabs.map((t) => ({ ...t, icon: tabIcon(t.id) }))
}

export function KpiCard({ label, value, hint, tone, onClick }: { label: string; value: ReactNode; hint?: string; tone?: 'default' | 'warn' | 'bad' | 'good'; onClick?(): void }) {
  const Tag = onClick ? 'button' : 'div'
  return (
    <Tag
      type={onClick ? 'button' : undefined}
      onClick={onClick}
      className={cn(
        'flex flex-col items-start rounded-xl border border-edge-default bg-surface-raised p-4 text-left',
        onClick && 'transition-colors hover:border-edge-strong',
      )}
    >
      <span className="text-xs font-medium text-content-subtle">{label}</span>
      <span
        className={cn(
          'mt-1 text-2xl font-semibold tabular-nums',
          tone === 'bad' ? 'text-rose-600 dark:text-rose-400' : tone === 'warn' ? 'text-amber-600 dark:text-amber-400' : tone === 'good' ? 'text-emerald-600 dark:text-emerald-400' : 'text-content',
        )}
      >
        {value}
      </span>
      {hint ? <span className="mt-0.5 text-[11px] text-content-subtle">{hint}</span> : null}
    </Tag>
  )
}

export function Section({ title, actions, children, className }: { title: string; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn('space-y-3', className)}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-content">{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  )
}
