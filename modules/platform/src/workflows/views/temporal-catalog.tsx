import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Badge, Button, Can, canResource, type Column, DataTable, EmptyState } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import { DURABLE_RUNS } from '../data/gvr.ts'
import { useWorkflowCluster } from '../data/hooks.ts'
import { type DurableCatalogEntry, loadDurableCatalog, recentOutcomes, successRate, workerHref } from '../data/temporal-catalog.ts'
import type { TemporalRun } from '../data/temporal.ts'
import { EngineBadge, ErrorNote, Loading } from './common.tsx'
import { DurableRunDialog } from './durable-run-dialog.tsx'
import { temporalStatusKind } from './temporal-runs.tsx'

/**
 * The catalogue's Temporal section (design 0029 §8.8): canvas definitions
 * (`DurableWorkflow`) and code-first types (DurableWorker catalogue) of the
 * namespaces the caller can see Temporal in, each with its last outcomes and
 * Run. Read through the gateway and the BFF as the user.
 */

export function TemporalCatalogSection({ namespaces, q, onOpenRun }: { namespaces: string[]; q?: string; onOpenRun(r: TemporalRun): void }) {
  const { cluster } = useWorkflowCluster()
  const [running, setRunning] = useState<DurableCatalogEntry | null>(null)
  const cat = useQuery({
    queryKey: ['workflows', 'temporal', 'catalog-all', cluster, namespaces.join(',')],
    queryFn: () => loadDurableCatalog(namespaces, cluster),
    enabled: namespaces.length > 0,
    staleTime: 30_000,
  })
  if (!namespaces.length) return null
  if (cat.isLoading) return <Loading label="Reading durable workflows…" />
  if (cat.error) return <ErrorNote title="Could not read durable workflows" error={cat.error} />
  const query = (q ?? '').trim().toLowerCase()
  const rows = (cat.data?.entries ?? []).filter((e) => !query || e.name.toLowerCase().includes(query) || (e.title ?? '').toLowerCase().includes(query) || e.namespace.includes(query))
  const columns: Column<DurableCatalogEntry>[] = [
    {
      key: 'name',
      header: 'Workflow',
      pinned: true,
      cell: (e) => (
        <span className="flex items-center gap-2">
          <EngineBadge engine="temporal" />
          <span className="font-mono text-[13px] text-content">{e.name}</span>
          {e.title ? <span className="text-xs text-content-subtle">{e.title}</span> : null}
        </span>
      ),
      value: (e) => e.name,
    },
    { key: 'kind', header: 'Kind', cell: (e) => (e.kind === 'canvas' ? <Badge tone="violet">Canvas</Badge> : <Badge tone="sky">Code</Badge>), value: (e) => e.kind },
    { key: 'runsOn', header: 'Runs on', cell: (e) => <RunsOn entry={e} />, value: (e) => (e.kind === 'code' ? e.worker ?? e.taskQueue ?? '' : 'interpreter') },
    { key: 'namespace', header: 'Namespace', cell: (e) => <span className="text-xs text-content-muted">{e.namespace}</span>, value: (e) => e.namespace },
    { key: 'recent', header: 'Last runs', cell: (e) => <Outcomes entry={e} onOpenRun={onOpenRun} />, value: () => 0 },
    { key: 'schedules', header: 'Schedules', numeric: true, cell: (e) => (e.schedules ? e.schedules : '—'), value: (e) => e.schedules, defaultHidden: true },
    {
      key: 'run',
      header: '',
      cell: (e) => (
        <Can check={canResource(DURABLE_RUNS, 'create', { namespace: e.namespace })}>
          <Button size="xs" variant="secondary" onClick={(ev) => { ev.stopPropagation(); setRunning(e) }}>Run</Button>
        </Can>
      ),
      value: () => '',
    },
  ]
  return (
    <section className="space-y-2" aria-label="Durable workflows">
      <h3 className="text-sm font-semibold text-content">Durable workflows</h3>
      {cat.data?.denied.length ? <p className="text-xs text-amber-700 dark:text-amber-300">You cannot list durable workflows in {cat.data.denied.join(', ')}.</p> : null}
      {rows.length ? (
        <DataTable tableId="temporal-catalog" columns={columns} rows={rows} rowKey={(e) => e.key} dense features={{ search: false, columns: true }} defaultSort={{ key: 'name', dir: 'asc' }} />
      ) : (
        <EmptyState compact title="No durable workflows here yet" description="Publish one from the designer (engine Temporal), or deploy a DurableWorker that declares workflow types." />
      )}
      {running ? <DurableRunDialog entry={running} onClose={() => setRunning(null)} onStarted={(req) => req.status?.workflowId && onOpenRun({ namespace: running.namespace, scope: running.kind, workflowId: req.status.workflowId, runId: req.status.runId ?? '', type: '', status: 'Running' })} /> : null}
    </section>
  )
}

/**
 * What executes the workflow: a canvas definition runs on the platform's
 * interpreter, a code-first type on the team's worker — linked to that
 * worker's page (Workflows → Workers), the one engine surface for both.
 */
function RunsOn({ entry }: { entry: DurableCatalogEntry }) {
  if (entry.kind === 'canvas') return <span className="text-xs text-content-subtle">Platform interpreter</span>
  const href = workerHref(entry)
  if (!href) return <span className="font-mono text-[11px] text-content-subtle">{entry.taskQueue ? `queue ${entry.taskQueue}` : '—'}</span>
  return (
    <a className="font-mono text-[11px] text-brand-700 hover:underline dark:text-brand-300" href={href} onClick={(ev) => ev.stopPropagation()} title={entry.taskQueue ? `task queue ${entry.taskQueue}` : undefined}>
      {entry.worker}
    </a>
  )
}

function Outcomes({ entry, onOpenRun }: { entry: DurableCatalogEntry; onOpenRun(r: TemporalRun): void }) {
  const q = useQuery({ queryKey: ['workflows', 'temporal', 'outcomes', entry.key], queryFn: () => recentOutcomes(entry), staleTime: 60_000, retry: false })
  if (q.isLoading) return <span className="text-xs text-content-subtle">…</span>
  if (q.error) return <span className="text-xs text-content-subtle" title={q.error instanceof Error ? q.error.message : ''}>unreadable</span>
  const runs = q.data ?? []
  if (!runs.length) return <span className="text-xs text-content-subtle">never run</span>
  const rate = successRate(runs, Date.now())
  return (
    <span className="flex items-center gap-1.5">
      {[...runs].reverse().map((r) => {
        const k = temporalStatusKind(r.status)
        return (
          <button
            key={r.runId}
            type="button"
            title={`${r.workflowId} · ${r.status}`}
            aria-label={`${r.workflowId} ${r.status}`}
            onClick={(ev) => { ev.stopPropagation(); onOpenRun(r) }}
            className={cn('size-2.5 rounded-full', k === 'healthy' ? 'bg-emerald-500' : k === 'failed' ? 'bg-rose-500' : k === 'progressing' ? 'bg-indigo-500' : 'bg-slate-400')}
          />
        )
      })}
      {rate !== undefined ? <span className="ml-1 text-[11px] tabular-nums text-content-subtle">{Math.round(rate * 100)}% 7d</span> : null}
    </span>
  )
}

