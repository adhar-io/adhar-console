import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, EmptyState, LegendDot, Spinner, TempoIcon, TimeSeriesChart, useElementWidth, useToast } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import { DEFAULT_RANGE, rangeToWindow, TIME_RANGES, type TimeRangeId } from '../data/observability.ts'
import {
  buildTraceQL,
  compareTraces,
  criticalPath,
  EMPTY_FORM,
  fmtMs,
  orderSpans,
  percentile,
  selfTimes,
  serviceBreakdown,
  type TagOp,
  type TraceHit,
  type TraceSearchForm,
  type TraceSpan,
} from '../data/traceql.ts'
import {
  cleanTraceId,
  durationLiteral,
  filterHits,
  type HitFilter,
  hitsCsv,
  loadQueryHistory,
  parseTraceQL,
  pushQueryHistory,
  saveQueryHistory,
  spanMatches,
  summarizeServices,
  validateTraceQL,
  withTag,
  zoomBy,
} from '../data/trace-tools.ts'
import {
  type RedRow,
  type SpanMetricsFamily,
  useRedSeries,
  useRedTable,
  useSpanMetricsFamily,
  useTempoTrace,
  useTraceOperations,
  useTraceSearch,
  useTraceServices,
  useTraceTagNames,
  useTraceTagValues,
} from '../data/traces-api.ts'
import { discoverUrl, goLogs, patchParams, readParam } from '../data/discover-nav.ts'
import { discoverHref, routeClick } from '../data/discover-links.ts'
import { SourceError } from './states.tsx'
import {
  copyText,
  Drawer,
  IconBad,
  IconChevronRight,
  IconClose,
  IconCopy,
  IconOk,
  IconPlus,
  InlineHint,
  KvTable,
  MiniSelect,
  Segmented,
} from './discover-ui.tsx'
import { Card, cardCls, DurationHistogram, Minimap, OperationsView, SampledServices, theadCls, Tile } from './trace-extras.tsx'

/**
 * Traces — a Tempo workbench.
 *
 *   • Search    — TraceQL built from service / operation / status / kind /
 *                 duration / attribute filters (attribute names and values
 *                 suggested from what Tempo has indexed), or typed raw with a
 *                 structural check and a per-browser history. The query, time
 *                 range and limit live in the URL. Results as a
 *                 duration-over-time scatter and a duration distribution
 *                 (click a bucket to narrow), plus a sortable, filterable
 *                 table with CSV export; pick two rows to compare them.
 *   • Open by id — paste a trace id to open it directly.
 *   • Services  — RED (rate, errors, p95) per service and per operation from
 *                 spanmetrics, when Tempo's metrics-generator or the OTel
 *                 spanmetrics connector is scraped. Without it: a per-service
 *                 summary of the traces the current search returned.
 *   • Trace     — collapsible waterfall in tree order with a time ruler, an
 *                 overview you drag to zoom, span search, error stepping and
 *                 critical-path highlighting; per-service and per-operation
 *                 breakdowns; span attributes / resource / events / links
 *                 with copy and "search by this value"; logs for the trace or
 *                 span; copy link and JSON download.
 *
 * Deep links: `?section=traces&q=<traceql>&range=1h&limit=50`,
 * `&trace=<id>&span=<id>`, and `&service=<svc>&status=error` from the
 * dashboard and the service map.
 */

/** Fixed order, never cycled: a ninth service and beyond share the neutral "other" colour. */
const SERVICE_PALETTE = [
  'var(--color-brand-500)',
  'var(--color-sky-500)',
  'var(--color-violet-500)',
  'var(--color-teal-500)',
  'var(--color-fuchsia-500)',
  'var(--color-lime-600)',
  'var(--color-indigo-400)',
  'var(--color-cyan-600)',
]
const OTHER_COLOR = 'var(--color-slate-400)'
const ERR_COLOR = 'var(--color-rose-500)'

function colorFor(services: string[], svc: string): string {
  const i = services.indexOf(svc)
  return i >= 0 && i < SERVICE_PALETTE.length ? SERVICE_PALETTE[i] : OTHER_COLOR
}

function ServiceLegend({ services }: { services: string[] }) {
  if (services.length < 2) return null
  return (
    <>
      {services.slice(0, SERVICE_PALETTE.length).map((s) => <LegendDot key={s} color={colorFor(services, s)}>{s}</LegendDot>)}
      {services.length > SERVICE_PALETTE.length ? <LegendDot color={OTHER_COLOR}>{services.length - SERVICE_PALETTE.length} other</LegendDot> : null}
    </>
  )
}

const LIMITS = [20, 50, 100, 200, 500]
const TAG_OPS: TagOp[] = ['=', '!=', '=~', '!~', '>', '>=', '<', '<=']
const inputCls = 'h-8 rounded-md border border-edge-default bg-surface-raised px-2 text-[12px] text-content placeholder:text-content-subtle focus:border-brand-400 focus:outline-none'
const linkBtn = 'rounded px-1.5 py-0.5 text-[11px] font-medium text-content-muted hover:bg-surface-hover hover:text-content disabled:opacity-40 disabled:hover:bg-transparent'

function download(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

interface Submitted {
  query: string
  start: string
  end: string
  limit: number
}

export function Traces() {
  const toast = useToast()
  // Deep-link context: a shared search (?q=&range=&limit=), or the dashboard /
  // service map's ?service=<svc>&status=error, and ?trace=<id>&span=<id>.
  const boot = useMemo(() => {
    const r = readParam('range')
    const st = readParam('status')
    const q = readParam('q')
    const lim = Number(readParam('limit'))
    const parsed = q ? parseTraceQL(q) : null
    const form: TraceSearchForm = parsed ?? {
      ...EMPTY_FORM,
      service: readParam('service') || undefined,
      status: st === 'error' || st === 'ok' || st === 'unset' ? st : 'any',
    }
    return {
      range: (TIME_RANGES.some((x) => x.id === r) ? r : DEFAULT_RANGE) as TimeRangeId,
      form,
      raw: q && !parsed ? q : null,
      limit: LIMITS.includes(lim) ? lim : 50,
    }
  }, [])
  const [range, setRange] = useState<TimeRangeId>(boot.range)
  const [form, setForm] = useState<TraceSearchForm>(boot.form)
  const [mode, setMode] = useState<'builder' | 'traceql'>(boot.raw ? 'traceql' : 'builder')
  const [raw, setRaw] = useState(boot.raw ?? '{}')
  const [limit, setLimit] = useState(boot.limit)
  const [tab, setTab] = useState<'search' | 'services'>(() => (readParam('view') === 'services' ? 'services' : 'search'))
  const [openId, setOpenId] = useState<string | null>(() => readParam('trace') ?? null)
  const [idEntry, setIdEntry] = useState('')
  const [history, setHistory] = useState<string[]>(() => loadQueryHistory(globalThis.localStorage))
  const [filter, setFilter] = useState<HitFilter>({})
  // A span link to another trace, and Back / Forward, change `?trace=` while
  // this page stays mounted; follow it (only while the URL is still Traces).
  useEffect(() => {
    const sync = () => {
      if (readParam('section') === 'traces') setOpenId(readParam('trace') ?? null)
    }
    globalThis.addEventListener('popstate', sync); globalThis.addEventListener('adhar:locationchange', sync)
    return () => (globalThis.removeEventListener('popstate', sync), globalThis.removeEventListener('adhar:locationchange', sync))
  }, [])
  const [picked, setPicked] = useState<string[]>([])
  const [comparing, setComparing] = useState(false)

  const built = useMemo(() => buildTraceQL(form), [form])
  const [submitted, setSubmitted] = useState<Submitted>(() => {
    const { start, end } = rangeToWindow(boot.range)
    return { query: boot.raw ?? buildTraceQL(boot.form), start: start.toISOString(), end: end.toISOString(), limit: boot.limit }
  })

  const win = useMemo(() => rangeToWindow(range), [range])
  const services = useTraceServices(win.start, win.end)
  const operations = useTraceOperations(form.service || undefined, win.start, win.end)
  const tagNames = useTraceTagNames(win.start, win.end)

  const search = useTraceSearch(submitted.query, new Date(submitted.start), new Date(submitted.end), submitted.limit)
  const hits = useMemo(() => search.data ?? [], [search.data])
  const shown = useMemo(() => filterHits(hits, filter), [hits, filter])
  const filtering = !!(filter.text?.trim() || filter.errorsOnly || filter.service || filter.duration)

  const run = (query = mode === 'builder' ? built : raw, opts: { range?: TimeRangeId; limit?: number } = {}) => {
    const text = query.trim() || '{}'
    const problem = validateTraceQL(text)
    if (problem) return toast.error('That query can’t run', { description: problem })
    const rg = opts.range ?? range
    const lim = opts.limit ?? limit
    const { start, end } = rangeToWindow(rg)
    setSubmitted({ query: text, start: start.toISOString(), end: end.toISOString(), limit: lim })
    setPicked([])
    setFilter({})
    // The query carries everything the older ?service= / ?status= links said.
    patchParams({ q: text === '{}' ? undefined : text, range: rg === DEFAULT_RANGE ? undefined : rg, limit: lim === 50 ? undefined : String(lim), service: undefined, status: undefined })
    setHistory((h) => {
      const next = pushQueryHistory(h, text)
      if (next !== h) saveQueryHistory(globalThis.localStorage, next)
      return next
    })
  }

  /** Run a builder form as the search — from a service row, an attribute value, a histogram bucket. */
  const searchForm = (next: TraceSearchForm) => {
    setForm(next)
    setMode('builder')
    setTab('search')
    patchParams({ view: undefined })
    run(buildTraceQL(next))
  }
  /** The form to extend: the builder's, or the typed query when the builder can show it. */
  const baseForm = () => (mode === 'builder' ? form : parseTraceQL(raw) ?? EMPTY_FORM)

  const open = (id: string | null) => {
    setOpenId(id)
    patchParams({ trace: id ?? undefined, span: undefined })
  }

  const openById = () => {
    if (!idEntry.trim()) return
    const id = cleanTraceId(idEntry)
    if (!id) return toast.error('That isn’t a trace id', { description: 'A trace id is 32 hex digits (16 for older 64-bit ids).' })
    setIdEntry('')
    open(id)
  }

  const togglePick = (id: string) =>
    setPicked((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id].slice(-2)))

  const allServices = useMemo(() => {
    const n = new Map<string, number>()
    for (const h of hits) if (h.rootServiceName) n.set(h.rootServiceName, (n.get(h.rootServiceName) ?? 0) + 1)
    // Busiest first, so the eight colours go to the services that fill the chart.
    return [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([s]) => s)
  }, [hits])
  const shownIds = useMemo(() => new Set(shown.map((h) => h.traceID)), [shown])
  const sampled = useMemo(() => summarizeServices(hits), [hits])

  return (
    <div className="space-y-4">
      {/* ═══ toolbar ═══ */}
      <div className="flex flex-wrap items-center gap-2">
        <Segmented
          value={tab}
          onChange={(v) => {
            setTab(v)
            patchParams({ view: v === 'services' ? 'services' : undefined })
          }}
          ariaLabel="Traces view"
          icons
          options={[
            { id: 'search', label: 'Search' },
            { id: 'services', label: 'Services' },
          ]}
        />
        <form
          className="flex items-center"
          onSubmit={(e) => {
            e.preventDefault()
            openById()
          }}
        >
          <input
            value={idEntry}
            onChange={(e) => setIdEntry(e.target.value)}
            onPaste={(e) => {
              const id = cleanTraceId(e.clipboardData.getData('text'))
              if (id) {
                e.preventDefault()
                setIdEntry('')
                open(id)
              }
            }}
            placeholder="Open a trace by ID…"
            aria-label="Trace ID"
            spellCheck={false}
            className={cn(inputCls, 'w-56 font-mono')}
          />
        </form>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <MiniSelect
            label="Time range"
            value={range}
            onChange={(v) => {
              setRange(v as TimeRangeId)
              if (tab === 'search') run(undefined, { range: v as TimeRangeId })
            }}
            options={TIME_RANGES.map((r) => [r.id, `Last ${r.label}`])}
          />
          {tab === 'search' ? (
            <>
              <MiniSelect
                label="Result limit"
                value={String(limit)}
                onChange={(v) => {
                  setLimit(Number(v))
                  run(undefined, { limit: Number(v) })
                }}
                options={LIMITS.map((n) => [String(n), `${n} traces`])}
              />
              <Button size="sm" variant="primary" onClick={() => run()} loading={search.isFetching}>
                Search
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {tab === 'search' ? (
        <>
          <SearchBuilder
            form={form}
            onForm={setForm}
            mode={mode}
            onMode={(m) => {
              if (m === 'traceql') setRaw(built)
              else {
                // Back to the builder: carry the typed query over when the builder can show it.
                const parsed = parseTraceQL(raw)
                if (parsed) setForm(parsed)
                else if (raw.trim() && raw.trim() !== built) toast.info('The builder can’t show this query', { description: 'It kept its last filters; your typed query is still under Code.' })
              }
              setMode(m)
            }}
            raw={raw}
            onRaw={setRaw}
            built={built}
            services={services.data ?? []}
            servicesError={services.isError}
            operations={operations.data ?? []}
            tagNames={tagNames.data ?? []}
            win={win}
            history={history}
            onHistory={(q) => {
              const parsed = parseTraceQL(q)
              if (parsed) {
                setForm(parsed)
                setMode('builder')
              } else {
                setRaw(q)
                setMode('traceql')
              }
              run(q)
            }}
            onClearHistory={() => {
              setHistory([])
              saveQueryHistory(globalThis.localStorage, [])
              toast.success('Recent queries cleared')
            }}
            onRun={run}
          />

          {search.isError ? (
            <SourceError tool="Tempo" error={search.error} onRetry={() => search.refetch()} icon={<TempoIcon size={20} />} />
          ) : search.isLoading ? (
            <div className={cn(cardCls, 'flex items-center gap-2 p-6 text-sm text-content-muted')}>
              <Spinner size={14} /> Searching Tempo…
            </div>
          ) : hits.length === 0 ? (
            <EmptyState
              icon={<TempoIcon size={20} />}
              title="No traces match"
              description={`Tempo found nothing for ${submitted.query} in this window. Widen the time range, relax the filters, or check that services export OTLP traces to Tempo.`}
              action={submitted.query !== '{}' ? <Button size="sm" onClick={() => searchForm(EMPTY_FORM)}>Search every trace</Button> : undefined}
            />
          ) : (
            <>
              <ResultsSummary hits={hits} query={submitted.query} />
              <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
                <Card
                  title="Duration over time"
                  right={allServices.length >= 2 || hits.some((h) => h.error) ? (
                    <div className="flex flex-wrap items-center gap-3">
                      <ServiceLegend services={allServices} />
                      {hits.some((h) => h.error) ? (
                        <span className="inline-flex items-center gap-1 text-[11px] text-content-muted"><span className="inline-block h-2.5 w-2.5 rounded-full border-2" style={{ borderColor: ERR_COLOR }} /> error</span>
                      ) : null}
                    </div>
                  ) : null}
                >
                  <Scatter hits={hits} active={filtering ? shownIds : null} services={allServices} start={+new Date(submitted.start)} end={+new Date(submitted.end)} onOpen={open} />
                </Card>
                <Card
                  title="Duration distribution"
                  right={hits.some((h) => h.error) ? (
                    <div className="flex items-center gap-3">
                      <LegendDot color="var(--color-brand-500)">traces</LegendDot>
                      <LegendDot color={ERR_COLOR}>with errors</LegendDot>
                    </div>
                  ) : null}
                >
                  <DurationHistogram hits={hits} selected={filter.duration ?? null} onSelect={(d) => setFilter((f) => ({ ...f, duration: d ?? undefined }))} />
                </Card>
              </div>
              <ResultsTable
                hits={shown}
                total={hits.length}
                services={allServices}
                filter={filter}
                onFilter={setFilter}
                picked={picked}
                onPick={togglePick}
                onOpen={open}
                onCompare={() => setComparing(true)}
                onClearPick={() => setPicked([])}
                onExport={() => {
                  download(`traces-${new Date().toISOString().slice(0, 16).replace(':', '')}.csv`, hitsCsv(shown), 'text/csv')
                  toast.success(`Exported ${shown.length} trace${shown.length === 1 ? '' : 's'}`)
                }}
                onSearchDuration={(d) => searchForm({ ...baseForm(), minDuration: durationLiteral(d.fromMs, 'down'), maxDuration: durationLiteral(d.toMs, 'up') })}
              />
            </>
          )}
        </>
      ) : (
        <ServicesRed
          start={win.start}
          end={win.end}
          onSearch={(svc) => searchForm({ ...EMPTY_FORM, service: svc })}
          fallback={
            search.isError ? (
              <SourceError tool="Tempo" error={search.error} onRetry={() => search.refetch()} icon={<TempoIcon size={20} />} />
            ) : search.isLoading ? (
              <div className={cn(cardCls, 'flex items-center gap-2 p-6 text-sm text-content-muted')}><Spinner size={14} /> Searching Tempo…</div>
            ) : sampled.length === 0 ? (
              <EmptyState icon={<TempoIcon size={20} />} title="No traces in this window" description={`Tempo returned nothing for ${submitted.query}. Widen the time range or change the search.`} />
            ) : (
              <>
                <InlineHint>
                  From the <span className="font-medium text-content">{hits.length} traces</span> the current search returned (<code className="font-mono">{submitted.query}</code>, up to {submitted.limit}) — a sample grouped by root service, not a request rate. True rate, error and latency per service need span metrics in Prometheus: Tempo’s metrics-generator or the OTel collector’s spanmetrics connector.
                </InlineHint>
                <SampledServices
                  rows={sampled}
                  color={(s) => colorFor(allServices, s)}
                  onSearch={(svc) => searchForm({ ...EMPTY_FORM, service: svc === '—' ? undefined : svc })}
                  onErrors={(svc) => searchForm({ ...EMPTY_FORM, service: svc === '—' ? undefined : svc, status: 'error' })}
                />
              </>
            )
          }
        />
      )}

      <TraceDrawer
        traceID={openId}
        hint={hits.find((h) => h.traceID === openId)}
        onClose={() => open(null)}
        onFilter={(scope, key, value) => {
          open(null)
          searchForm(withTag(baseForm(), scope, key, value))
        }}
      />
      {comparing && picked.length === 2 ? (
        <CompareDrawer a={picked[0]} b={picked[1]} hits={hits} onClose={() => setComparing(false)} />
      ) : null}
    </div>
  )
}

/* ─────────────────────── search builder ─────────────────────── */

type Tag = TraceSearchForm['tags'][number]

/** One attribute comparison; the value box suggests what Tempo has seen for the attribute. */
function TagRow({ tag, index, win, onChange, onRemove }: { tag: Tag; index: number; win: { start: Date; end: Date }; onChange(t: Tag): void; onRemove(): void }) {
  const values = useTraceTagValues(tag.scope, tag.key, win.start, win.end)
  const listId = `trace-tag-values-${index}`
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <MiniSelect
        label="Attribute scope"
        value={tag.scope}
        onChange={(v) => onChange({ ...tag, scope: v as Tag['scope'] })}
        options={[['span', 'span.'], ['resource', 'resource.'], ['any', '.']]}
        className="h-7"
      />
      <input
        list={tag.scope === 'resource' ? 'trace-tags-resource' : 'trace-tags-span'}
        value={tag.key}
        onChange={(e) => onChange({ ...tag, key: e.target.value })}
        placeholder={tag.scope === 'resource' ? 'k8s.namespace.name' : 'http.status_code'}
        aria-label="Attribute"
        spellCheck={false}
        className={cn(inputCls, 'h-7 w-52 font-mono')}
      />
      <MiniSelect label="Operator" value={tag.op} onChange={(v) => onChange({ ...tag, op: v as TagOp })} options={TAG_OPS.map((o) => [o, o])} className="h-7 font-mono" />
      <input
        list={listId}
        value={tag.value}
        onChange={(e) => onChange({ ...tag, value: e.target.value })}
        placeholder={values.data?.length ? `${values.data.length} known value${values.data.length === 1 ? '' : 's'}` : 'value'}
        aria-label="Value"
        spellCheck={false}
        className={cn(inputCls, 'h-7 w-52 font-mono')}
      />
      <datalist id={listId}>{(values.data ?? []).map((v) => <option key={v} value={v} />)}</datalist>
      {values.isFetching ? <Spinner size={11} /> : null}
      <button type="button" aria-label="Remove filter" onClick={onRemove} className="flex h-7 w-7 items-center justify-center rounded-md text-content-subtle hover:bg-surface-hover hover:text-content">
        <IconClose />
      </button>
    </div>
  )
}

function SearchBuilder({
  form,
  onForm,
  mode,
  onMode,
  raw,
  onRaw,
  built,
  services,
  servicesError,
  operations,
  tagNames,
  win,
  history,
  onHistory,
  onClearHistory,
  onRun,
}: {
  form: TraceSearchForm
  onForm(f: TraceSearchForm): void
  mode: 'builder' | 'traceql'
  onMode(m: 'builder' | 'traceql'): void
  raw: string
  onRaw(v: string): void
  built: string
  services: string[]
  servicesError: boolean
  operations: string[]
  tagNames: Array<{ scope: 'span' | 'resource'; key: string }>
  win: { start: Date; end: Date }
  history: string[]
  onHistory(q: string): void
  onClearHistory(): void
  onRun(q?: string): void
}) {
  const toast = useToast()
  const set = (patch: Partial<TraceSearchForm>) => onForm({ ...form, ...patch })
  const problem = mode === 'traceql' ? validateTraceQL(raw) : null
  const current = mode === 'builder' ? built : raw
  const label = 'text-[10px] font-semibold uppercase tracking-wider text-content-subtle'
  const enter = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      onRun()
    }
  }
  return (
    <section className={cn(cardCls, 'p-3')}>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 rounded-md bg-surface-sunken px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-content-muted">
          <TempoIcon size={12} /> TraceQL
        </span>
        <Segmented
          size="xs"
          value={mode}
          onChange={onMode}
          ariaLabel="Query mode"
          options={[{ id: 'builder', label: 'Builder' }, { id: 'traceql', label: 'Code' }]}
        />
        {mode === 'builder' ? (
          <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-content-muted" title={built}>{built}</code>
        ) : <span className="flex-1" />}
        {history.length ? (
          <select
            aria-label="Recent queries"
            title="Run a recent query again"
            value=""
            onChange={(e) => {
              if (e.target.value === '__clear__') onClearHistory()
              else if (e.target.value) onHistory(e.target.value)
            }}
            className="h-7 w-32 rounded-md border border-edge-default bg-surface-raised px-2 text-[11px] text-content"
          >
            <option value="">Recent…</option>
            {history.map((h) => <option key={h} value={h}>{h.length > 90 ? `${h.slice(0, 90)}…` : h}</option>)}
            <option value="__clear__">Clear recent queries</option>
          </select>
        ) : null}
        <button
          type="button"
          title="Copy the query"
          aria-label="Copy the query"
          onClick={() => {
            copyText(current)
            toast.success('Query copied')
          }}
          className="flex h-7 w-7 items-center justify-center rounded-md text-content-subtle hover:bg-surface-hover hover:text-content"
        >
          <IconCopy />
        </button>
      </div>

      {mode === 'traceql' ? (
        <>
          <textarea
            value={raw}
            onChange={(e) => onRaw(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault()
                onRun(raw)
              }
            }}
            rows={3}
            spellCheck={false}
            aria-label="TraceQL query"
            aria-invalid={!!problem}
            placeholder='{ resource.service.name = "api" && status = error } | select(span.http.route)'
            className="w-full resize-y rounded-lg border border-edge-default bg-surface-app px-3 py-2 font-mono text-[12px] leading-5 text-content outline-none focus:border-brand-400 focus:ring-2 focus:ring-brand-400/20"
          />
          <div className="mt-1 flex flex-wrap items-center gap-x-3 text-[11px]">
            {problem ? (
              <span role="alert" className="inline-flex items-center gap-1 text-rose-700 dark:text-rose-300"><IconBad /> {problem}</span>
            ) : (
              <span className="text-content-subtle">⌘↵ runs it. Span sets, pipelines (| count() &gt; 2, | select(…)) and structural operators (&gt;&gt;, &gt;, ~) are passed to Tempo as typed.</span>
            )}
          </div>
        </>
      ) : (
        <div className="space-y-2">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-6">
            <label className="flex flex-col gap-1 lg:col-span-2">
              <span className={label}>Service</span>
              <input
                list="trace-services"
                value={form.service ?? ''}
                onChange={(e) => set({ service: e.target.value || undefined, operation: undefined })}
                onKeyDown={enter}
                placeholder={servicesError ? 'type a service name' : 'any service'}
                className={inputCls}
              />
              <datalist id="trace-services">{services.map((s) => <option key={s} value={s} />)}</datalist>
            </label>
            <label className="flex flex-col gap-1 lg:col-span-2">
              <span className={label}>Operation (span name)</span>
              <input
                list="trace-ops"
                value={form.operation ?? ''}
                onChange={(e) => set({ operation: e.target.value || undefined })}
                onKeyDown={enter}
                placeholder="any operation"
                className={inputCls}
              />
              <datalist id="trace-ops">{operations.slice(0, 500).map((s) => <option key={s} value={s} />)}</datalist>
            </label>
            <label className="flex flex-col gap-1">
              <span className={label}>Min duration</span>
              <input value={form.minDuration ?? ''} onChange={(e) => set({ minDuration: e.target.value })} onKeyDown={enter} placeholder="e.g. 250ms" className={inputCls} />
            </label>
            <label className="flex flex-col gap-1">
              <span className={label}>Max duration</span>
              <input value={form.maxDuration ?? ''} onChange={(e) => set({ maxDuration: e.target.value })} onKeyDown={enter} placeholder="e.g. 5s" className={inputCls} />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className={label}>Status</span>
            <Segmented
              size="xs"
              value={form.status ?? 'any'}
              onChange={(v) => set({ status: v })}
              options={[{ id: 'any', label: 'Any' }, { id: 'error', label: 'Error' }, { id: 'ok', label: 'OK' }, { id: 'unset', label: 'Unset' }]}
            />
            <span className={cn(label, 'ml-2')}>Kind</span>
            <MiniSelect
              label="Span kind"
              value={form.kind ?? 'any'}
              onChange={(v) => set({ kind: v as TraceSearchForm['kind'] })}
              options={[['any', 'any'], ['server', 'server'], ['client', 'client'], ['producer', 'producer'], ['consumer', 'consumer'], ['internal', 'internal']]}
              className="h-7"
            />
          </div>
          {form.tags.map((t, i) => (
            <TagRow
              key={i}
              tag={t}
              index={i}
              win={win}
              onChange={(next) => set({ tags: form.tags.map((x, j) => (j === i ? next : x)) })}
              onRemove={() => set({ tags: form.tags.filter((_, j) => j !== i) })}
            />
          ))}
          <datalist id="trace-tags-span">{tagNames.filter((t) => t.scope === 'span').map((t) => <option key={t.key} value={t.key} />)}</datalist>
          <datalist id="trace-tags-resource">{tagNames.filter((t) => t.scope === 'resource').map((t) => <option key={t.key} value={t.key} />)}</datalist>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => set({ tags: [...form.tags, { scope: 'span', key: '', op: '=', value: '' }] })}
              className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-content-muted hover:bg-surface-hover hover:text-content"
            >
              <IconPlus /> Attribute filter
            </button>
            {form.service || form.operation || form.tags.length || form.minDuration || form.maxDuration || (form.status && form.status !== 'any') || (form.kind && form.kind !== 'any') ? (
              <button
                type="button"
                onClick={() => onForm(EMPTY_FORM)}
                className="inline-flex h-7 items-center rounded-md px-2 text-[11px] font-medium text-content-muted hover:bg-surface-hover hover:text-content"
              >
                Clear
              </button>
            ) : null}
          </div>
        </div>
      )}
    </section>
  )
}

/* ─────────────────────── results ─────────────────────── */

function ResultsSummary({ hits, query }: { hits: TraceHit[]; query: string }) {
  const d = hits.map((h) => h.durationMs)
  const known = hits.filter((h) => h.error !== undefined)
  const errors = known.filter((h) => h.error).length
  const slowest = hits.reduce((a, b) => (b.durationMs > a.durationMs ? b : a), hits[0])
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
      <Tile label="Traces" value={hits.length} hint={<code className="font-mono" title={query}>{query}</code>} />
      <Tile label="p50 duration" value={fmtMs(percentile(d, 50))} hint="of the returned traces" />
      <Tile label="p95 duration" value={fmtMs(percentile(d, 95))} hint="of the returned traces" />
      <Tile label="p99 duration" value={fmtMs(percentile(d, 99))} hint={`slowest ${fmtMs(slowest?.durationMs ?? NaN)}`} />
      {known.length ? (
        <Tile
          label="With errors"
          value={errors}
          tone={errors ? 'bad' : 'ok'}
          icon={errors ? <IconBad /> : <IconOk />}
          hint={errors ? 'matched an error span' : 'no error spans matched'}
        />
      ) : (
        <Tile label="Services" value={new Set(hits.map((h) => h.rootServiceName)).size} hint="distinct root services" />
      )}
    </div>
  )
}

function Scatter({
  hits,
  active,
  services,
  start,
  end,
  onOpen,
}: {
  hits: TraceHit[]
  /** When the table is filtered: the traces still in it; the rest are drawn faint. */
  active: Set<string> | null
  services: string[]
  start: number
  end: number
  onOpen(id: string): void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const width = useElementWidth(ref) || 640
  const [log, setLog] = useState(false)
  const [hover, setHover] = useState<TraceHit | null>(null)
  const H = 192
  const PAD = { l: 52, r: 12, t: 22, b: 22 }
  const plotW = Math.max(10, width - PAD.l - PAD.r)
  const plotH = H - PAD.t - PAD.b
  const maxD = Math.max(1, ...hits.map((h) => h.durationMs))
  const minD = Math.max(0.01, Math.min(...hits.map((h) => h.durationMs || maxD)))
  const t0 = Math.min(start, ...hits.map((h) => h.startMs))
  const t1 = Math.max(end, ...hits.map((h) => h.startMs))
  const x = (t: number) => PAD.l + ((t - t0) / Math.max(1, t1 - t0)) * plotW
  const y = (d: number) => {
    if (log) {
      const a = Math.log10(minD)
      const b = Math.log10(maxD)
      return PAD.t + plotH - ((Math.log10(Math.max(minD, d)) - a) / Math.max(1e-9, b - a)) * plotH
    }
    return PAD.t + plotH - (d / maxD) * plotH
  }
  const yTicks = log
    ? [minD, Math.sqrt(minD * maxD), maxD]
    : [0, maxD / 2, maxD]
  const xTicks = [t0, t0 + (t1 - t0) / 2, t1]
  const fmtT = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return (
    <div ref={ref} className="relative">
      <div className="absolute right-0 -top-1.5 z-10">
        <button
          type="button"
          onClick={() => setLog((v) => !v)}
          aria-pressed={log}
          className={cn('rounded-md px-2 py-0.5 text-[10px] font-medium', log ? 'bg-surface-sunken text-content' : 'text-content-subtle hover:text-content')}
        >
          log scale
        </button>
      </div>
      <svg width={width} height={H} role="img" aria-label="Trace duration over time" onMouseLeave={() => setHover(null)}>
        {yTicks.map((v, i) => (
          <g key={i}>
            <line x1={PAD.l} x2={width - PAD.r} y1={y(v)} y2={y(v)} stroke="var(--color-edge-subtle)" strokeDasharray={i === 0 ? undefined : '3 4'} />
            <text x={PAD.l - 6} y={y(v) + 3} textAnchor="end" fontSize="9" fill="var(--color-content-subtle)" fontFamily="var(--font-mono)">{fmtMs(v)}</text>
          </g>
        ))}
        {xTicks.map((t, i) => (
          <text key={i} x={x(t)} y={H - 6} textAnchor={i === 0 ? 'start' : i === 2 ? 'end' : 'middle'} fontSize="9" fill="var(--color-content-subtle)" fontFamily="var(--font-mono)">{fmtT(t)}</text>
        ))}
        {hits.map((h) => {
          const c = colorFor(services, h.rootServiceName)
          const on = hover?.traceID === h.traceID
          const faint = active && !active.has(h.traceID)
          return (
            <g key={h.traceID} className="cursor-pointer" opacity={faint ? 0.15 : 1} onMouseEnter={() => setHover(h)} onClick={() => onOpen(h.traceID)}>
              {/* hit target larger than the mark */}
              <circle cx={x(h.startMs)} cy={y(h.durationMs)} r={9} fill="transparent" />
              <circle
                cx={x(h.startMs)}
                cy={y(h.durationMs)}
                r={on ? 5.5 : 4}
                fill={c}
                fillOpacity={0.8}
                stroke={h.error ? ERR_COLOR : 'var(--color-surface-raised)'}
                strokeWidth={2}
              />
            </g>
          )
        })}
      </svg>
      {hover ? (
        <div
          className="pointer-events-none absolute z-10 max-w-xs rounded-md border border-edge-default bg-surface-raised px-2.5 py-1.5 text-[11px]"
          style={{ left: Math.min(width - 220, Math.max(0, x(hover.startMs) + 10)), top: Math.max(0, y(hover.durationMs) - 44) }}
        >
          <div className="truncate font-medium text-content">{hover.rootServiceName} · {hover.rootTraceName}</div>
          <div className="font-mono text-content-muted">{fmtMs(hover.durationMs)} · {new Date(hover.startMs).toLocaleTimeString()}{hover.error ? ' · error' : ''}</div>
        </div>
      ) : null}
    </div>
  )
}

function ResultsTable({
  hits,
  total,
  services,
  filter,
  onFilter,
  picked,
  onPick,
  onOpen,
  onCompare,
  onClearPick,
  onExport,
  onSearchDuration,
}: {
  /** The traces left after the table's filters. */
  hits: TraceHit[]
  total: number
  services: string[]
  filter: HitFilter
  onFilter(f: HitFilter): void
  picked: string[]
  onPick(id: string): void
  onOpen(id: string): void
  onCompare(): void
  onClearPick(): void
  onExport(): void
  onSearchDuration(d: { fromMs: number; toMs: number }): void
}) {
  const [sort, setSort] = useState<{ key: 'start' | 'duration' | 'spans'; dir: 1 | -1 }>({ key: 'start', dir: -1 })
  const rows = useMemo(() => {
    const val = (h: TraceHit) => (sort.key === 'start' ? h.startMs : sort.key === 'duration' ? h.durationMs : h.matched)
    return [...hits].sort((a, b) => (val(a) - val(b)) * sort.dir)
  }, [hits, sort])
  const maxD = Math.max(1, ...hits.map((h) => h.durationMs))
  const filtering = !!(filter.text?.trim() || filter.errorsOnly || filter.service || filter.duration)
  const head = (key: typeof sort.key, label: string, cls = '') => (
    <th className={cn('px-3 py-2 font-semibold', cls)} aria-sort={sort.key === key ? (sort.dir === -1 ? 'descending' : 'ascending') : undefined}>
      <button
        type="button"
        onClick={() => setSort((s) => ({ key, dir: s.key === key ? (s.dir === 1 ? -1 : 1) : -1 }))}
        className="inline-flex items-center gap-1 uppercase tracking-wider hover:text-content"
      >
        {label}
        {sort.key === key ? <span aria-hidden>{sort.dir === -1 ? '↓' : '↑'}</span> : null}
      </button>
    </th>
  )
  return (
    <section className={cn(cardCls, 'overflow-hidden')}>
      <div className="flex flex-wrap items-center gap-2 border-b border-edge-subtle px-3 py-2">
        <input
          value={filter.text ?? ''}
          onChange={(e) => onFilter({ ...filter, text: e.target.value })}
          placeholder="Filter by service, span or ID…"
          aria-label="Filter the returned traces"
          className={cn(inputCls, 'h-7 w-56 text-[11px]')}
        />
        {services.length >= 2 ? (
          <MiniSelect label="Root service" value={filter.service ?? ''} onChange={(v) => onFilter({ ...filter, service: v || undefined })} options={[['', 'All root services'], ...services.map((s) => [s, s] as [string, string])]} className="h-7 max-w-44 text-[11px]" />
        ) : null}
        <label className="inline-flex items-center gap-1.5 text-[11px] text-content-muted">
          <input type="checkbox" checked={!!filter.errorsOnly} onChange={(e) => onFilter({ ...filter, errorsOnly: e.target.checked })} className="h-3.5 w-3.5" />
          Errors only
        </label>
        {filter.duration ? (
          <span className="inline-flex items-center gap-1 rounded-md bg-brand-500/10 py-0.5 pl-2 pr-1 font-mono text-[11px] text-content">
            {fmtMs(filter.duration.fromMs)} – {fmtMs(filter.duration.toMs)}
            <button type="button" onClick={() => onSearchDuration(filter.duration!)} className="rounded px-1 font-sans font-medium text-brand-700 hover:underline dark:text-brand-300" title="Run a new Tempo search limited to this duration range">
              Search this range
            </button>
            <button type="button" aria-label="Clear the duration range" onClick={() => onFilter({ ...filter, duration: undefined })} className="flex h-5 w-5 items-center justify-center rounded text-content-subtle hover:bg-surface-hover hover:text-content">
              <IconClose />
            </button>
          </span>
        ) : null}
        {filtering ? <button type="button" onClick={() => onFilter({})} className={linkBtn}>Clear filters</button> : null}
        <div className="ml-auto flex items-center gap-2">
          <span className="text-[11px] text-content-muted">
            {picked.length === 0 ? 'Tick two traces to compare' : `${picked.length} of 2 selected`}
          </span>
          {picked.length ? <Button size="xs" variant="ghost" onClick={onClearPick}>Clear</Button> : null}
          <Button size="xs" disabled={picked.length !== 2} onClick={onCompare}>Compare</Button>
          <Button size="xs" disabled={!hits.length} onClick={onExport} title="Download the listed traces as CSV">Export CSV</Button>
        </div>
      </div>
      <div className="max-h-[70vh] overflow-auto">
        <table className="w-full min-w-180 text-left text-[12px]">
          <thead className={cn(theadCls, 'sticky top-0 z-[1] bg-surface-sunken')}>
            <tr>
              <th className="w-8 px-3 py-2"><span className="sr-only">Compare</span></th>
              {head('start', 'Start')}
              <th className="px-3 py-2 font-semibold">Root</th>
              {head('duration', 'Duration', 'w-56')}
              {head('spans', 'Matched')}
              <th className="px-3 py-2 font-semibold">Status</th>
              <th className="px-3 py-2 font-semibold">Trace ID</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-edge-subtle">
            {rows.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-3 py-8 text-center text-[12px] text-content-muted">
                  None of the {total} returned traces fit these filters.{' '}
                  <button type="button" onClick={() => onFilter({})} className="font-medium text-brand-700 hover:underline dark:text-brand-300">Clear filters</button>
                </td>
              </tr>
            ) : null}
            {rows.map((h) => (
              <tr key={h.traceID} className="cursor-pointer hover:bg-surface-hover" onClick={() => onOpen(h.traceID)}>
                <td className="px-3 py-2" onClick={(e) => e.stopPropagation()}>
                  <input type="checkbox" aria-label={`Select ${h.traceID} for compare`} checked={picked.includes(h.traceID)} onChange={() => onPick(h.traceID)} className="h-3.5 w-3.5" />
                </td>
                <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-content-muted">{new Date(h.startMs).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' })}</td>
                <td className="max-w-[320px] px-3 py-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: colorFor(services, h.rootServiceName) }} />
                    <span className="shrink-0 rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[10px] text-content-muted">{h.rootServiceName || '—'}</span>
                    <span className="truncate font-mono text-content">{h.rootTraceName || <span className="text-content-subtle">root span not received yet</span>}</span>
                  </div>
                </td>
                <td className="px-3 py-2">
                  <div className="flex items-center gap-2">
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-sunken">
                      <div className="h-full rounded-full bg-brand-500" style={{ width: `${(h.durationMs / maxD) * 100}%` }} />
                    </div>
                    <span className="w-16 text-right font-mono tabular-nums text-content">{fmtMs(h.durationMs)}</span>
                  </div>
                </td>
                <td className="px-3 py-2 font-mono tabular-nums text-content-muted">{h.matched || h.spans.length}</td>
                <td className="px-3 py-2">
                  {h.error === undefined ? (
                    <span className="text-[11px] text-content-subtle">—</span>
                  ) : h.error ? (
                    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-rose-700 dark:text-rose-300"><IconBad /> error</span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700 dark:text-emerald-300"><IconOk /> ok</span>
                  )}
                </td>
                <td className="px-3 py-2 font-mono text-[10px] text-content-subtle" title={h.traceID}>{h.traceID.slice(0, 16)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

/* ─────────────────────── trace drawer ─────────────────────── */

function logsQueryFor(spans: TraceSpan[], traceID: string): { query: string; from: Date; to: Date } {
  const res = spans.find((s) => s.resource['k8s.namespace.name'])?.resource ?? spans[0]?.resource ?? {}
  const ns = res['k8s.namespace.name']
  const sel = ns ? `{namespace="${ns}"}` : '{namespace=~".+"}'
  const start = Math.min(...spans.map((s) => s.startMs))
  const end = Math.max(...spans.map((s) => s.endMs))
  return {
    query: `${sel} |= "${traceID}"`,
    from: new Date((Number.isFinite(start) ? start : Date.now()) - 60_000),
    to: new Date((Number.isFinite(end) ? end : Date.now()) + 60_000),
  }
}

type FilterBy = (scope: 'span' | 'resource', key: string, value: string) => void

function TraceDrawer({
  traceID,
  hint,
  onClose,
  onFilter,
}: {
  traceID: string | null
  hint?: TraceHit
  onClose(): void
  onFilter: FilterBy
}) {
  const toast = useToast()
  const q = useTempoTrace(traceID)
  const spans = useMemo(() => q.data ?? [], [q.data])
  const [view, setView] = useState<'waterfall' | 'services' | 'operations'>('waterfall')
  const [critical, setCritical] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(() => readParam('span') ?? null)
  const first = useRef(true)
  useEffect(() => {
    // The first trace may arrive with `?span=`; any later one starts unselected.
    if (first.current) first.current = false
    else setSelectedId(null)
  }, [traceID])
  const select = (id: string | null) => {
    setSelectedId(id)
    patchParams({ span: id ?? undefined })
  }

  const t0 = spans.length ? Math.min(...spans.map((s) => s.startMs)) : 0
  const t1 = spans.length ? Math.max(...spans.map((s) => s.endMs)) : 0
  const total = Math.max(0.001, t1 - t0)
  // Colours go to the services with the most spans; the rest share "other".
  const servicesInTrace = useMemo(() => {
    const n = new Map<string, number>()
    for (const s of spans) n.set(s.serviceName, (n.get(s.serviceName) ?? 0) + 1)
    return [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([s]) => s)
  }, [spans])
  const errors = spans.filter((s) => s.status === 'error').length
  const root = spans.find((s) => !s.parentSpanID) ?? spans[0]
  const selected = selectedId ? spans.find((s) => s.spanID === selectedId) : undefined

  return (
    <Drawer
      open={!!traceID}
      onClose={onClose}
      widthId="discover.trace"
      width="max-w-6xl"
      title={<span className="font-mono">{root ? `${root.serviceName} · ${root.name}` : hint ? `${hint.rootServiceName} · ${hint.rootTraceName}` : traceID}</span>}
      badges={
        <>
          <code className="font-mono text-[10px] text-content-muted">{traceID}</code>
          {errors ? (
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-rose-700 dark:text-rose-300"><IconBad /> {errors} error span{errors === 1 ? '' : 's'}</span>
          ) : spans.length ? (
            <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700 dark:text-emerald-300"><IconOk /> no errors</span>
          ) : null}
        </>
      }
      subtitle={spans.length ? `${spans.length} spans · ${servicesInTrace.length} services · ${fmtMs(total)} · ${new Date(t0).toLocaleString()}` : undefined}
      actions={
        traceID ? (
          <>
            <Button
              size="sm"
              variant="ghost"
              leading={<IconCopy />}
              title="Copy the trace ID"
              onClick={() => {
                copyText(traceID)
                toast.success('Trace ID copied')
              }}
            >
              ID
            </Button>
            <Button
              size="sm"
              variant="ghost"
              title={selected ? 'Copy a link that opens this trace on the selected span' : 'Copy a link that opens this trace'}
              onClick={() => {
                copyText(discoverUrl('traces', { trace: traceID, span: selected?.spanID }))
                toast.success(selected ? 'Link to this span copied' : 'Link to this trace copied')
              }}
            >
              Copy link
            </Button>
            {spans.length ? (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  title="Download the spans of this trace as JSON"
                  onClick={() => {
                    download(`trace-${traceID}.json`, JSON.stringify({ traceID, spans }, null, 2), 'application/json')
                    toast.success(`Downloaded ${spans.length} spans`)
                  }}
                >
                  JSON
                </Button>
                <Button
                  size="sm"
                  onClick={() => {
                    const l = logsQueryFor(spans, traceID)
                    onClose()
                    goLogs(l.query, l.from, l.to)
                  }}
                >
                  Logs for trace
                </Button>
              </>
            ) : null}
          </>
        ) : null
      }
    >
      {q.isLoading ? (
        <div className="flex h-60 items-center justify-center gap-2 text-sm text-content-muted"><Spinner size={14} /> Loading trace…</div>
      ) : q.isError ? (
        <div className="p-5"><SourceError tool="Tempo" error={q.error} onRetry={() => q.refetch()} icon={<TempoIcon size={20} />} /></div>
      ) : spans.length === 0 ? (
        <div className="p-5"><EmptyState compact title="Trace not found" description="Tempo has no spans for this id — it may be outside retention or still being ingested." /></div>
      ) : (
        <div className="space-y-4 p-5">
          <div className="flex flex-wrap items-center gap-2">
            <Segmented
              size="xs"
              value={view}
              onChange={setView}
              icons
              options={[{ id: 'waterfall', label: 'Waterfall' }, { id: 'services', label: 'Service breakdown' }, { id: 'operations', label: 'Operations' }]}
            />
            {view === 'waterfall' ? (
              <label className="ml-auto inline-flex items-center gap-1.5 text-[11px] text-content-muted">
                <input type="checkbox" checked={critical} onChange={(e) => setCritical(e.target.checked)} className="h-3.5 w-3.5" />
                Highlight critical path
              </label>
            ) : null}
          </div>
          {view === 'waterfall' ? (
            <div className={cn('grid gap-4', selected ? 'xl:grid-cols-[minmax(0,1fr)_380px]' : '')}>
              <Waterfall
                spans={spans}
                t0={t0}
                total={total}
                services={servicesInTrace}
                critical={critical}
                selectedId={selected?.spanID ?? null}
                onSelect={(id) => select(selectedId === id ? null : id)}
              />
              {selected ? (
                <SpanPanel
                  span={selected}
                  spans={spans}
                  t0={t0}
                  total={total}
                  onClose={() => select(null)}
                  onSelect={select}
                  onFilter={onFilter}
                />
              ) : null}
            </div>
          ) : view === 'services' ? (
            <ServiceBreakdownView spans={spans} services={servicesInTrace} total={total} />
          ) : (
            <OperationsView
              spans={spans}
              color={(s) => colorFor(servicesInTrace, s)}
              onSelect={(id) => {
                setView('waterfall')
                select(id)
              }}
            />
          )}
        </div>
      )}
    </Drawer>
  )
}

const ROW_GRID = 'grid-cols-[minmax(220px,38%)_1fr_64px]'

function Waterfall({
  spans,
  t0,
  total,
  services,
  critical,
  selectedId,
  onSelect,
}: {
  spans: TraceSpan[]
  t0: number
  total: number
  services: string[]
  critical: boolean
  selectedId: string | null
  onSelect(id: string): void
}) {
  const ordered = useMemo(() => orderSpans(spans), [spans])
  const cp = useMemo(() => (critical ? criticalPath(spans) : null), [spans, critical])
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [filter, setFilter] = useState('')
  const [errorsOnly, setErrorsOnly] = useState(false)
  const [zoom, setZoom] = useState<[number, number]>([0, 1])
  const listRef = useRef<HTMLOListElement>(null)
  const CAP = 2000
  const f = filter.trim()
  const narrowed = !!f || errorsOnly
  // Searching looks through collapsed subtrees too — a hidden match would read as "not there".
  const visible = narrowed ? ordered : ordered.filter((o) => !o.ancestors.some((a) => collapsed.has(a)))
  const matched = narrowed ? visible.filter((o) => (!errorsOnly || o.span.status === 'error') && spanMatches(o.span, f)) : visible
  const shown = matched.slice(0, CAP)
  const ticks = [0, 0.25, 0.5, 0.75, 1]
  const [z0, z1] = zoom
  const zw = z1 - z0
  const zoomed = z0 > 0 || z1 < 1
  const errorIds = useMemo(() => ordered.filter((o) => o.span.status === 'error').map((o) => o.span.spanID), [ordered])
  const parents = useMemo(() => ordered.filter((o) => o.childCount > 0), [ordered])

  // Bring the selected span into view — also when it was picked elsewhere
  // (a deep link, the operations table, a parent link in the span panel).
  useEffect(() => {
    if (!selectedId) return
    const o = ordered.find((x) => x.span.spanID === selectedId)
    if (o && o.ancestors.some((a) => collapsed.has(a))) {
      setCollapsed((cur) => new Set([...cur].filter((id) => !o.ancestors.includes(id))))
      return
    }
    const t = setTimeout(() => listRef.current?.querySelector(`[data-span="${selectedId}"]`)?.scrollIntoView({ block: 'nearest' }), 30)
    return () => clearTimeout(t)
  }, [selectedId, ordered, collapsed])

  const stepError = (dir: 1 | -1) => {
    if (!errorIds.length) return
    const i = selectedId ? errorIds.indexOf(selectedId) : -1
    const next = errorIds[(i + dir + errorIds.length) % errorIds.length] ?? errorIds[0]
    if (next !== selectedId) onSelect(next)
  }
  const barColor = (s: TraceSpan) => (s.status === 'error' ? ERR_COLOR : colorFor(services, s.serviceName))

  return (
    <section className={cn(cardCls, 'min-w-0')}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-edge-subtle px-3 py-2">
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Find span, attribute, ID…"
          aria-label="Find span"
          className="h-7 w-48 rounded-md border border-edge-default bg-surface-app px-2 text-[11px] text-content placeholder:text-content-subtle focus:border-brand-400 focus:outline-none"
        />
        {narrowed ? <span className="font-mono text-[11px] tabular-nums text-content-muted">{matched.length} match{matched.length === 1 ? '' : 'es'}</span> : null}
        {errorIds.length ? (
          <>
            <label className="inline-flex items-center gap-1.5 text-[11px] text-content-muted">
              <input type="checkbox" checked={errorsOnly} onChange={(e) => setErrorsOnly(e.target.checked)} className="h-3.5 w-3.5" />
              Errors only
            </label>
            <span className="inline-flex items-center">
              <button type="button" onClick={() => stepError(-1)} className={linkBtn} title="Previous error span" aria-label="Previous error span">‹</button>
              <span className="text-[11px] text-content-muted">error {selectedId && errorIds.includes(selectedId) ? `${errorIds.indexOf(selectedId) + 1}/` : ''}{errorIds.length}</span>
              <button type="button" onClick={() => stepError(1)} className={linkBtn} title="Next error span" aria-label="Next error span">›</button>
            </span>
          </>
        ) : null}
        <span className="inline-flex items-center">
          <button type="button" onClick={() => setCollapsed(new Set())} disabled={!collapsed.size} className={linkBtn}>Expand all</button>
          <button type="button" onClick={() => setCollapsed(new Set(parents.filter((o) => o.depth >= 1).map((o) => o.span.spanID)))} disabled={!parents.some((o) => o.depth >= 1)} className={linkBtn} title="Keep the root and its direct children">Collapse</button>
        </span>
        <span className="inline-flex items-center">
          <button type="button" onClick={() => setZoom(zoomBy(zoom, 0.5))} className={linkBtn} title="Zoom in" aria-label="Zoom in">＋</button>
          <button type="button" onClick={() => setZoom(zoomBy(zoom, 2))} disabled={!zoomed} className={linkBtn} title="Zoom out" aria-label="Zoom out">－</button>
          <button type="button" onClick={() => setZoom([0, 1])} disabled={!zoomed} className={linkBtn}>Reset zoom</button>
        </span>
        <div className="ml-auto flex flex-wrap items-center gap-3">
          <ServiceLegend services={services} />
          {errorIds.length ? <LegendDot color={ERR_COLOR}>error</LegendDot> : null}
        </div>
      </div>
      <div className="border-b border-edge-subtle px-2 py-1.5">
        <div className={cn('grid gap-2', ROW_GRID)}>
          <span className="self-center text-[10px] text-content-subtle">{zoomed ? `${fmtMs(total * z0)} – ${fmtMs(total * z1)} of ${fmtMs(total)}` : 'Drag across the overview to zoom'}</span>
          <Minimap ordered={ordered} t0={t0} total={total} zoom={zoom} onZoom={setZoom} color={barColor} />
          <span />
        </div>
      </div>
      <div className="overflow-x-auto">
        <div className="min-w-160">
          {/* ruler */}
          <div className={cn('grid gap-2 border-b border-edge-subtle px-2 py-1', ROW_GRID)}>
            <span className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">Service · operation</span>
            <div className="relative h-4">
              {ticks.map((t) => (
                <span key={t} className="absolute top-0 -translate-x-1/2 font-mono text-[9px] text-content-subtle first:translate-x-0 last:-translate-x-full" style={{ left: `${t * 100}%` }}>
                  {fmtMs(total * (z0 + t * zw))}
                </span>
              ))}
            </div>
            <span className="text-right text-[10px] font-semibold uppercase tracking-wider text-content-subtle">Dur.</span>
          </div>
          <ol ref={listRef}>
            {shown.length === 0 ? (
              <li className="px-3 py-8 text-center text-[12px] text-content-muted">
                No span matches.{' '}
                <button type="button" onClick={() => { setFilter(''); setErrorsOnly(false) }} className="font-medium text-brand-700 hover:underline dark:text-brand-300">Show every span</button>
              </li>
            ) : null}
            {shown.map(({ span: s, depth, childCount }) => {
              const a = (s.startMs - t0) / total
              const b = (s.endMs - t0) / total
              const left = Math.max(0, ((a - z0) / zw) * 100)
              const right = Math.min(100, ((b - z0) / zw) * 100)
              const off = b < z0 ? 'before' : a > z1 ? 'after' : null
              const err = s.status === 'error'
              const onPath = cp?.ids.has(s.spanID)
              const active = s.spanID === selectedId
              const isCollapsed = !narrowed && collapsed.has(s.spanID)
              return (
                <li key={s.spanID}>
                  <div
                    role="button"
                    tabIndex={0}
                    data-span={s.spanID}
                    aria-pressed={active}
                    onClick={() => onSelect(s.spanID)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        onSelect(s.spanID)
                      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                        e.preventDefault()
                        const li = e.currentTarget.parentElement
                        const sib = e.key === 'ArrowDown' ? li?.nextElementSibling : li?.previousElementSibling
                        ;(sib?.firstElementChild as HTMLElement | null)?.focus()
                      }
                    }}
                    className={cn(
                      'grid cursor-pointer items-center gap-2 px-2 py-0.75 text-[11px] outline-none focus-visible:bg-surface-hover',
                      ROW_GRID,
                      active ? 'bg-brand-500/10' : 'hover:bg-surface-hover',
                      cp && !onPath && 'opacity-45',
                    )}
                  >
                    <div className="flex min-w-0 items-center gap-1" style={{ paddingLeft: narrowed ? 0 : Math.min(depth, 24) * 12 }}>
                      {childCount > 0 && !narrowed ? (
                        <button
                          type="button"
                          aria-label={isCollapsed ? 'Expand' : 'Collapse'}
                          aria-expanded={!isCollapsed}
                          onClick={(e) => {
                            e.stopPropagation()
                            setCollapsed((cur) => {
                              const n = new Set(cur)
                              if (n.has(s.spanID)) n.delete(s.spanID)
                              else n.add(s.spanID)
                              return n
                            })
                          }}
                          className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle hover:bg-surface-sunken"
                        >
                          <IconChevronRight open={!isCollapsed} />
                        </button>
                      ) : (
                        <span className="w-4 shrink-0" />
                      )}
                      <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: colorFor(services, s.serviceName) }} />
                      <span className="shrink-0 font-mono text-[10px] text-content-subtle">{s.serviceName}</span>
                      <span className={cn('truncate font-mono text-content', active && 'font-semibold')} title={s.name}>{s.name}</span>
                      {isCollapsed ? <span className="shrink-0 rounded bg-surface-sunken px-1 font-mono text-[9px] text-content-subtle">+{childCount}</span> : null}
                      {err ? <span className="shrink-0 text-rose-600 dark:text-rose-400" title={s.statusMessage || 'error'}><IconBad /></span> : null}
                    </div>
                    <div className="relative h-3.5 overflow-hidden">
                      <div className="absolute inset-y-1.5 left-0 right-0 rounded-full bg-surface-sunken/70" />
                      {off ? (
                        <span className={cn('absolute inset-y-0 flex items-center font-mono text-[9px] text-content-subtle', off === 'before' ? 'left-0' : 'right-0')} title={off === 'before' ? 'Ends before the zoomed window' : 'Starts after the zoomed window'}>
                          {off === 'before' ? '‹' : '›'}
                        </span>
                      ) : (
                        <div
                          className={cn('absolute inset-y-0 rounded-sm', onPath && 'ring-2 ring-inset ring-content/60')}
                          style={{ left: `${left}%`, width: `max(2px, ${right - left}%)`, backgroundColor: barColor(s) }}
                        />
                      )}
                    </div>
                    <span className="text-right font-mono tabular-nums text-content-muted">{fmtMs(s.durationMs)}</span>
                  </div>
                </li>
              )
            })}
          </ol>
          {matched.length > CAP ? (
            <div className="px-3 py-2 text-[11px] text-content-subtle">This trace is very large: the first {CAP} of {matched.length} spans are drawn — collapse subtrees or use Find to reach the rest.</div>
          ) : null}
        </div>
      </div>
      {cp ? (
        <div className="border-t border-edge-subtle px-3 py-2 text-[11px] text-content-muted">
          Critical path: {cp.ids.size} spans gate the trace's {fmtMs(total)} end-to-end time. Outlined bars are on it; dimmed rows ran in parallel without delaying the end.
        </div>
      ) : null}
    </section>
  )
}

function SpanPanel({
  span,
  spans,
  t0,
  total,
  onClose,
  onSelect,
  onFilter,
}: {
  span: TraceSpan
  spans: TraceSpan[]
  t0: number
  total: number
  onClose(): void
  onSelect(id: string): void
  onFilter: FilterBy
}) {
  const toast = useToast()
  const [tab, setTab] = useState<'attributes' | 'resource' | 'events' | 'links'>('attributes')
  const [find, setFind] = useState('')
  const self = useMemo(() => selfTimes(spans).get(span.spanID) ?? 0, [spans, span.spanID])
  const parent = span.parentSpanID ? spans.find((s) => s.spanID === span.parentSpanID) : undefined
  const children = useMemo(() => spans.filter((s) => s.parentSpanID === span.spanID).length, [spans, span.spanID])
  const err = span.status === 'error'
  const logs = () => {
    const ns = span.resource['k8s.namespace.name']
    const pod = span.resource['k8s.pod.name']
    const sel = ns && pod ? `{namespace="${ns}", pod="${pod}"}` : ns ? `{namespace="${ns}"}` : '{namespace=~".+"}'
    goLogs(`${sel} |= "${span.traceID}"`, new Date(span.startMs - 30_000), new Date(span.endMs + 30_000))
  }
  const kv = (obj: Record<string, string>, scope: 'span' | 'resource') => {
    const f = find.trim().toLowerCase()
    const rows = Object.entries(obj).filter(([k, v]) => !f || k.toLowerCase().includes(f) || v.toLowerCase().includes(f)).sort(([a], [b]) => a.localeCompare(b))
    if (!rows.length && f) return <p className="text-[11px] text-content-subtle">No {scope === 'span' ? 'attribute' : 'resource attribute'} matches “{find.trim()}”.</p>
    return (
      <KvTable
        rows={rows}
        actions={(k) => (
          <span className="inline-flex items-center gap-0.5">
            <button
              type="button"
              title={`Copy the value of ${k}`}
              aria-label={`Copy the value of ${k}`}
              onClick={() => {
                copyText(obj[k])
                toast.success(`${k} copied`)
              }}
              className="flex h-5 w-5 items-center justify-center rounded text-content-subtle hover:bg-surface-sunken hover:text-content"
            >
              <IconCopy />
            </button>
            <button
              type="button"
              title={`Search traces where ${scope}.${k} = ${obj[k]}`}
              aria-label={`Search traces with this value of ${k}`}
              onClick={() => onFilter(scope, k, obj[k])}
              className="flex h-5 w-5 items-center justify-center rounded text-content-subtle hover:bg-surface-sunken hover:text-content"
            >
              <IconPlus />
            </button>
          </span>
        )}
      />
    )
  }
  return (
    <section className={cn(cardCls, 'min-w-0 space-y-3 p-4')}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="font-mono text-[10px] text-content-subtle">{span.serviceName} · {span.kind}</div>
          <div className="mt-0.5 break-all font-mono text-[13px] font-semibold text-content">{span.name}</div>
        </div>
        <button type="button" onClick={onClose} aria-label="Deselect span" className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-content-subtle hover:bg-surface-sunken hover:text-content">
          <IconClose />
        </button>
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-[11px]">
        <Meta label="Duration" value={fmtMs(span.durationMs)} />
        <Meta label="Self time" value={fmtMs(self)} />
        <Meta label="Starts at" value={`+${fmtMs(span.startMs - t0)}`} />
        <Meta label="Share of trace" value={`${((span.durationMs / total) * 100).toFixed(1)}%`} />
        <Meta
          label="Status"
          value={err ? (
            <span className="inline-flex items-center gap-1 font-medium text-rose-700 dark:text-rose-300"><IconBad /> error</span>
          ) : (
            <span className="inline-flex items-center gap-1 text-content"><IconOk /> {span.status}</span>
          )}
        />
        <Meta label="Scope" value={span.scope ?? '—'} />
        <Meta
          label="Parent"
          value={parent ? (
            <button type="button" onClick={() => onSelect(parent.spanID)} className="max-w-full truncate text-left text-brand-700 hover:underline dark:text-brand-300" title={`${parent.serviceName} · ${parent.name}`}>
              {parent.name}
            </button>
          ) : span.parentSpanID ? 'not in this trace' : 'root span'}
        />
        <Meta label="Children" value={children} />
      </dl>
      {span.statusMessage ? (
        <div className="rounded-md bg-rose-500/10 px-3 py-2 text-[11px] text-rose-800 dark:text-rose-200">{span.statusMessage}</div>
      ) : null}
      <div className="flex flex-wrap gap-1.5">
        <Button size="xs" onClick={logs}>Logs for span</Button>
        <Button size="xs" onClick={() => onFilter('resource', 'service.name', span.serviceName)} title={`Search traces through ${span.serviceName}`}>Traces of service</Button>
        <Button size="xs" variant="ghost" leading={<IconCopy />} onClick={() => { copyText(span.spanID); toast.success('Span ID copied') }}>Span ID</Button>
        <Button size="xs" variant="ghost" leading={<IconCopy />} onClick={() => { copyText(JSON.stringify(span, null, 2)); toast.success('Span copied as JSON') }}>JSON</Button>
      </div>
      <Segmented
        size="xs"
        value={tab}
        onChange={setTab}
        icons
        options={[
          { id: 'attributes', label: 'Attributes', count: Object.keys(span.attributes).length },
          { id: 'resource', label: 'Resource', count: Object.keys(span.resource).length },
          { id: 'events', label: 'Events', count: span.events.length },
          { id: 'links', label: 'Links', count: span.links.length },
        ]}
      />
      {(tab === 'attributes' && Object.keys(span.attributes).length > 8) || (tab === 'resource' && Object.keys(span.resource).length > 8) ? (
        <input value={find} onChange={(e) => setFind(e.target.value)} placeholder="Filter attributes…" aria-label="Filter attributes" className={cn(inputCls, 'h-7 w-full text-[11px]')} />
      ) : null}
      {tab === 'attributes' ? (
        kv(span.attributes, 'span')
      ) : tab === 'resource' ? (
        kv(span.resource, 'resource')
      ) : tab === 'events' ? (
        span.events.length === 0 ? <p className="text-[11px] text-content-subtle">No span events.</p> : (
          <ul className="space-y-2">
            {span.events.map((ev, i) => {
              const isErr = ev.name === 'exception' || ev.name.endsWith('.error')
              return (
                <li key={i} className="rounded-lg bg-surface-sunken/60 p-2 text-[11px]">
                  <div className="flex items-center gap-2">
                    {isErr ? <span className="text-rose-600 dark:text-rose-400"><IconBad /></span> : null}
                    <span className={cn('font-mono', isErr ? 'font-semibold text-rose-700 dark:text-rose-300' : 'text-content')}>{ev.name}</span>
                    <span className="ml-auto font-mono text-[10px] text-content-subtle">+{fmtMs(ev.timeMs - span.startMs)}</span>
                  </div>
                  {Object.keys(ev.attributes).length ? (
                    <div className="mt-1.5">
                      {ev.attributes['exception.stacktrace'] ? (
                        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-surface-sunken p-2 font-mono text-[10px] text-content">{ev.attributes['exception.stacktrace']}</pre>
                      ) : null}
                      <KvTable rows={Object.entries(ev.attributes).filter(([k]) => k !== 'exception.stacktrace')} />
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        )
      ) : span.links.length === 0 ? (
        <p className="text-[11px] text-content-subtle">No span links.</p>
      ) : (
        <ul className="space-y-1.5 text-[11px]">
          {span.links.map((l, i) => (
            <li key={i} className="flex items-center gap-2 font-mono">
              <a href={discoverHref('traces', { trace: l.traceID, span: l.spanID })} onClick={routeClick} className="text-brand-700 hover:underline dark:text-brand-300">{l.traceID.slice(0, 16)}…</a>
              <span className="text-content-subtle">span {l.spanID}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function Meta({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">{label}</dt>
      <dd className="mt-0.5 truncate font-mono tabular-nums text-content">{value}</dd>
    </div>
  )
}

function ServiceBreakdownView({ spans, services, total }: { spans: TraceSpan[]; services: string[]; total: number }) {
  const rows = useMemo(() => serviceBreakdown(spans), [spans])
  const cp = useMemo(() => criticalPath(spans), [spans])
  const cpBySvc = useMemo(() => {
    const m = new Map<string, number>()
    for (const s of spans) {
      const c = cp.contribution.get(s.spanID)
      if (c) m.set(s.serviceName, (m.get(s.serviceName) ?? 0) + c)
    }
    return m
  }, [spans, cp])
  const max = Math.max(0.001, ...rows.map((r) => r.selfMs))
  return (
    <section className="overflow-hidden rounded-xl bg-surface-raised">
      <div className="overflow-x-auto">
        <table className="w-full min-w-160 text-left text-[12px]">
          <thead className="bg-surface-sunken/50 text-[10px] uppercase tracking-wider text-content-subtle">
            <tr>
              <th className="px-3 py-2">Service</th>
              <th className="w-1/3 px-3 py-2">Self time</th>
              <th className="px-3 py-2 text-right">On critical path</th>
              <th className="px-3 py-2 text-right">Spans</th>
              <th className="px-3 py-2 text-right">Errors</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-edge-subtle">
            {rows.map((r) => (
              <tr key={r.service}>
                <td className="px-3 py-2">
                  <span className="inline-flex items-center gap-1.5 font-mono">
                    <span className="h-2 w-2 rounded-full" style={{ backgroundColor: colorFor(services, r.service) }} />
                    {r.service}
                  </span>
                </td>
                <td className="px-3 py-2">
                  <div className="flex items-center gap-2">
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-sunken">
                      <div className="h-full rounded-full" style={{ width: `${(r.selfMs / max) * 100}%`, backgroundColor: colorFor(services, r.service) }} />
                    </div>
                    <span className="w-20 text-right font-mono tabular-nums">{fmtMs(r.selfMs)}</span>
                  </div>
                </td>
                <td className="px-3 py-2 text-right font-mono tabular-nums text-content-muted">
                  {fmtMs(cpBySvc.get(r.service) ?? 0)} · {(((cpBySvc.get(r.service) ?? 0) / total) * 100).toFixed(0)}%
                </td>
                <td className="px-3 py-2 text-right font-mono tabular-nums text-content-muted">{r.spans}</td>
                <td className="px-3 py-2 text-right">
                  {r.errors ? (
                    <span className="inline-flex items-center gap-1 font-mono text-rose-700 dark:text-rose-300"><IconBad /> {r.errors}</span>
                  ) : <span className="font-mono text-content-subtle">0</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="border-t border-edge-subtle px-3 py-2 text-[11px] text-content-muted">
        Self time is a span's duration minus the time covered by its children — where the work actually happened.
      </div>
    </section>
  )
}

/* ─────────────────────── compare ─────────────────────── */

function CompareDrawer({ a, b, hits, onClose }: { a: string; b: string; hits: TraceHit[]; onClose(): void }) {
  const qa = useTempoTrace(a)
  const qb = useTempoTrace(b)
  const rows = useMemo(() => (qa.data && qb.data ? compareTraces(qa.data, qb.data) : []), [qa.data, qb.data])
  const ha = hits.find((h) => h.traceID === a)
  const hb = hits.find((h) => h.traceID === b)
  const max = Math.max(0.001, ...rows.map((r) => Math.max(r.aMs, r.bMs)))
  return (
    <Drawer open onClose={onClose} widthId="discover.trace-compare" width="max-w-5xl" title="Compare traces" subtitle="Total span time per service · operation, A → B. Sorted by the size of the change.">
      <div className="space-y-4 p-5">
        <div className="grid gap-3 sm:grid-cols-2">
          {([
            { k: 'A', id: a, h: ha, data: qa.data },
            { k: 'B', id: b, h: hb, data: qb.data },
          ] as Array<{ k: string; id: string; h?: TraceHit; data?: TraceSpan[] }>).map(({ k, id, h, data }) => (
            <div key={k} className="rounded-xl bg-surface-raised p-3">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-content-subtle">Trace {k}</div>
              <div className="mt-1 truncate font-mono text-[12px] text-content">{h?.rootServiceName} · {h?.rootTraceName}</div>
              <div className="font-mono text-[11px] text-content-muted">{fmtMs(h?.durationMs ?? NaN)} · {data?.length ?? '…'} spans · {id.slice(0, 16)}</div>
            </div>
          ))}
        </div>
        {qa.isLoading || qb.isLoading ? (
          <div className="flex items-center gap-2 text-sm text-content-muted"><Spinner size={14} /> Loading both traces…</div>
        ) : qa.isError || qb.isError ? (
          <SourceError tool="Tempo" error={qa.error ?? qb.error} icon={<TempoIcon size={20} />} />
        ) : (
          <div className="overflow-x-auto rounded-xl bg-surface-raised">
            <table className="w-full min-w-180 text-left text-[12px]">
              <thead className="bg-surface-sunken/50 text-[10px] uppercase tracking-wider text-content-subtle">
                <tr>
                  <th className="px-3 py-2">Service · operation</th>
                  <th className="w-1/3 px-3 py-2">A vs B</th>
                  <th className="px-3 py-2 text-right">A</th>
                  <th className="px-3 py-2 text-right">B</th>
                  <th className="px-3 py-2 text-right">Δ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-edge-subtle">
                {rows.slice(0, 200).map((r) => (
                  <tr key={r.key}>
                    <td className="max-w-[320px] truncate px-3 py-1.5 font-mono"><span className="text-content-subtle">{r.service}</span> · {r.name}</td>
                    <td className="px-3 py-1.5">
                      <div className="space-y-0.5">
                        <div className="h-1.5 rounded-full bg-sky-500" style={{ width: `${(r.aMs / max) * 100}%` }} title={`A ${fmtMs(r.aMs)}`} />
                        <div className="h-1.5 rounded-full bg-violet-500" style={{ width: `${(r.bMs / max) * 100}%` }} title={`B ${fmtMs(r.bMs)}`} />
                      </div>
                    </td>
                    <td className="px-3 py-1.5 text-right font-mono tabular-nums text-content-muted">{r.aCount ? `${fmtMs(r.aMs)} ×${r.aCount}` : '—'}</td>
                    <td className="px-3 py-1.5 text-right font-mono tabular-nums text-content-muted">{r.bCount ? `${fmtMs(r.bMs)} ×${r.bCount}` : '—'}</td>
                    <td className="px-3 py-1.5 text-right font-mono tabular-nums text-content">{r.deltaMs > 0 ? '+' : ''}{fmtMs(r.deltaMs).replace('—', '0')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="flex items-center gap-3 border-t border-edge-subtle px-3 py-2">
              <LegendDot color="var(--color-sky-500)">A</LegendDot>
              <LegendDot color="var(--color-violet-500)">B</LegendDot>
            </div>
          </div>
        )}
      </div>
    </Drawer>
  )
}

/* ─────────────────────── services · RED ─────────────────────── */

function ServicesRed({ start, end, onSearch, fallback }: { start: Date; end: Date; onSearch(service: string): void; fallback: React.ReactNode }) {
  const fam = useSpanMetricsFamily()
  const [service, setService] = useState<string | null>(null)
  const table = useRedTable(fam.data, undefined)
  if (fam.isLoading) {
    return <div className="flex items-center gap-2 rounded-xl bg-surface-raised p-6 text-sm text-content-muted"><Spinner size={14} /> Looking for spanmetrics in Prometheus…</div>
  }
  if (fam.isError) return <div className="space-y-4"><SourceError compact tool="Prometheus" error={fam.error} onRetry={() => fam.refetch()} />{fallback}</div>
  // No span metrics scraped: summarise the traces the current search returned instead.
  if (!fam.data) return <div className="space-y-4">{fallback}</div>
  return (
    <div className="space-y-4">
      <InlineHint>
        Source: <span className="font-medium text-content">{fam.data.label}</span> — <code className="font-mono">{fam.data.calls}</code>
        {fam.data.latency ? <> and <code className="font-mono">{fam.data.latency}</code></> : ' (no latency histogram found — p95 unavailable)'}; rates over the last 5 minutes, server/consumer spans preferred.
      </InlineHint>
      <RedTable
        title="Services"
        q={table}
        onPick={(n) => setService(n)}
        picked={service}
        action={(n) => <Button size="xs" variant="ghost" onClick={() => onSearch(n)}>Traces</Button>}
      />
      {service ? <ServiceDetail fam={fam.data} service={service} start={start} end={end} onClose={() => setService(null)} /> : null}
    </div>
  )
}

function RedTable({
  title,
  q,
  onPick,
  picked,
  action,
}: {
  title: string
  q: ReturnType<typeof useRedTable>
  onPick?(name: string): void
  picked?: string | null
  action?(name: string): React.ReactNode
}) {
  if (q.isLoading) return <div className="flex items-center gap-2 p-4 text-sm text-content-muted"><Spinner size={12} /> Querying…</div>
  if (q.isError) return <SourceError compact tool="Prometheus" error={q.error} onRetry={() => q.refetch()} />
  const rows: RedRow[] = q.data ?? []
  if (!rows.length) return <EmptyState compact title="No span traffic in the last 5 minutes" />
  return (
    <section className="overflow-hidden rounded-xl bg-surface-raised">
      <div className="border-b border-edge-subtle px-3 py-2 text-[10px] font-semibold uppercase tracking-wider text-content-subtle">{title} · {rows.length}</div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-140 text-left text-[12px]">
          <thead className="bg-surface-sunken/50 text-[10px] uppercase tracking-wider text-content-subtle">
            <tr>
              <th className="px-3 py-2">Name</th>
              <th className="px-3 py-2 text-right">Rate</th>
              <th className="px-3 py-2 text-right">Errors</th>
              <th className="px-3 py-2 text-right">p95</th>
              {action ? <th className="w-px px-3 py-2" /> : null}
            </tr>
          </thead>
          <tbody className="divide-y divide-edge-subtle">
            {rows.map((r) => {
              const bad = (r.errorPct ?? 0) >= 5
              const warn = !bad && (r.errorPct ?? 0) >= 1
              return (
                <tr
                  key={r.name}
                  onClick={onPick ? () => onPick(r.name) : undefined}
                  className={cn(onPick && 'cursor-pointer hover:bg-surface-hover', picked === r.name && 'bg-brand-500/10')}
                >
                  <td className="max-w-90 truncate px-3 py-2 font-mono text-content">{r.name}</td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums text-content">{r.rps == null ? '—' : `${r.rps.toFixed(r.rps < 10 ? 2 : 0)}/s`}</td>
                  <td className="px-3 py-2 text-right">
                    {r.errorPct == null ? <span className="font-mono text-content-subtle">—</span> : (
                      <span className={cn('inline-flex items-center gap-1 font-mono tabular-nums', bad ? 'text-rose-700 dark:text-rose-300' : warn ? 'text-amber-700 dark:text-amber-300' : 'text-content-muted')}>
                        {bad ? <IconBad /> : null}
                        {r.errorPct.toFixed(2)}%
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right font-mono tabular-nums text-content">{r.p95Ms == null ? '—' : fmtMs(r.p95Ms)}</td>
                  {action ? <td className="px-3 py-1.5" onClick={(e) => e.stopPropagation()}>{action(r.name)}</td> : null}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function ServiceDetail({ fam, service, start, end, onClose }: { fam: SpanMetricsFamily; service: string; start: Date; end: Date; onClose(): void }) {
  const series = useRedSeries(fam, service, start, end)
  const ops = useRedTable(fam, service)
  const fmtT = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <h3 className="font-mono text-sm font-semibold text-content">{service}</h3>
        <Button size="xs" variant="ghost" onClick={onClose} className="ml-auto">Close</Button>
      </div>
      {series.isError ? (
        <SourceError compact tool="Prometheus" error={series.error} onRetry={() => series.refetch()} />
      ) : (
        <div className="grid gap-4 lg:grid-cols-3">
          <Card title="Rate · req/s">
            <TimeSeriesChart height={140} series={[{ name: 'rate', points: series.data?.rps ?? [] }]} formatY={(v) => v.toFixed(v < 10 ? 2 : 0)} formatTime={fmtT} emptyLabel={series.isLoading ? 'Loading…' : 'No samples'} />
          </Card>
          <Card title="Errors · req/s">
            <TimeSeriesChart height={140} series={[{ name: 'errors', points: series.data?.err ?? [], color: ERR_COLOR }]} formatY={(v) => v.toFixed(v < 10 ? 2 : 0)} formatTime={fmtT} emptyLabel={series.isLoading ? 'Loading…' : 'No error spans'} />
          </Card>
          <Card title="p95 latency">
            <TimeSeriesChart height={140} series={[{ name: 'p95', points: series.data?.p95 ?? [] }]} formatY={(v) => fmtMs(v)} formatTime={fmtT} emptyLabel={series.isLoading ? 'Loading…' : fam.latency ? 'No samples' : 'No latency histogram'} />
          </Card>
        </div>
      )}
      <RedTable title={`Operations of ${service}`} q={ops} />
    </div>
  )
}
