import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, IconPlus, Modal, useToast } from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import {
  breakdownLabel,
  buildFunnelsQuery,
  type DateRangeId,
  decodeFunnelSpec,
  encodeFunnelSpec,
  filterSavedInsights,
  formatSeconds,
  FUNNEL_WINDOW_UNITS,
  type FunnelBreakdown,
  funnelCsv,
  funnelMath,
  type FunnelSpec,
  funnelSpecFromInsight,
  type FunnelStepSpec,
  type FunnelWindowUnit,
  parseFunnel,
  parseFunnelTrends,
  parseTimeToConvert,
  pctChange,
  type PropertyFilter,
  type SavedInsight,
  type SavedSort,
  totalSteps,
  useDeleteInsight,
  useEventDefinitions,
  usePHQuery,
  useSavedInsights,
  useSaveInsight,
  worstStep,
} from '../data/posthog.ts'
import { copyText, MiniSelect, Segmented, StatTile } from './discover-ui.tsx'
import { discoverUrl, patchParams, readParam } from '../data/discover-nav.ts'
import { Loading, NoData, seriesColor, SERIES_MAX, VizStyle, Widget } from './viz.tsx'
import { BreakdownPicker, Delta, EventPicker, FilterBar, FitTimeSeries, fmtNum, fmtPct, OpenInPostHog, PostHogState, RangePicker } from './posthog-ui.tsx'

/**
 * Funnels — build, run and save PostHog funnels.
 *
 * Saved funnels are PostHog insights (`FunnelsQuery`); picking one loads its
 * steps, per-step filters, conversion window, order, exclusions and breakdown
 * into the editor. Every edit re-runs the query live, so the page always
 * shows what PostHog computes:
 *
 *   • Steps — conversion from the first step and from the previous one,
 *     people lost, average / median time to convert, optionally against the
 *     previous period, and per breakdown value.
 *   • Over time — the conversion rate per day / hour (`funnelVizType: trends`).
 *   • Time to convert — how long completing takes (`time_to_convert`).
 *
 * "Save" writes the insight back to PostHog (new, update or a copy); the
 * steps export as CSV. Deep links: `?section=funnels&funnel=<id>` opens a
 * saved funnel, `&fq=<spec>` carries an unsaved one, `&fview=` the result tab.
 */

const EMPTY: FunnelSpec = { steps: [{ event: '$pageview' }, { event: '' }], range: '-30d', windowDays: 14, order: 'ordered' }
const MAX_STEPS = 10

type ResultView = 'steps' | 'trends' | 'time'
const VIEWS: ResultView[] = ['steps', 'trends', 'time']

export function Funnels() {
  const saved = useSavedInsights('FunnelsQuery')
  const events = useEventDefinitions()
  const toast = useToast()
  // An unsaved funnel carried in the URL wins over "open the first saved one".
  const restored = useRef(decodeFunnelSpec(readParam('fq')))
  const [activeId, setActiveId] = useState<number | null>(() => {
    const p = Number(readParam('funnel'))
    return Number.isFinite(p) && p > 0 ? p : null
  })
  const [spec, setSpec] = useState<FunnelSpec>(() => (restored.current ? { ...EMPTY, ...restored.current, steps: padSteps(restored.current.steps) } : EMPTY))
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [dirty, setDirty] = useState(!!restored.current)
  const [view, setView] = useState<ResultView>(() => (VIEWS.includes(readParam('fview') as ResultView) ? (readParam('fview') as ResultView) : 'steps'))
  const [compare, setCompare] = useState(false)
  const active = saved.data?.find((i) => i.id === activeId) ?? null
  const missing = useRef(false)
  const loaded = useRef<number | null>(null)

  // Load a saved funnel into the editor; default to the first one.
  useEffect(() => {
    if (!saved.data) return
    if (activeId != null && !active && !missing.current) {
      // A link to a funnel that is gone (deleted in PostHog, or another project).
      missing.current = true
      toast.warning('That saved funnel no longer exists in PostHog', { description: 'It may have been deleted. Pick another one, or build a new funnel.' })
      setActiveId(null)
      return
    }
    const target = active ?? (activeId == null && !dirty ? saved.data[0] : null)
    if (!target) return
    // A background re-read of the list must not wipe edits in progress.
    if (loaded.current === target.id && dirty) return
    loaded.current = target.id
    setName(target.name ?? target.derived_name ?? '')
    setDescription(target.description ?? '')
    if (restored.current) {
      // Keep the edits the link carried; they sit on top of this saved funnel.
      restored.current = null
      setActiveId(target.id)
      return
    }
    const s = funnelSpecFromInsight(target)
    if (s) {
      setSpec({ ...EMPTY, ...s, steps: padSteps(s.steps) })
      setActiveId(target.id)
      setDirty(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load on selection
  }, [saved.data, activeId])

  const validSteps = spec.steps.filter((s) => s.event)
  const runnable = validSteps.length >= 2
  const runSpec = useMemo(() => ({ ...spec, steps: validSteps }), [spec]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    patchParams({
      funnel: activeId != null && activeId > 0 ? String(activeId) : undefined,
      fq: dirty && validSteps.length ? encodeFunnelSpec(spec) : undefined,
      fview: view === 'steps' ? undefined : view,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, dirty, spec, view])

  const update = (p: Partial<FunnelSpec>) => {
    setSpec((s) => ({ ...s, ...p }))
    setDirty(true)
  }
  const revert = () => {
    const s = active ? funnelSpecFromInsight(active) : null
    if (!active || !s) return
    setSpec({ ...EMPTY, ...s, steps: padSteps(s.steps) })
    setName(active.name ?? active.derived_name ?? '')
    setDescription(active.description ?? '')
    setDirty(false)
  }

  const query = runnable ? buildFunnelsQuery(runSpec) : null
  const result = usePHQuery(['funnel'], query, parseFunnel)
  const previous = usePHQuery(['funnel', 'previous'], runnable && compare ? buildFunnelsQuery(runSpec, 'steps', { previous: true }) : null, parseFunnel)

  if (saved.isError && !saved.data) return <PostHogState error={saved.error} onRetry={() => saved.refetch()} />

  const noEvents = events.isSuccess && events.data.length === 0

  return (
    <div className="space-y-4">
      <VizStyle />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[272px_minmax(0,1fr)]">
        <SavedList
          list={saved.data ?? []}
          loading={saved.isLoading}
          activeId={activeId}
          onPick={(id) => {
            restored.current = null
            missing.current = false
            setActiveId(id)
            setDirty(false)
          }}
          onNew={() => {
            restored.current = null
            setActiveId(null)
            setSpec(EMPTY)
            setName('')
            setDescription('')
            setDirty(true)
          }}
        />

        <div className="min-w-0 space-y-4">
          <Editor
            spec={spec}
            name={name}
            description={description}
            onName={(n) => {
              setName(n)
              setDirty(true)
            }}
            onDescription={(d) => {
              setDescription(d)
              setDirty(true)
            }}
            update={update}
            active={active}
            dirty={dirty}
            query={query}
            onRevert={revert}
            onSaved={(id) => {
              setActiveId(id)
              setDirty(false)
            }}
            onDeleted={() => {
              setActiveId(null)
              setDirty(false)
            }}
          />
          {noEvents ? (
            <NoData title="PostHog has not captured any events yet" hint="Funnel steps are picked from real events. Once your app sends events to PostHog they show up in the step pickers." height={160} />
          ) : !runnable ? (
            <NoData title="Add at least two steps" hint="Pick real events captured by PostHog for each step." height={160} />
          ) : result.isLoading ? <Loading height={240} /> : result.isError ? (
            <PostHogState error={result.error} onRetry={() => result.refetch()} compact />
          ) : (
            <Results
              groups={result.data ?? []}
              previous={compare ? previous.data : undefined}
              previousLoading={compare && previous.isLoading}
              fetching={result.isFetching}
              spec={runSpec}
              name={name}
              view={view}
              onView={setView}
              compare={compare}
              onCompare={setCompare}
              shareUrl={() => discoverUrl('funnels', { funnel: activeId != null && activeId > 0 ? String(activeId) : undefined, fq: dirty ? encodeFunnelSpec(spec) : undefined, fview: view === 'steps' ? undefined : view })}
            />
          )}
        </div>
      </div>
    </div>
  )
}

/** A change too small to show at one decimal is no change (and must not read as a drop). */
const steady = (pct: number | null) => (pct != null && Math.abs(pct) < 0.05 ? 0 : pct)

/** The editor always offers at least two step slots. */
function padSteps(steps: FunnelStepSpec[]): FunnelStepSpec[] {
  const out = steps.length ? [...steps] : [{ event: '$pageview' }]
  while (out.length < 2) out.push({ event: '' })
  return out
}

/* ─────────── saved funnels ─────────── */

function SavedList({ list, loading, activeId, onPick, onNew }: { list: SavedInsight[]; loading: boolean; activeId: number | null; onPick(id: number): void; onNew(): void }) {
  const [q, setQ] = useState('')
  const [sort, setSort] = useState<SavedSort>('recent')
  const shown = useMemo(() => filterSavedInsights(list, q, sort), [list, q, sort])
  return (
    <aside className="flex min-w-0 flex-col gap-2 self-start rounded-xl bg-surface-raised p-2.5 lg:sticky lg:top-4">
      <div className="flex items-center justify-between gap-2 px-1">
        <h2 className="text-[12px] font-semibold text-content">Saved funnels</h2>
        <Button leading={<IconPlus />} size="xs" variant="primary" onClick={onNew}>New</Button>
      </div>
      {list.length > 0 ? (
        <div className="flex items-center gap-1.5">
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search…" aria-label="Search saved funnels" className="h-8 min-w-0 flex-1 rounded-md border border-edge-default bg-surface-raised px-2 text-xs text-content focus:border-brand-400 focus:outline-none" />
          <MiniSelect label="Sort saved funnels" value={sort} onChange={(v) => setSort(v as SavedSort)} options={[['recent', 'Recent'], ['name', 'A–Z']]} />
        </div>
      ) : null}
      {loading ? <Loading height={80} /> : shown.length === 0 ? (
        <p className="px-1 py-2 text-[12px] leading-relaxed text-content-muted">
          {list.length ? 'No saved funnel matches.' : 'No funnels are saved in PostHog yet. Build one on the right and choose “Save funnel”.'}
        </p>
      ) : (
        <ul className="max-h-[60vh] space-y-0.5 overflow-y-auto">
          {shown.map((i) => {
            const steps = funnelSpecFromInsight(i)?.steps.length ?? 0
            const on = activeId === i.id
            return (
              <li key={i.id}>
                <button
                  type="button"
                  onClick={() => onPick(i.id)}
                  aria-current={on ? 'true' : undefined}
                  title={i.description || undefined}
                  className={cn('block w-full rounded-md px-2.5 py-2 text-left', on ? 'bg-brand-500/10' : 'hover:bg-surface-hover')}
                >
                  <div className="truncate text-[13px] font-medium text-content">{i.name || i.derived_name || 'Untitled funnel'}</div>
                  {i.description ? <div className="truncate text-[11px] text-content-muted">{i.description}</div> : null}
                  <div className="text-[11px] text-content-subtle">
                    {steps} step{steps === 1 ? '' : 's'}
                    {i.last_modified_at ? ` · ${formatRelative(i.last_modified_at)}` : ''}
                    {i.created_by?.first_name ? ` · ${i.created_by.first_name}` : ''}
                  </div>
                </button>
              </li>
            )
          })}
        </ul>
      )}
      <div className="px-1 pt-1"><OpenInPostHog path="/insights?insight=FUNNELS" label="All funnels" /></div>
    </aside>
  )
}

/* ─────────── editor ─────────── */

const iconBtn = 'flex h-7 w-7 items-center justify-center rounded text-content-subtle hover:bg-surface-hover hover:text-content disabled:opacity-30 disabled:hover:bg-transparent'
const UNIT_LABEL: Record<FunnelWindowUnit, string> = { minute: 'minutes', hour: 'hours', day: 'days', week: 'weeks', month: 'months' }
const UNIT_MAX: Record<FunnelWindowUnit, number> = { minute: 1440, hour: 720, day: 365, week: 52, month: 12 }

/** "14 days", "1 hour" — the conversion window in words. */
function windowText(spec: FunnelSpec): string {
  const u = spec.windowUnit ?? 'day'
  return `${spec.windowDays} ${spec.windowDays === 1 ? u : UNIT_LABEL[u]}`
}

function Editor({
  spec,
  name,
  description,
  onName,
  onDescription,
  update,
  active,
  dirty,
  query,
  onRevert,
  onSaved,
  onDeleted,
}: {
  spec: FunnelSpec
  name: string
  description: string
  onName(n: string): void
  onDescription(d: string): void
  update(p: Partial<FunnelSpec>): void
  active: SavedInsight | null
  dirty: boolean
  query: Record<string, unknown> | null
  onRevert(): void
  onSaved(id: number): void
  onDeleted(): void
}) {
  const save = useSaveInsight()
  const del = useDeleteInsight()
  const toast = useToast()
  const [confirmDelete, setConfirmDelete] = useState(false)
  // Which steps show their label + filter row (those that already have either start open).
  const [open, setOpen] = useState<Set<number>>(() => new Set(spec.steps.flatMap((s, i) => (s.name || s.filters?.length ? [i] : []))))
  useEffect(() => {
    setOpen(new Set(spec.steps.flatMap((s, i) => (s.name || s.filters?.length ? [i] : []))))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset when another funnel is loaded
  }, [active?.id])

  const patchStep = (i: number, p: Partial<FunnelStepSpec>) => update({ steps: spec.steps.map((s, j) => (j === i ? { ...s, ...p } : s)) })
  const move = (i: number, d: -1 | 1) => {
    const next = [...spec.steps]
    const j = i + d
    if (j < 0 || j >= next.length) return
    ;[next[i], next[j]] = [next[j], next[i]]
    update({ steps: next })
    setOpen((o) => new Set([...o].map((x) => (x === i ? j : x === j ? i : x))))
  }
  const removeStep = (i: number) => {
    update({ steps: spec.steps.filter((_, j) => j !== i) })
    setOpen((o) => new Set([...o].filter((x) => x !== i).map((x) => (x > i ? x - 1 : x))))
  }
  const doSave = (asNew: boolean) => {
    const fallback = spec.steps.filter((s) => s.event).map((s) => s.name || s.event).join(' → ')
    const base = name.trim() || fallback
    save.mutate(
      { id: asNew ? undefined : active?.id, name: asNew && active && base === (active.name ?? '') ? `${base} (copy)` : base, description: description.trim(), source: query! },
      {
        onSuccess: (res) => {
          toast.success(asNew && active ? 'Saved as a new funnel in PostHog' : active ? 'Funnel updated in PostHog' : 'Funnel saved to PostHog')
          onSaved(res.id)
        },
        onError: (e) => toast.error('PostHog did not save the funnel', { description: (e as Error).message }),
      },
    )
  }
  const unit = spec.windowUnit ?? 'day'
  const exclusions = spec.exclusions ?? []
  const unordered = spec.order === 'unordered'

  return (
    <Widget
      className="h-auto"
      title={
        <input
          value={name}
          onChange={(e) => onName(e.target.value)}
          placeholder="Untitled funnel"
          aria-label="Funnel name"
          className="w-full min-w-0 rounded border border-transparent bg-transparent px-1 text-sm font-semibold text-content hover:border-edge-default focus:border-brand-400 focus:outline-none"
        />
      }
      subtitle={<span className="px-1">{active ? `Saved insight · ${dirty ? 'unsaved changes' : 'in sync with PostHog'}` : 'New funnel · not saved yet'}</span>}
      actions={
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {active ? <OpenInPostHog path={`/insights/${active.short_id}`} label="PostHog" /> : null}
          {active ? <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(true)}>Delete</Button> : null}
          {active && dirty ? <Button size="sm" variant="ghost" onClick={onRevert} title="Back to what is saved in PostHog">Discard changes</Button> : null}
          {active ? <Button size="sm" disabled={!query} loading={save.isPending && save.variables?.id == null} onClick={() => doSave(true)}>Save as new</Button> : null}
          <Button size="sm" variant="primary" disabled={!query || (!dirty && !!active)} loading={save.isPending && (save.variables?.id != null || !active)} onClick={() => doSave(false)}>
            {active ? 'Save' : 'Save funnel'}
          </Button>
        </div>
      }
    >
      <div className="space-y-3">
        <input
          value={description}
          onChange={(e) => onDescription(e.target.value)}
          placeholder="What this funnel measures (optional)"
          aria-label="Funnel description"
          maxLength={400}
          className="w-full rounded border border-transparent bg-transparent px-1 text-[12px] text-content-muted hover:border-edge-default focus:border-brand-400 focus:text-content focus:outline-none"
        />
        <ol className="space-y-1.5">
          {spec.steps.map((s, i) => {
            const isOpen = open.has(i)
            const extras = (s.name ? 1 : 0) + (s.filters?.filter((f) => f.key || f.type === 'cohort').length ?? 0)
            return (
              <li key={i}>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-surface-sunken font-mono text-[11px] font-semibold text-content">{i + 1}</span>
                  <EventPicker value={s.event || null} onChange={(v) => patchStep(i, { event: v ?? '' })} label={`Step ${i + 1} event`} />
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => setOpen((o) => {
                      const n = new Set(o)
                      if (n.has(i)) n.delete(i)
                      else n.add(i)
                      return n
                    })}
                    className={cn('inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11px] font-medium hover:bg-surface-hover', extras ? 'text-content' : 'text-content-muted')}
                    title="Label this step, or count only events with certain properties"
                  >
                    Label &amp; filters{extras ? <span className="rounded bg-brand-500/10 px-1 font-mono text-[10px] text-content">{extras}</span> : null}
                  </button>
                  <span className="ml-auto flex items-center">
                    <button type="button" onClick={() => move(i, -1)} disabled={i === 0} className={iconBtn} aria-label={`Move step ${i + 1} up`}>↑</button>
                    <button type="button" onClick={() => move(i, 1)} disabled={i === spec.steps.length - 1} className={iconBtn} aria-label={`Move step ${i + 1} down`}>↓</button>
                    <button type="button" onClick={() => removeStep(i)} disabled={spec.steps.length <= 2} className={iconBtn} aria-label={`Remove step ${i + 1}`}>×</button>
                  </span>
                </div>
                {isOpen ? (
                  <div className="ml-[30px] mt-1.5 flex flex-wrap items-center gap-1.5 rounded-lg bg-surface-sunken/60 p-2">
                    <input
                      value={s.name ?? ''}
                      onChange={(e) => patchStep(i, { name: e.target.value || undefined })}
                      placeholder={s.event ? `Label (shown instead of ${s.event})` : 'Label'}
                      aria-label={`Step ${i + 1} label`}
                      maxLength={120}
                      className="h-7 w-56 max-w-full rounded-md border border-edge-default bg-surface-raised px-2 text-[12px] text-content focus:border-brand-400 focus:outline-none"
                    />
                    <FilterBar filters={s.filters ?? []} onChange={(f: PropertyFilter[]) => patchStep(i, { filters: f.length ? f : undefined })} />
                  </div>
                ) : null}
              </li>
            )
          })}
        </ol>
        <Button leading={<IconPlus width={12} height={12} />} size="xs" onClick={() => update({ steps: [...spec.steps, { event: '' }] })} disabled={spec.steps.length >= MAX_STEPS}>Add step</Button>

        <div className="flex flex-wrap items-center gap-2 border-t border-edge-subtle pt-3">
          <RangePicker value={spec.range} onChange={(r: DateRangeId) => update({ range: r })} />
          <label className="inline-flex items-center gap-1.5 text-[12px] text-content-muted">
            Convert within
            <input
              type="number"
              min={1}
              max={UNIT_MAX[unit]}
              value={spec.windowDays}
              onChange={(e) => update({ windowDays: Math.max(1, Math.min(UNIT_MAX[unit], Math.round(Number(e.target.value)) || 1)) })}
              aria-label="Conversion window length"
              className="h-8 w-16 rounded-md border border-edge-default bg-surface-raised px-2 text-[12px] text-content"
            />
          </label>
          <MiniSelect
            label="Conversion window unit"
            value={unit}
            onChange={(v) => update({ windowUnit: v as FunnelWindowUnit, windowDays: Math.min(spec.windowDays, UNIT_MAX[v as FunnelWindowUnit]) })}
            options={FUNNEL_WINDOW_UNITS.map((u) => [u, UNIT_LABEL[u]])}
          />
          <MiniSelect
            label="Step order"
            value={spec.order ?? 'ordered'}
            onChange={(v) => update({ order: v as FunnelSpec['order'] })}
            options={[['ordered', 'Sequential'], ['strict', 'Strict order'], ['unordered', 'Any order']]}
          />
          <BreakdownPicker value={spec.breakdown ?? ''} type={spec.breakdownType ?? 'event'} onChange={(v, t) => update({ breakdown: v || undefined, breakdownType: t })} />
        </div>

        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
          <span className="text-[11px] font-medium text-content-subtle">Everyone counted must match</span>
          <FilterBar filters={spec.filters ?? []} onChange={(f) => update({ filters: f })} />
        </div>

        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
          <span className="text-[11px] font-medium text-content-subtle" title="People who do one of these between the first and the last step are left out of the funnel">Leave out people who did</span>
          {exclusions.map((ev, i) => (
            <span key={i} className="inline-flex items-center gap-0.5">
              <EventPicker value={ev || null} onChange={(v) => update({ exclusions: exclusions.map((x, j) => (j === i ? v ?? '' : x)) })} label={`Excluded event ${i + 1}`} className="max-w-[12rem]" />
              <button type="button" onClick={() => update({ exclusions: exclusions.filter((_, j) => j !== i) })} className={iconBtn} aria-label={`Remove excluded event ${i + 1}`}>×</button>
            </span>
          ))}
          <button
            type="button"
            disabled={unordered || exclusions.length >= 5}
            title={unordered ? 'PostHog cannot exclude events when steps may happen in any order' : undefined}
            onClick={() => update({ exclusions: [...exclusions, ''] })}
            className="inline-flex h-7 items-center rounded-md border border-dashed border-edge-default px-2 text-[11px] text-content-muted hover:text-content disabled:opacity-40"
          >
            + Event
          </button>
          {unordered && exclusions.some(Boolean) ? <span className="text-[11px] text-content-muted">Not applied while steps are in any order.</span> : null}
        </div>
      </div>
      <Modal
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title="Delete this funnel?"
        description={`“${name || 'Untitled funnel'}” is removed from PostHog’s saved insights, and from any PostHog dashboard it is on.`}
        footer={
          <div className="flex w-full justify-end gap-2">
            <Button size="sm" onClick={() => setConfirmDelete(false)}>Cancel</Button>
            <Button
              size="sm"
              variant="danger"
              loading={del.isPending}
              onClick={() =>
                del.mutate(active!.id, {
                  onSuccess: () => {
                    toast.success('Funnel deleted')
                    setConfirmDelete(false)
                    onDeleted()
                  },
                  onError: (e) => toast.error('PostHog did not delete the funnel', { description: (e as Error).message }),
                })}
            >
              Delete
            </Button>
          </div>
        }
      >
        <span />
      </Modal>
    </Widget>
  )
}

/* ─────────── results ─────────── */

function downloadCsv(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function Results({
  groups,
  previous,
  previousLoading,
  fetching,
  spec,
  name,
  view,
  onView,
  compare,
  onCompare,
  shareUrl,
}: {
  groups: FunnelBreakdown[]
  previous?: FunnelBreakdown[]
  previousLoading: boolean
  fetching: boolean
  spec: FunnelSpec
  name: string
  view: ResultView
  onView(v: ResultView): void
  compare: boolean
  onCompare(v: boolean): void
  shareUrl(): string
}) {
  const toast = useToast()
  // Without a breakdown there is one group; with one, total the steps for the ladder.
  const total = useMemo(() => totalSteps(groups), [groups])
  const m = funnelMath(total)
  const pm = previous ? funnelMath(totalSteps(previous)) : null
  const entered = total[0]?.count ?? 0
  const last = m.steps[m.steps.length - 1]
  const worst = worstStep(m.steps)
  const slowest = m.steps.reduce((a, s, i) => (s.avgTime != null && (a < 0 || s.avgTime > (m.steps[a].avgTime ?? 0)) ? i : a), -1)
  const prevHas = !!pm && (pm.steps[0]?.count ?? 0) > 0

  return (
    <div className={cn('space-y-4', fetching && 'opacity-70')}>
      <div className="flex flex-wrap items-center gap-2">
        <Segmented<ResultView>
          ariaLabel="Funnel result"
          icons
          value={view}
          onChange={onView}
          options={[{ id: 'steps', label: 'Steps' }, { id: 'trends', label: 'Over time' }, { id: 'time', label: 'Time to convert' }]}
        />
        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {view === 'steps' ? (
            <label className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md px-2 text-[12px] text-content-muted hover:text-content">
              <input type="checkbox" checked={compare} onChange={(e) => onCompare(e.target.checked)} className="accent-brand-600" />
              Compare to previous period
            </label>
          ) : null}
          <Button
            size="sm"
            onClick={() => {
              copyText(shareUrl())
              toast.success('Link copied', { description: 'It opens this funnel exactly as it is set up now.' })
            }}
          >
            Copy link
          </Button>
          <Button
            size="sm"
            disabled={entered === 0}
            onClick={() => {
              downloadCsv(`${(name.trim() || 'funnel').replace(/[^\w.-]+/g, '-').slice(0, 60)}.csv`, funnelCsv(groups, spec.breakdown))
              toast.success('Funnel exported', { description: `${groups.length > 1 ? `${groups.length} breakdown values × ` : ''}${total.length} steps` })
            }}
          >
            Export CSV
          </Button>
        </div>
      </div>

      {entered === 0 ? (
        <NoData title="Nobody entered this funnel in the range" hint="Check the first step’s event and its filters, or widen the date range." height={160} />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <StatTile label="Entered" value={fmtNum(m.steps[0].count)} hint={compare && prevHas ? <Delta pct={pctChange(m.steps[0].count, pm!.steps[0].count)} /> : m.steps[0].name} />
            <StatTile label="Completed" value={fmtNum(last.count)} hint={compare && prevHas ? <Delta pct={pctChange(last.count, pm!.steps[pm!.steps.length - 1]?.count ?? 0)} /> : last.name} />
            <StatTile
              label="Overall conversion"
              value={fmtPct(m.overall * 100)}
              hint={compare ? (previousLoading ? 'Loading the previous period…' : prevHas ? <Delta pct={steady(pctChange(m.overall, pm!.overall))} /> : 'nobody entered in the previous period') : `within ${windowText(spec)}`}
            />
            <StatTile label="Slowest step" value={slowest > 0 ? formatSeconds(m.steps[slowest].avgTime!) : '—'} hint={slowest > 0 ? `avg into “${m.steps[slowest].name}”` : groups.length > 1 ? 'not totalled across a breakdown' : 'no timing yet'} />
          </div>

          {view === 'steps' ? (
            <>
              <Widget className="h-auto" title="Conversion by step" subtitle={`Bar = share of people who entered · converting within ${windowText(spec)}`}>
                <ol className="space-y-3">
                  {m.steps.map((s, i) => {
                    const p = prevHas ? pm!.steps[i] : undefined
                    return (
                      <li key={`${s.name}-${i}`}>
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <span className="min-w-0 text-[13px] text-content">
                            <span className="mr-2 inline-flex h-5 w-5 items-center justify-center rounded-full bg-surface-sunken font-mono text-[10px] font-bold text-content">{i + 1}</span>
                            {s.name}
                            {s.event && s.event !== s.name ? <span className="ml-1.5 font-mono text-[11px] text-content-subtle">{s.event}</span> : null}
                          </span>
                          <span className="font-mono text-[12px] tabular-nums text-content">
                            {fmtNum(s.count)} <span className="text-content-subtle">· {fmtPct(s.fromStart * 100)}</span>
                          </span>
                        </div>
                        <div
                          className="mt-1 h-6 overflow-hidden rounded-md bg-surface-sunken"
                          title={`${s.name}: ${s.count.toLocaleString()} people · ${fmtPct(s.fromStart * 100)} of those who entered${i > 0 ? ` · ${s.dropped.toLocaleString()} dropped off before this step` : ''}`}
                        >
                          <div className="h-full rounded-[4px]" style={{ width: `${Math.max(1, s.fromStart * 100)}%`, backgroundColor: seriesColor(0) }} />
                        </div>
                        {i > 0 ? (
                          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-content-muted">
                            <span>{fmtPct(s.fromPrevious * 100)} from previous step</span>
                            {p ? <span className="text-content-subtle">was {fmtPct(p.fromPrevious * 100)}</span> : null}
                            <span>{fmtNum(s.dropped)} dropped off</span>
                            {s.avgTime != null ? <span>avg {formatSeconds(s.avgTime)}</span> : null}
                            {s.medianTime != null ? <span>median {formatSeconds(s.medianTime)}</span> : null}
                            {i === worst && s.fromPrevious < 1 ? (
                              <span className="inline-flex items-center gap-1 font-medium text-amber-700 dark:text-amber-300">▲ Biggest drop-off</span>
                            ) : null}
                          </div>
                        ) : null}
                      </li>
                    )
                  })}
                </ol>
              </Widget>
              {groups.length > 1 ? <BreakdownTable groups={groups} breakdown={spec.breakdown} /> : null}
            </>
          ) : view === 'trends' ? (
            <ConversionTrend spec={spec} />
          ) : (
            <TimeToConvertPanel spec={spec} />
          )}
        </>
      )}
    </div>
  )
}

function BreakdownTable({ groups, breakdown }: { groups: FunnelBreakdown[]; breakdown?: string }) {
  const rows = useMemo(() => groups.map((g, gi) => ({ g, gi, m: funnelMath(g.steps) })).sort((a, b) => (b.g.steps[0]?.count ?? 0) - (a.g.steps[0]?.count ?? 0)), [groups])
  const best = Math.max(0, ...rows.map((r) => r.m.overall))
  return (
    <Widget className="h-auto" title={`Breakdown by ${breakdown}`} subtitle="Share of each value’s entrants reaching each step · largest group first">
      <div className="overflow-x-auto">
        <table className="w-full text-[12px]">
          <thead>
            <tr className="text-left text-[11px] text-content-subtle">
              <th className="pb-1.5 pr-3 font-medium">{breakdown}</th>
              {groups[0].steps.map((s, i) => <th key={i} className="pb-1.5 pr-3 text-right font-medium">{i + 1}. {s.name}</th>)}
              <th className="w-40 pb-1.5 text-right font-medium">Overall conversion</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ g, gi, m }) => (
              <tr key={g.value ?? gi} className="border-t border-edge-subtle/60">
                <td className="max-w-[14rem] truncate py-1.5 pr-3 text-content" title={breakdownLabel(g.value)}>{breakdownLabel(g.value)}</td>
                {m.steps.map((s, i) => (
                  <td key={i} className="py-1.5 pr-3 text-right font-mono tabular-nums text-content">
                    {fmtNum(s.count)} <span className="text-content-subtle">{i ? fmtPct(s.fromStart * 100, 0) : ''}</span>
                  </td>
                ))}
                <td className="py-1.5 text-right">
                  <span className="flex items-center justify-end gap-2" title={`${breakdownLabel(g.value)}: ${fmtPct(m.overall * 100)} of ${(g.steps[0]?.count ?? 0).toLocaleString()} entrants completed`}>
                    <span className="h-2 w-20 overflow-hidden rounded-full bg-surface-sunken">
                      <span className="block h-full rounded-full" style={{ width: `${best > 0 ? (m.overall / best) * 100 : 0}%`, backgroundColor: seriesColor(0) }} />
                    </span>
                    <span className="w-12 font-mono font-semibold tabular-nums text-content">{fmtPct(m.overall * 100)}</span>
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Widget>
  )
}

/** Conversion rate per bucket — PostHog's funnel "trends" view. */
function ConversionTrend({ spec }: { spec: FunnelSpec }) {
  const q = usePHQuery(['funnel', 'trends'], buildFunnelsQuery(spec, 'trends'), parseFunnelTrends)
  const hourly = spec.range === '-24h'
  const fmtTime = (t: number) => (hourly ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric' }))
  const all = q.data ?? []
  const series = all.slice(0, SERIES_MAX)
  const points = series.reduce((a, s) => a + s.data.length, 0)
  return (
    <Widget
      className="h-auto"
      title="Conversion over time"
      subtitle={`Share of people entering each ${hourly ? 'hour' : 'day'} who completed within ${windowText(spec)}${spec.breakdown ? ` · by ${spec.breakdown}` : ''}`}
    >
      {q.isLoading ? <Loading height={240} /> : q.isError ? <PostHogState compact error={q.error} onRetry={() => q.refetch()} /> : points === 0 ? (
        <NoData title="No conversion trend for this range" hint="PostHog returned no buckets — widen the date range." height={200} />
      ) : (
        <div className={cn('space-y-2', q.isFetching && 'opacity-60')}>
          <FitTimeSeries
            heightPx={240}
            series={series.map((s, i) => ({ name: s.label, points: s.times.map((tm, j) => [tm, s.data[j] ?? 0] as [number, number]), color: seriesColor(i) }))}
            formatY={(v) => fmtPct(v, v % 1 === 0 ? 0 : 1)}
            formatTime={fmtTime}
            emptyLabel="No conversion trend for this range"
          />
          {all.length > SERIES_MAX ? <p className="text-[11px] text-content-subtle">The {SERIES_MAX} largest values are drawn; {all.length - SERIES_MAX} smaller ones are left out.</p> : null}
        </div>
      )}
    </Widget>
  )
}

/** How long completing the whole funnel takes — PostHog's time-to-convert histogram. */
function TimeToConvertPanel({ spec }: { spec: FunnelSpec }) {
  const q = usePHQuery(['funnel', 'ttc'], buildFunnelsQuery(spec, 'time_to_convert'), parseTimeToConvert)
  const [hover, setHover] = useState<number | null>(null)
  const d = q.data
  const peak = Math.max(1, ...(d?.bins ?? []).map((b) => b.count))
  const h = hover != null ? d?.bins[hover] : undefined
  return (
    <Widget
      className="h-auto"
      title="Time to convert"
      subtitle={`From the first step to the last, for people who completed${spec.breakdown ? ' · all breakdown values together' : ''}`}
      actions={d?.average != null ? <span className="text-[12px] text-content-muted">Average <span className="font-mono font-semibold tabular-nums text-content">{formatSeconds(d.average)}</span></span> : undefined}
    >
      {q.isLoading ? <Loading height={240} /> : q.isError ? <PostHogState compact error={q.error} onRetry={() => q.refetch()} /> : !d || d.people === 0 ? (
        <NoData title="Nobody completed this funnel in the range" hint="The distribution appears once people reach the last step." height={200} />
      ) : (
        <div className={cn(q.isFetching && 'opacity-60')}>
          <div className="mb-1 h-4 text-[12px] text-content-muted" aria-live="polite">
            {h ? <><span className="font-mono tabular-nums text-content">{h.count.toLocaleString()}</span> {h.count === 1 ? 'person' : 'people'} took {formatSeconds(h.from)} – {formatSeconds(h.to)} ({fmtPct((h.count / d.people) * 100)})</> : `${d.people.toLocaleString()} people completed · hover a bar for its range`}
          </div>
          <div className="flex h-48 items-end gap-[2px]" role="img" aria-label={`Histogram of time to convert for ${d.people} people`} onMouseLeave={() => setHover(null)}>
            {d.bins.map((b, i) => (
              <div
                key={b.from}
                className="group flex h-full min-w-0 flex-1 cursor-default items-end"
                onMouseEnter={() => setHover(i)}
                title={`${formatSeconds(b.from)} – ${formatSeconds(b.to)}: ${b.count.toLocaleString()} ${b.count === 1 ? 'person' : 'people'}`}
              >
                <div
                  className="w-full rounded-t-[4px]"
                  style={{ height: b.count ? `${Math.max(2, (b.count / peak) * 100)}%` : 0, backgroundColor: seriesColor(0), opacity: hover == null || hover === i ? 1 : 0.55 }}
                />
              </div>
            ))}
          </div>
          <div className="mt-1 flex justify-between border-t border-edge-subtle pt-1 font-mono text-[10.5px] tabular-nums text-content-subtle">
            <span>{formatSeconds(d.bins[0].from)}</span>
            {d.bins.length > 2 ? <span>{formatSeconds(d.bins[Math.floor(d.bins.length / 2)].from)}</span> : null}
            <span>{formatSeconds(d.bins[d.bins.length - 1].to)}</span>
          </div>
        </div>
      )}
    </Widget>
  )
}
