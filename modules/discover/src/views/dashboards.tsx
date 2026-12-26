import { useEffect, useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
  Button,
  EmptyState,
  type Facet,
  type FacetValues,
  FilterBar,
  GrafanaIcon,
  Modal,
  PageActions,
  Spinner,
  useToast,
  useToolPublicUrl,
} from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import {
  groupLibrary,
  isGoldenBoard,
  normalizePanels,
  parseImport,
  readBoardUrl,
  type SearchHit,
  tagCounts,
  writeBoardUrl,
} from '../data/grafana-board.ts'
import { getJson, useGrafanaFolders, useGrafanaLibrary, useImportDashboard, useStarDashboard } from '../data/grafana.ts'
import { GrafanaBoard } from './grafana-board.tsx'
import { LoadingCard, SourceError } from './states.tsx'

/**
 * Grafana boards — the dashboard library plus a native board renderer.
 *
 * The library is Grafana's own search (`/api/search?type=dash-db`, through the
 * console BFF): folders, tags and stars exactly as Grafana has them. Opening a
 * board renders it in the console (see `grafana-board.tsx`) because the
 * platform's Grafana refuses to be framed. `?board=<uid>` deep-links straight
 * to a board, with `from`, `to` and `var-*` alongside.
 */
export function Dashboards() {
  const grafanaBase = useToolPublicUrl('grafana')
  const [board, setBoard] = useState<string | null>(() =>
    typeof location !== 'undefined' ? readBoardUrl(location.search).board ?? null : null,
  )
  const lib = useGrafanaLibrary()
  // Bumped on every history navigation so a board link to the same board
  // with other variables (a table drill-down) re-reads the URL.
  const [navKey, setNavKey] = useState(0)

  // Back/forward and links that change `?board=` while mounted.
  useEffect(() => {
    const sync = () => {
      setBoard(readBoardUrl(location.search).board ?? null)
      setNavKey((k) => k + 1)
    }
    globalThis.addEventListener('popstate', sync); globalThis.addEventListener('adhar:locationchange', sync)
    return () => (globalThis.removeEventListener('popstate', sync), globalThis.removeEventListener('adhar:locationchange', sync))
  }, [])

  const open = (uid: string | null) => {
    setBoard(uid)
    if (typeof location === 'undefined') return
    const next = writeBoardUrl(location.search, { board: uid ?? undefined, vars: {} })
    // A new history entry per opened board so Back returns to the library.
    if (uid) history.pushState(history.state, '', `${location.pathname}${next}`)
    else history.replaceState(history.state, '', `${location.pathname}${next}`)
  }

  if (board) {
    const hit = lib.data?.find((h) => h.uid === board)
    return <GrafanaBoard key={`${board}:${navKey}`} uid={board} grafanaBase={grafanaBase} starred={hit?.isStarred} onBack={() => open(null)} />
  }
  return <Library lib={lib} grafanaBase={grafanaBase} onOpen={open} />
}

function Library({
  lib,
  grafanaBase,
  onOpen,
}: {
  lib: ReturnType<typeof useGrafanaLibrary>
  grafanaBase: string
  onOpen(uid: string): void
}) {
  const [query, setQuery] = useState('')
  const [tags, setTags] = useState<string[]>([])
  const [folder, setFolder] = useState('')
  const [starredOnly, setStarredOnly] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const star = useStarDashboard()
  const toast = useToast()
  const hits = lib.data ?? []

  const groups = useMemo(() => groupLibrary(hits, { query, tags, starredOnly, folder: folder || undefined }), [hits, query, tags, starredOnly, folder])
  const allTags = useMemo(() => tagCounts(hits), [hits])
  const golden = useMemo(() => hits.filter(isGoldenBoard).slice(0, 6), [hits])
  const starredCount = useMemo(() => hits.filter((h) => h.isStarred).length, [hits])
  // Folder and tag facets for the bar's Filters popover, each with its count.
  const facets = useMemo<Facet[]>(() => {
    const byFolder = new Map<string, number>()
    for (const h of hits) {
      const f = h.folderTitle || 'General'
      byFolder.set(f, (byFolder.get(f) ?? 0) + 1)
    }
    return [
      {
        id: 'folder',
        label: 'Folder',
        kind: 'single',
        options: [...byFolder].sort(([a], [b]) => a.localeCompare(b)).map(([value, count]) => ({ value, count })),
      },
      { id: 'tag', label: 'Tags', kind: 'multi', collapsible: true, options: allTags.map(([value, count]) => ({ value, count })) },
    ]
  }, [hits, allTags])
  const facetValues = useMemo<FacetValues>(() => ({ folder: folder ? [folder] : [], tag: tags }), [folder, tags])
  const matchCount = groups.filter((g) => !g.folder.startsWith('★')).reduce((n, g) => n + g.items.length, 0)
  const searching = !!(query || tags.length || folder || starredOnly)
  const clearAll = () => {
    setQuery('')
    setTags([])
    setFolder('')
    setStarredOnly(false)
  }

  if (lib.isLoading) return <LoadingCard label="Loading Grafana dashboards…" />
  if (lib.isError) {
    return <SourceError tool="Grafana" error={lib.error} onRetry={() => lib.refetch()} icon={<GrafanaIcon size={20} />} />
  }

  const toggleTag = (t: string) => setTags((cur) => (cur.includes(t) ? cur.filter((x) => x !== t) : [...cur, t]))
  const toggleStar = (h: SearchHit) =>
    star.mutate(
      { uid: h.uid, star: !h.isStarred },
      {
        onSuccess: () => toast.success(h.isStarred ? `Unstarred “${h.title}”` : `Starred “${h.title}”`),
        onError: (e) => toast.error('Grafana refused the star', { description: (e as Error).message }),
      },
    )

  return (
    <div className="space-y-4">
      {/* One bar: search, folder + tag filters (with their chips), starred,
          and the match count. The page's actions are in the header. */}
      {hits.length ? (
        <FilterBar
          search={{
            value: query,
            onChange: setQuery,
            placeholder: `Search ${hits.length} dashboards by title, folder or tag…`,
            label: 'Search dashboards',
          }}
          facets={facets}
          values={facetValues}
          onValuesChange={(v) => {
            setFolder(v.folder?.[0] ?? '')
            setTags(v.tag ?? [])
          }}
          summary={searching ? `${matchCount} of ${hits.length} dashboards` : `${hits.length} dashboards`}
          actions={
            <button
              type="button"
              onClick={() => setStarredOnly((s) => !s)}
              aria-pressed={starredOnly}
              title={starredOnly ? 'Show every dashboard' : 'Show only starred dashboards'}
              className={cn(
                'inline-flex h-9 items-center gap-1.5 rounded-md border px-3 text-[13px] font-medium transition-colors',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/50',
                starredOnly
                  ? 'border-transparent bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-300'
                  : 'border-edge-default bg-surface-raised text-content hover:border-edge-strong hover:bg-surface-sunken',
              )}
            >
              <StarIcon filled={starredOnly} />
              Starred
              <span className={cn('tabular-nums text-[11px]', starredOnly ? 'text-amber-700/70 dark:text-amber-300/70' : 'text-content-subtle')}>
                {starredCount}
              </span>
            </button>
          }
        />
      ) : null}
      <PageActions>
        <Button variant="secondary" onClick={() => setImportOpen(true)}>Import JSON</Button>
        {grafanaBase ? (
          <a
            href={grafanaBase}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-9 shrink-0 items-center gap-2 whitespace-nowrap rounded-md border border-edge-default bg-surface-raised px-4 text-sm font-medium text-content transition-colors hover:bg-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40"
          >
            <GrafanaIcon size={14} /> Open Grafana ↗
          </a>
        ) : null}
      </PageActions>

      {!searching && golden.length ? (
        <section className="space-y-2">
          <h3 className="text-[11px] font-semibold uppercase tracking-wider text-content-subtle">Golden signals</h3>
          <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {golden.map((h) => <BoardCard key={h.uid} hit={h} onOpen={onOpen} onStar={toggleStar} activeTags={tags} onTag={toggleTag} emphasis />)}
          </div>
        </section>
      ) : null}

      {hits.length === 0 ? (
        <EmptyState
          icon={<GrafanaIcon size={20} />}
          title="Grafana has no dashboards yet"
          description="Grafana answered, but its search returned nothing for the console’s account. Import a dashboard JSON, or provision boards through the platform’s Grafana sidecar."
          action={<Button size="sm" variant="primary" onClick={() => setImportOpen(true)}>Import JSON</Button>}
        />
      ) : matchCount === 0 ? (
        <EmptyState
          compact
          title={starredOnly && !starredCount ? 'No starred dashboards yet' : 'No dashboards match'}
          description={starredOnly && !starredCount ? 'Star a dashboard from its card to keep it here.' : 'Try a different search, folder or tag.'}
          action={<Button size="sm" variant="secondary" onClick={clearAll}>Show all dashboards</Button>}
        />
      ) : (
        <div className="space-y-4">
          {groups.map((g) => {
            const isCollapsed = collapsed[g.folder] ?? false
            return (
              <section key={g.folder} className="space-y-2">
                <button
                  type="button"
                  onClick={() => setCollapsed((c) => ({ ...c, [g.folder]: !isCollapsed }))}
                  className="flex w-full items-center gap-2 text-left"
                  aria-expanded={!isCollapsed}
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden className={cn('shrink-0 text-content-subtle transition-transform duration-150', isCollapsed ? '' : 'rotate-90')}><path d="m9 6 6 6-6 6" /></svg>
                  <span className="text-sm font-semibold text-content">{g.folder}</span>
                  <span className="rounded-full bg-surface-sunken px-1.5 py-px font-mono text-[10px] tabular-nums text-content-muted">{g.items.length}</span>
                  <span aria-hidden className="h-px flex-1 bg-edge-subtle" />
                </button>
                {isCollapsed ? null : (
                  <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
                    {g.items.map((h) => <BoardCard key={`${g.folder}-${h.uid}`} hit={h} onOpen={onOpen} onStar={toggleStar} activeTags={tags} onTag={toggleTag} />)}
                  </div>
                )}
              </section>
            )
          })}
        </div>
      )}

      <ImportModal open={importOpen} onClose={() => setImportOpen(false)} onOpenBoard={onOpen} />
    </div>
  )
}

interface DashSummary {
  panels: number
  rows: number
  types: Array<[string, number]>
  variables: string[]
}

function BoardCard({ hit, onOpen, onStar, activeTags, onTag }: {
  hit: SearchHit
  onOpen(uid: string): void
  onStar(h: SearchHit): void
  /** Tags filtering the library now: their chips on the card read as on. */
  activeTags: string[]
  /** A tag chip toggles that tag in the library's filter. */
  onTag(tag: string): void
  emphasis?: boolean
}) {
  const qc = useQueryClient()
  const [summary, setSummary] = useState<DashSummary | null>(null)
  // Panel summary on hover — the dashboard JSON is prefetched into the same
  // cache the board renderer reads, so opening the board is instant.
  const prefetch = () => {
    if (summary) return
    qc.fetchQuery({
      queryKey: ['grafana', 'dashboard', hit.uid],
      queryFn: () => getJson(`/api/svc/grafana/api/dashboards/uid/${encodeURIComponent(hit.uid)}`),
      staleTime: 5 * 60_000,
    }).then((res) => {
      const d = (res as { dashboard?: Parameters<typeof normalizePanels>[0] }).dashboard
      if (!d) return
      const flat = normalizePanels(d).flatMap((p) => (p.type === 'row' ? [p, ...(p.panels ?? [])] : [p]))
      const types = new Map<string, number>()
      for (const p of flat) if (p.type !== 'row') types.set(p.type, (types.get(p.type) ?? 0) + 1)
      setSummary({
        panels: flat.filter((p) => p.type !== 'row').length,
        rows: flat.filter((p) => p.type === 'row').length,
        types: [...types.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3),
        variables: (d.templating?.list ?? []).filter((v) => (v.hide ?? 0) < 2).map((v) => v.label || v.name).slice(0, 4),
      })
    }).catch(() => {})
  }
  return (
    <div
      onMouseEnter={prefetch}
      onFocus={prefetch}
      className={cn(
        'group relative flex flex-col rounded-xl bg-surface-raised p-4 shadow-sm',
      )}
    >
      <button type="button" onClick={() => onOpen(hit.uid)} className="absolute inset-0 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40" aria-label={`Open ${hit.title}`} />
      <div className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-brand-500/10 text-brand-600 dark:text-brand-300"><BoardIcon /></span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-content" title={hit.title}>{hit.title}</div>
          <div className="truncate text-xs text-content-muted">{hit.folderTitle || 'General'}</div>
        </div>
        <button
          type="button"
          onClick={() => onStar(hit)}
          aria-pressed={!!hit.isStarred}
          title={hit.isStarred ? 'Unstar' : 'Star'}
          aria-label={`${hit.isStarred ? 'Unstar' : 'Star'} ${hit.title}`}
          className={cn('relative z-10 text-sm leading-none', hit.isStarred ? 'text-amber-500' : 'text-content-subtle opacity-0 group-hover:opacity-100 focus:opacity-100 hover:text-content')}
        >
          {hit.isStarred ? '★' : '☆'}
        </button>
      </div>
      {hit.tags.length ? (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {hit.tags.slice(0, 5).map((t) => {
            const on = activeTags.includes(t)
            return (
              <button
                key={t}
                type="button"
                onClick={() => onTag(t)}
                aria-pressed={on}
                title={on ? `Stop filtering by ${t}` : `Show dashboards tagged ${t}`}
                className={cn(
                  'relative z-10 rounded-full px-2 py-0.5 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40',
                  on ? 'bg-brand-600 text-white' : 'bg-surface-sunken text-content-muted hover:text-content',
                )}
              >
                {t}
              </button>
            )
          })}
        </div>
      ) : null}
      {summary ? (
        <div className="mt-3 border-t border-edge-subtle pt-2.5 text-[11px] leading-snug text-content-subtle">
          {summary.panels} panels{summary.rows ? ` · ${summary.rows} rows` : ''}
          {summary.types.length ? ` · ${summary.types.map(([t, n]) => `${n} ${t}`).join(', ')}` : ''}
          {summary.variables.length ? ` · vars: ${summary.variables.join(', ')}` : ''}
        </div>
      ) : null}
    </div>
  )
}

function ImportModal({ open, onClose, onOpenBoard }: { open: boolean; onClose(): void; onOpenBoard(uid: string): void }) {
  const [text, setText] = useState('')
  const [folderUid, setFolderUid] = useState('')
  const [overwrite, setOverwrite] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const folders = useGrafanaFolders()
  const imp = useImportDashboard()
  const toast = useToast()
  const parsed = text.trim() ? parseImport(text) : null

  const reset = () => {
    setText('')
    setConfirming(false)
    setOverwrite(false)
    onClose()
  }

  const submit = () => {
    if (!parsed?.ok) return
    imp.mutate(
      { dashboard: parsed.dashboard, folderUid, overwrite },
      {
        onSuccess: (res) => {
          toast.success(`Imported “${String(parsed.dashboard.title)}”`, {
            action: res?.uid ? { label: 'Open', onClick: () => onOpenBoard(res.uid) } : undefined,
          } as never)
          reset()
        },
        onError: (e) => {
          setConfirming(false)
          const status = (e as { status?: number }).status
          toast.error(status === 412 ? 'A dashboard with this uid or title already exists' : 'Grafana rejected the import', {
            description: status === 412 ? 'Tick “Overwrite existing” to replace it.' : (e as Error).message,
          })
        },
      },
    )
  }

  return (
    <Modal
      open={open}
      onClose={reset}
      title="Import a Grafana dashboard"
      description="Paste dashboard JSON (as exported from Grafana, or the {dashboard: …} API shape). It is saved to Grafana through the console."
      width="lg"
      footer={
        confirming ? (
          <div className="flex w-full flex-wrap items-center justify-end gap-2">
            <span className="mr-auto text-xs text-content-muted">
              Save “{parsed?.ok ? String(parsed.dashboard.title) : ''}” to Grafana{overwrite ? ', replacing any existing board with the same uid' : ''}?
            </span>
            <Button size="sm" onClick={() => setConfirming(false)}>Back</Button>
            <Button size="sm" variant={overwrite ? 'danger' : 'primary'} loading={imp.isPending} onClick={submit}>
              {overwrite ? 'Overwrite and import' : 'Import'}
            </Button>
          </div>
        ) : (
          <div className="flex w-full justify-end gap-2">
            <Button size="sm" onClick={reset}>Cancel</Button>
            <Button size="sm" variant="primary" disabled={!parsed?.ok} onClick={() => setConfirming(true)}>Continue</Button>
          </div>
        )
      }
    >
      <div className="space-y-3">
        <textarea
          value={text}
          onChange={(e) => {
            setText(e.target.value)
            setConfirming(false)
          }}
          rows={12}
          spellCheck={false}
          placeholder='{"title": "My board", "panels": [ … ]}'
          className="w-full rounded-md border border-edge-default bg-surface-sunken p-2 font-mono text-[11px] text-content"
        />
        <label className="block text-xs text-content-muted">
          or load a file{' '}
          <input
            type="file"
            accept="application/json,.json"
            onChange={async (e) => {
              const f = e.target.files?.[0]
              if (f) setText(await f.text())
            }}
            className="text-xs"
          />
        </label>
        {parsed && !parsed.ok ? <p className="text-xs text-rose-600 dark:text-rose-400">⚠ {parsed.error}</p> : null}
        {parsed?.ok ? (
          <p className="text-xs text-content-muted">
            “{String(parsed.dashboard.title)}” · {Array.isArray(parsed.dashboard.panels) ? (parsed.dashboard.panels as unknown[]).length : 0} panels
            {parsed.dashboard.uid ? ` · uid ${String(parsed.dashboard.uid)}` : ' · Grafana will assign a uid'}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-4">
          <label className="text-xs text-content-muted">
            Folder{' '}
            <select value={folderUid} onChange={(e) => setFolderUid(e.target.value)} className="ml-1 h-8 rounded-md border border-edge-default bg-surface-raised px-2 text-xs text-content">
              <option value="">General</option>
              {(folders.data ?? []).map((f) => <option key={f.uid} value={f.uid}>{f.title}</option>)}
            </select>
            {folders.isLoading ? <Spinner size={10} /> : null}
          </label>
          <label className="inline-flex items-center gap-1.5 text-xs text-content-muted">
            <input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} className="h-3 w-3" />
            Overwrite existing
          </label>
        </div>
      </div>
    </Modal>
  )
}

function StarIcon({ filled }: { filled: boolean }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden>
      <path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9L12 3Z" />
    </svg>
  )
}

function BoardIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
      <rect x="3" y="3" width="8" height="8" rx="1.5" />
      <rect x="13" y="3" width="8" height="5" rx="1.5" />
      <rect x="13" y="10" width="8" height="11" rx="1.5" />
      <rect x="3" y="13" width="8" height="8" rx="1.5" />
    </svg>
  )
}
