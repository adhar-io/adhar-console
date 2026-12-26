import { lazy, Suspense, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Badge, Button, Can, canResource, type Column, DataTable, EmptyState, PageActions, useToast, IconPlus } from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import { tabClass, tabIconFor, tabRowClass } from '@adhar/shell-ui'
import type { Capabilities } from '../data/api.ts'
import { entryOf } from '../data/catalog.ts'
import { formatFire } from '../data/cron.ts'
import { CRON_WORKFLOWS, DURABLE_RUNS, LABEL, WORKFLOWS } from '../data/gvr.ts'
import { type Scope, ScopeWatches, TemplateWatches, useInvalidateWorkflows, useRuns, useTemplates, useWorkflowCluster } from '../data/hooks.ts'
import type { Workflow } from '../data/nodes.ts'
import { describeRequest, startDurableRun } from '../data/requests.ts'
import { type CronObj, defaultScheduleForm, DRIFT_TEXT, formFromCronWorkflow, loadServerSchedules, type ScheduleRow, scheduleRows, setCronSuspended, suspendedYaml, triggerNowStart, withServerSchedules } from '../data/schedules.ts'
import { loadDurableCatalog, temporalNamespacesInScope } from '../data/temporal-catalog.ts'
import { toYaml } from '../../data/manifest-yaml.ts'
import { Drawer, EngineBadge, ErrorNote, Loading, ScopeLine } from './common.tsx'
import { PublishDialog } from './publish-dialog.tsx'
import { RunForm } from './run-form.tsx'
import { ScheduleDialog } from './schedule-form.tsx'

/**
 * Workflows → Schedules (`?section=workflow-schedules`, design 0026 §6.9 and
 * §7.1; 0029 §8.8 for the Temporal rows; W4-C1 + T5-C1).
 *
 * One table of Argo CronWorkflows and DurableWorkflow schedules, with an
 * engine column. Argo rows: suspend/resume (a patch in dev, a published
 * change where Git owns the object — the button says which), Run now (the
 * run form over the cron's own spec), Edit (the schedule form, then publish).
 * Temporal rows are read-only: their schedule lives in the definition and
 * only the interpreter writes it; "Trigger now" starts a DurableRun. Beside
 * the declaration each Temporal row shows what the SERVER holds — its next and
 * last action, read as the user from the BFF's `GET /:ns/schedules` — and a
 * schedule the server lacks, holds undeclared, or holds from an older spec
 * hash is flagged (`withServerSchedules`).
 */

const YamlView = lazy(() => import('../../components/yaml-view.tsx').then((m) => ({ default: m.YamlView })))

export function SchedulesView({ scope, caps, onOpenRun, onOpenTemporalRun }: {
  scope: Scope
  caps: Capabilities
  onOpenRun(w: Workflow): void
  onOpenTemporalRun?(r: { namespace: string; scope: 'canvas'; workflowId: string; runId?: string }): void
}) {
  const { cluster } = useWorkflowCluster()
  const t = useTemplates(scope, caps.installed)
  const runs = useRuns(scope, LABEL.cron, caps.installed)
  const temporalNs = caps.temporal?.installed ? temporalNamespacesInScope(caps.temporal.namespaces, scope) : []
  const durable = useQuery({
    queryKey: ['workflows', 'temporal', 'catalog-all', cluster, temporalNs.join(',')],
    queryFn: () => loadDurableCatalog(temporalNs, cluster),
    enabled: temporalNs.length > 0,
    staleTime: 30_000,
  })
  // Temporal's own view of the schedules, as the person (the BFF asks `list durableworkflows` per namespace first).
  const server = useQuery({
    queryKey: ['workflows', 'temporal', 'server-schedules', temporalNs.join(',')],
    queryFn: () => loadServerSchedules(temporalNs),
    enabled: temporalNs.length > 0 && caps.temporal?.reachable === true,
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  })
  const [open, setOpen] = useState<ScheduleRow | null>(null)
  const [editing, setEditing] = useState<{ form: ReturnType<typeof defaultScheduleForm>; title: string } | null>(null)
  const now = Date.now()
  const rows = useMemo(
    () => withServerSchedules(scheduleRows((t.data?.crons.items ?? []) as CronObj[], runs.data?.items ?? [], durable.data?.entries ?? [], scope.namespaces, now), server.data?.read ?? []),
    // `now` moves every render; recomputing per data change is enough for a minute-grained table.
    [t.data, runs.data, durable.data, server.data, scope.namespaces],
  )
  const columns: Column<ScheduleRow>[] = [
    {
      key: 'name',
      header: 'Schedule',
      pinned: true,
      cell: (r) => (
        <span className="flex items-center gap-2">
          <EngineBadge engine={r.engine} />
          <span className="font-mono text-[13px] text-content">{r.name}</span>
          {r.suspended ? <Badge tone="amber">{r.engine === 'temporal' ? 'paused' : 'suspended'}</Badge> : null}
          {r.problem ? <span title={r.problem}><Badge tone="rose">stopped</Badge></span> : null}
          {r.drift ? <span title={DRIFT_TEXT[r.drift].detail}><Badge tone={r.drift === 'undeclared' ? 'rose' : 'amber'}>{DRIFT_TEXT[r.drift].badge}</Badge></span> : null}
        </span>
      ),
      value: (r) => r.name,
    },
    { key: 'when', header: 'When', cell: (r) => <span className="text-xs text-content">{r.words.join('; ') || '—'}</span>, value: (r) => r.words.join(' ') },
    { key: 'next', header: 'Next', cell: (r) => <NextCell row={r} />, value: (r) => (r.server ? (r.server.paused ? undefined : r.server.next) : r.next[0]) ?? Infinity },
    { key: 'concurrency', header: 'Overlap', cell: (r) => <span className="text-xs text-content-muted">{r.concurrency ?? '—'}</span>, value: (r) => r.concurrency ?? '', defaultHidden: true },
    { key: 'last', header: 'Last run', cell: (r) => (r.lastRun ? <span className="text-xs text-content-muted">{r.lastRun.phase ?? 'scheduled'}{r.lastRun.at ? ` · ${formatRelative(r.lastRun.at)}` : ''}</span> : <span className="text-xs text-content-subtle">—</span>), value: (r) => r.lastRun?.at ?? '' },
    { key: 'outcomes', header: '14 days', sortable: false, filter: false, cell: (r) => <Outcomes row={r} />, value: () => 0 },
    { key: 'namespace', header: 'Namespace', cell: (r) => <span className="text-xs text-content-muted">{r.namespace}</span>, value: (r) => r.namespace },
    { key: 'owner', header: 'Owner', cell: (r) => <span className="text-xs text-content-muted">{r.owner ?? '—'}</span>, value: (r) => r.owner ?? '', defaultHidden: true },
    { key: 'home', header: 'Home', cell: (r) => <span className="text-xs text-content-muted">{r.home}</span>, value: (r) => r.home },
    { key: 'actions', header: '', sortable: false, filter: false, cell: (r) => <RowActions row={r} onOpenTemporalRun={onOpenTemporalRun} />, value: () => '' },
  ]
  const loading = (caps.installed && t.isLoading) || durable.isLoading
  return (
    <div className="space-y-4">
      {caps.installed ? <TemplateWatches scope={scope} mode={t.data?.crons.mode} queryKey={t.queryKey} /> : null}
      {caps.installed ? <ScopeWatches gvr={WORKFLOWS} mode={runs.data?.mode} namespaces={scope.namespaces.map((n) => n.namespace)} denied={runs.data?.denied} labelSelector={LABEL.cron} queryKeys={[runs.queryKey]} throttleMs={5_000} /> : null}
      <ScopeLine scope={scope} mode={t.data?.crons.mode} denied={t.data?.crons.denied} />
      {loading ? <Loading label="Reading schedules…" /> : t.error ? <ErrorNote title="Could not read schedules" error={t.error} /> : !rows.length ? (
        <EmptyState
          title="No schedules yet"
          description="A schedule is a CronWorkflow that runs a saved template (or a schedule a durable workflow declares). Open a template in the Designer and choose Schedule…, or add one from here."
        />
      ) : (
        <DataTable rows={rows} columns={columns} rowKey={(r) => r.key} onRowClick={(r) => setOpen(r)} tableId="workflow-schedules" dense defaultSort={{ key: 'name', dir: 'asc' }} />
      )}
      {durable.error ? <ErrorNote title="Could not read durable workflow schedules" error={durable.error} /> : null}
      {server.error ? <ErrorNote title="Could not read Temporal's own schedule state" error={server.error} /> : null}
      {server.data?.failed.length ? <p role="status" className="text-xs text-amber-700 dark:text-amber-300">Temporal's own schedule state is not readable in {server.data.failed.join(', ')}: those rows show their declaration only.</p> : null}
      {server.data?.truncated.length ? <p role="status" className="text-xs text-content-subtle">More schedules than the console reads at once in {server.data.truncated.join(', ')}: a declared schedule there is not checked against the server.</p> : null}
      {open ? (
        <ScheduleDrawer
          row={open}
          runs={runs.data?.items ?? []}
          scope={scope}
          onClose={() => setOpen(null)}
          onOpenRun={onOpenRun}
          onOpenTemporalRun={onOpenTemporalRun}
          onEdit={(form) => {
            setOpen(null)
            setEditing({ form, title: `Edit ${form.name}` })
          }}
        />
      ) : null}
      {editing ? <ScheduleDialog initial={editing.form} title={editing.title} namespaces={scope.namespaces} onClose={() => setEditing(null)} /> : null}
    </div>
  )
}

/** Temporal rows: the server's next action when it was read; otherwise (and for Argo) the preview from the declaration. */
function NextCell({ row: r }: { row: ScheduleRow }) {
  if (r.server) {
    if (r.server.paused) return <span className="text-xs text-content-subtle" title="Paused on the Temporal server">paused</span>
    return <span className="text-xs text-content-muted" title="Temporal's next action">{r.server.next !== undefined ? formatFire(r.server.next, r.timezone) : '—'}</span>
  }
  return <span className="text-xs text-content-muted" title={r.engine === 'temporal' ? 'From the declaration' : undefined}>{r.next.length ? r.next.map((n) => formatFire(n, r.timezone)).join(' · ') : '—'}</span>
}

function Outcomes({ row }: { row: ScheduleRow }) {
  if (row.engine === 'temporal') return <span className="text-[11px] text-content-subtle">in Runs</span>
  if (!row.outcomes.length) return <span className="text-[11px] text-content-subtle">no runs</span>
  const ok = row.outcomes.filter((o) => o === 'ok').length
  return (
    <span className="flex items-end gap-0.5" aria-label={`${row.outcomes.length} runs in 14 days: ${ok} succeeded`}>
      {row.outcomes.slice(-20).map((o, i) => <span key={i} className={cn('h-3 w-1.5 rounded-sm', o === 'ok' ? 'bg-emerald-500' : 'bg-rose-500')} />)}
    </span>
  )
}

/** Suspend/resume (Argo) and Trigger now (Temporal), each behind the user's own access. */
function RowActions({ row, onOpenTemporalRun }: { row: ScheduleRow; onOpenTemporalRun?(r: { namespace: string; scope: 'canvas'; workflowId: string; runId?: string }): void }) {
  const { cluster } = useWorkflowCluster()
  const toast = useToast()
  const refresh = useInvalidateWorkflows()
  const [busy, setBusy] = useState(false)
  const [publishing, setPublishing] = useState<string | null>(null)
  const stop = (ev: { stopPropagation(): void }) => ev.stopPropagation()
  if (row.engine === 'temporal') {
    const start = triggerNowStart(row)
    if (!start) return <span className="text-[11px] text-content-subtle" title={row.drift === 'undeclared' ? 'No definition declares this schedule' : 'The definition carries no adhar.io/spec-hash: publish it first'}>read-only</span>
    return (
      <Can check={canResource(DURABLE_RUNS, 'create', { namespace: row.namespace })}>
        <Button
          size="xs"
          variant="secondary"
          loading={busy}
          onClick={async (ev) => {
            stop(ev)
            setBusy(true)
            try {
              const r = await startDurableRun(row.namespace, start, { cluster })
              const d = describeRequest(r.status)
              if (d.tone === 'refused') toast.error(d.text)
              else if (r.status?.workflowId && onOpenTemporalRun) onOpenTemporalRun({ namespace: row.namespace, scope: 'canvas', workflowId: r.status.workflowId, ...(r.status.runId ? { runId: r.status.runId } : {}) })
              else toast.success(d.text)
            } catch (e) {
              toast.error(e instanceof Error ? e.message : String(e))
            } finally {
              setBusy(false)
            }
          }}
        >
          Trigger now
        </Button>
      </Can>
    )
  }
  const o = row.object!
  const next = !row.suspended
  const label = `${next ? 'Suspend' : 'Resume'}${row.suspendMode === 'commit' ? ' (through Git)' : ''}`
  return (
    <>
      <Can check={canResource(CRON_WORKFLOWS, 'patch', { namespace: row.namespace })}>
        <Button
          size="xs"
          variant="ghost"
          loading={busy}
          title={row.suspendMode === 'commit' ? 'Git owns this schedule here: a patch would be reverted at the next sync, so the change is published as a pull request.' : 'Patches spec.suspend on the live schedule.'}
          onClick={async (ev) => {
            stop(ev)
            if (row.suspendMode === 'commit') {
              setPublishing(suspendedYaml(o, next))
              return
            }
            setBusy(true)
            try {
              await setCronSuspended(row.namespace, row.name, next, cluster)
              refresh()
            } catch (e) {
              toast.error(e instanceof Error ? e.message : String(e))
            } finally {
              setBusy(false)
            }
          }}
        >
          {label}
        </Button>
      </Can>
      {publishing ? (
        <span onClick={stop}>
          <PublishDialog name={row.name} text={publishing} namespaces={[]} onCancel={() => setPublishing(null)} />
        </span>
      ) : null}
    </>
  )
}

function ScheduleDrawer({ row, runs, scope, onClose, onOpenRun, onOpenTemporalRun, onEdit }: {
  row: ScheduleRow
  runs: readonly Workflow[]
  scope: Scope
  onClose(): void
  onOpenRun(w: Workflow): void
  onOpenTemporalRun?(r: { namespace: string; scope: 'canvas'; workflowId: string; runId?: string }): void
  onEdit(form: ReturnType<typeof defaultScheduleForm>): void
}) {
  const [tab, setTab] = useState<'history' | 'yaml'>('history')
  const [runNow, setRunNow] = useState(false)
  const [cannotEdit, setCannotEdit] = useState<string | null>(null)
  const mine = row.engine === 'argo' ? runs.filter((w) => w.metadata.namespace === row.namespace && w.metadata.labels?.[LABEL.cron] === row.name) : []
  const obj = row.engine === 'argo' ? row.object : row.decl ?? null
  return (
    <Drawer
      widthKey="workflow-schedule"
      eyebrow={`${row.engine === 'argo' ? 'Schedule' : 'Durable schedule (read-only)'} · ${row.namespace}`}
      title={row.name}
      badge={<EngineBadge engine={row.engine} />}
      onClose={onClose}
      actions={row.engine === 'argo' ? (
        <>
          <Can check={canResource(WORKFLOWS, 'create', { namespace: row.namespace })}>
            <Button size="xs" onClick={() => setRunNow(true)}>Run now</Button>
          </Can>
          <Button
            size="xs"
            variant="secondary"
            onClick={() => {
              const f = formFromCronWorkflow(row.object!)
              if (f.ok) onEdit(f.form)
              else setCannotEdit(f.detail)
            }}
          >
            Edit
          </Button>
        </>
      ) : null}
    >
      <div className="space-y-4 p-4 text-sm">
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-xs">
          <dt className="text-content-subtle">When</dt>
          <dd className="text-content">{row.words.join('; ')}</dd>
          <dt className="text-content-subtle">Next</dt>
          <dd className="text-content-muted">{row.next.length ? row.next.map((n) => formatFire(n, row.timezone)).join(' · ') : '—'}</dd>
          <dt className="text-content-subtle">{row.engine === 'argo' ? 'Concurrency' : 'Overlap'}</dt>
          <dd className="text-content-muted">{row.concurrency ?? '—'}</dd>
          {row.template ? <><dt className="text-content-subtle">{row.engine === 'argo' ? 'Template' : 'Definition'}</dt><dd className="font-mono text-content-muted">{row.template}</dd></> : null}
          {row.stopStrategy ? <><dt className="text-content-subtle">Stop strategy</dt><dd className="font-mono text-content-muted">{row.stopStrategy}</dd></> : null}
          {row.problem ? <><dt className="text-content-subtle">Problem</dt><dd className="text-rose-600">{row.problem}</dd></> : null}
          {row.decl?.parameters ? <><dt className="text-content-subtle">Parameters</dt><dd className="font-mono text-content-muted">{Object.entries(row.decl.parameters).map(([k, v]) => `${k}=${v}`).join(', ')}</dd></> : null}
        </dl>
        {row.engine === 'temporal' ? <ServerState row={row} onOpenTemporalRun={onOpenTemporalRun} /> : null}
        {row.engine === 'temporal' && row.decl ? (
          <p className="text-xs text-content-subtle">This schedule is declared by the durable workflow {row.template} and kept by the namespace's interpreter. Change it in the definition (Git in test and prod, a draft in dev); its runs are in Runs.</p>
        ) : null}
        {cannotEdit ? <p role="alert" className="rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">{cannotEdit}</p> : null}
        <div className={cn(tabRowClass, 'overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden')} role="tablist">
          {(row.engine === 'argo' ? (['history', 'yaml'] as const) : (['yaml'] as const)).map((t) => (
            <button key={t} type="button" role="tab" aria-selected={tab === t || row.engine === 'temporal'} onClick={() => setTab(t)} className={tabClass(tab === t || row.engine === 'temporal')}>{tabIconFor(t === 'history' ? 'History' : 'YAML')}{t === 'history' ? 'History' : 'YAML'}</button>
          ))}
        </div>
        {row.engine === 'argo' && tab === 'history' ? (
          mine.length ? (
            <ul className="space-y-1 text-xs">
              {mine.map((w) => (
                <li key={w.metadata.name}>
                  <button type="button" className="font-mono text-brand-700 hover:underline dark:text-brand-300" onClick={() => onOpenRun(w)}>{w.metadata.name}</button>
                  <span className="text-content-muted"> · {w.metadata.labels?.[LABEL.phase] ?? w.status?.phase ?? 'Pending'}{w.metadata.creationTimestamp ? ` · ${formatRelative(w.metadata.creationTimestamp)}` : ''}</span>
                </li>
              ))}
            </ul>
          ) : <p className="text-xs text-content-subtle">No runs of this schedule are kept on the cluster; finished runs past their TTL are in History.</p>
        ) : obj ? (
          <Suspense fallback={<Loading label="Loading the editor…" />}>
            <YamlView value={toYaml(obj as unknown as Record<string, unknown>)} ariaLabel="Schedule YAML" />
          </Suspense>
        ) : <p className="text-xs text-content-subtle">No definition declares this schedule, so there is no declaration to show.</p>}
      </div>
      {runNow && row.object ? (
        <RunForm
          entry={entryOf(row.object, 'CronWorkflow')}
          namespaces={scope.namespaces}
          onClose={() => setRunNow(false)}
          onSubmitted={(w) => {
            setRunNow(false)
            onOpenRun(w)
          }}
        />
      ) : null}
    </Drawer>
  )
}

/** What the Temporal server holds for a schedule, beside its declaration, and where the two disagree. */
function ServerState({ row, onOpenTemporalRun }: { row: ScheduleRow; onOpenTemporalRun?(r: { namespace: string; scope: 'canvas'; workflowId: string; runId?: string }): void }) {
  const s = row.server
  return (
    <section className="space-y-2 rounded-lg border border-edge-subtle p-3 text-xs" aria-label="On the Temporal server">
      <h4 className="font-medium text-content-muted">On the Temporal server</h4>
      {row.drift ? <p role="status" className={cn('rounded-md px-2 py-1', row.drift === 'undeclared' ? 'bg-rose-500/10 text-rose-700 dark:text-rose-300' : 'bg-amber-500/10 text-amber-800 dark:text-amber-300')}>{DRIFT_TEXT[row.drift].detail}</p> : null}
      {s ? (
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
          <dt className="text-content-subtle">State</dt>
          <dd className="text-content">{s.paused ? 'Paused' : 'Active'}</dd>
          <dt className="text-content-subtle">Next action</dt>
          <dd className="text-content-muted">{s.paused ? '—' : s.next !== undefined ? formatFire(s.next, row.timezone) : '—'}</dd>
          <dt className="text-content-subtle">Last action</dt>
          <dd className="text-content-muted">
            {s.last?.at ? formatRelative(s.last.at) : 'never fired'}
            {s.last?.workflowId ? (
              onOpenTemporalRun
                ? <> · <button type="button" className="font-mono text-brand-700 hover:underline dark:text-brand-300" onClick={() => onOpenTemporalRun({ namespace: row.namespace, scope: 'canvas', workflowId: s.last!.workflowId!, ...(s.last!.runId ? { runId: s.last!.runId } : {}) })}>{s.last.workflowId}</button></>
                : <span className="font-mono"> · {s.last.workflowId}</span>
            ) : null}
          </dd>
          {s.specHash ? <><dt className="text-content-subtle">Rendered from</dt><dd className="font-mono text-content-muted" title={s.specHash}>{s.specHash.slice(0, 19)}…{row.definition?.specHash && row.definition.specHash !== s.specHash ? ` (the definition is ${row.definition.specHash.slice(0, 19)}…)` : ''}</dd></> : null}
        </dl>
      ) : !row.drift ? <p className="text-content-subtle">Not read: Temporal's own state for this namespace is unavailable, so this row shows its declaration only.</p> : null}
    </section>
  )
}

/** "New schedule" from the Schedules page: pick the template and namespace in the form. */
export function NewScheduleButton({ scope }: { scope: Scope }) {
  const [open, setOpen] = useState(false)
  const ns = scope.namespaces.find((n) => n.role !== 'platform')?.namespace ?? ''
  return (
    <>
      <PageActions>
        <Button leading={<IconPlus />} variant="primary" onClick={() => setOpen(true)}>New schedule</Button>
      </PageActions>
      {open ? <ScheduleDialog initial={defaultScheduleForm('', ns)} title="New schedule" namespaces={scope.namespaces} onClose={() => setOpen(false)} /> : null}
    </>
  )
}

export function SchedulesPage(props: Parameters<typeof SchedulesView>[0]) {
  return (
    <div className="space-y-3">
      <p className="text-xs text-content-muted">Schedules are published through Git like templates. Suspend in dev patches the live schedule; elsewhere it opens a pull request.</p>
      {props.caps.installed ? <NewScheduleButton scope={props.scope} /> : null}
      <SchedulesView {...props} />
    </div>
  )
}
