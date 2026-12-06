import { Component, useEffect, useState, type ErrorInfo, type ReactNode } from 'react'
import { cn, GENERATIVE_COMPONENT_IDS } from '@adhar/utils'
import { AreaChart, DonutGauge, HeatMap, Sparkline } from '../charts.tsx'
import { assistStore, useAssist, type UiBlock } from './store.ts'
import { decideRuntimeTask, getRuntimeTask, type RuntimeTask } from './client.ts'

/**
 * Generative UI — the component registry Adhar AI renders into.
 *
 * Two things feed it:
 *   • every cluster tool the agent runs is mapped server-side to a component
 *     (a pod diagnosis renders as a diagnosis card, not a JSON blob), and
 *   • the agent can call `render_ui` to choose a component itself when a
 *     table / metric row / timeline communicates better than prose.
 *
 * Both arrive as AG-UI `CUSTOM` events named `adhar.ui` and land here. Because
 * the props are ultimately produced by a language model, EVERY component is
 * defensive: unknown component ids degrade to a labelled JSON block, and bad
 * props render an empty state rather than throwing inside the transcript.
 */

type Props = Record<string, unknown>
type Tone = 'ok' | 'warn' | 'bad' | 'info' | 'muted'

const TONE_TEXT: Record<Tone, string> = {
  ok: 'text-emerald-700 dark:text-emerald-300',
  warn: 'text-amber-700 dark:text-amber-300',
  bad: 'text-rose-700 dark:text-rose-300',
  info: 'text-sky-700 dark:text-sky-300',
  muted: 'text-content-muted',
}
const TONE_CHIP: Record<Tone, string> = {
  ok: 'bg-emerald-50 text-emerald-700 ring-emerald-600/20 dark:bg-emerald-500/10 dark:text-emerald-300',
  warn: 'bg-amber-50 text-amber-800 ring-amber-600/20 dark:bg-amber-500/10 dark:text-amber-300',
  bad: 'bg-rose-50 text-rose-700 ring-rose-600/20 dark:bg-rose-500/10 dark:text-rose-300',
  info: 'bg-sky-50 text-sky-700 ring-sky-600/20 dark:bg-sky-500/10 dark:text-sky-300',
  muted: 'bg-surface-sunken text-content-muted ring-edge-default',
}

/* ─────────────────────── prop coercion helpers ─────────────────────── */

const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : v == null ? fallback : String(v))
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const arr = (v: unknown): Props[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === 'object') as Props[] : [])
const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))) : [])

function tone(v: unknown, fallback: Tone = 'muted'): Tone {
  const s = str(v).toLowerCase()
  if (s === 'ok' || s === 'success' || s === 'pass' || s === 'healthy') return 'ok'
  if (s === 'warn' || s === 'warning') return 'warn'
  if (s === 'bad' || s === 'danger' || s === 'error' || s === 'fail' || s === 'critical') return 'bad'
  if (s === 'info') return 'info'
  if (s === 'muted' || s === 'neutral') return 'muted'
  return fallback
}

/** Classify a free-text Kubernetes status/phase into a tone. */
function statusTone(s: string): Tone {
  const v = s.toLowerCase()
  if (!v) return 'muted'
  if (/fail|error|crash|backoff|unhealthy|degraded|evict|oom|lost|denied|missing/.test(v)) return 'bad'
  if (/pending|progress|updating|creating|waiting|outofsync|unknown/.test(v)) return 'warn'
  if (/running|ready|healthy|succeed|active|bound|synced|complete|true/.test(v)) return 'ok'
  return 'muted'
}

/* ─────────────────────────── chrome ─────────────────────────── */

/**
 * The frame every component sits in.
 *
 * A quiet header — component kind as a small glyph, the title, and actions
 * that appear on hover so the frame does not compete with what it frames.
 * "Ask about this" turns any chart into the next question; "Canvas" lifts it
 * onto the board. Both are supplied by the host: this file stays free of
 * conversation state.
 */
function Panel({
  title,
  children,
  tone: t,
  kind,
  actions,
}: {
  title?: string
  children: ReactNode
  tone?: Tone
  kind?: string
  actions?: ReactNode
}) {
  const showHead = Boolean(title || actions || kind)
  return (
    <div
      className={cn(
        'group/block overflow-hidden rounded-xl border bg-surface-raised shadow-sm',
        t === 'bad' ? 'border-rose-200/70 dark:border-rose-500/30' : t === 'warn' ? 'border-amber-200/70 dark:border-amber-500/30' : 'border-edge-default',
      )}
    >
      {showHead ? (
        <div className="flex items-center gap-2 border-b border-edge-subtle bg-surface-sunken/50 px-3 py-1.5">
          {kind ? <span className="text-content-subtle" title={kind}>{kindGlyph(kind)}</span> : null}
          <span className="min-w-0 flex-1 truncate text-[11px] font-semibold uppercase tracking-wider text-content-subtle">{title ?? kind}</span>
          {actions ? <span className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover/block:opacity-100">{actions}</span> : null}
        </div>
      ) : null}
      <div className="p-3">{children}</div>
    </div>
  )
}

/** A 12px glyph per component kind — enough to tell a chart from a table at a glance. */
function kindGlyph(kind: string): ReactNode {
  const P = ({ d }: { d: string }) => (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.62" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={d} /></svg>
  )
  switch (kind) {
    case 'time-series': return <P d="M3 17l5-6 4 4 5-8 4 5" />
    case 'bar-chart': return <P d="M5 20V10M12 20V4M19 20v-7" />
    case 'gauge': return <P d="M4 15a8 8 0 0 1 16 0M12 15l4-5" />
    case 'heatmap': return <P d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z" />
    case 'topology': return <P d="M5 6h4M15 6h4M9 6l6 12M5 18h4M15 18h4" />
    case 'diff': return <P d="M12 4v16M5 9h6M13 15h6" />
    case 'table': case 'resource-list': return <P d="M4 6h16M4 12h16M4 18h16" />
    case 'metrics': case 'stat-grid': return <P d="M4 5h7v6H4zM13 5h7v6h-7zM4 13h7v6H4zM13 13h7v6h-7z" />
    case 'timeline': return <P d="M12 3v18M8 7h8M8 12h8M8 17h8" />
    case 'checklist': return <P d="M9 6l2 2 4-4M9 12l2 2 4-4M9 18l2 2 4-4M3 6h3M3 12h3M3 18h3" />
    case 'comparison': return <P d="M12 3v18M4 8h5M15 8h5M4 16h5M15 16h5" />
    case 'log-viewer': return <P d="M4 5h16M4 10h10M4 15h14M4 20h8" />
    case 'events-scan': return <P d="M12 9v4M12 17h.01M10.3 3.9 2.3 18a2 2 0 0 0 1.7 3h16a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" />
    case 'pod-diagnostics': case 'workload-health': return <P d="M22 12h-4l-3 9L9 3l-3 9H2" />
    case 'argocd-app': return <P d="M12 3l9 5-9 5-9-5 9-5zM3 13l9 5 9-5" />
    default: return <P d="M4 4h16v16H4z" />
  }
}

function Chip({ t, children }: { t: Tone; children: ReactNode }) {
  return <span className={cn('inline-flex items-center rounded-md px-1.5 py-0.5 text-[10px] font-medium ring-1 ring-inset', TONE_CHIP[t])}>{children}</span>
}

function Empty({ text }: { text: string }) {
  return <p className="py-1 text-[12px] text-content-subtle">{text}</p>
}

function KeyVal({ k, v, t }: { k: string; v: ReactNode; t?: Tone }) {
  return (
    <div className="flex items-baseline gap-2 text-[12px]">
      <span className="shrink-0 text-content-subtle">{k}</span>
      <span className={cn('min-w-0 truncate font-medium', t ? TONE_TEXT[t] : 'text-content')}>{v}</span>
    </div>
  )
}

/* ─────────────────── cluster-tool components ─────────────────── */

function PodDiagnostics({ props: p }: { props: Props }) {
  const containers = arr(p.containers)
  const initContainers = arr(p.initContainers)
  const issues = strArr(p.issues)
  const healthy = issues.length === 1 && issues[0].startsWith('none detected')
  const phase = str(p.phase)
  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <Chip t={statusTone(phase)}>{phase || 'unknown'}</Chip>
        {p.reason ? <Chip t="bad">{str(p.reason)}</Chip> : null}
        {p.qosClass ? <Chip t="muted">QoS {str(p.qosClass)}</Chip> : null}
        {p.node ? <span className="text-[11px] text-content-subtle">on {str(p.node)}</span> : null}
      </div>

      {containers.length || initContainers.length ? (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-[11px]">
            <thead className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">
              <tr>
                <th className="py-1 pr-2">Container</th>
                <th className="py-1 pr-2">State</th>
                <th className="py-1 pr-2 text-right">Restarts</th>
                <th className="py-1">Image</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-edge-subtle">
              {[...initContainers.map((c): Props => ({ ...c, init: true })), ...containers].map((c, i) => {
                const state = str(c.state)
                const restarts = num(c.restartCount) ?? 0
                return (
                  <tr key={i}>
                    <td className="py-1 pr-2 font-medium text-content">
                      {str(c.name)}
                      {c.init ? <span className="ml-1 text-[9px] uppercase text-content-subtle">init</span> : null}
                      {c.ready === false ? <span className="ml-1 text-rose-600 dark:text-rose-400">●</span> : null}
                    </td>
                    <td className={cn('py-1 pr-2', TONE_TEXT[statusTone(state)])}>{state || '—'}</td>
                    <td className={cn('py-1 pr-2 text-right tabular-nums', restarts > 0 ? TONE_TEXT.warn : 'text-content-muted')}>{restarts}</td>
                    <td className="max-w-[16rem] truncate py-1 font-mono text-[10px] text-content-subtle" title={str(c.image)}>{str(c.image)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      <ul className="space-y-1">
        {issues.map((issue, i) => (
          <li key={i} className={cn('flex gap-1.5 text-[12px]', healthy ? TONE_TEXT.ok : TONE_TEXT.bad)}>
            <span aria-hidden>{healthy ? '✓' : '▸'}</span>
            <span className="min-w-0 text-content">{issue}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function WorkloadHealth({ props: p }: { props: Props }) {
  const r = (p.replicas ?? {}) as Props
  const desired = num(r.desired) ?? 0
  const ready = num(r.ready) ?? 0
  const pct = desired > 0 ? Math.min(100, Math.round((ready / desired) * 100)) : 0
  const healthy = p.healthy === true
  const podIssues = arr(p.podIssues)
  const conditions = strArr(p.conditions)
  return (
    <div className="space-y-2.5">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline justify-between text-[12px]">
            <span className="font-medium text-content">{ready} / {desired} ready</span>
            <span className={cn('text-[11px]', healthy ? TONE_TEXT.ok : TONE_TEXT.bad)}>{healthy ? 'healthy' : 'degraded'}</span>
          </div>
          <div className="mt-1 h-2 overflow-hidden rounded-full bg-surface-sunken">
            <div className={cn('h-full rounded-full transition-[width]', healthy ? 'bg-emerald-500' : pct > 0 ? 'bg-amber-500' : 'bg-rose-500')} style={{ width: `${Math.max(pct, desired > 0 && ready === 0 ? 2 : pct)}%` }} />
          </div>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-4">
        {(['current', 'ready', 'available', 'updated', 'unavailable', 'misscheduled'] as const).map((k) =>
          num(r[k]) === undefined ? null : <KeyVal key={k} k={k} v={String(num(r[k]))} t={k === 'unavailable' || k === 'misscheduled' ? (num(r[k])! > 0 ? 'bad' : 'muted') : undefined} />,
        )}
      </div>
      {conditions.length ? (
        <div className="flex flex-wrap gap-1">
          {conditions.map((c, i) => <Chip key={i} t={/=True/.test(c) && !/Progressing/.test(c) ? 'ok' : /=False/.test(c) ? 'bad' : 'muted'}>{c}</Chip>)}
        </div>
      ) : null}
      {podIssues.length ? (
        <div className="rounded-lg border border-edge-subtle bg-surface-sunken/40 p-2">
          <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-content-subtle">Pods with issues · {podIssues.length}</div>
          <ul className="space-y-1">
            {podIssues.slice(0, 6).map((pod, i) => (
              <li key={i} className="text-[11px]">
                <span className="font-medium text-content">{str(pod.pod)}</span>
                <span className="text-content-subtle"> — {strArr(pod.issues)[0] ?? 'unhealthy'}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}

function EventsScan({ props: p }: { props: Props }) {
  const groups = arr(p.groups)
  if (!groups.length) return <Empty text="No warning events in scope — nothing is complaining." />
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-[11px]">
        <thead className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">
          <tr>
            <th className="py-1 pr-2">Reason</th>
            <th className="py-1 pr-2">Object</th>
            <th className="py-1 pr-2 text-right">Count</th>
            <th className="py-1">Message</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-edge-subtle">
          {groups.slice(0, 15).map((g, i) => (
            <tr key={i}>
              <td className="py-1 pr-2"><Chip t="bad">{str(g.reason)}</Chip></td>
              <td className="py-1 pr-2 font-mono text-[10px] text-content">{str(g.object)}</td>
              <td className="py-1 pr-2 text-right tabular-nums text-content-muted">{num(g.count) ?? 1}</td>
              <td className="max-w-[22rem] truncate py-1 text-content-muted" title={str(g.message)}>{str(g.message)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {groups.length > 15 ? <p className="pt-1.5 text-[11px] text-content-subtle">+{groups.length - 15} more groups</p> : null}
    </div>
  )
}

function ArgoApp({ props: p }: { props: Props }) {
  const sync = str((p.sync as Props)?.status)
  const health = str((p.health as Props)?.status)
  const src = (p.source ?? {}) as Props
  const issues = arr(p.resourcesWithIssues)
  const op = p.lastOperation as Props | undefined
  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <Chip t={sync === 'Synced' ? 'ok' : 'warn'}>sync: {sync || 'unknown'}</Chip>
        <Chip t={statusTone(health)}>health: {health || 'unknown'}</Chip>
        {p.project ? <Chip t="muted">project {str(p.project)}</Chip> : null}
      </div>
      {src.repoURL ? (
        <div className="space-y-0.5">
          <KeyVal k="source" v={<span className="font-mono text-[11px]">{str(src.repoURL).replace(/^https?:\/\//, '')}{src.path ? ` · ${str(src.path)}` : ''}</span>} />
          {src.targetRevision ? <KeyVal k="revision" v={<span className="font-mono text-[11px]">{str(src.targetRevision)}</span>} /> : null}
        </div>
      ) : null}
      {op?.phase ? <KeyVal k="last op" v={`${str(op.phase)}${op.message ? ` — ${str(op.message)}` : ''}`} t={statusTone(str(op.phase))} /> : null}
      {issues.length ? (
        <div className="rounded-lg border border-edge-subtle bg-surface-sunken/40 p-2">
          <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-content-subtle">Resources needing attention · {issues.length}</div>
          <ul className="space-y-1">
            {issues.slice(0, 8).map((r, i) => (
              <li key={i} className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="font-mono text-content">{str(r.resource)}</span>
                {r.namespace ? <span className="text-content-subtle">· {str(r.namespace)}</span> : null}
                {r.sync ? <Chip t={str(r.sync) === 'Synced' ? 'ok' : 'warn'}>{str(r.sync)}</Chip> : null}
                {r.health ? <Chip t={statusTone(str(r.health))}>{str(r.health)}</Chip> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}

function LogViewer({ props: p }: { props: Props }) {
  const raw = str(p.lines)
  const lines = raw.split('\n').filter(Boolean)
  if (!lines.length) return <Empty text="No log output." />
  return (
    <pre className="max-h-72 overflow-auto rounded-lg bg-code p-2.5 font-mono text-[10px] leading-relaxed text-code-fg">
      {lines.slice(-200).map((l, i) => (
        <div key={i} className={cn(/error|fatal|panic|exception/i.test(l) ? 'text-rose-300' : /warn/i.test(l) ? 'text-amber-300' : undefined)}>
          {l}
        </div>
      ))}
    </pre>
  )
}

function ResourceList({ props: p }: { props: Props }) {
  const items = arr(p.items)
  if (!items.length) return <Empty text="No matching resources." />
  return (
    <ul className="divide-y divide-edge-subtle">
      {items.slice(0, 40).map((r, i) => {
        const kind = str(r.kind)
        const name = str(r.name)
        const status = str(r.status)
        return (
          <li key={i} className="flex items-center gap-2 py-1 text-[11px]">
            <button
              type="button"
              onClick={() => openResource(kind, name, str(r.namespace) || undefined)}
              className="min-w-0 flex-1 truncate text-left font-mono text-content hover:text-brand-700 hover:underline dark:hover:text-brand-300"
              title={`Open ${kind}/${name}`}
            >
              {name}
            </button>
            {r.namespace ? <span className="shrink-0 text-content-subtle">{str(r.namespace)}</span> : null}
            {status ? <Chip t={tone(r.tone, statusTone(status))}>{status}</Chip> : null}
          </li>
        )
      })}
      {items.length > 40 ? <li className="pt-1 text-[11px] text-content-subtle">+{items.length - 40} more</li> : null}
    </ul>
  )
}

/** Ask the host to open a resource drawer, if it registered a handler. */
function openResource(kind: string, name: string, namespace?: string) {
  globalThis.dispatchEvent(new CustomEvent('adhar:ai:open-resource', { detail: { kind, name, namespace } }))
}

function ResourceSummary({ props: p }: { props: Props }) {
  const [open, setOpen] = useState(false)
  const obj = (p.object ?? {}) as Props
  const meta = (obj.metadata ?? {}) as Props
  const status = (obj.status ?? {}) as Props
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2">
        {meta.name ? <KeyVal k="name" v={str(meta.name)} /> : null}
        {meta.namespace ? <KeyVal k="namespace" v={str(meta.namespace)} /> : null}
        {obj.kind ? <KeyVal k="kind" v={str(obj.kind)} /> : null}
        {status.phase ? <KeyVal k="phase" v={str(status.phase)} t={statusTone(str(status.phase))} /> : null}
      </div>
      <button type="button" onClick={() => setOpen((o) => !o)} className="text-[11px] font-medium text-brand-700 hover:underline dark:text-brand-300">
        {open ? 'Hide' : 'Show'} full object
      </button>
      {open ? (
        <pre className="max-h-72 overflow-auto rounded-lg bg-code p-2.5 font-mono text-[10px] leading-relaxed text-code-fg">
          {JSON.stringify(obj, null, 2)}
        </pre>
      ) : null}
    </div>
  )
}

/* ─────────────────── human-in-the-loop: proposal ─────────────────── */

/**
 * A change the agent wants made — in one of two shapes.
 *
 * The console's own agents propose a MANIFEST for the operator to apply here.
 * adhar-ai proposes a PULL REQUEST it has already opened: there is nothing to
 * apply, the whole point is that a human reviews and merges in Gitea. The two
 * need different chrome — a PR card with an Apply button that can never be
 * enabled, and "View manifest" over an undefined manifest, misdescribes what
 * happened and hides the one link that matters.
 */
function Proposal({ props: p }: { props: Props }) {
  const href = str(p.href)
  const manifest = p.manifest
  if (href && (manifest === undefined || manifest === null)) return <PullRequestProposal props={p} href={href} />
  return <ManifestProposal props={p} />
}

function PullRequestProposal({ props: p, href }: { props: Props; href: string }) {
  const title = str(p.title, 'Proposed change')
  const summary = str(p.summary)
  const cta = str(p.cta, 'Review pull request')
  return (
    <div className="rounded-xl border border-violet-200 bg-violet-50/60 p-3.5 dark:border-violet-500/25 dark:bg-violet-500/10">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-violet-700 dark:text-violet-300">Pull request opened</div>
          <div className="mt-1 text-[13px] font-medium leading-snug text-content">{title}</div>
          {summary ? <div className="mt-0.5 truncate font-mono text-[11px] text-content-muted" title={summary}>{summary}</div> : null}
        </div>
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-violet-600 px-3 text-[12px] font-semibold text-white shadow-sm shadow-violet-600/25 transition-colors hover:bg-violet-700"
        >
          {cta}
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M7 17 17 7M8 7h9v9" /></svg>
        </a>
      </div>
      <p className="mt-2.5 text-[11px] leading-snug text-content-muted">
        Nothing has been applied. The runtime opened this for review — merging it is your decision, and Argo CD applies it from Git.
      </p>
    </div>
  )
}

function ManifestProposal({ props: p }: { props: Props }) {
  const [phase, setPhase] = useState<'idle' | 'applying' | 'done' | 'error'>('idle')
  const [msg, setMsg] = useState('')
  const [showYaml, setShowYaml] = useState(false)
  const canApply = useAssistCanApply()
  const manifest = p.manifest
  return (
    <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3 dark:border-amber-500/25 dark:bg-amber-500/10">
      <div className="text-[11px] font-semibold uppercase tracking-wider text-amber-800 dark:text-amber-300">
        Proposed change — review &amp; apply
      </div>
      <div className="mt-1 text-[13px] text-content">{str(p.summary, 'A change was proposed.')}</div>
      <button type="button" onClick={() => setShowYaml((s) => !s)} className="mt-2 text-[11px] font-medium text-amber-800 underline-offset-2 hover:underline dark:text-amber-300">
        {showYaml ? 'Hide' : 'View'} manifest
      </button>
      {showYaml ? (
        <pre className="mt-1.5 max-h-64 overflow-auto rounded-lg bg-code p-3 font-mono text-[10px] leading-relaxed text-code-fg">
          {JSON.stringify(manifest, null, 2)}
        </pre>
      ) : null}
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={!canApply || phase === 'applying' || phase === 'done'}
          onClick={async () => {
            setPhase('applying')
            try {
              const r = await assistStore.applyProposal(manifest)
              setPhase(r.ok ? 'done' : 'error')
              setMsg(r.message)
            } catch (e) {
              setPhase('error')
              setMsg(e instanceof Error ? e.message : String(e))
            }
          }}
          className="rounded-md bg-amber-600 px-2.5 py-1 text-[12px] font-medium text-white hover:bg-amber-700 disabled:opacity-50"
        >
          {phase === 'applying' ? 'Applying…' : phase === 'done' ? 'Applied ✓' : 'Apply'}
        </button>
        <button
          type="button"
          onClick={() => void navigator.clipboard?.writeText(JSON.stringify(manifest, null, 2))}
          className="rounded-md border border-amber-300 px-2.5 py-1 text-[12px] font-medium text-amber-800 hover:bg-amber-100 dark:border-amber-500/40 dark:text-amber-200 dark:hover:bg-amber-500/10"
        >
          Copy
        </button>
        {msg ? <span className={cn('text-[11px]', phase === 'error' ? TONE_TEXT.bad : TONE_TEXT.ok)}>{msg}</span> : null}
      </div>
      <p className="mt-2 text-[11px] text-amber-900/80 dark:text-amber-200/80">Nothing happens until you review and apply.</p>
    </div>
  )
}

/* ─────────────────── human-in-the-loop: runtime approval ─────────────────── */

/** Task states after which nothing more will happen. */
const SETTLED = new Set(['done', 'failed', 'cancelled'])
const POLL_MS = 3_000
const POLL_FOR_MS = 10 * 60_000

/**
 * adhar-ai wrote a plan and is holding the task until a person decides.
 *
 * Drawn only from what the runtime reported (delegate.ts) — the model cannot
 * render this card (run.ts refuses it in `render_ui`). Approve and Decline go
 * to `/api/ai/tasks/:id/*` with the signed-in user's own token, and the
 * runtime decides whether that person may release it. After approval the card
 * follows the task to its result, because the run continues in the runtime's
 * queue rather than in this conversation.
 *
 * The card re-reads the task when it mounts: a transcript reopened tomorrow
 * must show "approved, done" rather than offering the buttons again.
 */
function RuntimeApproval({ props: p }: { props: Props }) {
  const taskId = str(p.taskId)
  const plan = strArr(p.plan).slice(0, 20)
  const [task, setTask] = useState<RuntimeTask | null>(null)
  const [phase, setPhase] = useState<'idle' | 'sending' | 'following' | 'settled'>('idle')
  const [error, setError] = useState('')

  useEffect(() => {
    if (!taskId) return
    let cancelled = false
    void getRuntimeTask(taskId).then((r) => {
      if (cancelled || !r.ok) return
      setTask(r.task)
      if (SETTLED.has(r.task.state)) setPhase('settled')
      else if (r.task.state !== 'awaiting_approval') setPhase('following')
    })
    return () => {
      cancelled = true
    }
  }, [taskId])

  // Follow an approved task until it settles (bounded, so an abandoned tab
  // stops asking).
  useEffect(() => {
    if (phase !== 'following' || !taskId) return
    const until = Date.now() + POLL_FOR_MS
    const timer = setInterval(() => {
      if (Date.now() > until) {
        clearInterval(timer)
        return
      }
      void getRuntimeTask(taskId).then((r) => {
        if (!r.ok) return
        setTask(r.task)
        if (SETTLED.has(r.task.state)) {
          setPhase('settled')
          clearInterval(timer)
        }
      })
    }, POLL_MS)
    return () => clearInterval(timer)
  }, [phase, taskId])

  const decide = async (approve: boolean) => {
    setPhase('sending')
    setError('')
    const r = await decideRuntimeTask(taskId, approve)
    if (!r.ok) {
      setError(r.error)
      setPhase('idle')
      return
    }
    setTask(r.task)
    setPhase(SETTLED.has(r.task.state) ? 'settled' : 'following')
  }

  const state = task?.state ?? 'awaiting_approval'
  const waiting = state === 'awaiting_approval' && phase !== 'following'
  const t: Tone = state === 'done' ? 'ok' : state === 'failed' ? 'bad' : state === 'cancelled' ? 'muted' : 'warn'
  const label =
    state === 'awaiting_approval' ? 'Waiting for your approval'
    : state === 'cancelled' ? 'Declined'
    : state === 'done' ? 'Approved · finished'
    : state === 'failed' ? 'Approved · failed'
    : 'Approved · running'
  const prs = (task?.artifacts ?? []).filter((a) => a.url)

  return (
    <div className="rounded-xl border border-violet-200 bg-violet-50/60 p-3.5 dark:border-violet-500/25 dark:bg-violet-500/10">
      <div className="flex items-center justify-between gap-2">
        <div className="text-[10px] font-semibold uppercase tracking-wider text-violet-700 dark:text-violet-300">Plan awaiting approval</div>
        <Chip t={t}>{label}</Chip>
      </div>
      {str(p.prompt) ? <div className="mt-1 line-clamp-2 text-[13px] font-medium leading-snug text-content">{str(p.prompt)}</div> : null}
      {plan.length ? (
        <ol className="mt-2 space-y-1">
          {plan.map((step, i) => (
            <li key={i} className="flex gap-2 text-[12px] leading-snug text-content">
              <span className="w-4 shrink-0 text-right font-mono text-[11px] text-content-subtle">{i + 1}</span>
              <span className="min-w-0">{step.replace(/^\s*\d+[.)]\s*/, '')}</span>
            </li>
          ))}
        </ol>
      ) : (
        <Empty text={str(p.message, 'The runtime is holding this task for a decision.')} />
      )}
      <div className="mt-2 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-content-muted">
        {str(p.agent) ? <span>Agent <span className="font-medium text-content">{str(p.agent)}</span></span> : null}
        {str(p.autonomy) ? <span>Autonomy <span className="font-medium text-content">{str(p.autonomy)}</span></span> : null}
        <span className="font-mono text-content-subtle">{taskId}</span>
      </div>

      {waiting ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={phase === 'sending' || !taskId}
            onClick={() => void decide(true)}
            className="inline-flex h-8 items-center rounded-lg bg-violet-600 px-3 text-[12px] font-semibold text-white shadow-sm shadow-violet-600/25 transition-colors hover:bg-violet-700 disabled:opacity-50"
          >
            {phase === 'sending' ? 'Sending…' : 'Approve and run'}
          </button>
          <button
            type="button"
            disabled={phase === 'sending' || !taskId}
            onClick={() => void decide(false)}
            className="inline-flex h-8 items-center rounded-lg border border-edge-default bg-surface-raised px-3 text-[12px] font-medium text-content transition-colors hover:border-edge-strong disabled:opacity-50"
          >
            Decline
          </button>
        </div>
      ) : null}
      {error ? <p className={cn('mt-2 text-[11px]', TONE_TEXT.bad)}>{error}</p> : null}

      {phase === 'settled' && task?.result && state !== 'cancelled' ? (
        <p className="mt-2.5 line-clamp-6 whitespace-pre-wrap text-[12px] leading-snug text-content">{task.result}</p>
      ) : null}
      {phase === 'settled' && task?.error ? <p className={cn('mt-2 text-[11px]', TONE_TEXT.bad)}>{task.error}</p> : null}
      {prs.length ? (
        <div className="mt-2 flex flex-wrap gap-2">
          {prs.map((pr) => (
            <a key={pr.url} href={pr.url} target="_blank" rel="noreferrer" className="text-[12px] font-medium text-violet-700 underline-offset-2 hover:underline dark:text-violet-300">
              {pr.title ?? 'Pull request'} ↗
            </a>
          ))}
        </div>
      ) : null}
      <p className="mt-2.5 text-[11px] leading-snug text-content-muted">
        {waiting
          ? 'Nothing has run yet. Approving releases this plan to the runtime as you; it still changes the platform only through pull requests.'
          : phase === 'following'
            ? 'Running in the runtime’s queue — this card updates when it finishes.'
            : 'Decision recorded on the task.'}
      </p>
    </div>
  )
}

/** Subscribed, so the Apply button enables as soon as the host registers a handler. */
function useAssistCanApply(): boolean {
  return useAssist().canApply
}

/* ─────────────────── model-directed components ─────────────────── */

function DataTable({ props: p }: { props: Props }) {
  const columns = arr(p.columns)
  const rows = arr(p.rows)
  if (!rows.length) return <Empty text="No rows." />
  const cols = columns.length
    ? columns.map((c) => ({ key: str(c.key), label: str(c.label, str(c.key)), align: str(c.align) }))
    : Object.keys(rows[0]).map((k) => ({ key: k, label: k, align: '' }))
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-[11px]">
        <thead className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">
          <tr>
            {cols.map((c) => <th key={c.key} className={cn('py-1 pr-3', c.align === 'right' && 'text-right')}>{c.label}</th>)}
          </tr>
        </thead>
        <tbody className="divide-y divide-edge-subtle">
          {rows.slice(0, 50).map((r, i) => (
            <tr key={i}>
              {cols.map((c) => {
                const v = r[c.key]
                const text = typeof v === 'object' && v !== null ? JSON.stringify(v) : str(v, '—')
                return (
                  <td key={c.key} className={cn('py-1 pr-3 text-content', c.align === 'right' && 'text-right tabular-nums')}>
                    {text}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Metrics({ props: p }: { props: Props }) {
  const items = arr(p.items)
  if (!items.length) return <Empty text="No metrics." />
  return (
    <div className={cn('grid gap-2', items.length <= 2 ? 'grid-cols-2' : items.length === 3 ? 'grid-cols-3' : 'grid-cols-2 sm:grid-cols-4')}>
      {items.slice(0, 8).map((m, i) => (
        <div key={i} className="rounded-lg border border-edge-subtle bg-surface-sunken/40 px-2.5 py-2">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">{str(m.label)}</div>
          <div className={cn('truncate text-lg font-semibold leading-tight tabular-nums', m.tone ? TONE_TEXT[tone(m.tone)] : 'text-content')} title={str(m.value)}>
            {str(m.value, '—')}
          </div>
          {m.hint ? <div className="truncate text-[10px] text-content-subtle">{str(m.hint)}</div> : null}
        </div>
      ))}
    </div>
  )
}

function Timeline({ props: p }: { props: Props }) {
  const items = arr(p.items)
  if (!items.length) return <Empty text="Nothing to show on the timeline." />
  return (
    <ol className="relative space-y-2.5 border-l border-edge-default pl-4">
      {items.slice(0, 20).map((it, i) => {
        const t = tone(it.tone, 'muted')
        return (
          <li key={i} className="relative">
            <span className={cn('absolute -left-[21px] top-1 h-2 w-2 rounded-full ring-2 ring-surface-raised', t === 'bad' ? 'bg-rose-500' : t === 'warn' ? 'bg-amber-500' : t === 'ok' ? 'bg-emerald-500' : 'bg-edge-strong')} />
            <div className="flex flex-wrap items-baseline gap-2">
              <span className="text-[12px] font-medium text-content">{str(it.label)}</span>
              {it.at ? <span className="text-[10px] text-content-subtle">{str(it.at)}</span> : null}
            </div>
            {it.detail ? <p className="text-[11px] text-content-muted">{str(it.detail)}</p> : null}
          </li>
        )
      })}
    </ol>
  )
}

function Checklist({ props: p }: { props: Props }) {
  const items = arr(p.items)
  if (!items.length) return <Empty text="No checks." />
  return (
    <ul className="space-y-1.5">
      {items.slice(0, 20).map((it, i) => {
        const s = str(it.status).toLowerCase()
        const t: Tone = s === 'pass' ? 'ok' : s === 'fail' ? 'bad' : s === 'warn' ? 'warn' : 'muted'
        return (
          <li key={i} className="flex gap-2 text-[12px]">
            <span className={cn('mt-px shrink-0 font-semibold', TONE_TEXT[t])} aria-hidden>{t === 'ok' ? '✓' : t === 'bad' ? '✕' : '!'}</span>
            <span className="min-w-0">
              <span className="text-content">{str(it.label)}</span>
              {it.detail ? <span className="block text-[11px] text-content-subtle">{str(it.detail)}</span> : null}
            </span>
          </li>
        )
      })}
    </ul>
  )
}

function Comparison({ props: p }: { props: Props }) {
  const left = (p.left ?? {}) as Props
  const right = (p.right ?? {}) as Props
  const side = (s: Props) => (
    <div className="min-w-0 flex-1 rounded-lg border border-edge-subtle bg-surface-sunken/40 p-2">
      <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-content-subtle">{str(s.title)}</div>
      <div className="space-y-0.5">
        {arr(s.items).slice(0, 10).map((it, i) => <KeyVal key={i} k={str(it.label)} v={str(it.value, '—')} />)}
      </div>
    </div>
  )
  return <div className="flex flex-col gap-2 sm:flex-row">{side(left)}{side(right)}</div>
}

function Callout({ props: p }: { props: Props }) {
  const t = tone(p.tone, 'info')
  const border = t === 'bad' ? 'border-rose-200 dark:border-rose-500/30' : t === 'warn' ? 'border-amber-200 dark:border-amber-500/30' : t === 'ok' ? 'border-emerald-200 dark:border-emerald-500/30' : 'border-sky-200 dark:border-sky-500/30'
  const bg = t === 'bad' ? 'bg-rose-50/70 dark:bg-rose-500/10' : t === 'warn' ? 'bg-amber-50/70 dark:bg-amber-500/10' : t === 'ok' ? 'bg-emerald-50/70 dark:bg-emerald-500/10' : 'bg-sky-50/70 dark:bg-sky-500/10'
  return <div className={cn('rounded-xl border px-3 py-2 text-[12px]', border, bg, TONE_TEXT[t])}>{str(p.text)}</div>
}

function BarChart({ props: p }: { props: Props }) {
  const items = arr(p.items).filter((i) => num(i.value) !== undefined)
  if (!items.length) return <Empty text="No data." />
  const max = Math.max(...items.map((i) => num(i.value)!), 1)
  const unit = str(p.unit)
  return (
    <div className="space-y-1.5">
      {items.slice(0, 15).map((it, i) => {
        const v = num(it.value)!
        return (
          <div key={i} className="flex items-center gap-2 text-[11px]">
            <span className="w-28 shrink-0 truncate text-content-muted" title={str(it.label)}>{str(it.label)}</span>
            <span className="h-3 min-w-0 flex-1 overflow-hidden rounded-sm bg-surface-sunken">
              <span className="block h-full rounded-sm bg-brand-500/80" style={{ width: `${Math.max(2, (v / max) * 100)}%` }} />
            </span>
            <span className="w-16 shrink-0 text-right tabular-nums text-content">{v}{unit ? ` ${unit}` : ''}</span>
          </div>
        )
      })}
    </div>
  )
}

/* ──────────────────── charts, canvases, diffs ──────────────────── */

/**
 * Tone → an actual stroke colour.
 *
 * The chart primitives take a CSS colour string, not a Tailwind class, so the
 * tone vocabulary the rest of this file uses has to be translated once here.
 * These are the `--color-*` tokens, so every chart follows the theme — a
 * hard-coded hex would survive the light/dark flip and look wrong in one of
 * them.
 */
const TONE_STROKE: Record<Tone, string> = {
  ok: 'var(--color-emerald-500)',
  warn: 'var(--color-amber-500)',
  bad: 'var(--color-rose-500)',
  info: 'var(--color-sky-500)',
  muted: 'var(--color-brand-500)',
}

/** Numbers out of a model, which may arrive as strings. */
function nums(v: unknown): number[] {
  if (!Array.isArray(v)) return []
  return v
    .map((x) => (typeof x === 'number' ? x : typeof x === 'string' ? Number(x) : typeof x === 'object' && x ? num((x as Props).v ?? (x as Props).value) : undefined))
    .filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
}

function fmtNum(v: number): string {
  const a = Math.abs(v)
  if (a >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`
  if (a >= 1_000) return `${(v / 1_000).toFixed(1)}k`
  if (a >= 100 || Number.isInteger(v)) return String(Math.round(v))
  return v.toFixed(a < 1 ? 2 : 1)
}

/**
 * One or more series over time.
 *
 * A single series gets the full area chart with axis labels; several get a
 * compact row each — label, sparkline, latest value — because four stacked
 * area charts in a chat transcript is noise, not a comparison.
 */
function TimeSeries({ props: p }: { props: Props }) {
  const unit = str(p.unit)
  const raw = arr(p.series)
  // `{points:[…]}` is the obvious shape for one series, so accept it too rather
  // than making the model wrap a single line in an array.
  const series = raw.length
    ? raw.map((s) => ({ label: str(s.label), points: nums(s.points ?? s.values ?? s.data), tone: tone(s.tone) }))
    : [{ label: str(p.label), points: nums(p.points ?? p.values ?? p.data), tone: tone(p.tone) }]
  const usable = series.filter((s) => s.points.length >= 2)
  if (!usable.length) return <Empty text="Not enough samples to plot." />
  const fmt = (v: number) => `${fmtNum(v)}${unit ? ` ${unit}` : ''}`

  if (usable.length === 1) {
    const s = usable[0]
    return (
      <div className="space-y-1.5">
        {s.label ? <div className="text-[11px] font-medium text-content-muted">{s.label}</div> : null}
        {/*
          AreaChart's svg is `width:100%` with no height, so the browser derives
          its height from the viewBox aspect ratio — at the width of a chat
          panel that is a chart three times taller than asked for. Pinning the
          svg's height is what makes `height` mean pixels here.
        */}
        <AreaChart points={s.points} color={TONE_STROKE[s.tone]} height={110} formatY={fmt} className="[&>svg]:h-[110px]" />
      </div>
    )
  }
  return (
    <div className="space-y-2">
      {usable.slice(0, 6).map((s, i) => (
        <div key={i} className="flex items-center gap-2.5">
          <span className="w-24 shrink-0 truncate text-[11px] text-content-muted" title={s.label}>{s.label || `series ${i + 1}`}</span>
          <span className="min-w-0 flex-1">
            <Sparkline points={s.points} color={TONE_STROKE[s.tone]} height={26} />
          </span>
          <span className="w-16 shrink-0 text-right text-[11px] font-semibold tabular-nums text-content">
            {fmt(s.points[s.points.length - 1])}
          </span>
        </div>
      ))}
    </div>
  )
}

/** Saturation dials — "how full is it" reads instantly as an arc, never as a number in prose. */
function Gauges({ props: p }: { props: Props }) {
  const items = arr(p.items).length ? arr(p.items) : [p]
  const usable = items.filter((g) => num(g.value) !== undefined)
  if (!usable.length) return <Empty text="No values to plot." />
  return (
    <div className="flex flex-wrap items-start justify-center gap-x-6 gap-y-4">
      {usable.slice(0, 4).map((g, i) => {
        const value = num(g.value)!
        const max = num(g.max) ?? 100
        const unit = str(g.unit ?? p.unit)
        // A dial with no explicit tone should still go red when it is nearly
        // full — that is the entire reason to draw it as a dial.
        const pct = max > 0 ? (value / max) * 100 : 0
        const t = g.tone ? tone(g.tone) : pct >= 90 ? 'bad' : pct >= 75 ? 'warn' : 'ok'
        return (
          <div key={i} className="flex flex-col items-center gap-1.5">
            <DonutGauge
              value={value}
              max={max}
              size={96}
              thickness={10}
              color={TONE_STROKE[t]}
              label={<span className={cn('text-base font-semibold tabular-nums', TONE_TEXT[t])}>{fmtNum(value)}{unit ? <span className="text-[10px] font-normal text-content-subtle"> {unit}</span> : null}</span>}
            />
            <div className="max-w-[7.5rem] truncate text-center text-[11px] font-medium text-content" title={str(g.label)}>{str(g.label)}</div>
            {g.caption ? <div className="text-[10px] text-content-subtle">{str(g.caption)}</div> : null}
          </div>
        )
      })}
    </div>
  )
}

/**
 * Density over a grid — restart counts per day, alerts per hour.
 *
 * The primitive wants intensities in 0..1, but a model produces raw counts, so
 * normalisation happens here against the largest cell. The legend states the
 * top of that scale, because an unlabelled heat map says "some are darker"
 * and nothing else.
 */
function Heat({ props: p }: { props: Props }) {
  const values = nums(p.cells ?? p.values ?? p.items)
  if (!values.length) return <Empty text="No activity to chart." />
  const max = Math.max(...values, 1)
  const weeks = Math.max(1, Math.min(53, num(p.weeks) ?? Math.ceil(values.length / 7)))
  const t = tone(p.tone, 'muted')
  // The primitive's 11px cell is sized for a year strip in a dashboard card. A
  // twelve-week range at that size occupies a third of the panel and reads as
  // an afterthought, so short ranges get bigger cells — capped, because past
  // about 18px the grid stops looking like a heat map and starts looking like
  // a table of coloured squares.
  const cellSize = Math.max(9, Math.min(18, Math.round(430 / weeks) - 2))
  return (
    <div className="space-y-2">
      <div className="overflow-x-auto pb-1">
        <HeatMap cells={values.map((v) => v / max)} weeks={weeks} color={TONE_STROKE[t]} cellSize={cellSize} gap={cellSize > 13 ? 3 : 2} />
      </div>
      <div className="flex items-center justify-between text-[10px] text-content-subtle">
        <span>{str(p.caption, `${values.length} buckets`)}</span>
        <span className="tabular-nums">0 — {fmtNum(max)}{str(p.unit) ? ` ${str(p.unit)}` : ''}</span>
      </div>
    </div>
  )
}

/**
 * A dependency / flow canvas.
 *
 * Nodes are placed in columns by `layer`, edges drawn as curves between them.
 * Layout is deterministic and computed here rather than by a layout engine:
 * the graphs an operator asks about are small (a service and its dependencies,
 * a pipeline, a sync chain), and a real engine would be a large dependency for
 * a picture that fits in a chat bubble.
 */
function Topology({ props: p }: { props: Props }) {
  const nodes = arr(p.nodes).map((n, i) => ({
    id: str(n.id ?? n.name ?? `n${i}`),
    label: str(n.label ?? n.name ?? n.id, `node ${i + 1}`),
    kind: str(n.kind),
    status: str(n.status),
    layer: num(n.layer),
  }))
  if (!nodes.length) return <Empty text="No graph to draw." />
  const edges = arr(p.edges)
    .map((e) => ({ from: str(e.from ?? e.source), to: str(e.to ?? e.target), label: str(e.label) }))
    .filter((e) => e.from && e.to)

  // Without explicit layers, derive them: a node sits one column right of
  // everything that points at it. Cycles are broken by the depth cap, so a
  // circular dependency degrades to a flat row instead of hanging.
  const layerOf = new Map<string, number>()
  if (nodes.some((n) => n.layer !== undefined)) {
    nodes.forEach((n) => layerOf.set(n.id, n.layer ?? 0))
  } else {
    nodes.forEach((n) => layerOf.set(n.id, 0))
    for (let pass = 0; pass < Math.min(nodes.length, 8); pass++) {
      for (const e of edges) {
        if (!layerOf.has(e.from) || !layerOf.has(e.to)) continue
        layerOf.set(e.to, Math.max(layerOf.get(e.to)!, layerOf.get(e.from)! + 1))
      }
    }
  }

  const columns: typeof nodes[] = []
  for (const n of nodes) {
    const l = Math.max(0, Math.min(6, layerOf.get(n.id) ?? 0))
    ;(columns[l] ??= []).push(n)
  }
  const cols = columns.filter(Boolean)
  const COL_W = 150
  const NODE_H = 40
  const GAP_Y = 16
  const rows = Math.max(...cols.map((c) => c.length), 1)
  const W = cols.length * COL_W
  const H = rows * (NODE_H + GAP_Y) - GAP_Y

  const pos = new Map<string, { x: number; y: number }>()
  cols.forEach((col, ci) => {
    const colH = col.length * (NODE_H + GAP_Y) - GAP_Y
    col.forEach((n, ri) => {
      pos.set(n.id, { x: ci * COL_W, y: (H - colH) / 2 + ri * (NODE_H + GAP_Y) })
    })
  })
  const NODE_W = COL_W - 26

  return (
    <div className="overflow-x-auto">
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="max-w-none">
        <defs>
          <marker id="adhar-topo-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M0,0 L8,4 L0,8 z" fill="var(--color-edge-strong)" />
          </marker>
        </defs>
        {edges.map((e, i) => {
          const a = pos.get(e.from)
          const b = pos.get(e.to)
          if (!a || !b) return null
          const x1 = a.x + NODE_W
          const y1 = a.y + NODE_H / 2
          const x2 = b.x - 4
          const y2 = b.y + NODE_H / 2
          const mid = (x1 + x2) / 2
          return (
            <path
              key={i}
              d={`M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`}
              fill="none"
              stroke="var(--color-edge-strong)"
              strokeWidth={1.25}
              markerEnd="url(#adhar-topo-arrow)"
            />
          )
        })}
        {nodes.map((n) => {
          const at = pos.get(n.id)
          if (!at) return null
          const t = n.status ? statusTone(n.status) : 'muted'
          return (
            <g key={n.id}>
              <rect
                x={at.x}
                y={at.y}
                width={NODE_W}
                height={NODE_H}
                rx={8}
                fill="var(--color-surface-raised)"
                stroke={t === 'muted' ? 'var(--color-edge-default)' : TONE_STROKE[t]}
                strokeWidth={t === 'muted' ? 1 : 1.5}
              />
              {t !== 'muted' ? <circle cx={at.x + 10} cy={at.y + NODE_H / 2} r={3} fill={TONE_STROKE[t]} /> : null}
              <text
                x={at.x + (t !== 'muted' ? 20 : 10)}
                y={at.y + (n.kind ? 17 : NODE_H / 2 + 4)}
                fill="var(--color-content)"
                fontSize={11.5}
                fontWeight={500}
              >
                {n.label.length > 16 ? `${n.label.slice(0, 15)}…` : n.label}
              </text>
              {n.kind ? (
                <text x={at.x + (t !== 'muted' ? 20 : 10)} y={at.y + 29} fill="var(--color-content-subtle)" fontSize={9.5}>
                  {n.kind.length > 18 ? `${n.kind.slice(0, 17)}…` : n.kind}
                </text>
              ) : null}
            </g>
          )
        })}
      </svg>
    </div>
  )
}

/**
 * A unified diff — what a proposed change actually does.
 *
 * Accepts either structured lines or a raw patch string, because the agent's
 * write path already has the patch text in hand and re-serialising it into
 * JSON is a step that can only lose fidelity.
 */
function Diff({ props: p }: { props: Props }) {
  const structured = arr(p.lines).map((l) => ({ type: str(l.type ?? l.kind, 'ctx'), text: str(l.text ?? l.line) }))
  const lines = structured.length
    ? structured
    : str(p.diff ?? p.patch ?? p.text)
        .split('\n')
        .map((line) => ({
          // `+++`/`---` are file headers, not an added and a removed line.
          type: /^\+\+\+|^---|^@@|^diff |^index /.test(line) ? 'meta' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'ctx',
          text: line,
        }))
  const usable = lines.filter((l) => l.text !== '' || l.type !== 'ctx')
  if (!usable.length) return <Empty text="No changes." />
  const added = usable.filter((l) => l.type === 'add' || l.type === '+').length
  const removed = usable.filter((l) => l.type === 'del' || l.type === '-' || l.type === 'remove').length
  const path = str(p.path ?? p.file)

  return (
    <div className="overflow-hidden rounded-lg border border-edge-subtle">
      {path || added || removed ? (
        <div className="flex items-center gap-2 border-b border-edge-subtle bg-surface-sunken/60 px-2.5 py-1.5">
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-content-muted" title={path}>{path || 'patch'}</span>
          <span className="shrink-0 font-mono text-[10px] tabular-nums text-emerald-600 dark:text-emerald-400">+{added}</span>
          <span className="shrink-0 font-mono text-[10px] tabular-nums text-rose-600 dark:text-rose-400">−{removed}</span>
        </div>
      ) : null}
      <div className="max-h-72 overflow-auto bg-code font-mono text-[11px] leading-[1.55]">
        {usable.slice(0, 400).map((l, i) => {
          const add = l.type === 'add' || l.type === '+'
          const del = l.type === 'del' || l.type === '-' || l.type === 'remove'
          return (
            <div
              key={i}
              className={cn(
                'whitespace-pre px-2.5',
                // `bg-code` is mode-invariant — a dark surface in both themes —
                // so every colour on it must be too. `text-content-subtle`
                // here rendered as dark grey on near-black in light mode.
                add ? 'bg-emerald-500/12 text-emerald-300' : del ? 'bg-rose-500/12 text-rose-300' : l.type === 'meta' ? 'text-code-fg/45' : 'text-code-fg/85',
              )}
            >
              {structured.length ? `${add ? '+' : del ? '-' : ' '}${l.text}` : l.text || ' '}
            </div>
          )
        })}
      </div>
    </div>
  )
}

/**
 * KPI cards with a trend behind each number.
 *
 * `metrics` answers "what is it now". This answers "and which way is it
 * going", which is usually the question that actually matters — a 4% error
 * rate climbing is an incident and a 4% error rate falling is a recovery.
 */
function StatGrid({ props: p }: { props: Props }) {
  const items = arr(p.items)
  if (!items.length) return <Empty text="No stats." />
  return (
    <div className={cn('grid gap-2', items.length === 1 ? 'grid-cols-1' : items.length === 3 ? 'grid-cols-3' : 'grid-cols-2')}>
      {items.slice(0, 6).map((s, i) => {
        const trend = nums(s.trend ?? s.points ?? s.sparkline)
        const delta = num(s.delta)
        const t = s.tone ? tone(s.tone) : delta === undefined ? 'muted' : 'info'
        const better = str(s.direction).toLowerCase() === 'down' ? -1 : 1
        const deltaTone: Tone = delta === undefined || delta === 0 ? 'muted' : delta * better > 0 ? 'ok' : 'bad'
        return (
          <div key={i} className="relative overflow-hidden rounded-lg border border-edge-subtle bg-surface-sunken/40 px-3 py-2.5">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">{str(s.label)}</div>
            <div className="mt-0.5 flex items-baseline gap-1.5">
              <span className={cn('truncate text-xl font-semibold leading-none tabular-nums', s.tone ? TONE_TEXT[t] : 'text-content')} title={str(s.value)}>
                {str(s.value, '—')}
              </span>
              {str(s.unit) ? <span className="text-[11px] text-content-subtle">{str(s.unit)}</span> : null}
              {delta !== undefined ? (
                <span className={cn('text-[11px] font-medium tabular-nums', TONE_TEXT[deltaTone])}>
                  {delta > 0 ? '▲' : delta < 0 ? '▼' : '•'} {fmtNum(Math.abs(delta))}{str(s.deltaUnit ?? '%')}
                </span>
              ) : null}
            </div>
            {s.hint ? <div className="mt-0.5 truncate text-[10px] text-content-subtle">{str(s.hint)}</div> : null}
            {trend.length >= 2 ? (
              <div className="mt-1.5 -mb-1 opacity-70">
                <Sparkline points={trend} color={TONE_STROKE[t === 'muted' ? 'info' : t]} height={22} />
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

/* ─────────────────────────── registry ─────────────────────────── */

const REGISTRY: Record<string, (p: { props: Props }) => ReactNode> = {
  'pod-diagnostics': PodDiagnostics,
  'workload-health': WorkloadHealth,
  'events-scan': EventsScan,
  'argocd-app': ArgoApp,
  'log-viewer': LogViewer,
  'resource-list': ResourceList,
  'resource-summary': ResourceSummary,
  proposal: Proposal,
  'runtime-approval': RuntimeApproval,
  table: DataTable,
  metrics: Metrics,
  timeline: Timeline,
  checklist: Checklist,
  comparison: Comparison,
  callout: Callout,
  'bar-chart': BarChart,
  'time-series': TimeSeries,
  gauge: Gauges,
  heatmap: Heat,
  topology: Topology,
  diff: Diff,
  'stat-grid': StatGrid,
}

/** Every component that can appear in a transcript, model-picked or server-mapped. */
export const GENERATIVE_COMPONENTS = Object.keys(REGISTRY)

/**
 * The model is offered the catalog; the catalog must be renderable.
 *
 * A catalog id with no registry entry degrades to a JSON dump in the middle of
 * an answer — the failure is silent server-side and ugly client-side, which is
 * the worst combination. Fail loudly in development instead; in production the
 * JSON fallback is still better than a blank transcript.
 */
export const UNRENDERABLE_CATALOG_IDS = GENERATIVE_COMPONENT_IDS.filter((id) => !(id in REGISTRY))
if (UNRENDERABLE_CATALOG_IDS.length > 0) {
  console.error(
    `[adhar-ai] render_ui offers components with no renderer: ${UNRENDERABLE_CATALOG_IDS.join(', ')} ` +
      `— add them to the REGISTRY in shell-ui/src/agui/generative.tsx or remove them from GENERATIVE_CATALOG.`,
  )
}

/**
 * Render one generative-UI block. A `proposal`, a `runtime-approval` and a `callout` carry their own
 * chrome; everything else is wrapped in a titled panel.
 */
export function GenerativeBlock({
  block,
  onAsk,
  onCanvas,
  animate = false,
}: {
  block: UiBlock
  /** Turn this block into the next question — the host fills the composer. */
  onAsk?(prompt: string): void
  /** Lift this block onto the canvas board (pins it there). */
  onCanvas?(block: UiBlock): void
  /** Entrance motion for blocks arriving live; off for re-renders of history. */
  animate?: boolean
}) {
  const Component = REGISTRY[block.component]
  const actions = onAsk || onCanvas ? (
    <>
      {onAsk ? (
        <button
          type="button"
          onClick={() => onAsk(`About the "${block.title ?? block.component}" you showed: `)}
          title="Ask a question about this"
          className="rounded px-1.5 py-0.5 text-[10px] font-medium normal-case tracking-normal text-content-muted hover:bg-surface-raised hover:text-content"
        >
          Ask about this
        </button>
      ) : null}
      {onCanvas ? (
        <button type="button" onClick={() => onCanvas(block)} title="Pin to the canvas" className="rounded px-1.5 py-0.5 text-[10px] font-medium normal-case tracking-normal text-content-muted hover:bg-surface-raised hover:text-content">
          Canvas
        </button>
      ) : null}
    </>
  ) : undefined
  const wrap = (node: ReactNode) => (animate ? <div className="rise-in">{node}</div> : <>{node}</>)

  if (!Component) {
    return wrap(
      <Panel title={block.title ?? block.component} kind={block.component}>
        <pre className="max-h-56 overflow-auto font-mono text-[10px] text-content-muted">{JSON.stringify(block.props, null, 2)}</pre>
      </Panel>,
    )
  }
  if (block.component === 'proposal' || block.component === 'callout' || block.component === 'runtime-approval') {
    return wrap(<BlockBoundary><Component props={block.props ?? {}} /></BlockBoundary>)
  }
  const t: Tone | undefined = block.component === 'events-scan' ? 'warn' : undefined
  return wrap(
    <Panel title={block.title} tone={t} kind={block.component} actions={actions}>
      <BlockBoundary><Component props={block.props ?? {}} /></BlockBoundary>
    </Panel>,
  )
}

/**
 * Model-authored props can be any shape, and a throw during render would blank
 * the entire transcript. A real error boundary is the only thing that contains
 * a render-phase error — a try/catch around JSX cannot, because the child
 * renders after the element is created.
 */
class BlockBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.warn('[agui] generative block failed to render', error, info.componentStack)
  }
  override render() {
    if (this.state.failed) return <Empty text="This result could not be displayed." />
    return this.props.children
  }
}
