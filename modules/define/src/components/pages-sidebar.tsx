import { type DragEvent, type KeyboardEvent, type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { Button, EmptyState, SearchInput, segmentClass, segmentedTrackClass } from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import { ancestors, flattenTree, PAGE_SORT, PAGE_STATUS, type PageMeta, type PageNode, type PageSort, type PageStatus, type SearchHit, treeKeyMove } from '../data/pages-model.ts'
import { EmptyIcon } from './empty-icon.tsx'
import { Loading } from './insights-ui.tsx'
import { type ActionItem, ActionMenu, Highlight, IconLock, LabelChip, PageGlyph } from './pages-ui.tsx'
import { IconCheck, IconChevron, IconClock, IconPlus, IconStar } from './work-ui.tsx'

/**
 * The left pane of Pages: search, sort and filter, and the list itself — the
 * page tree (drag a page onto another to nest it), the most recently updated
 * pages, or the reader's starred pages. While a search or filter is active
 * the matches replace the list, so the open page stays on screen beside them.
 *
 * Keyboard: `/` focuses the search, ↓ from the search enters the list, ↑ ↓
 * Home End walk the rows, → ← open / close a branch or step in / out, Enter
 * opens the page.
 */

export type ListView = 'tree' | 'recent' | 'starred'

const DND_TYPE = 'application/x-define-page'

const IconTree = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M4 5h9M4 5v14h9M4 12h9" /><circle cx="17" cy="5" r="2" /><circle cx="17" cy="12" r="2" /><circle cx="17" cy="19" r="2" /></svg>
)
const IconSliders = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0" /><circle cx="16" cy="6" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="18" cy="18" r="2" /></svg>
)
const IconHome = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z" /></svg>
)

const rowClass = (active: boolean) => cn('group flex items-center rounded-md', active ? 'bg-surface-sunken' : 'hover:bg-surface-sunken/60')
const rowButtonClass = 'flex min-w-0 flex-1 items-start gap-1.5 rounded-md py-1.5 pr-1 text-left text-[13px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-500/50'

export function PagesSidebar({
  pages,
  archived,
  tree,
  currentId,
  homeActive,
  loading,
  query,
  onQuery,
  label,
  onLabel,
  status,
  onStatus,
  sort,
  onSort,
  results,
  starred,
  onOpen,
  onHome,
  onAddChild,
  onMove,
  onClear,
  footer,
  className,
}: {
  /** Live (not archived) pages of the project. */
  pages: PageMeta[]
  archived: PageMeta[]
  /** The tree, already sorted. */
  tree: PageNode[]
  currentId?: string
  homeActive: boolean
  loading: boolean
  query: string
  onQuery(q: string): void
  label: string | null
  onLabel(l: string | null): void
  status: PageStatus | ''
  onStatus(s: PageStatus | ''): void
  sort: PageSort
  onSort(s: PageSort): void
  /** Matches of the active search / filters, or null when none is active. */
  results: SearchHit[] | null
  /** The reader's starred pages, or null when favourites are unavailable. */
  starred: PageMeta[] | null
  onOpen(id: string): void
  onHome(): void
  onAddChild(id: string): void
  onMove(id: string, parent: string | null): void
  onClear(): void
  footer?: ReactNode
  className?: string
}) {
  const [view, setView] = useState<ListView>('tree')
  const [showArchived, setShowArchived] = useState(false)
  const [dragging, setDragging] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  const byId = useMemo(() => new Map(pages.map((p) => [p.id, p])), [pages])

  // Top-level branches start open; the open page's branch always is.
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(tree.map((n) => n.page.id)))
  const seeded = useRef(tree.length > 0)
  useEffect(() => {
    if (seeded.current || !tree.length) return
    seeded.current = true
    setExpanded((cur) => new Set([...cur, ...tree.map((n) => n.page.id)]))
  }, [tree])
  useEffect(() => {
    if (!currentId) return
    const chain = ancestors(currentId, pages).map((a) => a.id)
    if (!chain.length) return
    setExpanded((cur) => (chain.every((id) => cur.has(id)) ? cur : new Set([...cur, ...chain])))
  }, [currentId, pages])
  const setOpen = (id: string, open: boolean) =>
    setExpanded((cur) => {
      const next = new Set(cur)
      if (open) next.add(id)
      else next.delete(id)
      return next
    })

  const searching = results !== null
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  const effectiveView: ListView = view === 'starred' && !starred ? 'tree' : view
  const treeRows = useMemo(() => flattenTree(tree, expanded), [tree, expanded])
  const recent = useMemo(() => [...pages].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 30), [pages])
  const flat = (xs: PageMeta[]) => xs.map((p) => ({ id: p.id, depth: 0, parent: null, hasChildren: false, open: false }))
  const navRows = searching ? flat(results.map((h) => h.page)) : effectiveView === 'tree' ? treeRows : flat(effectiveView === 'recent' ? recent : starred ?? [])
  // One row is in the Tab order: the open page if it is listed, else the first.
  const tabStop = navRows.some((r) => r.id === currentId) ? currentId : navRows[0]?.id

  const focusRow = (id: string) => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-page-row="${CSS.escape(id)}"]`)
    el?.focus()
    el?.scrollIntoView({ block: 'nearest' })
  }
  const onListKey = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    const id = (e.target as HTMLElement).closest<HTMLElement>('[data-page-row]')?.dataset.pageRow
    if (!id) return
    const mv = treeKeyMove(navRows, id, e.key)
    if (!mv) return
    e.preventDefault()
    if (mv.expand) setOpen(mv.expand, true)
    if (mv.collapse) setOpen(mv.collapse, false)
    if (mv.focus) focusRow(mv.focus)
  }
  const onSearchKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowDown' && navRows.length) {
      e.preventDefault()
      focusRow(navRows[0].id)
    } else if (e.key === 'Enter' && searching && results.length) {
      e.preventDefault()
      onOpen(results[0].page.id)
    } else if (e.key === 'Escape' && searching) {
      e.preventDefault()
      onClear()
    }
  }

  const check = (on: boolean) => (on ? <IconCheck /> : null)
  const options: ActionItem[] = [
    ...(Object.keys(PAGE_SORT) as PageSort[]).map((k) => ({ id: `sort-${k}`, label: PAGE_SORT[k], icon: check(sort === k), run: () => onSort(k) })),
    'divider',
    { id: 'status-any', label: 'Any status', icon: check(!status), run: () => onStatus('') },
    ...(Object.keys(PAGE_STATUS) as PageStatus[]).map((k) => ({ id: `status-${k}`, label: PAGE_STATUS[k].label, icon: check(status === k), run: () => onStatus(k) })),
  ]
  const views: Array<{ id: ListView; label: string; icon: ReactNode }> = [
    { id: 'tree', label: 'Tree', icon: <IconTree /> },
    { id: 'recent', label: 'Recent', icon: <IconClock /> },
    ...(starred ? [{ id: 'starred' as const, label: 'Starred', icon: <IconStar size={12} /> }] : []),
  ]

  const flatRow = (p: PageMeta, second: ReactNode, title?: ReactNode) => (
    <li key={p.id} role="none">
      <div className={rowClass(currentId === p.id)}>
        <button type="button" data-page-row={p.id} tabIndex={tabStop === p.id ? 0 : -1} aria-current={currentId === p.id ? 'page' : undefined} onClick={() => onOpen(p.id)} title={p.title} className={cn(rowButtonClass, 'pl-2')}>
          <PageGlyph icon={p.icon} />
          <span className="min-w-0 flex-1">
            <span className={cn('block truncate', currentId === p.id ? 'font-semibold text-content' : 'text-content')}>{title ?? (p.title || 'Untitled')}</span>
            <span className="block truncate text-[11px] text-content-subtle">{second}</span>
          </span>
        </button>
      </div>
    </li>
  )

  return (
    <aside className={cn('min-w-0', className)} aria-label="Pages">
      <div className="flex flex-col rounded-xl border border-edge-default bg-surface-raised lg:sticky lg:top-4 lg:max-h-[calc(100vh-2rem)]">
        <div className="space-y-2 p-2 pb-1.5">
          <div className="flex items-center gap-1.5" onKeyDown={onSearchKey}>
            <div className="min-w-0 flex-1"><SearchInput value={query} onChange={onQuery} placeholder="Search pages…" label="Search pages" /></div>
            <ActionMenu
              items={options}
              label="Sort and filter"
              trigger={<span className={cn('grid size-9 place-items-center rounded-lg text-content-muted hover:bg-surface-sunken hover:text-content', (status || sort !== 'manual') && 'bg-surface-sunken text-content')}><IconSliders /></span>}
            />
          </div>
          {label || status
            ? (
              <div className="flex flex-wrap items-center gap-1.5 px-0.5">
                {status ? <FilterChip onRemove={() => onStatus('')}>{PAGE_STATUS[status].label}</FilterChip> : null}
                {label ? <LabelChip label={label} onRemove={() => onLabel(null)} /> : null}
              </div>
            )
            : null}
          {searching ? null : (
            <div className={cn(segmentedTrackClass, 'flex w-full')} role="tablist" aria-label="Page list">
              {views.map((v) => (
                <button key={v.id} type="button" role="tab" aria-selected={effectiveView === v.id} onClick={() => setView(v.id)} className={segmentClass(effectiveView === v.id, { size: 'xs', className: 'flex-1' })}>
                  {v.icon}
                  {v.label}
                </button>
              ))}
            </div>
          )}
        </div>

        <div ref={listRef} onKeyDown={onListKey} className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
          {loading ? <Loading /> : searching
            ? results.length
              ? (
                <ul role="listbox" aria-label="Matching pages" className="space-y-0.5">
                  {results.map((h) => {
                    const path = ancestors(h.page.id, pages).map((a) => a.title).join(' / ')
                    return flatRow(
                      h.page,
                      terms.length && h.snippet ? <Highlight text={h.snippet} terms={terms} /> : path || `${PAGE_STATUS[h.page.status ?? 'in-progress']?.label ?? 'In progress'} · ${formatRelative(h.page.updatedAt)}`,
                      <Highlight text={h.page.title || 'Untitled'} terms={terms} />,
                    )
                  })}
                </ul>
              )
              : <EmptyState compact bare icon={<EmptyIcon name="page" />} title="No pages match" description="Try fewer words or clear the filters." action={<Button size="sm" onClick={onClear}>Clear filters</Button>} />
            : (
              <>
                <div className={rowClass(homeActive)}>
                  <button type="button" onClick={onHome} aria-current={homeActive ? 'page' : undefined} className={cn(rowButtonClass, 'items-center gap-2 pl-2', homeActive ? 'font-semibold text-content' : 'text-content-muted')}>
                    <IconHome />
                    Space home
                  </button>
                </div>
                {effectiveView === 'tree'
                  ? (
                    <>
                      {dragging ? <RootDropZone onDrop={(id) => onMove(id, null)} /> : null}
                      {treeRows.length
                        ? (
                          <ul role="tree" aria-label="Page tree" className="mt-0.5 space-y-0.5">
                            {treeRows.map((r) => {
                              const p = byId.get(r.id)
                              return p
                                ? (
                                  <TreeRowView
                                    key={r.id}
                                    page={p}
                                    depth={r.depth}
                                    hasChildren={r.hasChildren}
                                    open={r.open}
                                    active={currentId === r.id}
                                    tabStop={tabStop === r.id}
                                    onToggle={() => setOpen(r.id, !r.open)}
                                    onOpen={() => onOpen(r.id)}
                                    onAddChild={() => onAddChild(r.id)}
                                    onDropOn={(id) => {
                                      onMove(id, r.id)
                                      setOpen(r.id, true)
                                    }}
                                    onDragging={setDragging}
                                  />
                                )
                                : null
                            })}
                          </ul>
                        )
                        : <p className="px-2 py-3 text-[12px] text-content-subtle">No pages yet.</p>}
                    </>
                  )
                  : effectiveView === 'recent'
                  ? <ul className="mt-0.5 space-y-0.5">{recent.map((p) => flatRow(p, `${p.updatedByName ? `${p.updatedByName} · ` : ''}${formatRelative(p.updatedAt)}`))}</ul>
                  : starred?.length
                  ? <ul className="mt-0.5 space-y-0.5">{starred.map((p) => flatRow(p, ancestors(p.id, pages).map((a) => a.title).join(' / ') || formatRelative(p.updatedAt)))}</ul>
                  : <p className="px-2 py-3 text-[12px] text-content-subtle">Star a page to keep it here.</p>}

                {archived.length
                  ? (
                    <div className="mt-2 border-t border-edge-subtle pt-2">
                      <button type="button" aria-expanded={showArchived} className="flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[12px] font-medium text-content-subtle hover:text-content" onClick={() => setShowArchived((s) => !s)}>
                        <IconChevron open={showArchived} size={11} />
                        Archived
                        <span className="font-normal tabular-nums">{archived.length}</span>
                      </button>
                      {showArchived
                        ? (
                          <ul className="mt-0.5 space-y-0.5">
                            {archived.map((p) => (
                              <li key={p.id}>
                                <div className={rowClass(currentId === p.id)}>
                                  <button type="button" onClick={() => onOpen(p.id)} title={p.title} className={cn(rowButtonClass, 'pl-2 text-content-subtle')}>
                                    <PageGlyph icon={p.icon} />
                                    <span className="min-w-0 flex-1 truncate">{p.title || 'Untitled'}</span>
                                  </button>
                                </div>
                              </li>
                            ))}
                          </ul>
                        )
                        : null}
                    </div>
                  )
                  : null}
              </>
            )}
        </div>
        {footer ? <div className="border-t border-edge-subtle px-3 py-2">{footer}</div> : null}
      </div>
    </aside>
  )
}

function FilterChip({ children, onRemove }: { children: ReactNode; onRemove(): void }) {
  return (
    <span className="inline-flex items-center gap-0.5 rounded-md bg-surface-sunken text-[11px] font-medium text-content-muted">
      <span className="py-0.5 pl-1.5">{children}</span>
      <button type="button" aria-label="Remove filter" onClick={onRemove} className="mr-0.5 rounded p-0.5 text-content-subtle hover:bg-surface-raised hover:text-content">
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" aria-hidden><path d="M18 6 6 18M6 6l12 12" /></svg>
      </button>
    </span>
  )
}

/** Shown only while a page is being dragged: drop here to un-nest it. */
function RootDropZone({ onDrop }: { onDrop(id: string): void }) {
  const [over, setOver] = useState(false)
  return (
    <div
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes(DND_TYPE)) return
        e.preventDefault()
        setOver(true)
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        setOver(false)
        const id = e.dataTransfer.getData(DND_TYPE)
        if (id) onDrop(id)
      }}
      className={cn('mt-1 rounded-md border border-dashed border-edge-strong px-2 py-1.5 text-center text-[11px] text-content-muted', over && 'bg-surface-sunken text-content')}
    >
      Drop here to move to the top level
    </div>
  )
}

function TreeRowView({ page: p, depth, hasChildren, open, active, tabStop, onToggle, onOpen, onAddChild, onDropOn, onDragging }: {
  page: PageMeta
  depth: number
  hasChildren: boolean
  open: boolean
  active: boolean
  tabStop: boolean
  onToggle(): void
  onOpen(): void
  onAddChild(): void
  onDropOn(id: string): void
  onDragging(on: boolean): void
}) {
  const [over, setOver] = useState(false)
  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setOver(false)
    const id = e.dataTransfer.getData(DND_TYPE)
    if (id && id !== p.id) onDropOn(id)
  }
  return (
    <li role="treeitem" aria-level={depth + 1} aria-expanded={hasChildren ? open : undefined} aria-selected={active}>
      <div
        draggable
        onDragStart={(e) => {
          e.dataTransfer.setData(DND_TYPE, p.id)
          onDragging(true)
        }}
        onDragEnd={() => onDragging(false)}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes(DND_TYPE)) return
          e.preventDefault()
          setOver(true)
        }}
        onDragLeave={() => setOver(false)}
        onDrop={onDrop}
        className={cn(rowClass(active), 'pr-1', over && 'bg-surface-sunken outline outline-1 -outline-offset-1 outline-edge-strong')}
        style={{ paddingLeft: depth * 14 }}
      >
        <button type="button" tabIndex={-1} aria-label={open ? `Collapse ${p.title}` : `Expand ${p.title}`} onClick={onToggle} className={cn('grid size-6 shrink-0 place-items-center rounded text-content-subtle hover:bg-surface-hover hover:text-content', !hasChildren && 'invisible')}>
          <IconChevron open={open} size={11} />
        </button>
        <button type="button" data-page-row={p.id} tabIndex={tabStop ? 0 : -1} aria-current={active ? 'page' : undefined} onClick={onOpen} title={p.title} className={cn(rowButtonClass, active ? 'font-semibold text-content' : 'text-content-muted')}>
          <PageGlyph icon={p.icon} />
          <span className="min-w-0 flex-1 truncate">{p.title || 'Untitled'}</span>
          {p.published === false ? <span className="mt-0.5 shrink-0 rounded bg-surface-sunken px-1 text-[10px] font-medium text-content-subtle">Draft</span> : null}
          {p.locked ? <span className="mt-1 shrink-0 text-content-subtle" title="Locked"><IconLock size={11} /></span> : null}
        </button>
        <button
          type="button"
          tabIndex={-1}
          aria-label={`Add a page under ${p.title}`}
          title="Add sub-page"
          onClick={onAddChild}
          className="hidden size-6 shrink-0 place-items-center rounded text-content-subtle hover:bg-surface-hover hover:text-content group-hover:grid pointer-coarse:grid"
        >
          <IconPlus />
        </button>
      </div>
    </li>
  )
}
