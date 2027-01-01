import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button, PageActions, EmptyState, SearchInput, Skeleton, Spinner, useToast } from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import type { metabase } from '@adhar/api-clients'
import {
  metabaseClient,
  useDatabaseHealth,
  useDatabaseMetadata,
  useDatabasesFull,
  useInvalidateBi,
  useMbUser,
} from '../data/bi.ts'
import { useBiParams, useGoBi, useSetBiParams } from '../data/bi-nav.ts'
import { ConfirmDialog, copyText, ensureBiStyles, Icon, IconButton, Meta, Segmented } from '../components/bi-kit.tsx'
import { DataGrid } from '../components/bi-table.tsx'
import { datasetError } from '../data/bi-sql.ts'
import { countSql, groupBySchema, leaveHandoff, type Relation, relationships, selectSql } from '../data/bi-workbench.ts'
import { mbLink, useMetabaseUrl } from '../components/bi-viz.tsx'
import { fieldIcon } from './sql-editor.tsx'
import { BiSkeletonGrid, classifyMbError, errorToast, InlineError, MetabaseUnavailable } from './bi-states.tsx'

/**
 * Databases connected to Metabase: engine, sync status, table / schema counts
 * and connection health; drill into schemas → tables, then per table its
 * fields (types, semantic types, descriptions, foreign-key targets), a preview
 * of its first rows and its relationships. Admins can trigger a schema sync or
 * a field-value re-scan (with a confirm) and edit table / field descriptions —
 * Metabase enforces the permission, and a 403 is reported as such.
 *
 * Deep links: `?section=databases&db=<id>&table=<id>`.
 */
export function Databases() {
  ensureBiStyles()
  const params = useBiParams()
  const id = params.db ? Number(params.db) : undefined
  if (id != null && Number.isFinite(id)) return <DatabaseDetail key={id} id={id} />
  return <DatabaseList />
}

const SYNC: Record<string, { label: string; icon: 'check' | 'sync' | 'warning'; cls: string }> = {
  complete: { label: 'Synced', icon: 'check', cls: 'text-emerald-700 dark:text-emerald-300' },
  incomplete: { label: 'Syncing', icon: 'sync', cls: 'text-sky-700 dark:text-sky-300' },
  aborted: { label: 'Sync failed', icon: 'warning', cls: 'text-rose-700 dark:text-rose-300' },
}

function SyncStatus({ status }: { status?: string }) {
  const s = SYNC[status ?? ''] ?? { label: status ? status : 'Unknown', icon: 'sync' as const, cls: 'text-content-muted' }
  return (
    <span className={cn('inline-flex items-center gap-1 text-[12px] font-medium', s.cls)}>
      <Icon name={s.icon} size={13} className={status === 'incomplete' ? 'animate-spin [animation-duration:2.5s]' : ''} />
      {s.label}
    </span>
  )
}

function HealthBadge({ id, onRecheck }: { id: number; onRecheck?: boolean }) {
  const h = useDatabaseHealth(id)
  if (h.isLoading) return <span className="inline-flex items-center gap-1 text-[12px] text-content-muted"><Spinner size={11} /> Checking</span>
  if (h.isError) {
    const info = classifyMbError(h.error)
    return (
      <span className="inline-flex items-center gap-1 text-[12px] text-content-muted" title={info.kind === 'not-found' ? 'This Metabase has no connection health check endpoint' : info.detail}>
        <Icon name="info" size={13} /> Health unknown
      </span>
    )
  }
  const ok = h.data?.status === 'ok'
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className={cn('inline-flex items-center gap-1 text-[12px] font-medium', ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-700 dark:text-rose-300')} title={h.data?.message}>
        <Icon name={ok ? 'check' : 'warning'} size={13} />
        {ok ? 'Reachable' : 'Unreachable'}
      </span>
      {onRecheck ? (
        <button type="button" onClick={() => h.refetch()} className="text-[11px] font-medium text-content-muted hover:text-content">
          {h.isFetching ? 'Checking…' : 'Re-check'}
        </button>
      ) : null}
    </span>
  )
}

function engineLabel(e: string): string {
  const map: Record<string, string> = {
    postgres: 'PostgreSQL',
    mysql: 'MySQL',
    h2: 'H2',
    snowflake: 'Snowflake',
    'bigquery-cloud-sdk': 'BigQuery',
    redshift: 'Redshift',
    sqlserver: 'SQL Server',
    clickhouse: 'ClickHouse',
    'presto-jdbc': 'Presto',
    starburst: 'Starburst / Trino',
    mongo: 'MongoDB',
    druid: 'Druid',
    oracle: 'Oracle',
    sqlite: 'SQLite',
    databricks: 'Databricks',
  }
  return map[e] ?? e
}

/* ═════════════════════════════ List ═════════════════════════════ */

function DatabaseList() {
  const dbs = useDatabasesFull()
  const setParams = useSetBiParams()
  const mbUrl = useMetabaseUrl()
  const me = useMbUser()
  const go = useGoBi()
  const [q, setQ] = useState('')
  if (dbs.isLoading) return <BiSkeletonGrid cards={3} />
  if (dbs.isError) return <MetabaseUnavailable resource="databases" error={dbs.error} onRetry={() => dbs.refetch()} retrying={dbs.isFetching} />
  const list = dbs.data ?? []
  if (!list.length) {
    return (
      <EmptyState
        icon={<Icon name="database" size={22} />}
        title="No databases connected to Metabase"
        description="Add one in Metabase → Admin → Databases. It shows up here once Metabase has synced it."
        action={mbUrl && me.data?.is_superuser ? <a className="text-sm font-medium text-brand-700 hover:underline dark:text-brand-300" href={`${mbUrl}/admin/databases/create`} target="_blank" rel="noopener noreferrer">Add a database in Metabase ↗</a> : undefined}
      />
    )
  }
  const f = q.trim().toLowerCase()
  const shown = f ? list.filter((d) => d.name.toLowerCase().includes(f) || engineLabel(d.engine).toLowerCase().includes(f) || (d.description ?? '').toLowerCase().includes(f) || (d.tables ?? []).some((t) => t.name.toLowerCase().includes(f))) : list
  return (
    <div className="space-y-3">
      <SearchInput value={q} onChange={setQ} placeholder="Search databases and tables…" shortcut="/" className="max-w-sm" />
      {mbUrl && me.data?.is_superuser ? (
        <PageActions>
          <a className="inline-flex h-9 items-center gap-1.5 rounded-md border border-edge-default bg-surface-raised px-3 text-xs font-medium text-content hover:bg-surface-hover" href={`${mbUrl}/admin/databases`} target="_blank" rel="noopener noreferrer">
            Manage in Metabase <Icon name="external" size={13} />
          </a>
        </PageActions>
      ) : null}
      {shown.length === 0 ? (
        <EmptyState icon={<Icon name="search" size={22} />} title="No database matches" description={`Nothing is named or holds a table named “${q.trim()}”.`} action={<Button size="sm" onClick={() => setQ('')}>Clear search</Button>} />
      ) : null}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 2xl:grid-cols-3">
        {shown.map((d) => {
          const tables = d.tables ?? []
          const schemas = new Set(tables.map((t) => t.schema ?? ''))
          const hits = f ? tables.filter((t) => t.name.toLowerCase().includes(f)) : []
          return (
            <article key={d.id} className="relative flex flex-col gap-3 rounded-xl bg-surface-raised p-4">
              <div className="flex items-start gap-3">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-brand-500/10 text-brand-700 dark:text-brand-300">
                  <Icon name="database" size={19} />
                </span>
                <div className="min-w-0 flex-1">
                  <button type="button" onClick={() => setParams({ db: String(d.id) }, { push: true })} className="block w-full truncate text-left text-[14px] font-semibold text-content after:absolute after:inset-0 after:content-[''] hover:text-brand-700 dark:hover:text-brand-300">
                    {d.name}
                  </button>
                  <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[12px] text-content-muted">
                    <span>{engineLabel(d.engine)}</span>
                    {d.is_sample ? <span className="rounded bg-surface-sunken px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide">Sample</span> : null}
                  </div>
                </div>
              </div>
              {d.description ? <p className="line-clamp-2 text-[12px] text-content-muted">{d.description}</p> : null}
              {hits.length ? (
                <div className="relative z-[1] flex flex-wrap gap-1">
                  {hits.slice(0, 4).map((t) => (
                    <button key={t.id} type="button" onClick={() => setParams({ db: String(d.id), table: String(t.id) }, { push: true })} className="inline-flex max-w-full items-center gap-1 rounded-md bg-surface-sunken px-1.5 py-0.5 font-mono text-[11px] text-content hover:bg-surface-hover">
                      <Icon name="table" size={11} className="text-content-subtle" /> <span className="truncate">{t.name}</span>
                    </button>
                  ))}
                  {hits.length > 4 ? <span className="px-1 py-0.5 text-[11px] text-content-subtle">+{hits.length - 4} more</span> : null}
                </div>
              ) : null}
              <dl className="grid grid-cols-3 gap-2 rounded-lg bg-surface-sunken/60 p-2 text-center">
                <div><dt className="text-[10px] uppercase tracking-wide text-content-subtle">Tables</dt><dd className="text-[15px] font-semibold tabular-nums text-content">{tables.length.toLocaleString()}</dd></div>
                <div><dt className="text-[10px] uppercase tracking-wide text-content-subtle">Schemas</dt><dd className="text-[15px] font-semibold tabular-nums text-content">{tables.length ? schemas.size : 0}</dd></div>
                <div><dt className="text-[10px] uppercase tracking-wide text-content-subtle">SQL</dt><dd className="text-[12px] font-medium text-content">{d.native_permissions === 'write' ? 'Allowed' : 'No access'}</dd></div>
              </dl>
              <div className="relative z-[1] mt-auto flex flex-wrap items-center gap-x-3 gap-y-1">
                <SyncStatus status={d.initial_sync_status} />
                <HealthBadge id={d.id} />
                {d.updated_at ? <Meta icon="clock" title={new Date(d.updated_at).toLocaleString()}>{formatRelative(d.updated_at)}</Meta> : null}
                {d.native_permissions !== 'none' ? (
                  <Button size="xs" className="ml-auto" leading={<Icon name="sql" size={12} />} onClick={() => go('sql', { db: String(d.id) })}>
                    Query
                  </Button>
                ) : null}
              </div>
            </article>
          )
        })}
      </div>
    </div>
  )
}

/* ═════════════════════════════ Detail ═════════════════════════════ */

function DatabaseDetail({ id }: { id: number }) {
  const params = useBiParams()
  const setParams = useSetBiParams()
  const go = useGoBi()
  const toast = useToast()
  const dbs = useDatabasesFull()
  const meta = useDatabaseMetadata(id)
  const me = useMbUser()
  const invalidate = useInvalidateBi()
  const mbUrl = useMetabaseUrl()
  const [confirm, setConfirm] = useState<'sync' | 'rescan' | null>(null)
  const [busy, setBusy] = useState(false)
  const [schema, setSchema] = useState('')
  const [q, setQ] = useState('')

  const summary = (dbs.data ?? []).find((d) => d.id === id)
  const db = meta.data ?? summary
  const admin = !!me.data?.is_superuser
  const tables = useMemo(() => meta.data?.tables ?? [], [meta.data])
  const schemas = useMemo(() => [...new Set(tables.map((t) => t.schema ?? ''))].sort(), [tables])
  const filtered = useMemo(() => {
    const f = q.trim().toLowerCase()
    return tables
      .filter((t) => !schema || (t.schema ?? '') === schema)
      .filter((t) => !f || t.name.toLowerCase().includes(f) || (t.display_name ?? '').toLowerCase().includes(f) || (t.description ?? '').toLowerCase().includes(f))
  }, [tables, schema, q])
  const groups = useMemo(() => groupBySchema(filtered), [filtered])
  const tableId = params.table ? Number(params.table) : undefined
  const table = tables.find((t) => t.id === tableId)

  const back = () => setParams({ db: undefined, table: undefined }, { push: true })

  const runAction = async () => {
    const what = confirm
    if (!what) return
    setBusy(true)
    try {
      if (what === 'sync') await metabaseClient.syncSchema(id)
      else await metabaseClient.rescanValues(id)
      toast.success(what === 'sync' ? 'Schema sync started' : 'Field-value re-scan started', { description: 'Metabase runs it in the background — new tables and fields appear when it finishes.' })
      setConfirm(null)
      setTimeout(() => invalidate(['databases']), 4000)
    } catch (e) {
      const info = classifyMbError(e)
      toast.error(info.kind === 'forbidden' ? 'Only Metabase admins can do this' : 'Couldn’t start it', { description: errorToast(e) })
    } finally {
      setBusy(false)
    }
  }

  if ((meta.isLoading && !summary) || dbs.isLoading) {
    return (
      <div className="space-y-3">
        <Skeleton width={240} height={22} />
        <BiSkeletonGrid cards={3} />
      </div>
    )
  }
  if (!db) {
    return (
      <div className="space-y-3">
        <BackLink onClick={back} />
        <MetabaseUnavailable resource="this database" error={meta.error ?? dbs.error ?? { status: 404 }} onRetry={() => meta.refetch()} retrying={meta.isFetching} />
      </div>
    )
  }

  const adminHint = admin ? undefined : 'Metabase admins only'

  return (
    <div className="space-y-4">
      <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <BackLink onClick={back} />
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <h2 className="text-xl font-semibold tracking-tight text-content">{db.name}</h2>
            <span className="rounded-md bg-surface-sunken px-1.5 py-0.5 text-[11px] font-medium text-content-muted ring-1 ring-inset ring-edge-default">{engineLabel(db.engine)}</span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
            <SyncStatus status={summary?.initial_sync_status ?? db.initial_sync_status} />
            <HealthBadge id={id} onRecheck />
            <Meta icon="table">{tables.length.toLocaleString()} tables · {schemas.length} schemas</Meta>
            {db.timezone ? <Meta icon="clock">{db.timezone}</Meta> : null}
          </div>
          {db.description ? <p className="mt-2 max-w-3xl text-[13px] text-content-muted">{db.description}</p> : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button size="sm" leading={<Icon name="sync" size={14} />} disabled={!admin} title={adminHint} onClick={() => setConfirm('sync')}>
            Sync schema
          </Button>
          <Button size="sm" leading={<Icon name="refresh" size={14} />} disabled={!admin} title={adminHint} onClick={() => setConfirm('rescan')}>
            Re-scan values
          </Button>
          {mbUrl ? (
            <a href={admin ? mbLink(mbUrl, 'admin-db', id) : mbLink(mbUrl, 'browse-db', id)} target="_blank" rel="noopener noreferrer" className="inline-flex h-8 items-center gap-1.5 rounded-md border border-edge-default bg-surface-raised px-2.5 text-xs font-medium text-content hover:bg-surface-hover">
              Metabase <Icon name="external" size={13} />
            </a>
          ) : null}
          <Button variant="primary" size="sm" leading={<Icon name="sql" size={14} />} disabled={summary?.native_permissions === 'none'} title={summary?.native_permissions === 'none' ? 'No native SQL access to this database' : undefined} onClick={() => go('sql', { db: String(id) })}>
            Query
          </Button>
        </div>
      </header>

      {meta.isError ? (
        <InlineError error={meta.error} onRetry={() => meta.refetch()} className="rounded-xl bg-surface-raised" />
      ) : (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[320px_minmax(0,1fr)]">
          <div className="flex max-h-[70vh] min-w-0 flex-col overflow-hidden rounded-xl bg-surface-raised lg:sticky lg:top-4 lg:self-start">
            <div className="space-y-2 border-b border-edge-subtle p-2.5">
              {schemas.length > 1 ? (
                <select aria-label="Schema" value={schema} onChange={(e) => setSchema(e.target.value)} className="h-8 w-full rounded-md border border-edge-default bg-surface-raised px-2 text-[12px] text-content">
                  <option value="">All schemas ({tables.length})</option>
                  {schemas.map((s) => <option key={s} value={s}>{s || '(default)'} ({tables.filter((t) => (t.schema ?? '') === s).length})</option>)}
                </select>
              ) : null}
              <SearchInput value={q} onChange={setQ} placeholder="Filter tables…" shortcut="/" />
            </div>
            <ul className="min-h-0 flex-1 overflow-y-auto p-1">
              {meta.isLoading ? (
                <li className="flex justify-center p-6"><Spinner /></li>
              ) : filtered.length === 0 ? (
                <li className="p-4 text-center text-[12px] text-content-muted">{tables.length ? 'No tables match.' : 'Metabase hasn’t synced any tables yet.'}</li>
              ) : (
                groups.map((g) => (
                  <li key={g.schema}>
                    {schemas.length > 1 ? (
                      <div className="sticky top-0 z-[1] flex items-center gap-1.5 bg-surface-raised px-2 py-1 text-[10.5px] font-semibold uppercase tracking-wide text-content-subtle">
                        <Icon name="folder" size={11} /> <span className="truncate normal-case tracking-normal">{g.schema || '(default)'}</span>
                        <span className="ml-auto font-normal tabular-nums">{g.tables.length}</span>
                      </div>
                    ) : null}
                    <ul>
                      {g.tables.map((t) => (
                        <li key={t.id}>
                          <button
                            type="button"
                            onClick={() => setParams({ table: String(t.id) })}
                            aria-current={t.id === tableId ? 'true' : undefined}
                            title={`${t.fields?.length ?? 0} fields`}
                            className={cn('flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left', t.id === tableId ? 'bg-brand-500/10' : 'hover:bg-surface-hover')}
                          >
                            <Icon name="table" size={14} className="text-content-subtle" />
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-[12.5px] font-medium text-content">{t.display_name ?? t.name}</span>
                              {t.display_name && t.display_name !== t.name ? <span className="block truncate font-mono text-[10.5px] text-content-subtle">{t.name}</span> : null}
                            </span>
                            <span className="text-[11px] tabular-nums text-content-subtle">{t.fields?.length ?? 0}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </li>
                ))
              )}
            </ul>
          </div>
          <div className="min-w-0">
            {table ? (
              <TableDetail key={table.id} table={table} tables={tables} admin={admin} engine={db.engine} dbId={id} canQuery={summary?.native_permissions !== 'none'} onOpenTable={(tid) => setParams({ table: String(tid) }, { push: true })} />
            ) : (
              <div className="flex h-full min-h-60 flex-col items-center justify-center gap-2 rounded-xl bg-surface-raised p-6 text-center text-[13px] text-content-muted">
                <Icon name="table" size={22} className="text-content-subtle" />
                Pick a table to see its fields, a preview of its rows and how it relates to other tables.
              </div>
            )}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={!!confirm}
        title={confirm === 'sync' ? 'Sync database schema?' : 'Re-scan field values?'}
        body={
          confirm === 'sync'
            ? <>Metabase will re-read the schema of <b>{db.name}</b> to pick up new or changed tables and columns. It runs in the background and queries the database’s catalog.</>
            : <>Metabase will re-sample distinct values of <b>{db.name}</b>’s fields (used for filter dropdowns). On large tables this puts query load on the database.</>
        }
        confirmLabel={confirm === 'sync' ? 'Start sync' : 'Start re-scan'}
        busy={busy}
        onConfirm={runAction}
        onClose={() => setConfirm(null)}
      />
    </div>
  )
}

function BackLink({ onClick }: { onClick(): void }) {
  return (
    <button type="button" onClick={onClick} className="inline-flex items-center gap-1 text-[12px] font-medium text-content-muted hover:text-content">
      <Icon name="chevronLeft" size={14} /> Databases
    </button>
  )
}

const SEMANTIC_TYPES = [
  '', 'type/PK', 'type/FK', 'type/Name', 'type/Title', 'type/Description', 'type/Category', 'type/Email', 'type/URL', 'type/Quantity', 'type/Score',
  'type/Currency', 'type/Price', 'type/Percentage', 'type/CreationTimestamp', 'type/UpdatedTimestamp', 'type/City', 'type/State', 'type/Country',
  'type/ZipCode', 'type/Latitude', 'type/Longitude', 'type/Company', 'type/Source', 'type/Comment',
]

type TableTab = 'fields' | 'preview' | 'relations'

function TableDetail({
  table,
  tables,
  admin,
  engine,
  dbId,
  canQuery,
  onOpenTable,
}: {
  table: metabase.MbTable
  tables: metabase.MbTable[]
  admin: boolean
  engine: string
  dbId: number
  /** Native SQL is allowed on this database — preview, count and "Query table" need it. */
  canQuery: boolean
  onOpenTable(id: number): void
}) {
  const toast = useToast()
  const go = useGoBi()
  const invalidate = useInvalidateBi()
  const [tab, setTab] = useState<TableTab>('fields')
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [fq, setFq] = useState('')
  const [count, setCount] = useState<number | null>(null)
  const [counting, setCounting] = useState(false)
  const fields = useMemo(() => [...(table.fields ?? [])].sort((a, b) => (a.position ?? 0) - (b.position ?? 0)), [table.fields])
  const rel = useMemo(() => relationships(tables, table), [tables, table])
  const relCount = rel.references.length + rel.referencedBy.length
  const ff = fq.trim().toLowerCase()
  const shownFields = ff ? fields.filter((f) => f.name.toLowerCase().includes(ff) || (f.display_name ?? '').toLowerCase().includes(ff) || (f.database_type ?? '').toLowerCase().includes(ff) || (f.description ?? '').toLowerCase().includes(ff)) : fields
  const noSql = canQuery ? undefined : 'No native SQL access to this database'

  const preview = useQuery({
    queryKey: ['metabase', 'table-preview', dbId, table.id],
    queryFn: () => metabaseClient.runNative(dbId, selectSql(table, engine, { limit: 50, columns: true })),
    enabled: tab === 'preview' && canQuery,
    staleTime: 60_000,
    retry: false,
  })
  const previewErr = datasetError(preview.data)

  const save = async (fn: () => Promise<unknown>, what: string) => {
    setSaving(true)
    try {
      await fn()
      invalidate(['databases'])
      toast.success(`${what} updated`)
      setEditing(null)
    } catch (e) {
      const info = classifyMbError(e)
      toast.error(info.kind === 'forbidden' ? 'Only Metabase admins (data-model access) can edit this' : `Couldn’t update the ${what.toLowerCase()}`, { description: errorToast(e) })
    } finally {
      setSaving(false)
    }
  }

  const countRows = async () => {
    setCounting(true)
    try {
      const ds = await metabaseClient.runNative(dbId, countSql(table, engine))
      const err = datasetError(ds)
      const n = Number(ds.data?.rows?.[0]?.[0])
      if (err || !Number.isFinite(n)) toast.error('Couldn’t count the rows', { description: err ?? 'The database returned no count.' })
      else setCount(n)
    } catch (e) {
      toast.error('Couldn’t count the rows', { description: errorToast(e) })
    } finally {
      setCounting(false)
    }
  }

  const known = count ?? table.rows ?? null

  return (
    <section className="overflow-hidden rounded-xl bg-surface-raised">
      <header className="flex flex-col gap-2 p-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Icon name="table" size={16} className="text-content-subtle" />
            <h3 className="truncate text-[15px] font-semibold text-content">{table.display_name ?? table.name}</h3>
          </div>
          <div className="mt-0.5 font-mono text-[11px] text-content-subtle">
            {table.schema ? `${table.schema}.` : ''}{table.name} · {fields.length} fields
            {known != null ? <span title={count != null ? 'Counted just now' : 'As of Metabase’s last scan'}> · {count != null ? '' : '~'}{known.toLocaleString()} rows</span> : null}
            {table.entity_type ? ` · ${table.entity_type.replace('entity/', '')}` : ''}
          </div>
          {editing === 'table' ? (
            <InlineEdit value={draft} onChange={setDraft} saving={saving} onCancel={() => setEditing(null)} onSave={() => save(() => metabaseClient.updateTable(table.id, { description: draft.trim() || null }), 'Table description')} />
          ) : (
            <div className="mt-1.5 flex items-start gap-1">
              <p className={cn('text-[12.5px]', table.description ? 'text-content-muted' : 'italic text-content-subtle')}>{table.description || 'No description'}</p>
              {admin ? <IconButton icon="edit" label="Edit table description" className="h-6 w-6" onClick={() => { setDraft(table.description ?? ''); setEditing('table') }} /> : null}
            </div>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <IconButton
            icon="copy"
            label="Copy a SELECT naming every column"
            onClick={() => void copyText(`${selectSql(table, engine, { columns: true })}\n`).then((ok) => (ok ? toast.success('SELECT copied') : toast.error('Clipboard is blocked')))}
          />
          <Button size="sm" leading={<Icon name="hash" size={13} />} loading={counting} disabled={!canQuery} title={noSql ?? 'Run SELECT COUNT(*) on this table'} onClick={countRows}>
            Count rows
          </Button>
          <Button
            variant="primary"
            size="sm"
            leading={<Icon name="play" size={13} />}
            disabled={!canQuery}
            title={noSql}
            onClick={() => {
              leaveHandoff(globalThis.localStorage, `${selectSql(table, engine)}\n`, table.name)
              go('sql', { db: String(dbId) })
            }}
          >
            Query table
          </Button>
        </div>
      </header>

      <div className="flex flex-wrap items-center gap-2 border-y border-edge-subtle px-3 py-2">
        <Segmented<TableTab>
          ariaLabel="Table view"
          size="xs"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'fields', label: <><Icon name="hash" size={12} /> Fields</> },
            { value: 'preview', label: <><Icon name="table" size={12} /> Preview</>, disabled: !canQuery, title: noSql },
            { value: 'relations', label: <><Icon name="link" size={12} /> Relationships{relCount ? ` · ${relCount}` : ''}</> },
          ]}
        />
        {tab === 'fields' && fields.length > 8 ? <SearchInput value={fq} onChange={setFq} placeholder="Filter fields…" className="ml-auto w-52" /> : null}
        {tab === 'preview' ? (
          <div className="ml-auto flex items-center gap-2 text-[12px] text-content-muted">
            {preview.data && !previewErr ? <span>First {(preview.data.data?.rows?.length ?? 0).toLocaleString()} rows</span> : null}
            <IconButton icon="refresh" label="Reload preview" onClick={() => void preview.refetch()} disabled={preview.isFetching} />
          </div>
        ) : null}
      </div>

      {tab === 'fields' ? (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-[12.5px]">
            <thead className="bg-surface-sunken/60 text-left text-[11px] text-content-subtle">
              <tr>
                <th className="px-3 py-2 font-medium">Field</th>
                <th className="px-3 py-2 font-medium">Type</th>
                <th className="px-3 py-2 font-medium">Semantic type</th>
                <th className="px-3 py-2 font-medium">Description</th>
              </tr>
            </thead>
            <tbody>
              {shownFields.length === 0 ? (
                <tr><td colSpan={4} className="px-3 py-6 text-center text-content-muted">{fields.length ? `No field matches “${fq.trim()}”.` : 'Metabase hasn’t synced this table’s fields yet.'}</td></tr>
              ) : null}
              {shownFields.map((f) => {
                const fk = rel.references.find((r) => r.field === f.name)
                return (
                  <tr key={f.id} className="border-t border-edge-subtle align-top">
                    <td className="px-3 py-2">
                      <div className="flex items-center gap-1.5">
                        <Icon name={fieldIcon(f)} size={13} className="text-content-subtle" />
                        <span className="font-medium text-content">{f.display_name ?? f.name}</span>
                        {f.visibility_type === 'sensitive' ? <span className="rounded bg-surface-sunken px-1 py-0.5 text-[10px] font-medium text-content-muted" title="Marked sensitive in Metabase — left out of previews and generated SQL">Sensitive</span> : null}
                      </div>
                      {f.display_name && f.display_name !== f.name ? <div className="ml-5 font-mono text-[10.5px] text-content-subtle">{f.name}</div> : null}
                      {fk ? (
                        <button type="button" onClick={() => onOpenTable(fk.table.id)} className="ml-5 mt-0.5 inline-flex items-center gap-1 font-mono text-[10.5px] text-brand-700 hover:underline dark:text-brand-300" title={`Open ${fk.table.name}`}>
                          <Icon name="link" size={10} /> {fk.table.name}.{fk.otherField}
                        </button>
                      ) : null}
                    </td>
                    <td className="px-3 py-2 font-mono text-[11px] text-content-muted">{f.database_type ?? f.base_type?.replace('type/', '') ?? '—'}</td>
                    <td className="px-3 py-2">
                      {admin ? (
                        <select
                          aria-label={`Semantic type of ${f.name}`}
                          value={f.semantic_type ?? ''}
                          disabled={saving}
                          onChange={(e) => void save(() => metabaseClient.updateField(f.id, { semantic_type: e.target.value || null }), 'Semantic type')}
                          className="h-7 max-w-44 rounded-md border border-edge-default bg-surface-raised px-1.5 text-[12px] text-content"
                        >
                          {[...new Set([...SEMANTIC_TYPES, f.semantic_type ?? ''])].map((s) => <option key={s} value={s}>{s ? s.replace('type/', '') : '—'}</option>)}
                        </select>
                      ) : (
                        <span className="text-content-muted">{f.semantic_type?.replace('type/', '') ?? '—'}</span>
                      )}
                    </td>
                    <td className="px-3 py-2">
                      {editing === `f${f.id}` ? (
                        <InlineEdit value={draft} onChange={setDraft} saving={saving} onCancel={() => setEditing(null)} onSave={() => save(() => metabaseClient.updateField(f.id, { description: draft.trim() || null }), 'Field description')} />
                      ) : (
                        <div className="flex items-start gap-1">
                          <span className={cn(f.description ? 'text-content-muted' : 'italic text-content-subtle')}>{f.description || '—'}</span>
                          {admin ? <IconButton icon="edit" label={`Edit description of ${f.name}`} className="h-6 w-6 shrink-0" onClick={() => { setDraft(f.description ?? ''); setEditing(`f${f.id}`) }} /> : null}
                        </div>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      ) : tab === 'preview' ? (
        <div className="p-3">
          {preview.isLoading ? (
            <div className="flex h-56 items-center justify-center"><Spinner /></div>
          ) : preview.isError ? (
            <InlineError error={preview.error} onRetry={() => void preview.refetch()} className="h-56" />
          ) : previewErr ? (
            <InlineError message={previewErr.split('\n')[0]} onRetry={() => void preview.refetch()} className="h-56" />
          ) : preview.data?.data?.rows?.length ? (
            <DataGrid cols={preview.data.data.cols ?? []} rows={preview.data.data.rows} height={420} />
          ) : (
            <div className="flex h-40 items-center justify-center text-[13px] text-content-muted">This table has no rows.</div>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 p-3 md:grid-cols-2">
          <RelationList title="References" hint="Foreign keys on this table" empty="This table has no foreign keys Metabase knows of." items={rel.references} arrow="→" onOpen={onOpenTable} />
          <RelationList title="Referenced by" hint="Other tables pointing here" empty="No other table points at this one." items={rel.referencedBy} arrow="←" onOpen={onOpenTable} />
        </div>
      )}
    </section>
  )
}

function RelationList({ title, hint, empty, items, arrow, onOpen }: { title: string; hint: string; empty: string; items: Relation[]; arrow: string; onOpen(id: number): void }) {
  return (
    <div className="min-w-0">
      <div className="flex items-baseline gap-2 px-1">
        <h4 className="text-[12px] font-semibold text-content">{title}</h4>
        <span className="text-[11px] text-content-subtle">{hint}</span>
      </div>
      {items.length === 0 ? (
        <p className="mt-2 rounded-lg bg-surface-sunken/60 p-3 text-[12px] text-content-muted">{empty}</p>
      ) : (
        <ul className="mt-1">
          {items.map((r) => (
            <li key={`${r.field}-${r.table.id}-${r.otherField}`}>
              <button type="button" onClick={() => onOpen(r.table.id)} title={`Open ${r.table.name}`} className="flex w-full items-center gap-2 rounded-md px-1 py-1.5 text-left hover:bg-surface-hover">
                <span className="truncate font-mono text-[11.5px] text-content-muted">{r.field}</span>
                <span className="text-content-subtle">{arrow}</span>
                <Icon name="table" size={13} className="shrink-0 text-content-subtle" />
                <span className="min-w-0 truncate text-[12.5px] font-medium text-content">{r.table.name}<span className="font-mono text-[11.5px] font-normal text-content-muted">.{r.otherField}</span></span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function InlineEdit({ value, onChange, saving, onSave, onCancel }: { value: string; onChange(v: string): void; saving: boolean; onSave(): void; onCancel(): void }) {
  return (
    <form
      className="mt-1 flex flex-col gap-1.5"
      onSubmit={(e) => {
        e.preventDefault()
        onSave()
      }}
    >
      <textarea
        autoFocus
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onCancel()
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) onSave()
        }}
        rows={2}
        className="w-full min-w-48 rounded-md border border-edge-default bg-surface-raised px-2 py-1 text-[12.5px] text-content"
      />
      <div className="flex gap-1.5">
        <Button size="xs" variant="primary" type="submit" loading={saving}>Save</Button>
        <Button size="xs" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  )
}
