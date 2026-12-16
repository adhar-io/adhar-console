import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { EmptyIcon } from '../components/empty-icon.tsx'
import { Button, EmptyState, PageActions, segmentClass, segmentedTrackClass, useToast } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import type { plane } from '@adhar/api-clients'
import { memberDisplayName, planeError, useCreateIssue } from '../data/plane.ts'
import { useMoveWork, usePatchWork, type WorkItem } from '../data/work-hooks.ts'
import { useWorkScope, type WorkScope } from '../data/work-scope.ts'
import { IssueBulkBar } from '../components/issue-bulk-bar.tsx'
import { SelectBox, SelectionProvider, useExportItems, useSelection, useSelectionState } from '../components/item-selection.tsx'
import { effectivePoints, useWorkRules, useWorkRulesCtx, viewOf, WorkRulesProvider } from '../data/work-rules.ts'
import { andQuery } from '../data/work-ql.ts'
import {
  BOARD_GROUP_LABEL,
  BOARD_GROUPS,
  type BoardColumn,
  boardColumns,
  type BoardGroupBy,
  byRank,
  columnsOf,
  dropChange,
  fieldColumns,
  groupReadOnly,
  isBoardGroup,
  coverFromHtml,
  GROUP_LABEL,
  groupBands,
  isOverdue,
  laneOf,
  planRank,
  subtaskProgress,
  type SwimlaneBy,
  swimlanes,
  targetState,
  wipStatus,
  withoutSubItems,
} from '../data/work-board.ts'
import { type ChecklistDoc, checklistProgress, KINDS, storeError, useDocById, useDocs, usePutDoc, type WipDoc } from '../data/work-store.ts'
import { issueParam, parseIssueParam, useSetWorkParams, useWorkParams } from '../data/work-nav.ts'
import { IssueQueryBar, QUICK_FILTERS } from '../components/issue-query-bar.tsx'
import { IssueDrawer } from '../components/issue-drawer.tsx'
import { ViewSaveModal } from '../components/view-save-modal.tsx'
import { useSavedViews } from '../data/work-views.ts'
import { NewIssueModal } from '../components/new-issue-modal.tsx'
import {
  AvatarStack,
  ConsoleSide,
  IconCalendar,
  IconChecklist,
  IconChevron,
  IconClip,
  IconLink,
  IconPlus,
  IconSubtask,
  Kbd,
  PlaneErrorState,
  PriorityIcon,
  StateDot,
  useHotkeys,
 Popover } from '../components/work-ui.tsx'

/**
 * Board — Kanban over Plane work items. Columns are the workflow states
 * (grouped under their state group); a query naming several projects gets one
 * column per state group instead. Swimlanes by assignee / epic / priority,
 * WIP limits per column (console-side) with visible breaches, drag and drop
 * between and within columns (rank = Plane `sort_order`), Trello-style cards,
 * quick-add per column, collapsible columns and two densities.
 *
 * "Group by" swaps the columns for priority, assignee, label, epic or sprint:
 * a drop then writes that field instead of the status. WIP limits, workflow
 * bands and quick-add belong to the status columns only.
 */

const LS = (k: string) => `adhar.define.board.${k}`
const ls = <T,>(k: string, d: T): T => {
  try {
    const v = globalThis.localStorage?.getItem(LS(k))
    return v ? (JSON.parse(v) as T) : d
  } catch {
    return d
  }
}
const lsSet = (k: string, v: unknown) => {
  try {
    globalThis.localStorage?.setItem(LS(k), JSON.stringify(v))
  } catch { /* private mode */ }
}

const CARD_CAP = 80

interface DropAt {
  col: string
  lane: string
  index: number
}

const isSwimlane = (v: unknown): v is SwimlaneBy => v === 'none' || v === 'assignee' || v === 'epic' || v === 'priority'

export function Board({ projectId }: { projectId?: string }) {
  const params = useWorkParams()
  const setParams = useSetWorkParams()
  const toast = useToast()
  const [jql, setJql] = useState(params.q ?? '')
  const [quick, setQuick] = useState<string[]>([])
  const [lane, setLane] = useState<SwimlaneBy>(() => ls('lane', 'none'))
  const [compact, setCompact] = useState<boolean>(() => ls('compact', false))
  const [groupBy, setGroupBy] = useState<BoardGroupBy>(() => { const v = ls<unknown>('group', 'status'); return isBoardGroup(v) ? v : 'status' })
  const [showEmpty, setShowEmpty] = useState<boolean>(() => ls('empty', true))
  const [showSubs, setShowSubs] = useState<boolean>(() => ls('subs', true))
  const [collapsed, setCollapsed] = useState<string[]>(() => ls(`collapsed.${projectId}`, []))
  const [wipEdit, setWipEdit] = useState(false)
  const [createIn, setCreateIn] = useState<{ state?: string } | null>(null)
  const queryInput = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (params.q !== undefined && params.q !== jql) setJql(params.q)
  }, [params.q]) // eslint-disable-line react-hooks/exhaustive-deps
  // `?view=<id>` opens a saved view as a board: its query, and its swimlanes when it has them.
  const views = useSavedViews(projectId)
  const [saveOpen, setSaveOpen] = useState<'new' | 'update' | null>(null)
  const appliedView = useRef<string | undefined>(undefined)
  const view = views.views.find((v) => v.id === params.view)
  useEffect(() => {
    if (!views.data || !params.view || appliedView.current === params.view) return
    appliedView.current = params.view
    if (!view) {
      toast.warning('That saved view no longer exists, or is personal to someone else.')
      return
    }
    setJql(view.data.jql ?? '')
    if (isSwimlane(view.data.swimlane)) setLane(view.data.swimlane)
  }, [views.data, params.view]) // eslint-disable-line react-hooks/exhaustive-deps
  const viewDirty = !!view && (view.data.jql !== jql || (view.data.swimlane ?? 'none') !== lane)

  const effective = useMemo(() => andQuery(jql, QUICK_FILTERS.filter((f) => quick.includes(f.id)).map((f) => f.jql)), [jql, quick])
  const scope = useWorkScope(projectId, effective, byRank)
  const rules = useWorkRules(scope.projectIds, scope.states)
  const cross = scope.projectIds.length > 1
  const scopeStates = useMemo(() => scope.states.filter((s) => scope.projectIds.includes(s.project)), [scope.states, scope.projectIds])
  const byStatus = groupBy === 'status'
  // Sub-items can be taken off the board; everything below reads `items`.
  const items = useMemo(() => (showSubs ? scope.items : withoutSubItems(scope.items)), [scope.items, showSubs])
  const columns = useMemo<BoardColumn[]>(() => {
    if (groupBy === 'status') {
      const cols = boardColumns(scopeStates, cross)
      return showEmpty ? cols : cols.filter((c) => items.some((i) => c.stateIds.includes(i.state)))
    }
    const inScope = <T extends { project?: string }>(list: T[]) => list.filter((x) => !x.project || scope.projectIds.includes(x.project))
    const known = groupBy === 'assignee'
      ? [...scope.memberById.entries()].map(([id, m]) => ({ id, label: memberDisplayName(m) })).sort((a, b) => a.label.localeCompare(b.label))
      : groupBy === 'label'
      ? inScope(scope.labels).map((l) => ({ id: l.id, label: l.name, color: l.color }))
      : groupBy === 'epic'
      ? inScope(scope.modules).map((m) => ({ id: m.id, label: m.name }))
      : groupBy === 'sprint'
      ? inScope(scope.cycles).filter((c) => c.status !== 'completed' || items.some((i) => i.cycle === c.id)).map((c) => ({ id: c.id, label: c.name }))
      : []
    return fieldColumns(groupBy, items, known, showEmpty).map((c) => ({ ...c, group: 'backlog' as const, stateIds: [] }))
  }, [groupBy, scopeStates, cross, showEmpty, items, scope.memberById, scope.labels, scope.modules, scope.cycles, scope.projectIds])
  const inCol = (i: WorkItem, col: BoardColumn) => (groupBy === 'status' ? col.stateIds.includes(i.state) : columnsOf(i, groupBy).includes(col.id))
  const readOnly = groupReadOnly(groupBy, cross)
  const bands = useMemo(() => (byStatus ? groupBands(columns) : []), [columns, byStatus])
  const wipKey = cross ? `x-${[...scope.projectIds].sort().join('-')}`.slice(0, 120) : scope.primary
  const wip = useDocById<WipDoc>(KINDS.wip, wipKey)
  const putWip = usePutDoc<WipDoc>(KINDS.wip)
  const checklists = useDocs<ChecklistDoc>(KINDS.checklist)
  const checkById = useMemo(() => new Map((checklists.data ?? []).map((d) => [d.id, d.data])), [checklists.data])
  const subs = useMemo(() => subtaskProgress(scope.all, (s) => scope.stateById.get(s)?.group), [scope.all, scope.stateById])
  const patch = usePatchWork()
  const move = useMoveWork()

  const lanes = useMemo(
    () => swimlanes(items, lane, { member: (id) => memberDisplayName(scope.memberById.get(id)), epic: (id) => scope.moduleById.get(id)?.name ?? 'Unknown epic' }),
    [items, lane, scope.memberById, scope.moduleById],
  )
  // Manual ordering (drag within a column) only when the board shows rank order.
  const rankable = !/\border\s+by\b/i.test(jql) || /\border\s+by\s+rank\b/i.test(jql)
  const cell = (col: BoardColumn, laneId: string) => items.filter((i) => inCol(i, col) && (lane === 'none' || laneOf(i, lane) === laneId))
  const [drop, setDrop] = useState<DropAt | null>(null)
  const dragId = useRef<string | null>(null)
  const dragCol = useRef<string | null>(null)

  const selection = useSelectionState()
  const exportCsv = useExportItems(scope, 'board')
  useHotkeys({ c: () => setCreateIn({}), '/': () => queryInput.current?.focus(), Escape: () => selection.clear() }, !!projectId)

  if (!projectId) return <EmptyState icon={<EmptyIcon name="folder" />} title="Pick a project" description="Choose one from the project picker above to see its board." />

  const toggleCollapse = (id: string) => {
    const next = collapsed.includes(id) ? collapsed.filter((x) => x !== id) : [...collapsed, id]
    setCollapsed(next)
    lsSet(`collapsed.${projectId}`, next)
  }

  const onDrop = (at: DropAt) => {
    const id = dragId.current
    const fromCol = dragCol.current
    dragId.current = null
    dragCol.current = null
    setDrop(null)
    const item = id ? scope.itemById.get(id) : undefined
    const col = columns.find((c) => c.id === at.col)
    if (!item || !col) return
    const toState = groupBy === 'status' ? targetState(col, scope.states, item.project) : item.state
    if (!toState) {
      toast.error(`${scope.projectById.get(item.project)?.identifier ?? 'That project'} has no ${GROUP_LABEL[col.group].toLowerCase()} state.`)
      return
    }
    const p: Record<string, unknown> = {}
    if (toState !== item.state) p.state = toState
    // Grouped by a field: the drop writes that field (or moves the epic / sprint).
    let membership: { module?: string | null; cycle?: string | null } | undefined
    if (groupBy !== 'status' && fromCol && fromCol !== col.id) {
      if (readOnly) {
        toast.warning(readOnly)
        return
      }
      const change = dropChange(item, groupBy, fromCol, col.id)
      if (change && 'patch' in change) Object.assign(p, change.patch)
      else if (change) {
        if (scope.liteProjects.includes(item.project)) {
          toast.warning(`${BOARD_GROUP_LABEL[groupBy]} membership is not loaded for cross-project items; change it from the item.`)
          return
        }
        membership = change.move
      }
    }
    // Lane change → the lane's field (the column's field wins when both are the same).
    if (lane === groupBy) { /* the column already decided */ }
    else if (lane === 'assignee' && laneOf(item, 'assignee') !== at.lane) p.assignees = at.lane === '_none' ? [] : [at.lane, ...item.assignees.filter((a) => a !== at.lane && a !== item.assignees[0])]
    else if (lane === 'priority' && item.priority !== at.lane) p.priority = at.lane
    // Rank within the target cell (Plane `sort_order`).
    // Neighbours come from the cell as displayed; rank only applies when the board is in rank order.
    const displayed = cell(col, at.lane)
    const before = displayed.slice(0, at.index).filter((i) => i.id !== item.id && i.project === item.project).length
    const list = displayed.filter((i) => i.project === item.project)
    const ranks = rankable ? planRank(list, item.id, before) : []
    const own = ranks.find((r) => r.id === item.id)
    if (own && own.sort_order !== item.sort_order) p.sort_order = own.sort_order
    // Workflow rules (console-enforced) — a blocked move doesn't happen.
    if (typeof p.state === 'string') {
      const c = rules.check({ ...item, assignees: (p.assignees as string[] | undefined) ?? item.assignees }, p.state)
      if (!c.ok) {
        toast.error(c.reason, { description: 'Workflow rule (enforced by the console)' })
        return
      }
    }
    const run = () => {
      if (Object.keys(p).length) {
        patch.mutate({ projectId: item.project, id: item.id, patch: p }, {
          onSuccess: () => {
            if (p.state) toast.success(`${scope.keyOf(item)} → ${scope.stateById.get(toState)?.name}`)
            else if (groupBy !== 'status' && (p.priority || p.assignees || p.labels)) toast.success(`${scope.keyOf(item)} → ${col.label}`)
            if (p.state || p.assignees || p.priority || p.labels) rules.automate('updated', viewOf(item), viewOf({ ...item, ...(p as Partial<WorkItem>) }))
          },
          onError: (e) => toast.error(planeError(e, "Couldn't move the card.")),
        })
      }
      for (const r of ranks) if (r.id !== item.id) patch.mutate({ projectId: item.project, id: r.id, patch: { sort_order: r.sort_order } })
      if (membership) move.mutate({ projectId: item.project, item, ...membership }, { onSuccess: () => toast.success(`${scope.keyOf(item)} → ${col.label}`), onError: (e) => toast.error(planeError(e, `Couldn't change the ${BOARD_GROUP_LABEL[groupBy].toLowerCase()}.`)) })
      if (lane === 'epic' && groupBy !== 'epic' && laneOf(item, 'epic') !== at.lane) {
        if (scope.liteProjects.includes(item.project)) toast.warning('Epic membership is not loaded for cross-project items; change it from the item.')
        else move.mutate({ projectId: item.project, item, module: at.lane === '_none' ? null : at.lane }, { onError: (e) => toast.error(planeError(e, "Couldn't change the epic.")) })
      }
    }
    run()
  }

  const firstError = scope.errors[0]
  const width = compact ? 248 : 288

  return (
    <WorkRulesProvider value={rules}>
    <SelectionProvider value={selection}>
    <div className="space-y-3">
      <ViewSaveModal
        open={!!saveOpen}
        onClose={() => setSaveOpen(null)}
        projectId={projectId}
        existing={saveOpen === 'update' ? view : undefined}
        isDefault={saveOpen === 'update' && !!view && views.defaultId === view.id}
        // Updating a view made on Issues keeps its list layout, grouping and columns.
        draft={saveOpen === 'update' && view ? { jql, layout: view.data.layout, groupBy: view.data.groupBy, columns: view.data.columns, swimlane: lane } : { jql, layout: 'board', swimlane: lane }}
        onSaved={(id) => {
          appliedView.current = id
          setParams({ view: id, q: undefined })
        }}
      />
      <PageActions>
        {view && viewDirty && view.data.owner?.toLowerCase() === views.me ? <Button variant="secondary" onClick={() => setSaveOpen('update')}>Update “{view.data.name}”</Button> : null}
        <Button variant="secondary" onClick={() => setSaveOpen('new')}>Save view</Button>
        <Button variant={wipEdit ? 'primary' : 'secondary'} disabled={!byStatus} title={byStatus ? undefined : 'WIP limits apply to status columns — group by Status to set them'} onClick={() => setWipEdit((w) => !w)}>{wipEdit ? 'Done' : 'WIP limits'}</Button>
        <Button variant="primary" leading={<IconPlus />} onClick={() => setCreateIn({})}>New item <Kbd>C</Kbd></Button>
      </PageActions>
      <IssueQueryBar value={jql} onRun={(q) => { setJql(q); setParams({ q: q || undefined }) }} ctx={scope.ctx} compiled={scope.compiled} inputRef={queryInput} quick={quick} onQuick={setQuick} count={items.length} total={scope.all.length} busy={scope.isFetching && !scope.isLoading}
        trailing={
          <DisplayMenu summary={`${BOARD_GROUP_LABEL[groupBy]}${lane !== 'none' ? ` · ${LANE_LABEL[lane]} lanes` : ''}`}>
            <Segmented
              label="Group by"
              value={groupBy}
              options={BOARD_GROUPS.map((g) => [g, BOARD_GROUP_LABEL[g]])}
              onChange={(v) => {
                if (!isBoardGroup(v)) return
                setGroupBy(v)
                lsSet('group', v)
                if (v !== 'status') setWipEdit(false)
              }}
            />
            <Segmented
              label="Swimlanes"
              value={lane}
              options={[['none', 'None'], ['assignee', 'Assignee'], ['epic', 'Epic'], ['priority', 'Priority']]}
              onChange={(v) => {
                setLane(v as SwimlaneBy)
                lsSet('lane', v)
              }}
            />
            <Segmented label="Density" value={compact ? 'compact' : 'comfortable'} options={[['comfortable', 'Comfortable'], ['compact', 'Compact']]} onChange={(v) => { setCompact(v === 'compact'); lsSet('compact', v === 'compact') }} />
            <div className="space-y-1.5 border-t border-edge-subtle pt-3">
              <label className="flex items-center gap-2 text-[12.5px] text-content">
                <input type="checkbox" checked={showEmpty} onChange={(e) => { setShowEmpty(e.target.checked); lsSet('empty', e.target.checked) }} className="accent-brand-600" /> Show empty columns
              </label>
              <label className="flex items-center gap-2 text-[12.5px] text-content">
                <input type="checkbox" checked={showSubs} onChange={(e) => { setShowSubs(e.target.checked); lsSet('subs', e.target.checked) }} className="accent-brand-600" /> Show sub-items
              </label>
            </div>
          </DisplayMenu>
        }
      />
      {wipEdit ? <p className="flex items-center gap-2 text-[11.5px] text-content-subtle">Set a work-in-progress limit per column — the column turns red when it's exceeded. <ConsoleSide title="Plane has no WIP limits; the console keeps them per board" /></p> : null}
      {!rankable ? <p className="text-[11.5px] text-content-subtle">The query sorts cards with ORDER BY, so dragging within a column won't re-rank — drop on another column to change status.</p> : null}
      {cross && byStatus ? <p className="text-[11.5px] text-content-subtle">Several projects — one column per state group, since each project has its own workflow. Dropping a card moves it to its project's first state in that group.</p> : null}
      {wip.isError && wipEdit ? <p className="text-[12px] text-rose-700 dark:text-rose-300">{storeError(wip.error)}</p> : null}

      {selection.ids.size ? <IssueBulkBar selected={scope.items.filter((i) => selection.ids.has(i.id))} scope={scope} onClear={selection.clear} onExport={exportCsv} /> : null}
      {firstError && !scope.all.length ? <PlaneErrorState error={firstError.error} /> : scope.isLoading && !scope.all.length ? (
        <div className="flex gap-3 overflow-hidden">{Array.from({ length: 5 }).map((_, i) => <div key={i} className="h-96 w-72 shrink-0 animate-pulse rounded-xl bg-surface-sunken/70" />)}</div>
      ) : !columns.length ? (
        byStatus && showEmpty
          ? <EmptyState icon={<EmptyIcon name="board" />} title="No workflow states" description="This project has no states in Plane yet — add them in the project's settings." />
          : <EmptyState icon={<EmptyIcon name="board" />} title="No cards to show" description="Empty columns are hidden and no work item matches. Loosen the query, or show empty columns." action={<Button size="sm" onClick={() => { setShowEmpty(true); lsSet('empty', true) }}>Show empty columns</Button>} />
      ) : (
        <div className="-mx-1 overflow-x-auto px-1 pb-3" role="region" aria-label="Board">
          <div className="inline-flex min-w-full flex-col gap-2">
            {/* group bands */}
            {bands.length ? <div className="flex gap-2">
              {bands.map((b) => {
                const cols = columns.slice(b.start, b.start + b.span)
                const w = cols.reduce((n, c) => n + (collapsed.includes(c.id) ? 44 : width), 0) + (b.span - 1) * 8
                return <div key={`${b.group}-${b.start}`} style={{ width: w }} className="shrink-0 border-b-2 border-edge-default pb-0.5 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-content-subtle">{GROUP_LABEL[b.group]}</div>
              })}
            </div> : null}
            {/* column headers */}
            <div className="sticky top-0 z-10 flex gap-2 bg-surface-app/95 py-1 backdrop-blur">
              {columns.map((col) => {
                const count = items.filter((i) => inCol(i, col)).length
                const limit = byStatus ? wip.doc?.data.limits?.[col.id] : undefined
                const ws = wipStatus(count, limit)
                const isCol = collapsed.includes(col.id)
                return (
                  <div key={col.id} style={{ width: isCol ? 44 : width }} title={readOnly ?? undefined} className={cn('flex shrink-0 items-center gap-1.5 rounded-lg border px-2 py-1.5', ws === 'over' ? 'border-rose-400 bg-rose-50 dark:bg-rose-500/10' : ws === 'at' ? 'border-amber-300 bg-amber-50/60 dark:bg-amber-500/10' : 'border-edge-default bg-surface-raised')}>
                    <button type="button" onClick={() => toggleCollapse(col.id)} title={isCol ? 'Expand column' : 'Collapse column'} aria-label={`${isCol ? 'Expand' : 'Collapse'} ${col.label}`} aria-expanded={!isCol} className="text-content-subtle hover:text-content"><IconChevron open={!isCol} /></button>
                    {!isCol ? (
                      <>
                        {byStatus ? (col.color ? <StateDot state={{ color: col.color, group: col.group, name: col.label }} /> : null)
                          : groupBy === 'priority' ? <PriorityIcon priority={col.id as plane.Priority} />
                          : col.color ? <span aria-hidden className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: col.color }} /> : null}
                        <span className="truncate text-[12.5px] font-semibold text-content">{col.label}</span>
                        <span className={cn('ml-auto rounded-full px-1.5 text-[11px] font-semibold tabular-nums', ws === 'over' ? 'bg-rose-600 text-white' : 'bg-surface-sunken text-content-muted')} title={limit ? `WIP limit ${limit}` : undefined}>
                          {count}{limit ? `/${limit}` : ''}
                        </span>
                        {wipEdit ? (
                          <input
                            type="number"
                            min={0}
                            defaultValue={limit ?? ''}
                            aria-label={`WIP limit for ${col.label}`}
                            placeholder="∞"
                            onBlur={(e) => {
                              const v = e.target.value === '' ? 0 : Math.max(0, Math.floor(Number(e.target.value)))
                              if (!wipKey || v === (limit ?? 0)) return
                              putWip.mutate({ id: wipKey, update: (prev) => ({ projectId: wipKey, limits: { ...(prev?.limits ?? {}), [col.id]: v } }) }, { onError: (err) => toast.error(storeError(err)) })
                            }}
                            className="h-6 w-12 rounded border border-edge-default bg-surface-app px-1 text-right text-[11.5px]"
                          />
                        ) : null}
                      </>
                    ) : null}
                  </div>
                )
              })}
            </div>
            {/* lanes */}
            {lanes.map((ln) => (
              <div key={ln.id} className="space-y-1.5">
                {lane !== 'none' ? (
                  <div className="sticky left-0 flex items-center gap-2 pt-1 text-[12px] font-semibold text-content">
                    {lane === 'priority' ? <PriorityIcon priority={ln.id as plane.Priority} /> : null}
                    {ln.label}
                    <span className="text-[11px] font-normal text-content-subtle">{items.filter((i) => laneOf(i, lane) === ln.id).length}</span>
                  </div>
                ) : null}
                <div className="flex gap-2">
                  {columns.map((col) => {
                    const isCol = collapsed.includes(col.id)
                    const cards = cell(col, ln.id)
                    const limit = byStatus ? wip.doc?.data.limits?.[col.id] : undefined
                    const over = wipStatus(items.filter((i) => inCol(i, col)).length, limit) === 'over'
                    if (isCol) {
                      return (
                        <div
                          key={col.id}
                          style={{ width: 44 }}
                          onDragOver={(e) => { e.preventDefault(); setDrop({ col: col.id, lane: ln.id, index: cards.length }) }}
                          onDrop={(e) => { e.preventDefault(); onDrop({ col: col.id, lane: ln.id, index: cards.length }) }}
                          className={cn('flex min-h-24 shrink-0 justify-center rounded-xl border border-dashed border-edge-default pt-2', drop?.col === col.id && drop.lane === ln.id ? 'bg-brand-50 dark:bg-brand-500/10' : '')}
                        >
                          <span className="text-[11px] font-medium text-content-subtle [writing-mode:vertical-rl]">{col.label} · {cards.length}</span>
                        </div>
                      )
                    }
                    return (
                      <Cell
                        key={col.id}
                        width={width}
                        over={over}
                        active={drop?.col === col.id && drop.lane === ln.id}
                        dropIndex={drop?.col === col.id && drop.lane === ln.id ? drop.index : null}
                        cards={cards}
                        scope={scope}
                        compact={compact}
                        subs={subs}
                        checkById={checkById}
                        onDragStart={(id) => { dragId.current = id; dragCol.current = col.id }}
                        onDragEnd={() => { dragId.current = null; dragCol.current = null; setDrop(null) }}
                        onHover={(index) => setDrop({ col: col.id, lane: ln.id, index })}
                        onDrop={(index) => onDrop({ col: col.id, lane: ln.id, index })}
                        onOpen={(i) => setParams({ issue: issueParam(i.project, i.id) }, { push: true })}
                        quickAdd={byStatus && !cross && lane === 'none' ? { projectId: scope.primary!, state: col.id } : undefined}
                      />
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {createIn ? <NewIssueModal projectId={scope.primary ?? projectId} defaultState={createIn.state} onClose={() => setCreateIn(null)} /> : null}
      <BoardDrawer projectId={projectId} />
    </div>
    </SelectionProvider>
    </WorkRulesProvider>
  )
}

/** Shared drawer driven by `?issue=` (Board and Backlog). */
export function BoardDrawer({ projectId }: { projectId?: string }) {
  const params = useWorkParams()
  const setParams = useSetWorkParams()
  const t = parseIssueParam(params.issue, projectId)
  if (!t) return null
  return (
    <IssueDrawer
      key={params.issue}
      projectId={t.projectId}
      issueId={t.issueId}
      onClose={() => setParams({ issue: undefined })}
      onPick={(id) => setParams({ issue: issueParam(t.projectId, id) }, { push: true })}
      onPickIn={(p, id) => setParams({ issue: issueParam(p, id) }, { push: true })}
    />
  )
}

function Cell({
  width,
  over,
  active,
  dropIndex,
  cards,
  scope,
  compact,
  subs,
  checkById,
  onDragStart,
  onDragEnd,
  onHover,
  onDrop,
  onOpen,
  quickAdd,
}: {
  width: number
  over: boolean
  active: boolean
  dropIndex: number | null
  cards: WorkItem[]
  scope: WorkScope
  compact: boolean
  subs: Map<string, { done: number; total: number }>
  checkById: Map<string, ChecklistDoc>
  onDragStart(id: string): void
  onDragEnd(): void
  onHover(index: number): void
  onDrop(index: number): void
  onOpen(i: WorkItem): void
  quickAdd?: { projectId: string; state: string }
}) {
  const [cap, setCap] = useState(CARD_CAP)
  const shown = cards.slice(0, cap)
  const indexAt = (e: React.DragEvent, el: HTMLElement) => {
    const nodes = [...el.querySelectorAll<HTMLElement>('[data-card]')]
    for (let i = 0; i < nodes.length; i++) {
      const r = nodes[i].getBoundingClientRect()
      if (e.clientY < r.top + r.height / 2) return i
    }
    return nodes.length
  }
  return (
    <div
      style={{ width }}
      onDragOver={(e) => {
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        const i = indexAt(e, e.currentTarget)
        if (i !== dropIndex) onHover(i)
      }}
      onDrop={(e) => {
        e.preventDefault()
        onDrop(indexAt(e, e.currentTarget))
      }}
      className={cn('flex min-h-24 shrink-0 flex-col gap-1.5 rounded-xl border p-1.5 transition-colors', over ? 'border-rose-300 bg-rose-50/50 dark:border-rose-500/40 dark:bg-rose-500/5' : 'border-transparent bg-surface-sunken/50', active ? 'ring-2 ring-brand-400/40' : '')}
    >
      {shown.map((i, idx) => (
        <div key={i.id} data-card>
          {dropIndex === idx ? <div className="mb-1.5 h-0.5 rounded bg-brand-500" /> : null}
          <Card item={i} scope={scope} compact={compact} sub={subs.get(i.id)} checklist={checkById.get(i.id)} onOpen={() => onOpen(i)} onDragStart={() => onDragStart(i.id)} onDragEnd={onDragEnd} />
        </div>
      ))}
      {dropIndex !== null && dropIndex >= shown.length ? <div className="h-0.5 rounded bg-brand-500" /> : null}
      {cards.length > cap ? <button type="button" onClick={() => setCap((c) => c + CARD_CAP)} className="rounded-md py-1 text-[11.5px] font-medium text-content-muted hover:bg-surface-raised">Show {Math.min(CARD_CAP, cards.length - cap)} more of {cards.length - cap}</button> : null}
      {quickAdd ? <QuickAdd projectId={quickAdd.projectId} state={quickAdd.state} /> : null}
    </div>
  )
}

function Card({ item, scope, compact, sub, checklist, onOpen, onDragStart, onDragEnd }: {
  item: WorkItem
  scope: WorkScope
  compact: boolean
  sub?: { done: number; total: number }
  checklist?: ChecklistDoc
  onOpen(): void
  onDragStart(): void
  onDragEnd(): void
}) {
  const labels = item.labels.map((id) => scope.labelById.get(id)).filter(Boolean) as plane.Label[]
  const people = item.assignees.map((id) => scope.memberById.get(id)).filter(Boolean) as plane.Member[]
  const group = scope.stateById.get(item.state)?.group
  const overdue = isOverdue(item.target_date, group)
  const cover = compact ? undefined : coverFromHtml(item.description_html)
  const cp = checklistProgress(checklist)
  const pts = effectivePoints(item, useWorkRulesCtx())
  const done = group === 'completed' || group === 'cancelled'
  const sel = useSelection()
  const picked = !!sel?.ids.has(item.id)
  return (
    <div
      role="button"
      tabIndex={0}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData('text/plain', item.id)
        e.dataTransfer.effectAllowed = 'move'
        onDragStart()
      }}
      onDragEnd={onDragEnd}
      onClick={(e) => {
        // ⌘/Ctrl-click (or any click while a selection is being built) selects instead of opening.
        if (sel && (e.metaKey || e.ctrlKey || e.shiftKey || sel.ids.size)) sel.toggle(item.id)
        else onOpen()
      }}
      aria-pressed={sel?.ids.size ? picked : undefined}
      onKeyDown={(e) => {
        if (e.key === 'x' && sel) {
          e.preventDefault()
          sel.toggle(item.id)
          return
        }
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onOpen()
        }
      }}
      aria-label={`${scope.keyOf(item)} ${item.name}`}
      className="group cursor-grab overflow-hidden rounded-lg border border-edge-subtle bg-surface-raised shadow-sm transition-colors hover:border-edge-strong focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-400 active:cursor-grabbing"
    >
      {cover ? <img src={cover} alt="" loading="lazy" className="h-28 w-full object-cover" /> : null}
      <div className={cn(compact ? 'space-y-1 p-2' : 'space-y-1.5 p-2.5')}>
        {labels.length ? (
          <div className="flex flex-wrap gap-1">
            {labels.slice(0, compact ? 6 : 4).map((l) => compact ? <span key={l.id} title={l.name} className="h-1.5 w-7 rounded-full" style={{ backgroundColor: l.color }} /> : (
              <span key={l.id} className="inline-flex max-w-[8rem] items-center gap-1 truncate rounded px-1.5 py-px text-[10.5px] font-medium text-white" style={{ backgroundColor: l.color }}>{l.name}</span>
            ))}
          </div>
        ) : null}
        <div className={cn('text-[13px] font-medium leading-snug text-content', done ? 'text-content-muted line-through' : '', compact ? 'line-clamp-2' : 'line-clamp-3')}>{item.name}</div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-content-subtle">
          <SelectBox id={item.id} label={scope.keyOf(item)} className={cn('h-3.5 w-3.5 shrink-0 accent-brand-600', sel?.ids.size ? '' : 'opacity-0 focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100')} />
          <span className="font-mono">{scope.keyOf(item)}</span>
          <PriorityIcon priority={item.priority} size={12} />
          {item.target_date ? <span className={cn('inline-flex items-center gap-0.5', overdue ? 'rounded bg-rose-600 px-1 font-medium text-white' : '')} title={overdue ? 'Overdue' : 'Due'}><IconCalendar size={11} />{new Date(`${item.target_date.slice(0, 10)}T00:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span> : null}
          {pts.value != null ? <span className="rounded bg-surface-sunken px-1 font-semibold tabular-nums text-content-muted" title={pts.source === 'plane' ? 'Estimate' : 'Story points (console-side)'}>{pts.value}</span> : null}
          {sub ? <span className={cn('inline-flex items-center gap-0.5', sub.done === sub.total ? 'text-emerald-600' : '')} title="Sub-tasks done"><IconSubtask size={11} />{sub.done}/{sub.total}</span> : null}
          {cp.total ? <span className={cn('inline-flex items-center gap-0.5', cp.done === cp.total ? 'rounded bg-emerald-600 px-1 text-white' : '')} title="Checklist (console-side)"><IconChecklist size={11} />{cp.done}/{cp.total}</span> : null}
          {item.link_count ? <span className="inline-flex items-center gap-0.5" title="Links"><IconLink size={11} />{item.link_count}</span> : null}
          {item.attachment_count ? <span className="inline-flex items-center gap-0.5" title="Attachments"><IconClip size={11} />{item.attachment_count}</span> : null}
          {people.length ? <span className="ml-auto"><AvatarStack members={people} max={3} size={compact ? 18 : 22} /></span> : null}
        </div>
      </div>
    </div>
  )
}

function QuickAdd({ projectId, state }: { projectId: string; state: string }) {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const create = useCreateIssue(projectId)
  const toast = useToast()
  const rules = useWorkRulesCtx()
  if (!open) {
    return <button type="button" onClick={() => setOpen(true)} className="flex items-center gap-1 rounded-md px-2 py-1 text-[12px] font-medium text-content-subtle hover:bg-surface-raised hover:text-content"><IconPlus /> Add a card</button>
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        if (!name.trim()) return
        create.mutate({ name: name.trim(), state, priority: 'none' } as Partial<plane.Issue>, {
          onSuccess: (created) => {
            setName('')
            rules?.automate('created', undefined, viewOf(created as WorkItem))
          },
          onError: (err) => toast.error(planeError(err, "Couldn't add the card.")),
        })
      }}
      className="space-y-1.5"
    >
      <textarea
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            e.currentTarget.form?.requestSubmit()
          }
          if (e.key === 'Escape') {
            e.stopPropagation()
            setOpen(false)
          }
        }}
        rows={2}
        placeholder="Card title — Enter to add"
        className="block w-full resize-none rounded-lg border border-edge-default bg-surface-raised px-2 py-1.5 text-[13px] shadow-sm focus:border-brand-400 focus:outline-none"
      />
      <div className="flex gap-1">
        <Button size="xs" variant="primary" type="submit" loading={create.isPending} disabled={!name.trim()}>Add</Button>
        <Button size="xs" variant="ghost" type="button" onClick={() => setOpen(false)}>Cancel</Button>
      </div>
    </form>
  )
}

const LANE_LABEL: Record<string, string> = { none: 'None', assignee: 'Assignee', epic: 'Epic', priority: 'Priority' }

/** The board's layout choices behind one button, so the toolbar stays a single row. The button says what is applied. */
function DisplayMenu({ summary, children }: { summary: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  return (
    <>
      <button
        ref={anchor}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Display options: grouped by ${summary}`}
        onClick={() => setOpen((o) => !o)}
        className="inline-flex h-9 shrink-0 items-center gap-2 rounded-lg border border-edge-default bg-surface-raised px-3 text-[12.5px] font-medium text-content hover:border-edge-strong hover:bg-surface-sunken"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0" /><circle cx="16" cy="6" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="18" cy="18" r="2" /></svg>
        <span className="text-content-muted">Display</span>
        <span className="max-w-40 truncate">{summary}</span>
      </button>
      <Popover anchor={anchor} open={open} onClose={() => setOpen(false)} width={400} align="end">
        <div className="space-y-3 p-3">{children}</div>
      </Popover>
    </>
  )
}

export function Segmented({ label, value, options, onChange }: { label: string; value: string; options: Array<[string, string]>; onChange(v: string): void }) {
  return (
    <div className="space-y-1">
      <span className="block text-[10px] font-semibold uppercase tracking-[0.06em] text-content-subtle">{label}</span>
      <div role="radiogroup" aria-label={label} className={cn(segmentedTrackClass, 'flex w-full')}>
        {options.map(([id, l]) => (
          <button key={id} type="button" role="radio" aria-checked={value === id} onClick={() => onChange(id)} className={segmentClass(value === id, { size: 'sm', className: 'min-w-0 flex-1 px-1.5 text-[11.5px]' })}>
            {l}
          </button>
        ))}
      </div>
    </div>
  )
}
