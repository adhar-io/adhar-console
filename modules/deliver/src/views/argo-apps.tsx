import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Button,
  Card,
  CardBody,
  CardHeader,
  Checkbox,
  EmptyState,
  Spinner,
  StatusBadge,
  useAccessReview,
  useAssistAction,
  useAssistReadable,
  useCan,
  useToast,
  type StatusKind,
  DrawerWidenButton,
  useDrawerWidth,
  useOverlayDismiss,
} from '@adhar/shell-ui'
import { cn, formatAbsolute, formatRelative } from '@adhar/utils'
import { interactiveCardClass } from '@adhar/shell-ui'
import type { argocd } from '@adhar/api-clients'
import {
  useAppHistory,
  useApplications,
  useAppResources,
  useDeleteApplication,
  useRefreshApplication,
  useRollbackApplication,
  useSyncApplication,
  useTerminateOperation,
  type ResourceNode,
  type RevisionHistoryEntry,
  type SyncOptions,
} from '../data/delivery.ts'

import { shortRepo, sourceRef } from '../data/source-ref.ts'
import { argoAppCheck } from '../data/access.ts'
import { useUrlParam, writeUrlParam } from '../data/url-param.ts'
import { categoryTally, matchesCategory } from '../data/app-category.ts'
import { afterRender, argoAppFacts, argoRefreshRisk, argoRefreshSummary, argoSyncRisk, argoSyncSummary } from '../data/assist-facts.ts'

const HEALTH_KIND: Record<string, StatusKind> = {
  Healthy: 'healthy',
  Degraded: 'degraded',
  Progressing: 'progressing',
  Suspended: 'paused',
  Missing: 'unknown',
  Unknown: 'unknown',
}
const SYNC_KIND: Record<string, StatusKind> = {
  Synced: 'healthy',
  OutOfSync: 'degraded',
  Unknown: 'unknown',
}

/**
 * Card palette. Sync and health are independent signals, so the card never
 * folds them into one colour: `warn` (amber) always means drift, `bad` (rose)
 * always means broken, `busy` (indigo) always means an operation in flight.
 */
type CardTone = 'ok' | 'warn' | 'bad' | 'busy' | 'idle'

/** Chip fill per tone — same palette as StatusBadge so cards and drawer agree. */
const TONE_CHIP: Record<CardTone, string> = {
  ok: 'bg-emerald-50 text-emerald-700 ring-transparent dark:bg-emerald-500/10 dark:text-emerald-300',
  warn: 'bg-amber-50 text-amber-800 ring-transparent dark:bg-amber-500/10 dark:text-amber-300',
  bad: 'bg-rose-50 text-rose-700 ring-transparent dark:bg-rose-500/10 dark:text-rose-300',
  busy: 'bg-indigo-50 text-indigo-700 ring-transparent dark:bg-indigo-500/10 dark:text-indigo-300',
  idle: 'bg-slate-100 text-slate-600 ring-slate-500/20 dark:bg-slate-400/10 dark:text-slate-300 dark:ring-slate-400/25',
}
/** Solid fill per tone — the accent rail and the resource-meter segments. */
const TONE_FILL: Record<CardTone, string> = {
  ok: 'bg-emerald-500 dark:bg-emerald-400',
  warn: 'bg-amber-500 dark:bg-amber-400',
  bad: 'bg-rose-500 dark:bg-rose-400',
  busy: 'bg-indigo-500 dark:bg-indigo-400',
  idle: 'bg-slate-300 dark:bg-slate-600',
}
const HEALTH_TONE: Record<string, CardTone> = {
  Healthy: 'ok',
  Progressing: 'busy',
  Degraded: 'bad',
  Missing: 'bad',
  Suspended: 'warn',
  Unknown: 'idle',
}
const SYNC_TONE: Record<string, CardTone> = { Synced: 'ok', OutOfSync: 'warn', Unknown: 'idle' }

/**
 * Argo CD condition types end in their own severity — `ComparisonError`,
 * `SharedResourceWarning`, `OrphanedResourceWarning`. Painting all of them
 * rose made a shared-resource notice look like an outage, so a reader scanning
 * for red could not trust red.
 */
function conditionTone(type: string): string {
  if (/Error$/.test(type)) return 'text-rose-700 dark:text-rose-300'
  if (/Warning$/.test(type)) return 'text-amber-700 dark:text-amber-400'
  return 'text-content-muted'
}

type SyncFilter = 'all' | 'Synced' | 'OutOfSync' | 'Unknown'
type HealthFilter = 'all' | 'Healthy' | 'Progressing' | 'Degraded' | 'Suspended' | 'Missing' | 'Unknown'
type PolicyFilter = 'all' | 'auto' | 'manual'
type SortKey = 'attention' | 'name' | 'namespace' | 'reconciled'
type Layout = 'grid' | 'list'

interface Prefs {
  layout: Layout
  sort: SortKey
}
const PREFS_KEY = 'adhar.deliver.apps.prefs.v1'
function loadPrefs(): Prefs {
  try {
    const raw = globalThis.localStorage?.getItem(PREFS_KEY)
    return raw ? { layout: 'grid', sort: 'attention', ...(JSON.parse(raw) as Partial<Prefs>) } : { layout: 'grid', sort: 'attention' }
  } catch {
    return { layout: 'grid', sort: 'attention' }
  }
}

/** Apps needing a human first: failed ops, degraded, drifting, progressing, then the rest. */
function attentionRank(a: argocd.Application): number {
  const op = a.status.operationState?.phase
  if (op === 'Failed' || op === 'Error') return 0
  if (a.status.health.status === 'Degraded' || a.status.health.status === 'Missing') return 1
  if (a.status.sync.status === 'OutOfSync') return 2
  if (op === 'Running') return 3
  if (a.status.health.status === 'Progressing') return 4
  if (a.status.health.status === 'Suspended') return 5
  return 6
}

/**
 * ArgoCD applications — the GitOps fleet at a glance.
 *
 * Stats strip (sync × health × policy counts that double as filters), search
 * with sync / health / auto-sync / project / namespace filters and sort, a
 * grid or list layout, bulk sync of the selected apps, and per-app actions:
 * sync (with options in the drawer), refresh / hard refresh, terminate a
 * running operation, and delete. Everything reads and writes ArgoCD through
 * the console's BFF proxy — no fabricated state.
 */
export function ArgoApps() {
  const q = useApplications()
  const sync = useSyncApplication()
  const refresh = useRefreshApplication()
  const terminate = useTerminateOperation()
  const toast = useToast()
  // `?app=<name>` — the open application, in the URL: a signal, a toast or
  // another page's link lands on this app's panel, and a reload keeps it.
  const linkedApp = useUrlParam('app')
  const [openName, setOpenNameState] = useState<string | null>(linkedApp ?? null)
  const setOpenName = (name: string | null) => {
    setOpenNameState(name)
    writeUrlParam('app', name ?? undefined)
  }
  useEffect(() => {
    setOpenNameState(linkedApp ?? null)
  }, [linkedApp])
  const [search, setSearch] = useState('')
  const [syncF, setSyncF] = useState<SyncFilter>('all')
  const [healthF, setHealthF] = useState<HealthFilter>('all')
  const [policyF, setPolicyF] = useState<PolicyFilter>('all')
  const [projectF, setProjectF] = useState('all')
  const [namespaceF, setNamespaceF] = useState('all')
  /** `platform` | `custom` | null for both. */
  const [kindF, setKindF] = useState<'platform' | 'custom' | null>(null)
  const [categoryF, setCategoryF] = useState<string[]>([])
  const [prefs, setPrefsState] = useState<Prefs>(() => loadPrefs())
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const setPrefs = (patch: Partial<Prefs>) =>
    setPrefsState((p) => {
      const next = { ...p, ...patch }
      try {
        globalThis.localStorage?.setItem(PREFS_KEY, JSON.stringify(next))
      } catch {
        /* ignore */
      }
      return next
    })

  const all = useMemo(() => q.data ?? [], [q.data])
  const projects = useMemo(() => [...new Set(all.map((a) => a.spec.project))].sort(), [all])
  const namespaces = useMemo(() => [...new Set(all.map((a) => a.spec.destination.namespace).filter(Boolean))].sort(), [all])
  // Sync / refresh / terminate patch the Application. Asked once per namespace
  // the Applications live in (usually just `argocd`), not once per app.
  const appNamespaces = useMemo(() => [...new Set(all.map((a) => a.metadata.namespace || 'argocd'))].sort(), [all])
  const writeAccess = useAccessReview(appNamespaces.map((ns) => argoAppCheck('patch', ns)))
  const canPatch = (a: argocd.Application) => writeAccess.results[appNamespaces.indexOf(a.metadata.namespace || 'argocd')] === true

  const stats = useMemo(() => {
    const s = { synced: 0, outOfSync: 0, healthy: 0, degraded: 0, progressing: 0, suspended: 0, auto: 0, running: 0, failed: 0 }
    for (const a of all) {
      if (a.status.sync.status === 'Synced') s.synced++
      if (a.status.sync.status === 'OutOfSync') s.outOfSync++
      if (a.status.health.status === 'Healthy') s.healthy++
      if (a.status.health.status === 'Degraded' || a.status.health.status === 'Missing') s.degraded++
      if (a.status.health.status === 'Progressing') s.progressing++
      if (a.status.health.status === 'Suspended') s.suspended++
      if (a.spec.syncPolicy.automated) s.auto++
      const op = a.status.operationState?.phase
      if (op === 'Running') s.running++
      if (op === 'Failed' || op === 'Error') s.failed++
    }
    return s
  }, [all])

  /**
   * What the page narrows by.
   *
   * It used to be the team lens — apps whose Argo CD project belongs to a
   * project the active team owns. Every Application on this platform is in the
   * `default` Argo project and no workspace project claims it, so the lens
   * matched nothing and the page read "Showing 0 of 75 applications — scoped
   * to platform". A filter that hides everything is not a lens, it is a blank
   * page, and it hid the fleet behind a concept that does not apply here.
   *
   * The platform labels what it installs (`adhar.io/category`), so the page
   * now shows everything by default and narrows by that instead — which is
   * also the question people were asking of it: ours, or the platform's?
   */
  const tally = useMemo(() => categoryTally(all), [all])
  const hasCustom = tally.some((c) => !c.platform)

  const list = useMemo(() => {
    const f = search.trim().toLowerCase()
    let out = all.filter((a) => {
      if (!matchesCategory(a, { kind: kindF ?? undefined, categories: categoryF })) return false
      if (syncF !== 'all' && a.status.sync.status !== syncF) return false
      if (healthF !== 'all') {
        const h = a.status.health.status
        if (healthF === 'Degraded' ? !(h === 'Degraded' || h === 'Missing') : h !== healthF) return false
      }
      if (policyF === 'auto' && !a.spec.syncPolicy.automated) return false
      if (policyF === 'manual' && a.spec.syncPolicy.automated) return false
      if (projectF !== 'all' && a.spec.project !== projectF) return false
      if (namespaceF !== 'all' && a.spec.destination.namespace !== namespaceF) return false
      if (!f) return true
      return (
        a.metadata.name.toLowerCase().includes(f) ||
        a.spec.destination.namespace.toLowerCase().includes(f) ||
        a.spec.project.toLowerCase().includes(f) ||
        a.spec.source.repoURL.toLowerCase().includes(f) ||
        (a.spec.source.path ?? '').toLowerCase().includes(f) ||
        a.status.images.some((i) => i.toLowerCase().includes(f)) ||
        Object.entries(a.metadata.labels).some(([k, v]) => `${k}=${v}`.toLowerCase().includes(f))
      )
    })
    out = [...out].sort((x, y) => {
      if (prefs.sort === 'attention') {
        const d = attentionRank(x) - attentionRank(y)
        if (d !== 0) return d
      }
      if (prefs.sort === 'namespace') {
        const d = x.spec.destination.namespace.localeCompare(y.spec.destination.namespace)
        if (d !== 0) return d
      }
      if (prefs.sort === 'reconciled') {
        return (y.status.reconciledAt ?? '').localeCompare(x.status.reconciledAt ?? '')
      }
      return x.metadata.name.localeCompare(y.metadata.name)
    })
    return out
  }, [all, search, syncF, healthF, policyF, projectF, namespaceF, kindF, categoryF, prefs.sort])

  const open = all.find((a) => a.metadata.name === openName) ?? null
  const refining = syncF !== 'all' || healthF !== 'all' || policyF !== 'all' || projectF !== 'all' ||
    namespaceF !== 'all' || !!search.trim() || kindF !== null || categoryF.length > 0
  const clearFilters = () => {
    setSyncF('all')
    setHealthF('all')
    setPolicyF('all')
    setProjectF('all')
    setNamespaceF('all')
    setKindF(null)
    setCategoryF([])
    setSearch('')
  }

  const toggleSelected = (name: string) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  const selectedVisible = list.filter((a) => selected.has(a.metadata.name))
  const bulkSync = async () => {
    const names = selectedVisible.map((a) => a.metadata.name)
    let ok = 0
    for (const name of names) {
      try {
        await sync.mutateAsync({ name })
        ok++
      } catch {
        /* surfaced below */
      }
    }
    if (ok === names.length) toast.success(`Sync requested for ${ok} application${ok === 1 ? '' : 's'}.`)
    else toast.warning(`Sync requested for ${ok} of ${names.length}; the rest failed.`)
    setSelected(new Set())
  }

  const act = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn()
      toast.success(label)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : label + ' failed')
    }
  }

  // Adhar AI: the fleet at a glance, and a way to open one app — its drawer
  // then offers sync / refresh / rollback for exactly that app.
  useAssistReadable(
    'Argo CD applications on the Deliver → Applications page (counts, and the apps that need attention)',
    q.data
      ? {
        total: all.length,
        ...stats,
        attention: [...all]
          .filter((a) => attentionRank(a) < 4)
          .sort((x, y) => attentionRank(x) - attentionRank(y))
          .slice(0, 20)
          .map((a) => ({ name: a.metadata.name, sync: a.status.sync.status, health: a.status.health.status, operation: a.status.operationState?.phase })),
        open: openName ?? undefined,
      }
      : undefined,
  )
  useAssistAction<{ name: string }>({
    name: 'open_argocd_app',
    title: 'Open application',
    description: 'Open the detail drawer of one Argo CD application on this page, by its exact name. Its drawer then offers sync, refresh, rollback and the deployment history.',
    parameters: { type: 'object', properties: { name: { type: 'string', description: 'Argo CD Application name' } }, required: ['name'] },
    risk: 'read',
    handler: async ({ name }) => {
      const hit = all.find((a) => a.metadata.name === name) ?? all.find((a) => a.metadata.name.toLowerCase() === String(name).toLowerCase())
      if (!hit) return { error: `no Argo CD application named "${name}" on this page` }
      setOpenName(hit.metadata.name)
      await afterRender()
      return { ok: true, opened: hit.metadata.name }
    },
  }, Boolean(q.data))

  if (q.isLoading) {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-edge-default bg-surface-raised p-6 text-sm text-content-muted shadow-sm">
        <Spinner size={14} /> Loading applications…
      </div>
    )
  }
  if (q.isError) {
    return (
      <EmptyState tone="error"
        title="Couldn't reach ArgoCD"
        description={q.error instanceof Error ? q.error.message : 'Unknown error.'}
        action={<Button size="sm" variant="secondary" onClick={() => q.refetch()}>Retry</Button>}
      />
    )
  }

  return (
    <div className="space-y-4">
      {/* ── stats strip — every tile is also a filter ── */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-8">
        <StatTile label="Applications" value={all.length} active={!refining} onClick={clearFilters} />
        <StatTile label="Synced" value={stats.synced} tone="healthy" active={syncF === 'Synced'} onClick={() => setSyncF(syncF === 'Synced' ? 'all' : 'Synced')} />
        <StatTile label="Out of sync" value={stats.outOfSync} tone={stats.outOfSync ? 'degraded' : undefined} active={syncF === 'OutOfSync'} onClick={() => setSyncF(syncF === 'OutOfSync' ? 'all' : 'OutOfSync')} />
        <StatTile label="Healthy" value={stats.healthy} tone="healthy" active={healthF === 'Healthy'} onClick={() => setHealthF(healthF === 'Healthy' ? 'all' : 'Healthy')} />
        <StatTile label="Degraded" value={stats.degraded} tone={stats.degraded ? 'failed' : undefined} active={healthF === 'Degraded'} onClick={() => setHealthF(healthF === 'Degraded' ? 'all' : 'Degraded')} />
        <StatTile label="Progressing" value={stats.progressing} tone={stats.progressing ? 'progressing' : undefined} active={healthF === 'Progressing'} onClick={() => setHealthF(healthF === 'Progressing' ? 'all' : 'Progressing')} />
        <StatTile label="Auto-sync" value={`${stats.auto}/${all.length}`} active={policyF === 'auto'} onClick={() => setPolicyF(policyF === 'auto' ? 'all' : 'auto')} hint={`${all.length - stats.auto} manual`} />
        <StatTile label="Operations" value={stats.running} hint={stats.failed ? `${stats.failed} failed` : 'running now'} tone={stats.failed ? 'failed' : stats.running ? 'progressing' : undefined} />
      </div>

      {/* ── search · filters · sort · layout — only once there is something to narrow ── */}
      {all.length ? (
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-edge-default bg-surface-raised px-3 py-2 shadow-sm">
        <div className="min-w-48 flex-1 basis-56">
          <SearchInput value={search} onChange={setSearch} placeholder="Search name, namespace, repo, path, image, label…" />
        </div>
        <Select value={syncF} onChange={(v) => setSyncF(v as SyncFilter)} title="Sync status" options={[['all', 'Sync: all'], ['Synced', 'Synced'], ['OutOfSync', 'Out of sync'], ['Unknown', 'Unknown']]} />
        <Select value={healthF} onChange={(v) => setHealthF(v as HealthFilter)} title="Health" options={[['all', 'Health: all'], ['Healthy', 'Healthy'], ['Progressing', 'Progressing'], ['Degraded', 'Degraded / missing'], ['Suspended', 'Suspended'], ['Unknown', 'Unknown']]} />
        <Select value={policyF} onChange={(v) => setPolicyF(v as PolicyFilter)} title="Sync policy" options={[['all', 'Policy: all'], ['auto', 'Auto-sync'], ['manual', 'Manual']]} />
        {projects.length > 1 ? (
          <Select value={projectF} onChange={setProjectF} title="Project" options={[['all', 'Project: all'], ...projects.map((p): [string, string] => [p, p])]} />
        ) : null}
        {namespaces.length > 1 ? (
          <Select value={namespaceF} onChange={setNamespaceF} title="Namespace" options={[['all', 'Namespace: all'], ...namespaces.map((n): [string, string] => [n, n])]} />
        ) : null}
        <Select value={prefs.sort} onChange={(v) => setPrefs({ sort: v as SortKey })} title="Sort" options={[['attention', 'Needs attention first'], ['name', 'Name'], ['namespace', 'Namespace'], ['reconciled', 'Recently reconciled']]} />
        <div className="inline-flex items-center rounded-lg border border-edge-default bg-surface-raised p-0.5">
          <LayoutBtn on={prefs.layout === 'grid'} onClick={() => setPrefs({ layout: 'grid' })} title="Cards"><IconGrid /></LayoutBtn>
          <LayoutBtn on={prefs.layout === 'list'} onClick={() => setPrefs({ layout: 'list' })} title="List"><IconList /></LayoutBtn>
        </div>
        {refining ? (
          <button type="button" onClick={clearFilters} className="text-[11px] font-medium text-brand-700 hover:underline dark:text-brand-300">
            Clear
          </button>
        ) : null}
      </div>
      ) : null}

      {/* ── bulk bar ── */}
      {selected.size > 0 ? (
        <div className="flex flex-wrap items-center gap-2 rounded-xl bg-brand-50/60 px-3 py-2 text-[12px] dark:bg-brand-500/10">
          <span className="font-medium text-content">{selected.size} selected</span>
          <Button size="sm" variant="primary" onClick={bulkSync} loading={sync.isPending} leading={<IconSync />}>
            Sync selected
          </Button>
          <button type="button" onClick={() => setSelected(new Set(list.filter(canPatch).map((a) => a.metadata.name)))} className="text-[11px] text-content-muted hover:text-content">select all visible</button>
          <button type="button" onClick={() => setSelected(new Set())} className="ml-auto text-[11px] text-content-muted hover:text-content">clear</button>
        </div>
      ) : null}

      {all.length ? (
      <CategoryBar
        tally={tally}
        hasCustom={hasCustom}
        kind={kindF}
        categories={categoryF}
        onKind={(k) => {
          setKindF((cur) => (cur === k ? null : k))
          setCategoryF([])
        }}
        onAll={() => {
          setKindF(null)
          setCategoryF([])
        }}
        onCategory={(id) =>
          setCategoryF((cur) => {
            setKindF(null)
            return cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]
          })}
      />
      ) : null}

      {all.length ? (
        <div className="text-[11px] text-content-subtle">
          {list.length === all.length
            ? `${all.length} application${all.length === 1 ? '' : 's'}`
            : `${list.length} of ${all.length} applications`}
        </div>
      ) : null}

      {/* Two genuinely different empty states. Saying "ArgoCD has no
          Applications" when a filter is what hid them would send people
          looking for a problem that does not exist. */}
      {list.length === 0 ? (
        <EmptyState
          title={all.length === 0 ? 'No applications' : 'No matches'}
          description={all.length === 0
            ? 'ArgoCD has no Applications in this project yet.'
            : `${all.length} application${all.length === 1 ? '' : 's'} exist — relax the filters or the search.`}
          action={all.length && refining
            ? (
              <button
                type="button"
                onClick={clearFilters}
                className="rounded-lg border border-edge-default bg-surface-raised px-3 py-1.5 text-xs font-medium text-content transition-colors hover:bg-surface-hover/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40"
              >
                Clear filters
              </button>
            )
            : undefined}
        />
      ) : prefs.layout === 'grid' ? (
        <div className="grid grid-cols-1 items-stretch gap-4 md:grid-cols-2 xl:grid-cols-3">
          {list.map((a) => (
            <AppCard
              key={a.metadata.name}
              app={a}
              selected={selected.has(a.metadata.name)}
              onSelect={() => toggleSelected(a.metadata.name)}
              onOpen={() => setOpenName(a.metadata.name)}
              onSync={() => act(`Sync requested for ${a.metadata.name}.`, () => sync.mutateAsync({ name: a.metadata.name }))}
              onRefresh={(hard) => act(`${hard ? 'Hard refresh' : 'Refresh'} requested for ${a.metadata.name}.`, () => refresh.mutateAsync({ name: a.metadata.name, hard }))}
              onTerminate={() => act(`Operation on ${a.metadata.name} terminated.`, () => terminate.mutateAsync({ name: a.metadata.name }))}
              canWrite={canPatch(a)}
              busy={(sync.isPending && sync.variables?.name === a.metadata.name) || (refresh.isPending && refresh.variables?.name === a.metadata.name)}
            />
          ))}
        </div>
      ) : (
        <AppTable
          apps={list}
          selected={selected}
          onSelect={toggleSelected}
          onOpen={setOpenName}
          canWrite={canPatch}
          onSync={(name) => act(`Sync requested for ${name}.`, () => sync.mutateAsync({ name }))}
          onRefresh={(name) => act(`Refresh requested for ${name}.`, () => refresh.mutateAsync({ name }))}
        />
      )}

      {open ? <AppDetail app={open} onClose={() => setOpenName(null)} /> : null}

    </div>
  )
}

/* ─────────── stat tile ─────────── */

/** Status chip on the card, on the shared tone palette. */
/**
 * Platform or ours, and then by what kind of thing it is.
 *
 * Two rows because they are two different questions, and the second only
 * appears once the first is answered or when there is nothing to answer —
 * seven category chips above a fleet nobody has narrowed yet is noise.
 */
function CategoryBar({
  tally,
  hasCustom,
  kind,
  categories,
  onKind,
  onAll,
  onCategory,
}: {
  tally: Array<{ id: string; title: string; count: number; platform: boolean }>
  hasCustom: boolean
  kind: 'platform' | 'custom' | null
  categories: string[]
  onKind(k: 'platform' | 'custom'): void
  onAll(): void
  onCategory(id: string): void
}) {
  const total = tally.reduce((n, c) => n + c.count, 0)
  const platformCount = tally.filter((c) => c.platform).reduce((n, c) => n + c.count, 0)
  const customCount = total - platformCount
  const showing = tally.filter((c) => kind === 'platform' ? c.platform : kind === 'custom' ? !c.platform : true)

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        {/* "All" clears both rows — it used to only undo the kind, so with a
            category picked it did nothing. */}
        <FilterPill on={kind === null && categories.length === 0} onClick={onAll}>
          All <Count>{total}</Count>
        </FilterPill>
        {/* Only offered when there is something on the other side of it. */}
        {hasCustom && (platformCount > 0 || kind !== null) ? (
          <>
            <FilterPill on={kind === 'custom'} onClick={() => onKind('custom')}>
              Custom apps <Count>{customCount}</Count>
            </FilterPill>
            <FilterPill on={kind === 'platform'} onClick={() => onKind('platform')}>
              Platform <Count>{platformCount}</Count>
            </FilterPill>
          </>
        ) : null}
      </div>

      {/* A lone category chip filters nothing the row above doesn't already
          (it rendered as a second "Custom apps 2"), so the row needs two. */}
      {showing.length > 1 || categories.length > 0 ? (
      <div className="flex flex-wrap items-center gap-1.5">
        {showing.map((c) => (
          <FilterPill
            key={c.id}
            on={categories.includes(c.id)}
            subtle
            onClick={() => onCategory(c.id)}
          >
            {c.title} <Count>{c.count}</Count>
          </FilterPill>
        ))}
      </div>
      ) : null}
    </div>
  )
}

function FilterPill({
  on,
  subtle = false,
  onClick,
  children,
}: {
  on: boolean
  subtle?: boolean
  onClick(): void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={on}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border px-2.5 font-medium transition-colors',
        subtle ? 'h-7 text-[11px]' : 'h-8 text-[12px]',
        on
          ? 'border-transparent bg-brand-50 text-brand-800 dark:bg-brand-500/10 dark:text-brand-200'
          : 'border-edge-default bg-surface-raised text-content-muted hover:border-edge-strong hover:text-content',
      )}
    >
      {children}
    </button>
  )
}

function Count({ children }: { children: React.ReactNode }) {
  return <span className="tabular-nums text-content-subtle">{children}</span>
}

function Chip({ tone, label, children }: { tone: CardTone; label: string; children: React.ReactNode }) {
  return (
    <span
      title={`${label}: ${typeof children === 'string' ? children : ''}`}
      className={cn(
        'inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold ring-1 ring-inset',
        TONE_CHIP[tone],
      )}
    >
      <span className={cn('h-1.5 w-1.5 rounded-full', TONE_FILL[tone])} />
      {children}
    </span>
  )
}

/**
 * Proportional health of the app's managed resources.
 *
 * Argo CD reports totals, drift and unhealthy counts; the bar shows them as
 * shares of the whole so a card communicates "mostly fine, two broken" without
 * the reader doing arithmetic. Drift and unhealthy can overlap, so the healthy
 * segment is floored at zero rather than allowed to go negative.
 */
function ResourceMeter({ total, outOfSync, unhealthy }: { total: number; outOfSync: number; unhealthy: number }) {
  if (!total) return null
  const bad = Math.min(unhealthy, total)
  const drift = Math.min(Math.max(outOfSync - bad, 0), total - bad)
  const ok = Math.max(total - bad - drift, 0)
  const pct = (n: number) => `${(n / total) * 100}%`
  return (
    <div className="mt-2.5">
      <div className="flex h-1.5 overflow-hidden rounded-full bg-surface-sunken" role="img"
        aria-label={`${ok} healthy, ${drift} out of sync, ${bad} unhealthy of ${total} resources`}>
        {ok ? <span className={cn('h-full', TONE_FILL.ok)} style={{ width: pct(ok) }} /> : null}
        {drift ? <span className={cn('h-full', TONE_FILL.warn)} style={{ width: pct(drift) }} /> : null}
        {bad ? <span className={cn('h-full', TONE_FILL.bad)} style={{ width: pct(bad) }} /> : null}
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2.5 text-[10px] text-content-subtle">
        <span className="tabular-nums">{total} resources</span>
        {drift ? <span className="text-amber-700 dark:text-amber-400">{drift} drifted</span> : null}
        {bad ? <span className="text-rose-700 dark:text-rose-400">{bad} unhealthy</span> : null}
      </div>
    </div>
  )
}

function StatTile({ label, value, hint, tone, active = false, onClick }: { label: string; value: number | string; hint?: string; tone?: StatusKind; active?: boolean; onClick?(): void }) {
  const toneText: Record<string, string> = {
    healthy: 'text-emerald-600 dark:text-emerald-300',
    degraded: 'text-amber-600 dark:text-amber-300',
    failed: 'text-rose-600 dark:text-rose-300',
    progressing: 'text-indigo-600 dark:text-indigo-300',
  }
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!onClick}
      className={cn(
        'flex flex-col items-start gap-0.5 rounded-xl border px-3 py-2 text-left transition-colors',
        active ? 'border-transparent bg-brand-50/70 dark:bg-brand-500/10' : 'border-edge-default bg-surface-raised hover:border-edge-strong',
        !onClick && 'cursor-default',
      )}
    >
      <span className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">{label}</span>
      <span className={cn('text-xl font-semibold leading-none tabular-nums tracking-tight', tone ? toneText[tone] : 'text-content')}>{value}</span>
      {hint ? <span className="truncate text-[10px] text-content-subtle">{hint}</span> : null}
    </button>
  )
}

/* ─────────── card ─────────── */

function AppCard({
  app: a,
  selected,
  onSelect,
  onOpen,
  onSync,
  onRefresh,
  onTerminate,
  canWrite,
  busy,
}: {
  app: argocd.Application
  selected: boolean
  onSelect(): void
  onOpen(): void
  onSync(): void
  onRefresh(hard: boolean): void
  onTerminate(): void
  /** RBAC: may patch this Application — sync/refresh/terminate and bulk selection are hidden otherwise. */
  canWrite: boolean
  busy: boolean
}) {
  const sync = a.status.sync.status
  const health = a.status.health.status
  const op = a.status.operationState
  const running = op?.phase === 'Running'
  const failedOp = op?.phase === 'Failed' || op?.phase === 'Error'
  const auto = a.spec.syncPolicy.automated
  const [menu, setMenu] = useState(false)

  return (
    <Card
      className={cn(
        // A flex column so the action bar sits on the bottom edge of cards
        // stretched to the tallest in their row. Status lives in the chips and
        // the operation line — no coloured rail or tinted border, so a grid of
        // forty apps reads as a calm list with the problems called out in words.
        'relative flex h-full flex-col overflow-hidden border border-edge-default',
        interactiveCardClass,
        selected && 'ring-2 ring-brand-400/50',
      )}
      interactive
    >
      <div className="flex flex-1 flex-col p-4">
        <div className="flex items-start gap-3">
          {canWrite ? <span className="mt-0.5"><Checkbox checked={selected} onChange={onSelect} aria-label={`Select ${a.metadata.name}`} /></span> : null}
          <button type="button" onClick={onOpen} className="min-w-0 flex-1 text-left">
            <span className="block truncate text-[15px] font-semibold leading-tight text-content hover:text-brand-700 dark:hover:text-brand-300" title={a.metadata.name}>
              {a.metadata.name}
            </span>
            <span className="mt-1 block truncate text-[12px] text-content-subtle">
              {a.spec.destination.namespace || '—'}
              <span className="px-1 text-edge-strong">/</span>
              {a.spec.project}
              {a.spec.destination.server && !/kubernetes\.default|adhar-controlplane/.test(a.spec.destination.server) ? <><span className="px-1 text-edge-strong">@</span>{a.spec.destination.name ?? a.spec.destination.server}</> : null}
            </span>
          </button>
          <div className="relative -mr-1 -mt-1 shrink-0">
            <button type="button" aria-label="More actions" onClick={() => setMenu((m) => !m)} className="flex h-7 w-7 items-center justify-center rounded-md text-content-subtle transition-colors hover:bg-surface-sunken hover:text-content focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40">
              <IconMore />
            </button>
            {menu ? (
              <>
                <div className="fixed inset-0 z-55" aria-hidden onClick={() => setMenu(false)} />
                <div className="absolute right-0 top-full z-56 mt-1 w-44 rounded-xl border border-edge-default bg-surface-raised p-1 shadow-lg">
                  {canWrite ? <MenuItem onClick={() => { setMenu(false); onRefresh(true) }}>Hard refresh</MenuItem> : null}
                  {canWrite ? <MenuItem onClick={() => { setMenu(false); onOpen() }}>Sync with options…</MenuItem> : null}
                  <MenuItem onClick={() => { setMenu(false); onOpen() }}>Resources & history</MenuItem>
                </div>
              </>
            ) : null}
          </div>
        </div>

        {/* Sync and health are independent — an app can be healthy and still
            have drifted from git — so they are two chips, side by side. */}
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <Chip tone={running ? 'busy' : (HEALTH_TONE[health] ?? 'idle')} label="Health">
            {running ? 'Syncing' : health}
          </Chip>
          <Chip tone={SYNC_TONE[sync] ?? 'idle'} label="Sync">
            {sync === 'OutOfSync' ? 'Out of sync' : sync}
          </Chip>
          {auto ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-edge-default px-1.5 py-0.5 text-[10px] font-medium text-content-muted" title={`Auto-sync${auto.prune ? ' · prune' : ''}${auto.selfHeal ? ' · self-heal' : ''}`}>
              <IconBolt />Auto{auto.selfHeal ? ' · heal' : ''}{auto.prune ? ' · prune' : ''}
            </span>
          ) : (
            <span className="rounded-full border border-edge-default px-1.5 py-0.5 text-[10px] font-medium text-content-subtle" title="Synced manually — no automated sync policy">Manual</span>
          )}
        </div>

        <ResourceMeter
          total={a.status.resources.total}
          outOfSync={a.status.resources.outOfSync}
          unhealthy={a.status.resources.unhealthy}
        />

        <dl className="mt-3 grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-2 gap-y-1 text-[11px]">
          <dt className="text-content-subtle">Source</dt>
          <dd className="flex min-w-0 items-center gap-1 text-content-muted">
            <IconSource />
            <span className="truncate font-mono" title={a.spec.source.repoURL}>{shortRepo(a.spec.source.repoURL)}</span>
            {a.spec.sources.length > 1 ? <span className="shrink-0 text-content-subtle">+{a.spec.sources.length - 1}</span> : null}
          </dd>
          <dt className="text-content-subtle">Path</dt>
          <dd className="truncate text-content-muted" title={sourceRef(a.spec.source)}>{sourceRef(a.spec.source)}</dd>
          {a.status.sync.revision ? (
            <>
              <dt className="text-content-subtle">Revision</dt>
              <dd className="flex min-w-0 items-center gap-2 text-content-muted">
                <span className="font-mono" title={a.status.sync.revision}>{a.status.sync.revision.slice(0, 8)}</span>
                {a.status.reconciledAt ? <span className="truncate text-content-subtle" title={formatAbsolute(a.status.reconciledAt)}>· {formatRelative(a.status.reconciledAt)}</span> : null}
              </dd>
            </>
          ) : null}
        </dl>

        {/* One line that stays one line — the state a reader most needs. */}
        {op ? (
          <div className={cn('mt-3 flex w-full items-center gap-1.5 overflow-hidden whitespace-nowrap rounded-md px-2 py-1 text-[11px]', failedOp ? 'bg-rose-50 text-rose-700 dark:bg-rose-500/10 dark:text-rose-300' : running ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-500/10 dark:text-indigo-300' : 'bg-surface-sunken/60 text-content-muted')}>
            {running ? <span className="shrink-0"><Spinner size={10} /></span> : null}
            <span className="shrink-0 font-semibold">{op.phase}</span>
            {op.dryRun ? <span className="shrink-0 rounded bg-surface-raised px-1 text-[10px]">dry-run</span> : null}
            {op.initiatedBy ? <span className="shrink-0">by {op.initiatedBy}</span> : null}
            {(op.finishedAt ?? op.startedAt) ? <span className="shrink-0">· {formatRelative(op.finishedAt ?? op.startedAt!)}</span> : null}
            {failedOp && op.message ? <span className="min-w-0 truncate" title={op.message}>— {op.message}</span> : null}
          </div>
        ) : null}
        {a.status.conditions.length ? (
          <div className={cn('mt-1.5 w-full truncate text-[11px]', conditionTone(a.status.conditions[0].type))} title={a.status.conditions.map((c) => `${c.type}: ${c.message ?? ''}`).join('\n')}>
            {a.status.conditions[0].type}{a.status.conditions[0].message ? `: ${a.status.conditions[0].message}` : ''}{a.status.conditions.length > 1 ? ` (+${a.status.conditions.length - 1})` : ''}
          </div>
        ) : a.status.health.message ? (
          <div className="mt-1.5 w-full truncate text-[11px] text-content-muted" title={a.status.health.message}>{a.status.health.message}</div>
        ) : null}
      </div>

      {/* No footer at all when it would hold nothing (read-only viewer, no
          images yet) — it rendered as an empty band under the card. */}
      {a.status.images.length || a.status.deployments || canWrite ? (
      <div className="mt-auto flex items-center gap-2 border-t border-edge-subtle px-4 py-2.5">
        {a.status.images.length || a.status.deployments ? (
          <span className="min-w-0 truncate text-[11px] text-content-subtle" title={a.status.images.join('\n')}>
            {a.status.deployments ? `${a.status.deployments} deploy${a.status.deployments === 1 ? '' : 's'}` : ''}
            {a.status.deployments && a.status.images.length ? ' · ' : ''}
            {a.status.images.length ? `${a.status.images.length} image${a.status.images.length === 1 ? '' : 's'}` : ''}
          </span>
        ) : null}
        {canWrite ? (
          <div className="ml-auto flex items-center gap-1.5">
            <Button size="xs" variant="ghost" onClick={() => onRefresh(false)} disabled={busy} leading={<IconRefresh />}>Refresh</Button>
            {running ? (
              <Button size="xs" variant="secondary" onClick={onTerminate} leading={<IconStop />}>Terminate</Button>
            ) : (
              <Button size="xs" variant={sync === 'Synced' && !failedOp ? 'secondary' : 'primary'} onClick={onSync} loading={busy} disabled={sync === 'Synced' && !failedOp} leading={<IconSync />}>Sync</Button>
            )}
          </div>
        ) : null}
      </div>
      ) : null}
    </Card>
  )
}

/* ─────────── compact table layout ─────────── */

function AppTable({ apps, selected, onSelect, onOpen, onSync, onRefresh, canWrite }: { apps: argocd.Application[]; selected: Set<string>; onSelect(name: string): void; onOpen(name: string): void; onSync(name: string): void; onRefresh(name: string): void; canWrite(a: argocd.Application): boolean }) {
  return (
    <div className="overflow-x-auto rounded-xl border border-edge-default bg-surface-raised shadow-sm">
      <table className="w-full text-[12px]">
        <thead className="bg-surface-sunken/50 text-[10px] uppercase tracking-wider text-content-subtle">
          <tr>
            <th className="w-8 px-3 py-2" />
            <th className="px-3 py-2 text-left">Application</th>
            <th className="px-3 py-2 text-left">Sync</th>
            <th className="px-3 py-2 text-left">Health</th>
            <th className="px-3 py-2 text-left">Policy</th>
            <th className="px-3 py-2 text-left">Source</th>
            <th className="px-3 py-2 text-left">Revision</th>
            <th className="px-3 py-2 text-left">Last operation</th>
            <th className="px-3 py-2 text-right">Actions</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-edge-subtle">
          {apps.map((a) => {
            const op = a.status.operationState
            return (
              <tr key={a.metadata.name} className="hover:bg-surface-sunken/40">
                <td className="px-3 py-2">{canWrite(a) ? <Checkbox checked={selected.has(a.metadata.name)} onChange={() => onSelect(a.metadata.name)} aria-label={`Select ${a.metadata.name}`} /> : null}</td>
                <td className="max-w-64 px-3 py-2">
                  <button type="button" onClick={() => onOpen(a.metadata.name)} className="block max-w-full text-left">
                    <div className="truncate font-semibold text-content hover:text-brand-700 dark:hover:text-brand-300" title={a.metadata.name}>{a.metadata.name}</div>
                    <div className="truncate text-[11px] text-content-subtle">{a.spec.destination.namespace || '—'} · {a.spec.project}</div>
                  </button>
                </td>
                <td className="px-3 py-2"><StatusBadge kind={SYNC_KIND[a.status.sync.status] ?? 'unknown'}>{a.status.sync.status === 'OutOfSync' ? 'Out of sync' : a.status.sync.status}</StatusBadge></td>
                <td className="px-3 py-2"><StatusBadge kind={HEALTH_KIND[a.status.health.status] ?? 'unknown'}>{a.status.health.status}</StatusBadge></td>
                <td className="px-3 py-2 text-content-muted">{a.spec.syncPolicy.automated ? `auto${a.spec.syncPolicy.automated.selfHeal ? ' · heal' : ''}${a.spec.syncPolicy.automated.prune ? ' · prune' : ''}` : 'manual'}</td>
                <td className="max-w-64 px-3 py-2"><div className="truncate font-mono text-[11px] text-content-muted" title={a.spec.source.repoURL}>{a.spec.source.repoURL.replace(/^https?:\/\//, '')}</div><div className="truncate text-[11px] text-content-subtle">{a.spec.source.chart ?? a.spec.source.path ?? '—'} @ {a.spec.source.targetRevision ?? 'HEAD'}</div></td>
                <td className="px-3 py-2 font-mono text-[11px] text-content-subtle">{a.status.sync.revision?.slice(0, 8) ?? '—'}</td>
                <td className="px-3 py-2 text-[11px] text-content-muted">{op ? `${op.phase}${op.finishedAt ?? op.startedAt ? ` · ${formatRelative(op.finishedAt ?? op.startedAt!)}` : ''}` : '—'}</td>
                <td className="px-3 py-2 text-right">
                  {canWrite(a) ? (
                    <div className="inline-flex gap-1">
                      <Button size="xs" variant="ghost" onClick={() => onRefresh(a.metadata.name)} leading={<IconRefresh />}>Refresh</Button>
                      <Button size="xs" variant={a.status.sync.status === 'Synced' ? 'secondary' : 'primary'} onClick={() => onSync(a.metadata.name)} disabled={a.status.sync.status === 'Synced'} leading={<IconSync />}>Sync</Button>
                    </div>
                  ) : null}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function MenuItem({ onClick, children, danger = false }: { onClick(): void; children: React.ReactNode; danger?: boolean }) {
  return (
    <button type="button" onClick={onClick} className={cn('flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-[12px] hover:bg-surface-sunken', danger ? 'text-rose-700 dark:text-rose-300' : 'text-content-muted hover:text-content')}>
      {children}
    </button>
  )
}

function LayoutBtn({ on, onClick, title, children }: { on: boolean; onClick(): void; title: string; children: React.ReactNode }) {
  return (
    <button type="button" title={title} aria-label={title} aria-pressed={on} onClick={onClick} className={cn('flex h-7 w-7 items-center justify-center rounded-md transition-colors', on ? 'bg-brand-50 text-brand-700 dark:bg-brand-500/10 dark:text-brand-300' : 'text-content-subtle hover:text-content')}>
      {children}
    </button>
  )
}

function Select({ value, onChange, options, title }: { value: string; onChange(v: string): void; options: Array<[string, string]>; title: string }) {
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} title={title} aria-label={title} className="h-8 rounded-lg border border-edge-default bg-surface-raised px-2 text-[11px] text-content-muted focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-400/20">
      {options.map(([v, label]) => (
        <option key={v} value={v}>{label}</option>
      ))}
    </select>
  )
}

function AppDetail({ app: a, onClose }: { app: argocd.Application; onClose(): void }) {
  const name = a.metadata.name
  const width = useDrawerWidth('deliver.argo-app', { base: 'max-w-3xl' })
  const sync = useSyncApplication()
  const rollback = useRollbackApplication()
  const refresh = useRefreshApplication()
  const terminate = useTerminateOperation()
  const del = useDeleteApplication()
  const toast = useToast()
  const appNs = a.metadata.namespace || 'argocd'
  const canPatch = useCan(argoAppCheck('patch', appNs, name))
  const canDelete = useCan(argoAppCheck('delete', appNs, name))
  const resources = useAppResources(name)
  const history = useAppHistory(name)
  const [opts, setOpts] = useState<SyncOptions>({ prune: false, dryRun: false, force: false })
  const [confirmDelete, setConfirmDelete] = useState<null | { cascade: boolean }>(null)
  const running = a.status.operationState?.phase === 'Running'
  /** Runs one action with its toast; resolves to the error message, or null when it worked. */
  const run = async (label: string, fn: () => Promise<unknown>, after?: () => void): Promise<string | null> => {
    try {
      await fn()
      toast.success(label)
      after?.()
      return null
    } catch (e) {
      const msg = e instanceof Error ? e.message : `${label} failed`
      toast.error(msg)
      return msg
    }
  }

  // Esc via the shared overlay stack: only the topmost overlay closes, and the page behind stops scrolling.
  useOverlayDismiss(true, onClose)

  // Adhar AI — the same buttons as this drawer, behind the same RBAC answers.
  useAssistReadable('The Argo CD application open in the Deliver drawer (sync, health, source, last operation, deployment history)', {
    ...argoAppFacts(a, history.data),
    canSync: canPatch,
    canDelete,
  })
  useAssistAction<{ prune?: boolean; dryRun?: boolean; force?: boolean }>({
    name: 'sync_argocd_app',
    title: 'Sync application',
    description: `Sync the Argo CD application "${name}" (open in the drawer) to its target revision ${a.spec.source.targetRevision || 'HEAD'}. Options as in the drawer's Sync panel: prune deletes resources no longer in Git, dryRun applies nothing, force replaces resources that fail to apply.`,
    parameters: {
      type: 'object',
      properties: {
        prune: { type: 'boolean', description: 'Delete managed resources that are no longer in Git' },
        dryRun: { type: 'boolean', description: 'Preview only; apply nothing' },
        force: { type: 'boolean', description: 'Delete and re-create resources that fail to apply' },
      },
    },
    risk: 'write',
    riskFor: (o) => argoSyncRisk(o),
    summarize: (o) => argoSyncSummary(a, o),
    handler: async (o) => {
      const options: SyncOptions = { prune: Boolean(o.prune), dryRun: Boolean(o.dryRun), force: Boolean(o.force) }
      const err = await run(options.dryRun ? 'Dry-run completed — no changes applied.' : 'Sync requested.', () => sync.mutateAsync({ name, options }))
      return err ? { error: err } : { ok: true, application: name, ...options }
    },
  }, canPatch)
  useAssistAction<{ hard?: boolean }>({
    name: 'refresh_argocd_app',
    title: 'Refresh application',
    description: `Refresh the Argo CD application "${name}": re-compare it with Git. hard=true also drops Argo CD's cached manifests (use when a change in Git is not being picked up).`,
    parameters: { type: 'object', properties: { hard: { type: 'boolean', description: 'Hard refresh — drop the manifest cache' } } },
    risk: argoRefreshRisk(a),
    summarize: ({ hard }) => argoRefreshSummary(a, Boolean(hard)),
    handler: async ({ hard }) => {
      const err = await run(hard ? 'Hard refresh requested — manifest cache dropped.' : 'Refresh requested.', () => refresh.mutateAsync({ name, hard: Boolean(hard) }))
      return err ? { error: err } : { ok: true, application: name, hard: Boolean(hard) }
    },
  }, canPatch)
  useAssistAction({
    name: 'terminate_argocd_operation',
    title: 'Terminate operation',
    description: `Terminate the sync/rollback operation running on the Argo CD application "${name}".`,
    risk: 'write',
    summarize: () => `Stop the ${a.status.operationState?.revision ? `sync to ${a.status.operationState.revision.slice(0, 8)}` : 'operation'} running on ${name}; resources already applied stay as they are.`,
    handler: async () => {
      const err = await run('Operation terminated.', () => terminate.mutateAsync({ name }))
      return err ? { error: err } : { ok: true, application: name }
    },
  }, canPatch && running)
  useAssistAction<{ id: number }>({
    name: 'rollback_argocd_app',
    title: 'Roll back application',
    description: `Roll the Argo CD application "${name}" back to an earlier entry of its deployment history (the readable lists the ids).`,
    parameters: { type: 'object', properties: { id: { type: 'integer', description: 'Deployment history id' } }, required: ['id'] },
    risk: 'write',
    summarize: ({ id }) => {
      const h = history.data?.find((x) => x.id === Number(id))
      const rev = h ? `${h.revision.slice(0, 10)}${h.deployedAt ? `, deployed ${formatRelative(h.deployedAt)}` : ''}` : `history entry ${id}`
      return `Roll ${name} back to ${rev}.${a.spec.syncPolicy.automated ? ' It auto-syncs, so Argo CD may refuse until auto-sync is turned off.' : ''}`
    },
    handler: async ({ id }) => {
      const h = history.data?.find((x) => x.id === Number(id))
      if (!h) return { error: `no deployment history entry ${id} for ${name}` }
      if (h.current) return { error: `entry ${id} is what ${name} runs now` }
      const err = await run(`Rollback to ${h.revision.slice(0, 10)} requested.`, () => rollback.mutateAsync({ name, id: h.id }))
      return err ? { error: err } : { ok: true, application: name, rolledBackTo: h.revision }
    },
  }, canPatch)
  useAssistAction<{ cascade?: boolean }>({
    name: 'delete_argocd_app',
    title: 'Delete application',
    description: `Delete the Argo CD application "${name}". cascade (default true) also deletes every resource it manages; cascade=false removes only the Application and leaves the resources running, orphaned.`,
    parameters: { type: 'object', properties: { cascade: { type: 'boolean', description: 'Also delete the managed resources (default true)' } } },
    risk: 'destructive',
    summarize: ({ cascade }) =>
      cascade === false
        ? `Delete the Application ${name}; its ${a.status.resources.total} resources in ${a.spec.destination.namespace || 'the cluster'} stay, no longer managed.`
        : `Delete ${name} and the ${a.status.resources.total} resources it manages in ${a.spec.destination.namespace || 'the cluster'}.`,
    handler: async ({ cascade }) => {
      const c = cascade !== false
      const err = await run(`Deleting ${name}…`, () => del.mutateAsync({ name, cascade: c }), onClose)
      return err ? { error: err } : { ok: true, deleted: name, cascade: c }
    },
  }, canDelete)

  if (typeof document === 'undefined') return null

  const nodes = resources.data ?? []
  const outOfSync = countTree(nodes, (n) => n.syncStatus === 'OutOfSync')
  const unhealthy = countTree(nodes, (n) => n.health === 'Degraded' || n.health === 'Missing')

  return createPortal(
    <div className="fixed inset-0 z-[60] flex justify-end" role="dialog" aria-modal="true">
      <button
        type="button"
        aria-label="Close"
        className="absolute inset-0 bg-scrim/40 backdrop-blur-[2px]"
        onClick={onClose}
      />
      <aside className={cn('relative flex h-full w-full flex-col overflow-hidden border-l border-edge-default bg-surface-canvas shadow-xl', width.className)}>
        <header className="border-b border-edge-default bg-surface-raised px-6 py-4">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-content-subtle">
                ArgoCD application · {a.spec.project}
              </div>
              <h2 className="mt-1 truncate text-lg font-semibold tracking-tight text-content">
                {name}
              </h2>
              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                <StatusBadge kind={SYNC_KIND[a.status.sync.status] ?? 'unknown'}>{a.status.sync.status === 'OutOfSync' ? 'Out of sync' : a.status.sync.status}</StatusBadge>
                <StatusBadge kind={HEALTH_KIND[a.status.health.status] ?? 'unknown'}>{a.status.health.status}</StatusBadge>
                <span className="rounded-full bg-surface-sunken px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-content-muted">
                  {a.spec.syncPolicy.automated ? `auto-sync${a.spec.syncPolicy.automated.selfHeal ? ' · self-heal' : ''}${a.spec.syncPolicy.automated.prune ? ' · prune' : ''}` : 'manual sync'}
                </span>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <DrawerWidenButton wide={width.wide} onToggle={width.toggle} />
              <button
                type="button"
                onClick={onClose}
                aria-label="Close"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-content-subtle hover:bg-surface-sunken hover:text-content"
              >
                <IconClose />
              </button>
            </div>
          </div>
          {/* actions — title/description left, buttons right; hidden without RBAC */}
          {canPatch || canDelete ? (
          <div className="mt-3 flex flex-wrap items-center justify-end gap-1.5">
            {running && canPatch ? (
              <Button size="sm" variant="secondary" onClick={() => run('Operation terminated.', () => terminate.mutateAsync({ name }))} loading={terminate.isPending} leading={<IconStop />}>
                Terminate operation
              </Button>
            ) : null}
            {canPatch ? (
              <>
                <Button size="sm" variant="secondary" onClick={() => run('Refresh requested.', () => refresh.mutateAsync({ name }))} loading={refresh.isPending && !refresh.variables?.hard} leading={<IconRefresh />}>
                  Refresh
                </Button>
                <Button size="sm" variant="secondary" onClick={() => run('Hard refresh requested — manifest cache dropped.', () => refresh.mutateAsync({ name, hard: true }))} loading={refresh.isPending && !!refresh.variables?.hard}>
                  Hard refresh
                </Button>
              </>
            ) : null}
            {canDelete ? (
              <Button size="sm" variant="secondary" onClick={() => setConfirmDelete({ cascade: true })} leading={<IconTrash />}>
                Delete
              </Button>
            ) : null}
          </div>
          ) : null}
          {confirmDelete && canDelete ? (
            <div className="mt-3 rounded-xl bg-rose-50/40 p-3 text-[12px] dark:bg-rose-500/10">
              <div className="font-semibold text-rose-800 dark:text-rose-200">Delete {name}?</div>
              <p className="mt-0.5 text-content-muted">
                With cascade, ArgoCD also deletes the {a.status.resources.total} resources it manages in {a.spec.destination.namespace || 'the cluster'}. Without cascade the Application is removed and the resources stay (orphaned).
              </p>
              <label className="mt-2 flex items-center gap-2 text-content">
                <Checkbox checked={confirmDelete.cascade} onChange={() => setConfirmDelete({ cascade: !confirmDelete.cascade })} /> Cascade — delete managed resources too
              </label>
              <div className="mt-2 flex justify-end gap-1.5">
                <Button size="sm" variant="secondary" onClick={() => setConfirmDelete(null)}>Cancel</Button>
                <Button size="sm" variant="danger" onClick={() => run(`Deleting ${name}…`, () => del.mutateAsync({ name, cascade: confirmDelete.cascade }), onClose)} loading={del.isPending}>
                  Delete application
                </Button>
              </div>
            </div>
          ) : null}
        </header>

        <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5">
          <Card>
            <CardBody className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Tile label="Sync" value={a.status.sync.status} />
              <Tile label="Health" value={a.status.health.status} />
              <Tile label="Out of sync" value={outOfSync} />
              <Tile label="Unhealthy" value={unhealthy} />
            </CardBody>
          </Card>

          {a.status.operationState ? (
            <Card className={cn(a.status.operationState.phase === 'Failed' || a.status.operationState.phase === 'Error' ? 'border-transparent bg-rose-50/30 dark:bg-rose-500/10' : '')}>
              <CardHeader>
                <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-brand-700 dark:text-brand-300">Last operation</div>
              </CardHeader>
              <CardBody className="space-y-1.5 text-[12px]">
                <Row label="Phase" value={a.status.operationState.phase} />
                {a.status.operationState.initiatedBy ? <Row label="Initiated by" value={a.status.operationState.initiatedBy} /> : null}
                {a.status.operationState.revision ? <Row label="Revision" value={a.status.operationState.revision} mono /> : null}
                {a.status.operationState.startedAt ? <Row label="Started" value={formatAbsolute(a.status.operationState.startedAt)} /> : null}
                {a.status.operationState.finishedAt ? <Row label="Finished" value={formatAbsolute(a.status.operationState.finishedAt)} /> : null}
                {a.status.operationState.message ? <p className="pt-1 text-content">{a.status.operationState.message}</p> : null}
              </CardBody>
            </Card>
          ) : null}

          {a.status.conditions.length ? (
            <Card className="border-transparent bg-rose-50/30 dark:bg-rose-500/10">
              <CardHeader>
                <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-rose-700 dark:text-rose-300">Conditions</div>
              </CardHeader>
              <CardBody className="space-y-2 text-[12px]">
                {a.status.conditions.map((c, i) => (
                  <div key={i}>
                    <div className="font-semibold text-content">{c.type}{c.lastTransitionTime ? <span className="ml-2 font-normal text-content-subtle">{formatRelative(c.lastTransitionTime)}</span> : null}</div>
                    {c.message ? <p className="break-words text-content-muted">{c.message}</p> : null}
                  </div>
                ))}
              </CardBody>
            </Card>
          ) : null}

          {a.status.images.length ? (
            <Card>
              <CardHeader>
                <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-brand-700 dark:text-brand-300">Images ({a.status.images.length})</div>
              </CardHeader>
              <CardBody>
                <ul className="space-y-1 font-mono text-[11px] text-content-muted">
                  {a.status.images.map((img) => (
                    <li key={img} className="truncate" title={img}>{img}</li>
                  ))}
                </ul>
              </CardBody>
            </Card>
          ) : null}

          {/* ── Sync with options ── */}
          {canPatch ? (
          <SyncPanel
            appSynced={a.status.sync.status === 'Synced'}
            opts={opts}
            onChange={setOpts}
            // Label captured at click time: the options can change while the
            // request is in flight and the toast must describe what was sent.
            onSync={() => run(opts.dryRun ? 'Dry-run completed — no changes applied.' : 'Sync requested.', () => sync.mutateAsync({ name, options: opts }))}
            busy={sync.isPending}
          />
          ) : null}

          {/* ── Managed resources tree ── */}
          <Card>
            <CardHeader>
              <div className="flex items-center justify-between">
                <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-brand-700 dark:text-brand-300">
                  Managed resources
                </div>
                {resources.data ? (
                  <span className="text-[11px] text-content-subtle">
                    {countTree(nodes, () => true)} resources
                  </span>
                ) : null}
              </div>
            </CardHeader>
            <CardBody>
              {resources.isLoading ? (
                <div className="flex items-center gap-2 text-sm text-content-muted">
                  <Spinner size={14} /> Loading resource tree…
                </div>
              ) : resources.isError ? (
                // An unreadable tree is not an empty one — say so, with a retry.
                <EmptyState bare compact tone="error" title="Couldn't read the resource tree" description={errMessage(resources.error)} action={<Button size="sm" variant="secondary" onClick={() => void resources.refetch()}>Retry</Button>} />
              ) : nodes.length === 0 ? (
                <EmptyState bare compact title="No managed resources" description="Argo CD reports nothing under this application yet." />
              ) : (
                <ul className="space-y-0.5">
                  {nodes.map((n) => (
                    <ResourceRow key={n.uid} node={n} depth={0} />
                  ))}
                </ul>
              )}
            </CardBody>
          </Card>

          {/* ── History + rollback ── */}
          <Card>
            <CardHeader>
              <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-brand-700 dark:text-brand-300">
                Deployment history
              </div>
            </CardHeader>
            <CardBody>
              {history.isLoading ? (
                <div className="flex items-center gap-2 text-sm text-content-muted">
                  <Spinner size={14} /> Loading history…
                </div>
              ) : history.isError ? (
                <EmptyState bare compact tone="error" title="Couldn't read the deployment history" description={errMessage(history.error)} action={<Button size="sm" variant="secondary" onClick={() => void history.refetch()}>Retry</Button>} />
              ) : (history.data ?? []).length === 0 ? (
                <EmptyState bare compact title="No deployment history" description="Each sync adds an entry here once it completes." />
              ) : (
                <ol className="space-y-2">
                  {(history.data ?? []).map((h) => (
                    <HistoryRow
                      key={h.id}
                      entry={h}
                      onRollback={canPatch ? () => run(`Rollback to ${h.revision.slice(0, 10)} requested.`, () => rollback.mutateAsync({ name, id: h.id })) : undefined}
                      busy={rollback.isPending && rollback.variables?.id === h.id}
                      disabled={rollback.isPending}
                    />
                  ))}
                </ol>
              )}
            </CardBody>
          </Card>

          <Card>
            <CardHeader>
              <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-brand-700 dark:text-brand-300">
                Source & destination
              </div>
            </CardHeader>
            <CardBody className="space-y-1.5 text-[12px]">
              <Row label="Repo" value={a.spec.source.repoURL} mono />
              <Row label="Path" value={a.spec.source.path ?? '—'} mono />
              <Row label="Revision" value={a.spec.source.targetRevision ?? 'HEAD'} mono />
              {a.status.sync.revision ? (
                <Row label="Resolved" value={a.status.sync.revision} mono />
              ) : null}
              <Row label="Cluster" value={a.spec.destination.server} mono />
              <Row label="Namespace" value={a.spec.destination.namespace} mono />
            </CardBody>
          </Card>

          {a.status.health.message ? (
            <Card className="border-transparent bg-rose-50/30 dark:bg-rose-500/10">
              <CardHeader>
                <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-rose-700 dark:text-rose-300">
                  Health message
                </div>
              </CardHeader>
              <CardBody>
                <p className="text-sm text-content">{a.status.health.message}</p>
              </CardBody>
            </Card>
          ) : null}
        </div>
      </aside>
    </div>,
    document.body,
  )
}

/* ── Sync-with-options panel ── */
function SyncPanel({
  appSynced,
  opts,
  onChange,
  onSync,
  busy,
}: {
  appSynced: boolean
  opts: SyncOptions
  onChange(o: SyncOptions): void
  onSync(): void
  busy: boolean
}) {
  return (
    <Card>
      <CardHeader>
        <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-brand-700 dark:text-brand-300">
          Sync
        </div>
      </CardHeader>
      <CardBody className="space-y-3">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <Checkbox
            label="Prune"
            description="Delete resources not in Git"
            checked={opts.prune}
            onChange={(e) => onChange({ ...opts, prune: e.target.checked })}
          />
          <Checkbox
            label="Dry-run"
            description="Preview, apply nothing"
            checked={opts.dryRun}
            onChange={(e) => onChange({ ...opts, dryRun: e.target.checked })}
          />
          <Checkbox
            label="Force"
            description="Replace instead of apply"
            checked={opts.force}
            onChange={(e) => onChange({ ...opts, force: e.target.checked })}
          />
        </div>
        <div className="flex items-center gap-3">
          <Button size="sm" variant="primary" onClick={onSync} loading={busy} leading={<IconSync />}>
            {opts.dryRun ? 'Dry-run sync' : 'Synchronize'}
          </Button>
          {appSynced && !opts.dryRun ? (
            <span className="text-[11px] text-content-subtle">
              App is already in sync — this re-applies the manifests.
            </span>
          ) : null}
        </div>
      </CardBody>
    </Card>
  )
}

/* ── One row of the managed-resource tree (recursive) ── */
function ResourceRow({ node, depth }: { node: ResourceNode; depth: number }) {
  return (
    <>
      <li
        className="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-surface-sunken/60"
        style={{ paddingLeft: `${depth * 16 + 8}px` }}
      >
        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-surface-sunken text-[9px] font-bold uppercase text-content-subtle">
          {kindAbbr(node.kind)}
        </span>
        <span className="truncate text-[12px] font-medium text-content">{node.name}</span>
        <span className="truncate text-[11px] text-content-subtle">{node.kind}</span>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {node.syncStatus ? (
            <StatusBadge kind={SYNC_KIND[node.syncStatus] ?? 'unknown'}>
              {node.syncStatus}
            </StatusBadge>
          ) : null}
          <StatusBadge kind={HEALTH_KIND[node.health] ?? 'unknown'}>{node.health}</StatusBadge>
        </div>
      </li>
      {node.message ? (
        <li
          className="text-[11px] text-rose-700 dark:text-rose-300"
          style={{ paddingLeft: `${depth * 16 + 36}px` }}
        >
          {node.message}
        </li>
      ) : null}
      {node.children?.map((c) => (
        <ResourceRow key={c.uid} node={c} depth={depth + 1} />
      ))}
    </>
  )
}

/* ── One row of the deployment history with a rollback action ── */
function HistoryRow({
  entry: h,
  onRollback,
  busy,
  disabled,
}: {
  entry: RevisionHistoryEntry
  /** Absent when the user may not patch the Application — the row is read-only. */
  onRollback?: () => void
  busy: boolean
  disabled: boolean
}) {
  // Rolling back redeploys an older revision onto the live cluster, so the
  // first click only arms the action.
  const [armed, setArmed] = useState(false)
  return (
    <li
      className={cn(
        'flex items-center gap-3 rounded-lg border p-2.5',
        h.current ? 'border-transparent bg-brand-50/40 dark:bg-brand-500/10' : 'border-edge-subtle bg-surface-raised',
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="font-mono text-[11px] font-semibold text-content">
            {h.revision.slice(0, 10)}
          </span>
          {h.current ? (
            <StatusBadge kind="healthy">current</StatusBadge>
          ) : null}
        </div>
        <div className="truncate text-[12px] text-content">{h.message}</div>
        <div className="text-[11px] text-content-subtle">
          {h.author} · {formatRelative(h.deployedAt)} · {formatAbsolute(h.deployedAt)}
        </div>
      </div>
      {!onRollback ? null : armed ? (
        <div className="flex shrink-0 items-center gap-1">
          <Button size="xs" variant="ghost" onClick={() => setArmed(false)}>Cancel</Button>
          <Button
            size="xs"
            variant="danger"
            onClick={() => {
              setArmed(false)
              onRollback()
            }}
            disabled={disabled}
            leading={<IconRollback />}
          >
            Confirm rollback
          </Button>
        </div>
      ) : (
        <Button
          size="xs"
          variant="secondary"
          onClick={() => setArmed(true)}
          loading={busy}
          disabled={disabled || h.current}
          leading={<IconRollback />}
        >
          Rollback
        </Button>
      )}
    </li>
  )
}

function countTree(nodes: ResourceNode[], pred: (n: ResourceNode) => boolean): number {
  let n = 0
  for (const node of nodes) {
    if (pred(node)) n++
    if (node.children) n += countTree(node.children, pred)
  }
  return n
}

function kindAbbr(kind: string): string {
  return kind.replace(/[a-z]/g, '').slice(0, 3) || kind.slice(0, 2).toUpperCase()
}

function Tile({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="rounded-lg border border-edge-subtle bg-surface-sunken/40 p-3">
      <div className="text-base font-semibold tabular-nums text-content">{value}</div>
      <div className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">
        {label}
      </div>
    </div>
  )
}

function Row({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-content-subtle">{label}</span>
      <span className={`min-w-0 truncate ${mono ? 'font-mono' : ''} text-content`}>{value}</span>
    </div>
  )
}

function SearchInput({
  value,
  onChange,
  placeholder,
}: {
  value: string
  onChange(v: string): void
  placeholder: string
}) {
  return (
    <div className="relative">
      <span className="pointer-events-none absolute inset-y-0 left-2 flex items-center text-content-subtle">
        <IconSearch />
      </span>
      <input
        type="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="block h-8 w-full rounded-lg border border-edge-default bg-surface-raised pl-7 pr-2 text-[12px] text-content placeholder:text-content-subtle focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-400/20"
      />
    </div>
  )
}

function IconSync() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="23 4 23 10 17 10" />
      <polyline points="1 20 1 14 7 14" />
      <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
    </svg>
  )
}
function IconSearch() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  )
}
function IconRollback() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 7v6h6" />
      <path d="M3.51 13a9 9 0 1 0 2.13-9.36L3 7" />
    </svg>
  )
}
function IconRefresh() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8" />
      <path d="M21 3v5h-5" />
    </svg>
  )
}
function IconStop() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <rect x="6" y="6" width="12" height="12" rx="2" />
    </svg>
  )
}
function IconMore() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <circle cx="5" cy="12" r="2" /><circle cx="12" cy="12" r="2" /><circle cx="19" cy="12" r="2" />
    </svg>
  )
}
function IconBolt() {
  return (
    <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d="M13 2 3 14h7l-1 8 10-12h-7z" />
    </svg>
  )
}
function IconSource() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 text-content-subtle" aria-hidden>
      <circle cx="18" cy="18" r="3" />
      <circle cx="6" cy="6" r="3" />
      <path d="M6 9v6a3 3 0 0 0 3 3h6" />
    </svg>
  )
}

function IconGrid() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
      <rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" />
    </svg>
  )
}
function IconList() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
      <path d="M4 6h16M4 12h16M4 18h16" />
    </svg>
  )
}
function IconTrash() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" /><path d="M10 11v6M14 11v6" />
    </svg>
  )
}
function IconClose() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  )
}

export default ArgoApps

function errMessage(e: unknown): string {
  return e instanceof Error && e.message ? e.message : String(e ?? 'Unknown error')
}
