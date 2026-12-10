import { useMemo, useState } from 'react'
import { type Column, DataTable, EmptyState, StatusBadge, type StatusKind, Tabs, useOptionalUser } from '@adhar/shell-ui'
import { formatAbsolute, formatRelative } from '@adhar/utils'
import type { Capabilities } from '../data/api.ts'
import { useNow, useTemporalRuns } from '../data/hooks.ts'
import { shortDuration } from '../data/nodes.ts'
import { isClosed, type TemporalRun, type TemporalRunFilters, type TemporalStatus } from '../data/temporal.ts'
import { EngineBadge, ErrorNote, KpiCard, Loading, Section } from './common.tsx'

/**
 * Temporal runs in the Workflows pages (design 0029 §8.1): the table, and the
 * Runs / Overview / History bodies when the Engine facet says Temporal. Reads
 * only, through the BFF as the user; namespaces are the ones the capability
 * probe says the caller can view (never ListNamespaces). No @xyflow here.
 */

const DAY = 86_400_000

export function temporalStatusKind(s: TemporalStatus): StatusKind {
  switch (s) {
    case 'Completed':
      return 'healthy'
    case 'Failed':
    case 'TimedOut':
    case 'Terminated':
      return 'failed'
    case 'Running':
      return 'progressing'
    case 'Canceled':
      return 'paused'
    default:
      return 'unknown'
  }
}

export function TemporalStatusBadge({ run }: { run: Pick<TemporalRun, 'status' | 'awaiting'> }) {
  const label = run.status === 'Running' && run.awaiting ? 'Awaiting approval' : run.status === 'ContinuedAsNew' ? 'Continued' : run.status
  return <StatusBadge kind={temporalStatusKind(run.status)} pulse={run.status === 'Running'}>{label}</StatusBadge>
}

const ms = (s?: string) => (s ? Date.parse(s) : NaN)

/** "Mine": AdharSubmitter is the API server's user name (`oidc:<name>`); matched like Argo's `isMine`. */
export function isMyTemporalRun(r: TemporalRun, user: { name?: string; email?: string; id?: string } | null): boolean {
  if (!user || !r.submitter) return false
  const norm = (s: string | undefined) => (s ?? '').replace(/^oidc:/i, '').toLowerCase()
  return [user.name, user.email, user.id].map(norm).filter(Boolean).includes(norm(r.submitter))
}

export function TemporalRunTable({ rows, now, onOpen, compact = false, empty }: { rows: TemporalRun[]; now: number; onOpen(r: TemporalRun): void; compact?: boolean; empty?: { title: string; description?: string } }) {
  const columns: Column<TemporalRun>[] = [
    { key: 'status', header: 'Status', cell: (r) => <TemporalStatusBadge run={r} />, value: (r) => r.status, width: 150 },
    {
      key: 'id',
      header: 'Workflow',
      pinned: true,
      cell: (r) => (
        <span className="flex items-center gap-2">
          <EngineBadge engine="temporal" />
          <span className="font-mono text-[13px] text-content">{r.workflowId}</span>
        </span>
      ),
      value: (r) => r.workflowId,
    },
    { key: 'what', header: 'Definition / type', cell: (r) => <span className="font-mono text-xs">{r.definition ?? r.type}</span>, value: (r) => r.definition ?? r.type },
    { key: 'scope', header: 'Kind', cell: (r) => (r.scope === 'canvas' ? 'Canvas' : 'Code'), value: (r) => r.scope, defaultHidden: compact },
    { key: 'submitter', header: 'Submitter', cell: (r) => r.submitter?.replace(/^oidc:/, '') ?? '—', value: (r) => r.submitter ?? '', defaultHidden: compact },
    { key: 'started', header: 'Started', cell: (r) => (r.startTime ? <span title={formatAbsolute(r.startTime)}>{formatRelative(r.startTime)}</span> : '—'), value: (r) => r.startTime ?? '' },
    {
      key: 'duration',
      header: 'Duration',
      numeric: true,
      cell: (r) => (Number.isFinite(ms(r.startTime)) ? shortDuration((Number.isFinite(ms(r.closeTime)) ? ms(r.closeTime) : now) - ms(r.startTime)) : '—'),
      value: (r) => (Number.isFinite(ms(r.startTime)) ? (Number.isFinite(ms(r.closeTime)) ? ms(r.closeTime) : now) - ms(r.startTime) : 0),
    },
    { key: 'namespace', header: 'Namespace', cell: (r) => <span className="text-xs text-content-muted">{r.namespace}</span>, value: (r) => r.namespace },
  ]
  if (!rows.length) return <EmptyState compact title={empty?.title ?? 'No durable runs'} description={empty?.description} />
  return (
    <DataTable
      tableId={compact ? 'temporal-runs-compact' : 'temporal-runs'}
      columns={columns}
      rows={rows}
      rowKey={(r) => `${r.namespace}/${r.scope}/${r.workflowId}/${r.runId}`}
      onRowClick={onOpen}
      features={compact ? undefined : { search: true, filters: true, columns: true, export: true }}
      dense={compact}
      defaultSort={{ key: 'started', dir: 'desc' }}
      searchPlaceholder="Search durable runs…"
    />
  )
}

function NotForYou({ caps }: { caps: Capabilities }) {
  const t = caps.temporal
  if (!t?.installed) return <EmptyState compact title="Temporal is not enabled on this cluster" description="Durable workflows run on the platform's Temporal package; platform staff can enable it in Marketplace." />
  if (!t.reachable) return <EmptyState compact tone="error" title="The console cannot reach Temporal" description="Your Temporal token could not be obtained or the frontend did not answer. Runs appear once it does." />
  return <EmptyState compact title="No project of yours has durable workflows yet" description="A project's namespaces get Temporal when the project is created with it enabled; you see the ones your team can view." />
}

function Partial({ failed }: { failed: Array<{ namespace: string; scope: string; error: string }> }) {
  if (!failed.length) return null
  return (
    <p role="status" className="text-xs text-amber-700 dark:text-amber-300">
      Not readable: {failed.map((f) => `${f.namespace} (${f.scope})`).join(', ')} — {failed[0].error}
    </p>
  )
}

export type TemporalRunsTab = 'active' | 'recent' | 'mine'
const TABS: Array<{ id: TemporalRunsTab; label: string }> = [
  { id: 'active', label: 'Active' },
  { id: 'recent', label: 'Recent' },
  { id: 'mine', label: 'Mine' },
]

export function TemporalRunsPanel({ caps, tab, onTab, onOpen }: { caps: Capabilities; tab?: string; onTab(t: TemporalRunsTab): void; onOpen(r: TemporalRun): void }) {
  const active = (TABS.some((t) => t.id === tab) ? tab : 'active') as TemporalRunsTab
  const user = useOptionalUser()
  const namespaces = caps.temporal?.namespaces ?? []
  const filters: TemporalRunFilters = active === 'active' ? { status: 'Running' } : {}
  const q = useTemporalRuns(namespaces, filters, { enabled: caps.temporal?.reachable === true })
  const rows = useMemo(() => {
    const all = q.data?.items ?? []
    return active === 'recent' ? all.filter(isClosed) : active === 'mine' ? all.filter((r) => isMyTemporalRun(r, user)) : all
  }, [q.data, active, user])
  const now = useNow(rows.some((r) => !isClosed(r)))
  if (!namespaces.length || !caps.temporal?.reachable) return <NotForYou caps={caps} />
  return (
    <div className="space-y-2">
      <Partial failed={q.data?.failed ?? []} />
      <Tabs tabs={TABS} value={active} onChange={onTab} ariaLabel="Durable runs" variant="pills">
        {() => (
          <div className="pt-2">
            {q.isLoading ? <Loading label="Loading durable runs…" /> : q.error ? <ErrorNote title="Could not list durable runs" error={q.error} /> : <TemporalRunTable rows={rows} now={now} onOpen={onOpen} empty={{ title: active === 'active' ? 'No durable run is running' : 'No durable runs here' }} />}
          </div>
        )}
      </Tabs>
    </div>
  )
}

export function TemporalOverviewPanel({ caps, onOpen, onSection }: { caps: Capabilities; onOpen(r: TemporalRun): void; onSection(section: string, extra?: Record<string, string>): void }) {
  const namespaces = caps.temporal?.namespaces ?? []
  const q = useTemporalRuns(namespaces, {}, { enabled: caps.temporal?.reachable === true })
  const items = useMemo(() => q.data?.items ?? [], [q.data])
  const now = useNow(items.some((r) => !isClosed(r)), 5_000)
  const k = useMemo(() => {
    const recent = items.filter((r) => isClosed(r) && now - ms(r.closeTime) < DAY)
    return {
      running: items.filter((r) => r.status === 'Running').length,
      awaiting: items.filter((r) => r.status === 'Running' && r.awaiting).length,
      completed: recent.filter((r) => r.status === 'Completed').length,
      failed: recent.filter((r) => ['Failed', 'TimedOut', 'Terminated'].includes(r.status)).length,
    }
  }, [items, now])
  if (!namespaces.length || !caps.temporal?.reachable) return <NotForYou caps={caps} />
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <KpiCard label="Durable · running" value={k.running} onClick={() => onSection('workflow-runs', { engine: 'temporal', view: 'active' })} />
        <KpiCard label="Awaiting approval" value={k.awaiting} tone={k.awaiting ? 'warn' : 'default'} onClick={() => onSection('workflow-approvals')} />
        <KpiCard label="Completed · 24h" value={k.completed} tone="good" hint="first page per namespace" />
        <KpiCard label="Failed · 24h" value={k.failed} tone={k.failed ? 'bad' : 'default'} onClick={() => onSection('workflow-runs', { engine: 'temporal', view: 'recent' })} />
      </div>
      <Partial failed={q.data?.failed ?? []} />
      <Section title="Recent durable runs">
        {q.isLoading ? <Loading label="Loading durable runs…" /> : q.error ? <ErrorNote title="Could not list durable runs" error={q.error} /> : <TemporalRunTable rows={items.slice(0, 10)} now={now} onOpen={onOpen} compact />}
      </Section>
    </div>
  )
}

const SINCE: Array<{ value: string; label: string; ms: number }> = [
  { value: '1d', label: 'Last day', ms: DAY },
  { value: '7d', label: 'Last 7 days', ms: 7 * DAY },
  { value: '30d', label: 'Last 30 days', ms: 30 * DAY },
]
const CLOSED: Array<Exclude<TemporalStatus, 'Running' | 'Unknown'>> = ['Completed', 'Failed', 'Canceled', 'Terminated', 'TimedOut', 'ContinuedAsNew']

/** History, Temporal side: closed runs by status and age, per namespace (retention by tier, D-23). */
export function TemporalHistoryPanel({ caps, onOpen }: { caps: Capabilities; onOpen(r: TemporalRun): void }) {
  const namespaces = caps.temporal?.namespaces ?? []
  const [ns, setNs] = useState('')
  const [status, setStatus] = useState<'' | typeof CLOSED[number]>('')
  const [since, setSince] = useState('7d')
  const sinceMs = SINCE.find((s) => s.value === since)?.ms ?? 7 * DAY
  const minute = Math.floor(Date.now() / 60_000)
  const filters: TemporalRunFilters = useMemo(() => ({
    ...(status ? { status } : {}),
    since: new Date(minute * 60_000 - sinceMs).toISOString(),
  }), [status, sinceMs, minute])
  const q = useTemporalRuns(ns ? [ns] : namespaces, filters, { enabled: caps.temporal?.reachable === true, refetchMs: false })
  const rows = useMemo(() => (q.data?.items ?? []).filter(isClosed), [q.data])
  if (!namespaces.length || !caps.temporal?.reachable) return <NotForYou caps={caps} />
  const sel = 'rounded-md border border-edge-default bg-surface-raised px-2 py-1 text-xs'
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <select aria-label="Namespace" className={sel} value={ns} onChange={(e) => setNs(e.target.value)}>
          <option value="">All my namespaces</option>
          {namespaces.map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
        <select aria-label="Status" className={sel} value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
          <option value="">Any outcome</option>
          {CLOSED.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <select aria-label="Since" className={sel} value={since} onChange={(e) => setSince(e.target.value)}>
          {SINCE.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
        </select>
      </div>
      <Partial failed={q.data?.failed ?? []} />
      {q.isLoading ? <Loading label="Loading history…" /> : q.error ? <ErrorNote title="Could not read history" error={q.error} /> : <TemporalRunTable rows={rows} now={Date.now()} onOpen={onOpen} empty={{ title: 'No closed durable runs in this window', description: 'Closed runs stay for the namespace’s retention: 3 days in dev, 7 in test, 30 in prod.' }} />}
    </div>
  )
}
