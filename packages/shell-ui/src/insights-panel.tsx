import { type ReactNode, useState } from 'react'
import { Link } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { cn, formatRelative } from '@adhar/utils'
import { useAi } from './ai-assistant.tsx'
import { Button } from './button.tsx'
import { EmptyState } from './empty-state.tsx'
import { RefreshButton } from './refresh-button.tsx'
import { routeTarget } from './notification-route.ts'
import { Spinner } from './primitives.tsx'

/**
 * Insights — what needs attention across the platform, explained by Adhar AI.
 *
 * `GET /api/notifications/insights` returns the live signals the console can
 * read with the signed-in user's access (Warning-event bursts, Argo CD apps,
 * failed pipelines, policy violations, certificates, nodes) and the findings
 * Adhar AI's operators recorded. `POST …/insights/brief` asks Adhar AI to rank
 * and explain them. The briefing only ever cites those signals; when AI is not
 * keyed the signals are still shown, grouped by area.
 *
 * Beside the signals, "Models & agents" lists every model and agent the user
 * can use (`inventory`: the gateway's models, models served in the platform,
 * the console's agents and teams' AgentWorkloads) with their health. A model
 * or agent in trouble is ALSO a signal in that area.
 */

export type InsightArea = 'reliability' | 'delivery' | 'policy' | 'security' | 'capacity' | 'models' | 'ai'
type Severity = 'high' | 'medium' | 'low'

export interface InsightSignal {
  id: string
  area: InsightArea
  severity: Severity
  title: string
  description?: string
  href?: string
  prompt?: string
}

interface BriefItem {
  title: string
  why: string
  action: string
  severity: Severity
  area: InsightArea
  refs: string[]
  href?: string
  prompt?: string
}

type InventoryState = 'ready' | 'waiting' | 'failed'

export interface InventoryModel {
  name: string
  via: 'gateway' | 'served'
  role?: 'default' | 'fallback'
  displayName?: string
  ref?: string
  engine?: string
  servedBy?: string
  state?: InventoryState
  detail?: string
  href?: string
}

export interface InventoryAgent {
  name: string
  via: 'console' | 'workload'
  agentId?: string
  description?: string
  delegated?: boolean
  ref?: string
  models?: string
  state?: InventoryState
  detail?: string
  href?: string
}

export interface AiInventory {
  models: InventoryModel[]
  agents: InventoryAgent[]
}

interface InsightsResponse {
  at: string
  signals: InsightSignal[]
  sources: Record<string, unknown>
  /** Absent from a server older than the Models & agents area. */
  inventory?: AiInventory
  ai: { configured: boolean; reason: string | null }
}

interface BriefResponse {
  brief: { headline: string; summary: string; items: BriefItem[] } | null
  model?: string
  at?: string
}

const AREAS: Array<{ id: InsightArea; label: string; hint: string }> = [
  { id: 'reliability', label: 'Reliability', hint: 'Warning events on workloads' },
  { id: 'delivery', label: 'Delivery', hint: 'Argo CD apps and pipelines' },
  { id: 'policy', label: 'Policy', hint: 'Kyverno policy reports' },
  { id: 'security', label: 'Security', hint: 'Certificates' },
  { id: 'capacity', label: 'Capacity', hint: 'Nodes' },
  { id: 'models', label: 'Models & agents', hint: 'Every model and agent you can use' },
  { id: 'ai', label: 'Adhar AI operators', hint: 'Findings they recorded' },
]

const SOURCE_NAME: Record<string, string> = { events: 'cluster events', argo: 'Argo CD', policy: 'policy reports', certs: 'certificates', nodes: 'nodes', pipelines: 'pipelines', adharAi: 'Adhar AI operators' }

const INSIGHTS_KEY = ['notifications', 'insights'] as const
const BRIEF_KEY = ['notifications', 'insights', 'brief'] as const

async function readJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: 'include', headers: { accept: 'application/json' }, ...init })
  const body = await res.json().catch(() => null) as (T & { error?: string; detail?: string }) | null
  if (!res.ok) throw new Error(body?.detail || body?.error || `HTTP ${res.status}`)
  return body as T
}

export function useInsights() {
  return useQuery({
    queryKey: INSIGHTS_KEY,
    queryFn: () => readJson<InsightsResponse>('/api/notifications/insights'),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  })
}

export function InsightsPanel() {
  const qc = useQueryClient()
  const ai = useAi()
  const q = useInsights()
  const [area, setArea] = useState<InsightArea | ''>('')
  const [refreshing, setRefreshing] = useState(false)
  const signals = q.data?.signals ?? []
  const canBrief = !!q.data?.ai.configured && signals.length > 0
  // One briefing per set of signals: it is written when the page opens and kept until they are re-read.
  const brief = useQuery({
    queryKey: [...BRIEF_KEY, q.data?.at ?? ''],
    queryFn: () => readJson<BriefResponse>('/api/notifications/insights/brief', { method: 'POST' }),
    enabled: canBrief,
    staleTime: Infinity,
    gcTime: 30 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  })

  const refresh = async () => {
    setRefreshing(true)
    try {
      qc.setQueryData(INSIGHTS_KEY, await readJson<InsightsResponse>('/api/notifications/insights?fresh=1'))
    } catch {
      await q.refetch()
    } finally {
      setRefreshing(false)
    }
  }

  if (q.isLoading) return <PanelSkeleton />
  if (q.isError || !q.data) {
    return (
      <EmptyState
        tone="error"
        title="Couldn't read the platform's signals"
        description={q.error instanceof Error ? q.error.message : undefined}
        action={<Button size="sm" variant="primary" onClick={() => void q.refetch()} loading={q.isFetching}>Try again</Button>}
      />
    )
  }

  const failed = Object.entries(q.data.sources).filter(([, v]) => typeof v === 'string' && v.startsWith('error')).map(([k]) => SOURCE_NAME[k] ?? k)
  const counts = new Map<InsightArea, InsightSignal[]>()
  for (const s of signals) counts.set(s.area, [...(counts.get(s.area) ?? []), s])
  const inventory = q.data.inventory ?? { models: [], agents: [] }
  const inventoryCount = inventory.models.length + inventory.agents.length
  // Models & agents is an inventory, not only problems: it is shown whenever there is anything to list.
  const hasArea = (id: InsightArea) => counts.has(id) || (id === 'models' && inventoryCount > 0)
  const areaCount = (id: InsightArea) => (id === 'models' ? inventoryCount : counts.get(id)?.length ?? 0)
  const shownAreas = AREAS.filter((a) => (!area || a.id === area) && hasArea(a.id))
  const ask = (prompt: string | undefined, title: string) => prompt && ai.ask({ prompt, title })

  return (
    <div className="space-y-6">
      <section className="rounded-xl bg-surface-raised p-5 shadow-sm">
        <div className="flex flex-wrap items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-500/10 text-brand-600 dark:text-brand-300"><Spark size={16} /></span>
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-semibold tracking-tight text-content">Adhar AI briefing</h2>
            <p className="text-xs text-content-muted">
              {signals.length} signal{signals.length === 1 ? '' : 's'} read {formatRelative(q.data.at)}
              {brief.data?.model ? <> · written by {brief.data.model}</> : null}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {canBrief ? <Button size="sm" variant="secondary" onClick={() => void brief.refetch()} loading={brief.isFetching}>Rewrite</Button> : null}
            <RefreshButton size="sm" onClick={() => void refresh()} busy={refreshing || (q.isFetching && !q.isLoading)} />
          </div>
        </div>

        <div className="mt-4">
          {!signals.length ? (
            <EmptyState bare compact title="No open signals" description="None of the sources the console can read with your access reports a problem right now, so there is nothing for Adhar AI to brief you on." />
          ) : !q.data.ai.configured ? (
            <EmptyState
              bare
              compact
              title="Adhar AI isn't connected"
              description={<>{q.data.ai.reason} The signals below are still read live from the platform.</>}
            />
          ) : brief.isLoading || (brief.isFetching && !brief.data) ? (
            <div className="flex items-center gap-2 rounded-lg bg-surface-canvas px-4 py-6 text-sm text-content-muted"><Spinner size={14} /> Adhar AI is reading {signals.length} signal{signals.length === 1 ? '' : 's'}…</div>
          ) : brief.isError ? (
            <EmptyState bare compact tone="error" title="Adhar AI couldn't write the briefing" description={brief.error instanceof Error ? brief.error.message : undefined} action={<Button size="sm" onClick={() => void brief.refetch()}>Try again</Button>} />
          ) : brief.data?.brief ? (
            <div className="space-y-4">
              {brief.data.brief.headline ? <p className="text-lg font-semibold leading-snug tracking-tight text-content">{brief.data.brief.headline}</p> : null}
              {brief.data.brief.summary ? <p className="max-w-3xl text-sm leading-relaxed text-content-muted">{brief.data.brief.summary}</p> : null}
              <ol className="divide-y divide-edge-subtle overflow-hidden rounded-lg bg-surface-canvas">
                {brief.data.brief.items.map((it, i) => (
                  <li key={i} className="flex gap-3 px-4 py-3.5">
                    <span className="mt-0.5 w-5 shrink-0 text-sm font-semibold tabular-nums text-content-subtle">{i + 1}</span>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="text-sm font-semibold text-content">{it.title}</span>
                        <SeverityMark severity={it.severity} />
                        <span className="text-xs text-content-subtle">{AREAS.find((a) => a.id === it.area)?.label}</span>
                      </div>
                      {it.why ? <p className="mt-1 text-sm leading-relaxed text-content-muted">{it.why}</p> : null}
                      {it.action ? <p className="mt-1.5 text-sm text-content"><span className="font-medium">Do first:</span> {it.action}</p> : null}
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <OpenLink href={it.href} />
                        <Button size="xs" variant="secondary" leading={<Spark size={11} />} onClick={() => ask(it.prompt, it.title)}>Investigate with Adhar AI</Button>
                        <span className="text-[11px] text-content-subtle">from {it.refs.length} signal{it.refs.length === 1 ? '' : 's'}</span>
                      </div>
                    </div>
                  </li>
                ))}
              </ol>
            </div>
          ) : (
            <EmptyState bare compact title="No briefing yet" action={<Button size="sm" variant="primary" onClick={() => void brief.refetch()}>Write the briefing</Button>} />
          )}
        </div>
      </section>

      {failed.length ? (
        <p role="status" className="rounded-lg bg-amber-50/70 px-4 py-2.5 text-xs text-amber-900 dark:bg-amber-500/10 dark:text-amber-100">
          Couldn't read {failed.join(', ')} — insights from {failed.length === 1 ? 'that source' : 'those sources'} are missing.
        </p>
      ) : null}

      {signals.length || inventoryCount ? (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="mr-2 text-base font-semibold tracking-tight text-content">Signals by area</h2>
            {AREAS.filter((a) => hasArea(a.id)).map((a) => (
              <button
                key={a.id}
                type="button"
                aria-pressed={area === a.id}
                onClick={() => setArea(area === a.id ? '' : a.id)}
                className={cn(
                  'inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-colors',
                  area === a.id ? 'bg-brand-600 text-white' : 'bg-surface-raised text-content-muted shadow-sm hover:text-content',
                )}
              >
                {a.label}
                <span className="tabular-nums opacity-70">{areaCount(a.id)}</span>
                {/* Models & agents counts what it lists; the ones in trouble are signals, so say how many apart from that. */}
                {a.id === 'models' && counts.get('models')?.length ? (
                  <span className={cn('rounded-full px-1.5 tabular-nums', area === a.id ? 'bg-white/20' : 'bg-rose-500/10 text-rose-700 dark:text-rose-300')}>
                    {counts.get('models')!.length} failing
                  </span>
                ) : null}
              </button>
            ))}
          </div>
          <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
            {shownAreas.map((a) => a.id === 'models' ? (
              <ModelsAndAgents key={a.id} hint={a.hint} signals={counts.get(a.id) ?? []} inventory={inventory} onAsk={ask} onChat={q.data.ai.configured ? (agentId, title) => ai.ask({ agentId, title }) : undefined} />
            ) : (
              <div key={a.id} className="overflow-hidden rounded-xl bg-surface-raised shadow-sm">
                <div className="flex items-baseline gap-2 px-4 pt-3.5">
                  <h3 className="text-sm font-semibold text-content">{a.label}</h3>
                  <span className="text-xs text-content-subtle">{a.hint}</span>
                </div>
                <ul className="mt-2 divide-y divide-edge-subtle">
                  {counts.get(a.id)!.map((s) => <SignalRow key={s.id} signal={s} onAsk={ask} />)}
                </ul>
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  )
}

function SignalRow({ signal: s, onAsk }: { signal: InsightSignal; onAsk: (prompt: string | undefined, title: string) => unknown }) {
  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 text-sm font-medium text-content [overflow-wrap:anywhere]">{s.title}</span>
        <SeverityMark severity={s.severity} />
      </div>
      {s.description ? <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-content-muted [overflow-wrap:anywhere]">{s.description}</p> : null}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <OpenLink href={s.href} />
        {s.prompt ? <Button size="xs" variant="ghost" leading={<Spark size={11} />} onClick={() => onAsk(s.prompt, s.title)}>Ask Adhar AI</Button> : null}
      </div>
    </li>
  )
}

/**
 * Models & agents: what is in trouble (its signals) first, then every model
 * and every agent with its health. Full width — it is two lists, not one.
 */
function ModelsAndAgents({ hint, signals, inventory, onAsk, onChat }: {
  hint: string
  signals: InsightSignal[]
  inventory: AiInventory
  onAsk: (prompt: string | undefined, title: string) => unknown
  /** Absent when AI is not configured: a run would only answer 503, so no Chat button is offered. */
  onChat?: (agentId: string, title: string) => void
}) {
  return (
    <div className="overflow-hidden rounded-xl bg-surface-raised shadow-sm lg:col-span-2">
      <div className="flex items-baseline gap-2 px-4 pt-3.5">
        <h3 className="text-sm font-semibold text-content">Models &amp; agents</h3>
        <span className="text-xs text-content-subtle">{hint}</span>
      </div>
      {signals.length ? <ul className="mt-2 divide-y divide-edge-subtle border-b border-edge-subtle">{signals.map((s) => <SignalRow key={s.id} signal={s} onAsk={onAsk} />)}</ul> : null}
      <div className="grid grid-cols-1 gap-x-6 px-4 pb-3 pt-2 md:grid-cols-2">
        <InventoryList title="Models" empty="No models are configured: the AI gateway has no model and no Model is served in the platform.">
          {inventory.models.map((m) => (
            <InventoryRow
              key={`${m.via}:${m.ref ?? m.name}`}
              name={m.name}
              state={m.state}
              tags={[
                m.role === 'default' ? 'Default' : m.role === 'fallback' ? 'Fallback' : '',
                m.via === 'served' ? `Served in platform${m.engine ? ` · ${m.engine}` : ''}` : 'AI gateway',
              ]}
              line={m.via === 'served' ? [m.displayName, m.ref].filter(Boolean).join(' · ') : m.servedBy ? `Served by ${m.servedBy}` : undefined}
              detail={m.state && m.state !== 'ready' ? m.detail : undefined}
              action={<OpenLink href={m.href} />}
            />
          ))}
        </InventoryList>
        <InventoryList title="Agents" empty="No agents are available to you.">
          {inventory.agents.map((a) => (
            <InventoryRow
              key={`${a.via}:${a.ref ?? a.agentId ?? a.name}`}
              name={a.name}
              state={a.state}
              tags={[a.via === 'console' ? (a.delegated ? 'Adhar AI runtime' : 'Console agent') : 'Agent workload']}
              line={a.via === 'workload' ? [a.description, a.models && `models ${a.models}`, a.ref].filter(Boolean).join(' · ') : a.description}
              detail={a.state && a.state !== 'ready' ? a.detail : undefined}
              action={a.via === 'console' && a.agentId && onChat
                ? <Button size="xs" variant="ghost" leading={<Spark size={11} />} onClick={() => onChat(a.agentId!, a.name)}>Chat</Button>
                : <OpenLink href={a.href} />}
            />
          ))}
        </InventoryList>
      </div>
    </div>
  )
}

function InventoryList({ title, empty, children }: { title: string; empty: string; children: ReactNode[] }) {
  return (
    <div className="min-w-0">
      <h4 className="pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-content-subtle">{title} <span className="tabular-nums">{children.length}</span></h4>
      {children.length ? <ul className="divide-y divide-edge-subtle">{children}</ul> : <p className="py-2 text-xs text-content-muted">{empty}</p>}
    </div>
  )
}

const STATE: Record<InventoryState, { label: string; dot: string }> = {
  ready: { label: 'Ready', dot: 'bg-emerald-500' },
  waiting: { label: 'Not ready', dot: 'bg-amber-400' },
  failed: { label: 'Failing', dot: 'bg-rose-500' },
}

function InventoryRow({ name, state, tags, line, detail, action }: {
  name: string
  state?: InventoryState
  tags: string[]
  line?: string
  detail?: string
  action?: ReactNode
}) {
  return (
    <li className="flex items-start gap-3 py-2.5">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 font-mono text-[13px] font-medium text-content [overflow-wrap:anywhere]">{name}</span>
          {state ? (
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-content-muted">
              <span className={cn('size-1.5 rounded-full', STATE[state].dot)} aria-hidden />
              {STATE[state].label}
            </span>
          ) : null}
          {tags.filter(Boolean).map((t) => <span key={t} className="rounded bg-surface-canvas px-1.5 py-0.5 text-[10px] font-medium text-content-muted">{t}</span>)}
        </div>
        {line ? <p className="mt-0.5 line-clamp-2 text-xs text-content-muted [overflow-wrap:anywhere]">{line}</p> : null}
        {detail ? <p className="mt-0.5 line-clamp-2 text-xs text-amber-700 [overflow-wrap:anywhere] dark:text-amber-300">{detail}</p> : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </li>
  )
}

function OpenLink({ href }: { href?: string }) {
  const target = href ? routeTarget(href) : null
  if (!target) return null
  return (
    <Link to={target.to} search={target.search as never} className="inline-flex h-7 items-center rounded-md border border-edge-default bg-surface-raised px-2.5 text-xs font-medium text-content hover:bg-surface-hover">
      Open
    </Link>
  )
}

const SEVERITY: Record<Severity, { label: string; dot: string }> = {
  high: { label: 'High', dot: 'bg-rose-500' },
  medium: { label: 'Medium', dot: 'bg-amber-400' },
  low: { label: 'Low', dot: 'bg-slate-400' },
}

function SeverityMark({ severity }: { severity: Severity }) {
  const s = SEVERITY[severity]
  return (
    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-content-muted">
      <span className={cn('size-1.5 rounded-full', s.dot)} aria-hidden />
      {s.label}
    </span>
  )
}

function PanelSkeleton() {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Reading the platform's signals">
      <div className="skeleton-shimmer h-40 rounded-xl" />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="skeleton-shimmer h-48 rounded-xl" />
        <div className="skeleton-shimmer h-48 rounded-xl" />
      </div>
    </div>
  )
}

function Spark({ size = 12 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden className="shrink-0"><path d="M12 2l1.9 5.6L19.5 9l-5.6 1.9L12 16.5l-1.9-5.6L4.5 9l5.6-1.4L12 2z" /></svg>
}
