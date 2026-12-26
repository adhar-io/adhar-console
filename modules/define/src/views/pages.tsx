import { type DragEvent, type ReactNode, useEffect, useMemo, useState } from 'react'
import { AiDraftModal, SparkIcon } from '../components/ai-assist.tsx'
import { EmptyIcon } from '../components/empty-icon.tsx'
import { Button, docStore, EmptyState, Field, IconPlus, Input, Modal, PageActions, Select, StatusBadge, Textarea, useOptionalUser, useToast } from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import type { plane } from '@adhar/api-clients'
import { useProject, useProjects } from '../data/plane.ts'
import { classifyError, useProjectsData } from '../data/insights-data.ts'
import { defineLink, jql, useDefineParams, useOpenDefine, useSetDefineParams } from '../data/insights-nav.ts'
import {
  ancestors,
  backlinks,
  buildTree,
  canMove,
  descendants,
  diffLines,
  diffStats,
  exportPath,
  PAGE_STATUS,
  type PageMeta,
  type PageNode,
  type PageStatus,
  pageHeadings,
  readMinutes,
  reviewReason,
  searchPages,
  TEMPLATES,
  toggleTaskAt,
  wordCount,
} from '../data/pages-model.ts'
import { PageConflictError, useAllPages, usePageBody, usePageComments, usePageMutations, usePageSettings, usePageVersion } from '../data/pages-store.ts'
import { useExportPagesPr, useGiteaBranches, useGiteaRepos } from '../data/pages-gitea.ts'
import { ConsoleSideBadge, Loading, SourceNote } from '../components/insights-ui.tsx'
import { type IssueChipInfo, type MarkdownHooks, PageMarkdown } from '../components/page-markdown.tsx'
import { clearPageDraft, PageEditor } from '../components/page-editor.tsx'
import { type ActionItem, ActionMenu, Highlight, IconPicker, LabelChip, LabelEditor, OnThisPage, StatusLozenge, StatusMenu } from '../components/pages-ui.tsx'
import { FavStar, useFavourites } from '../components/favourites.tsx'
import { IconArchive, IconClock, IconColumns, IconCopy, IconDownload, IconEye, IconFlow, IconLink, IconPeople, IconPr, IconSearch, IconTrash } from '../components/work-ui.tsx'
import { confirmAction } from '../components/confirm.tsx'

/**
 * Pages — the project's documentation space, kept by the console (Plane
 * 1.4's public API has no pages endpoints). A space home (stats, templates,
 * recent work, pages needing review, labels), a nested page tree with drag to
 * move, templates for PRDs / RFCs / ADRs / runbooks / postmortems and more,
 * page status and labels, markdown with callouts, collapsible sections, a
 * table of contents and live Plane issue chips, an "On this page" outline,
 * backlinks, version history with diffs and restore, comments, lock /
 * publish, search with filters, print to PDF, and export to the project's
 * repository as a pull request.
 */

type Creating = { parent: string | null; title?: string; template?: string }

export function Pages({ projectId }: { projectId?: string }) {
  const params = useDefineParams()
  const setParams = useSetDefineParams()
  const project = useProject(projectId)
  const all = useAllPages()
  const user = useOptionalUser()
  const m = usePageMutations()
  const toast = useToast()
  const [query, setQuery] = useState('')
  const [label, setLabel] = useState<string | null>(null)
  const [status, setStatus] = useState<PageStatus | ''>('')
  const [creating, setCreating] = useState<Creating | null>(null)
  const [showArchived, setShowArchived] = useState(false)
  const [treeOpen, setTreeOpen] = useState(false)

  const projectPages = useMemo(
    () => (all.data ?? []).filter((p) => p.project === projectId && (p.published !== false || p.createdBy === user?.id)),
    [all.data, projectId, user?.id],
  )
  const live = useMemo(() => projectPages.filter((p) => !p.archived), [projectPages])
  const archived = projectPages.filter((p) => p.archived)
  const tree = buildTree(live)
  const current = params.page ? projectPages.find((p) => p.id === params.page) : undefined
  const knownLabels = useMemo(() => [...new Set(live.flatMap((p) => p.labels ?? []))].sort(), [live])
  const searching = !!query.trim() || !!label || !!status
  const results = useMemo(() => {
    if (!searching) return []
    let xs = query.trim() ? searchPages(live, query) : [...live].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((p) => ({ page: p, score: 0, snippet: p.excerpt.slice(0, 160) }))
    if (label) xs = xs.filter((h) => h.page.labels?.includes(label))
    if (status) xs = xs.filter((h) => (h.page.status ?? 'in-progress') === status)
    return xs
  }, [searching, query, label, status, live])

  const clearSearch = () => {
    setQuery('')
    setLabel(null)
    setStatus('')
  }
  const openPage = (id: string | undefined, mode?: string) => {
    setParams({ page: id, mode }, { push: true })
    setTreeOpen(false)
  }
  const openLabel = (l: string) => {
    setLabel(l)
    setTreeOpen(false)
  }

  const onWiki = (title: string) => {
    const hit = live.find((p) => p.title.toLowerCase() === title.toLowerCase())
    if (hit) openPage(hit.id)
    else setCreating({ parent: current?.id ?? null, title })
  }

  const move = (id: string, parent: string | null) => {
    const page = live.find((p) => p.id === id)
    if (!page || page.parent === parent) return
    if (!canMove(id, parent, live)) return toast.error("A page can't move inside itself")
    const siblings = live.filter((p) => p.parent === parent)
    m.update.mutate({ page, patch: { parent, order: siblings.length } }, { onError: (e) => toast.error("Couldn't move the page", { description: classifyError(e).message }) })
  }

  if (!projectId) return <EmptyState icon={<EmptyIcon name="folder" />} title="Pick a project" description="Pages belong to a project." />

  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" className="lg:hidden" onClick={() => setTreeOpen((o) => !o)}>{treeOpen ? 'Hide pages' : `Pages (${live.length})`}</Button>
        <div className="relative w-full max-w-xs">
          <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-content-subtle"><IconSearch /></span>
          <Input value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setQuery('')} placeholder="Search pages and labels…" aria-label="Search pages" className="h-8 pl-8 text-[13px]" />
        </div>
        <Select
          aria-label="Filter by status"
          value={status}
          onChange={(e) => setStatus(e.target.value as PageStatus | '')}
          options={[{ value: '', label: 'Any status' }, ...(Object.keys(PAGE_STATUS) as PageStatus[]).map((k) => ({ value: k, label: PAGE_STATUS[k].label }))]}
          className="h-8 w-36 py-1 text-[12px]"
        />
        {label ? <LabelChip label={label} onRemove={() => setLabel(null)} /> : null}
        {searching ? <button type="button" onClick={clearSearch} className="text-[12px] text-content-subtle hover:text-content">Clear</button> : null}
        <span className="ml-auto"><ConsoleSideBadge label="Console-side docs" /></span>
      </div>
      <PageActions>
        <Button leading={<IconPlus />} variant="primary" onClick={() => setCreating({ parent: null })}>New page</Button>
      </PageActions>

      {all.error ? <SourceNote {...classifyError(all.error)} /> : null}

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[256px_minmax(0,1fr)]">
        <aside className={cn('min-w-0 lg:block', treeOpen ? 'block' : 'hidden')}>
          <div className="rounded-xl border border-edge-default bg-surface-raised p-2 lg:sticky lg:top-4">
            <button
              type="button"
              onClick={() => {
                clearSearch()
                openPage(undefined)
              }}
              className={cn('mb-1 flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px]', !current && !searching ? 'bg-surface-sunken font-semibold text-content' : 'text-content-muted hover:bg-surface-sunken/60')}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z" /></svg>
              Space home
            </button>
            {all.isLoading ? <Loading /> : (
              <>
                <RootDropZone onDrop={(id) => move(id, null)} />
                {tree.length
                  ? <ul className="space-y-0.5">{tree.map((n) => <TreeItem key={n.page.id} node={n} activeId={current?.id} onOpen={openPage} onAddChild={(id) => setCreating({ parent: id })} onDropOn={move} />)}</ul>
                  : <p className="px-2 py-3 text-[12px] text-content-subtle">No pages yet.</p>}
                {archived.length
                  ? (
                    <div className="mt-2 border-t border-edge-subtle pt-2">
                      <button type="button" className="px-2 text-[11px] font-medium text-content-subtle hover:text-content" onClick={() => setShowArchived((s) => !s)}>
                        {showArchived ? '▾' : '▸'} Archived ({archived.length})
                      </button>
                      {showArchived
                        ? <ul className="mt-1 space-y-0.5">{archived.map((p) => <li key={p.id}><button type="button" onClick={() => openPage(p.id)} className="block w-full truncate rounded px-2 py-1 text-left text-[12px] text-content-subtle hover:bg-surface-sunken">{p.title}</button></li>)}</ul>
                        : null}
                    </div>
                  )
                  : null}
              </>
            )}
          </div>
        </aside>

        <main className="min-w-0">
          {searching
            ? (
              <section className="space-y-2">
                <div className="text-[12px] text-content-muted">
                  {results.length} page{results.length === 1 ? '' : 's'}
                  {query.trim() ? <> for “{query.trim()}”</> : null}
                  {label ? <> labelled #{label}</> : null}
                  {status ? <> · {PAGE_STATUS[status].label}</> : null}
                </div>
                {results.length
                  ? (
                    <ul className="divide-y divide-edge-subtle rounded-xl border border-edge-default bg-surface-raised">
                      {results.map((h) => {
                        const path = ancestors(h.page.id, live).map((a) => a.title).join(' / ')
                        return (
                          <li key={h.page.id}>
                            <button type="button" onClick={() => { clearSearch(); openPage(h.page.id) }} className="flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-surface-sunken/50">
                              <PageGlyph icon={h.page.icon} className="mt-0.5" />
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-[13px] font-medium text-content"><Highlight text={h.page.title} terms={terms} /></span>
                                <span className="mt-0.5 line-clamp-2 block text-[12px] text-content-muted"><Highlight text={h.snippet || 'Empty page'} terms={terms} /></span>
                                <span className="mt-1 flex flex-wrap items-center gap-x-2 text-[11px] text-content-subtle">
                                  {path ? <span className="truncate">{path}</span> : null}
                                  <span>{h.page.updatedByName ? `${h.page.updatedByName} · ` : ''}{formatRelative(h.page.updatedAt)}</span>
                                  {(h.page.labels ?? []).slice(0, 4).map((l) => <span key={l}>#{l}</span>)}
                                </span>
                              </span>
                              <StatusLozenge status={h.page.status} className="mt-0.5 shrink-0" />
                            </button>
                          </li>
                        )
                      })}
                    </ul>
                  )
                  : <EmptyState icon={<EmptyIcon name="page" />} title="No pages match" description="Try fewer words, another label, or clear the filters." action={<Button onClick={clearSearch}>Clear filters</Button>} />}
              </section>
            )
            : current
            ? (
              <PageView
                key={current.id}
                page={current}
                pages={projectPages}
                project={project.data}
                mode={params.mode}
                knownLabels={knownLabels}
                onMode={(mode) => setParams({ mode })}
                onOpen={openPage}
                onWiki={onWiki}
                onLabel={openLabel}
                onAddChild={() => setCreating({ parent: current.id })}
              />
            )
            : (
              <PagesHome
                pages={live}
                onOpen={openPage}
                onNew={(template) => setCreating({ parent: null, template })}
                onLabel={openLabel}
                onStatus={(s) => setStatus(s)}
                projectName={project.data?.name}
                loading={all.isLoading}
              />
            )}
        </main>
      </div>

      {creating
        ? (
          <NewPageModal
            projectId={projectId}
            pages={live}
            parent={creating.parent}
            title={creating.title}
            template={creating.template}
            knownLabels={knownLabels}
            onClose={() => setCreating(null)}
            onCreated={(p) => {
              setCreating(null)
              openPage(p.id, 'edit')
            }}
          />
        )
        : null}
    </div>
  )
}

/** A page's emoji, or a quiet document glyph when it has none. */
function PageGlyph({ icon, className }: { icon?: string; className?: string }) {
  if (icon) return <span aria-hidden className={cn('w-4 shrink-0 text-center text-[13px] leading-5', className)}>{icon}</span>
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden className={cn('mx-px mt-[3px] shrink-0 text-content-subtle', className)}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5M9 13h6M9 17h4" />
    </svg>
  )
}

const initials = (name?: string) => (name ?? '?').split(/[\s._-]+/).filter(Boolean).slice(0, 2).map((w) => w[0]?.toUpperCase()).join('') || '?'

function Avatar({ name, size = 22 }: { name?: string; size?: number }) {
  return (
    <span title={name} style={{ width: size, height: size, fontSize: size * 0.42 }} className="inline-grid shrink-0 place-items-center rounded-full bg-brand-100 font-semibold text-brand-800 ring-2 ring-surface-raised dark:bg-brand-500/20 dark:text-brand-200">
      {initials(name)}
    </span>
  )
}

/* ───── tree ───── */

const DND_TYPE = 'application/x-define-page'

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
      className={cn('mb-1 rounded px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-content-subtle', over && 'bg-brand-50 text-brand-700 dark:bg-brand-500/15 dark:text-brand-200')}
    >
      Pages {over ? '— drop to move to top level' : ''}
    </div>
  )
}

function TreeItem({ node, activeId, onOpen, onAddChild, onDropOn }: {
  node: PageNode
  activeId?: string
  onOpen(id: string): void
  onAddChild(id: string): void
  onDropOn(id: string, parent: string): void
}) {
  const containsActive = !!activeId && (node.page.id === activeId || node.children.some(function has(c): boolean {
    return c.page.id === activeId || c.children.some(has)
  }))
  const [open, setOpen] = useState(containsActive || node.depth === 0)
  const [over, setOver] = useState(false)
  useEffect(() => {
    if (containsActive) setOpen(true)
  }, [containsActive])
  const p = node.page
  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setOver(false)
    const id = e.dataTransfer.getData(DND_TYPE)
    if (id && id !== p.id) {
      onDropOn(id, p.id)
      setOpen(true)
    }
  }
  return (
    <li>
      <div
        draggable
        onDragStart={(e) => e.dataTransfer.setData(DND_TYPE, p.id)}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes(DND_TYPE)) return
          e.preventDefault()
          setOver(true)
        }}
        onDragLeave={() => setOver(false)}
        onDrop={onDrop}
        className={cn('group flex items-center gap-0.5 rounded-md pr-1', activeId === p.id ? 'bg-surface-sunken' : 'hover:bg-surface-sunken/60', over && 'ring-2 ring-brand-400')}
        style={{ paddingLeft: node.depth * 12 }}
      >
        <button type="button" aria-label={open ? 'Collapse' : 'Expand'} onClick={() => setOpen(!open)} className={cn('w-5 shrink-0 text-[10px] text-content-subtle', !node.children.length && 'invisible')}>
          {open ? '▾' : '▸'}
        </button>
        <button type="button" onClick={() => onOpen(p.id)} className={cn('flex min-w-0 flex-1 items-start gap-1.5 py-1 text-left text-[13px]', activeId === p.id ? 'font-semibold text-content' : 'text-content-muted')}>
          <PageGlyph icon={p.icon} />
          <span className="min-w-0 flex-1 truncate">
            {p.title || 'Untitled'}
            {p.published === false ? <span className="ml-1 text-[10px] font-normal text-content-subtle">(draft)</span> : null}
            {p.locked ? <span className="ml-1 text-[10px]" title="Locked">🔒</span> : null}
          </span>
        </button>
        <button type="button" aria-label={`Add a page under ${p.title}`} title="Add sub-page" onClick={() => onAddChild(p.id)} className="shrink-0 rounded px-1 text-[13px] text-content-subtle opacity-0 hover:text-content group-hover:opacity-100 focus:opacity-100">+</button>
      </div>
      {open && node.children.length
        ? <ul className="space-y-0.5">{node.children.map((c) => <TreeItem key={c.page.id} node={c} activeId={activeId} onOpen={onOpen} onAddChild={onAddChild} onDropOn={onDropOn} />)}</ul>
        : null}
    </li>
  )
}

/* ───── space home ───── */

const QUICK_TEMPLATES = ['prd', 'rfc', 'adr', 'runbook', 'meeting', 'howto']

function PagesHome({ pages, onOpen, onNew, onLabel, onStatus, projectName, loading }: {
  pages: PageMeta[]
  onOpen(id: string): void
  onNew(template?: string): void
  onLabel(l: string): void
  onStatus(s: PageStatus): void
  projectName?: string
  loading: boolean
}) {
  const fav = useFavourites('page')
  const now = Date.now()
  const stats = useMemo(() => {
    const people = new Set(pages.flatMap((p) => p.contributors?.length ? p.contributors : p.updatedByName ? [p.updatedByName] : []))
    const labels = new Map<string, number>()
    for (const p of pages) for (const l of p.labels ?? []) labels.set(l, (labels.get(l) ?? 0) + 1)
    return {
      people: people.size,
      verified: pages.filter((p) => p.status === 'verified').length,
      review: pages.map((p) => ({ p, why: reviewReason(p, now) })).filter((x): x is { p: PageMeta; why: string } => !!x.why),
      labels: [...labels].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 18),
    }
    // `now` changes every render; the list is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pages])

  if (loading) return <Loading variant="table" label="Loading pages…" />

  const templates = QUICK_TEMPLATES.map((id) => TEMPLATES.find((t) => t.id === id)).filter((t): t is (typeof TEMPLATES)[number] => !!t)
  const templateStrip = (
    <section>
      <h2 className="mb-2 text-[13px] font-semibold text-content">Start from a template</h2>
      <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
        {templates.map((t) => (
          <li key={t.id}>
            <button type="button" onClick={() => onNew(t.id)} className="card-hover flex h-full w-full flex-col items-start gap-1 rounded-xl border border-edge-default bg-surface-raised p-3 text-left">
              <span aria-hidden className="text-[18px] leading-none">{t.icon}</span>
              <span className="text-[12px] font-semibold text-content">{t.name.replace(/ \(.+\)$/, '')}</span>
              <span className="line-clamp-2 text-[11px] text-content-muted">{t.description}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )

  if (!pages.length) {
    return (
      <div className="space-y-6">
        <EmptyState
          icon={<EmptyIcon name="page" />}
          title={`No pages in ${projectName ?? 'this project'} yet`}
          description="Build the project's documentation: requirements, designs and decisions, runbooks, meeting notes. Pages are stored by the console and can be exported to the project's repository."
          action={<Button variant="primary" leading={<IconPlus />} onClick={() => onNew()}>New page</Button>}
        />
        {templateStrip}
      </div>
    )
  }

  const starred = pages.filter((p) => fav.has(p.id))
  const recent = [...pages].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 10)
  const tiles: Array<{ label: string; value: number; hint: string }> = [
    { label: 'Pages', value: pages.length, hint: `${pages.filter((p) => !p.parent).length} at the top level` },
    { label: 'Verified', value: stats.verified, hint: pages.length ? `${Math.round((stats.verified / pages.length) * 100)}% of the space` : '' },
    { label: 'Needs attention', value: stats.review.length, hint: 'In review, outdated or stale' },
    { label: 'Contributors', value: stats.people, hint: 'People who edited pages' },
  ]

  return (
    <div className="space-y-6">
      <ul className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        {tiles.map((t) => (
          <li key={t.label} className="rounded-xl border border-edge-default bg-surface-raised px-4 py-3">
            <div className="text-[12px] text-content-muted">{t.label}</div>
            <div className="mt-0.5 text-[22px] font-semibold tabular-nums text-content">{t.value}</div>
            <div className="truncate text-[11px] text-content-subtle">{t.hint}</div>
          </li>
        ))}
      </ul>

      {templateStrip}

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_300px]">
        <section className="min-w-0">
          <h2 className="mb-2 text-[13px] font-semibold text-content">Recently updated</h2>
          <ul className="divide-y divide-edge-subtle rounded-xl border border-edge-default bg-surface-raised">
            {recent.map((p) => (
              <li key={p.id} className="flex items-center gap-1 pr-3">
                <button type="button" onClick={() => onOpen(p.id)} className="flex min-w-0 flex-1 items-start gap-3 rounded-xl px-4 py-2.5 text-left hover:bg-surface-sunken/50">
                  <PageGlyph icon={p.icon} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium text-content">{p.title || 'Untitled'}</span>
                    <span className="block truncate text-[12px] text-content-muted">{p.excerpt || 'Empty page'}</span>
                  </span>
                  <span className="hidden shrink-0 flex-col items-end gap-1 sm:flex">
                    <StatusLozenge status={p.status} />
                    <span className="text-[11px] text-content-subtle">{p.updatedByName ? `${p.updatedByName} · ` : ''}{formatRelative(p.updatedAt)}</span>
                  </span>
                </button>
                {fav.enabled ? <FavStar on={fav.has(p.id)} onToggle={() => fav.toggle(p.id)} label={p.title} /> : null}
              </li>
            ))}
          </ul>
        </section>

        <div className="space-y-5">
          {stats.review.length
            ? (
              <section>
                <div className="mb-2 flex items-center justify-between">
                  <h2 className="text-[13px] font-semibold text-content">Needs attention</h2>
                  <button type="button" onClick={() => onStatus('in-review')} className="text-[11px] text-content-subtle hover:text-content">In review →</button>
                </div>
                <ul className="divide-y divide-edge-subtle rounded-xl border border-edge-default bg-surface-raised">
                  {stats.review.slice(0, 6).map(({ p, why }) => (
                    <li key={p.id}>
                      <button type="button" onClick={() => onOpen(p.id)} className="flex w-full items-start gap-2.5 rounded-xl px-3 py-2 text-left hover:bg-surface-sunken/50">
                        <PageGlyph icon={p.icon} />
                        <span className="min-w-0">
                          <span className="block truncate text-[13px] text-content">{p.title}</span>
                          <span className="block truncate text-[11px] text-content-subtle">{why}</span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )
            : null}

          {starred.length
            ? (
              <section>
                <h2 className="mb-2 text-[13px] font-semibold text-content">Favourites</h2>
                <ul className="divide-y divide-edge-subtle rounded-xl border border-edge-default bg-surface-raised">
                  {starred.map((p) => (
                    <li key={p.id}>
                      <button type="button" onClick={() => onOpen(p.id)} className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] text-content hover:bg-surface-sunken/50">
                        <PageGlyph icon={p.icon} />
                        <span className="truncate">{p.title}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )
            : null}

          {stats.labels.length
            ? (
              <section>
                <h2 className="mb-2 text-[13px] font-semibold text-content">Browse by label</h2>
                <div className="flex flex-wrap gap-1.5">
                  {stats.labels.map(([l, n]) => (
                    <button key={l} type="button" onClick={() => onLabel(l)} className="inline-flex items-center gap-1 rounded-md bg-surface-sunken px-2 py-1 text-[12px] text-content-muted hover:text-content">
                      #{l} <span className="tabular-nums text-content-subtle">{n}</span>
                    </button>
                  ))}
                </div>
              </section>
            )
            : null}

          <section>
            <h2 className="mb-2 text-[13px] font-semibold text-content">Writing tips</h2>
            <ul className="space-y-1.5 text-[12px] text-content-muted">
              <li>Type <kbd className="rounded bg-surface-sunken px-1 font-mono text-[11px]">/</kbd> in the editor for panels, tables, a table of contents and more.</li>
              <li>Reference work items by key to show their live state; link pages with <code className="rounded bg-surface-sunken px-1 font-mono text-[11px]">[[Page title]]</code>.</li>
              <li>Press <kbd className="rounded bg-surface-sunken px-1 font-mono text-[11px]">E</kbd> on any page to edit it.</li>
            </ul>
          </section>
        </div>
      </div>
    </div>
  )
}

/* ───── create ───── */

function NewPageModal({ projectId, pages, parent: initialParent, title: initialTitle, template: initialTemplate, knownLabels, onClose, onCreated }: {
  projectId: string
  pages: PageMeta[]
  parent: string | null
  title?: string
  template?: string
  knownLabels: string[]
  onClose(): void
  onCreated(p: PageMeta): void
}) {
  const m = usePageMutations()
  const user = useOptionalUser()
  const toast = useToast()
  const [title, setTitle] = useState(initialTitle ?? '')
  const [parent, setParent] = useState<string | null>(initialParent)
  const [template, setTemplate] = useState(initialTemplate ?? 'blank')
  const [status, setStatus] = useState<PageStatus>('in-progress')
  const [labels, setLabels] = useState<string[]>([])
  const [draft, setDraft] = useState(false)
  const create = () => {
    const t = TEMPLATES.find((x) => x.id === template) ?? TEMPLATES[0]
    const name = title.trim() || 'Untitled'
    m.create.mutate(
      {
        project: projectId,
        parent,
        title: name,
        template: t.id,
        published: !draft,
        status,
        labels,
        icon: t.id === 'blank' ? undefined : t.icon,
        order: pages.filter((p) => p.parent === parent).length,
        body: t.body({ title: name, date: new Date().toISOString().slice(0, 10), author: (user?.name ?? 'me').replace(/\s+/g, '') }),
      },
      {
        onSuccess: (p) => {
          toast.success('Page created')
          onCreated(p)
        },
        onError: (e) => toast.error("Couldn't create the page", { description: classifyError(e).message }),
      },
    )
  }
  return (
    <Modal
      open
      onClose={onClose}
      width="lg"
      title="New page"
      footer={
        <div className="flex items-center justify-between gap-2">
          <label className="inline-flex items-center gap-1.5 text-[12px] text-content-muted"><input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} /> Private draft</label>
          <div className="flex gap-2">
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" loading={m.create.isPending} onClick={create}>Create page</Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        <Field label="Title"><Input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && create()} placeholder="Untitled" /></Field>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="Location">
            <Select value={parent ?? ''} onChange={(e) => setParent(e.target.value || null)} options={[{ value: '', label: 'Top level' }, ...pages.map((p) => ({ value: p.id, label: [...ancestors(p.id, pages).map((a) => a.title), p.title].join(' / ') }))]} />
          </Field>
          <Field label="Status">
            <Select value={status} onChange={(e) => setStatus(e.target.value as PageStatus)} options={(Object.keys(PAGE_STATUS) as PageStatus[]).map((k) => ({ value: k, label: PAGE_STATUS[k].label }))} />
          </Field>
        </div>
        <div>
          <div className="mb-1.5 text-[12px] font-medium text-content">Labels</div>
          <LabelEditor labels={labels} known={knownLabels} onChange={setLabels} />
        </div>
        <div>
          <div className="mb-1.5 text-[12px] font-medium text-content">Template</div>
          <div className="grid max-h-80 grid-cols-1 gap-2 overflow-auto pr-0.5 sm:grid-cols-2">
            {TEMPLATES.map((t) => (
              <button key={t.id} type="button" aria-pressed={template === t.id} onClick={() => setTemplate(t.id)} className={cn('flex items-start gap-2.5 rounded-lg border p-2.5 text-left', template === t.id ? 'border-brand-500 bg-brand-50/60 dark:bg-brand-500/10' : 'border-edge-default hover:bg-surface-sunken/50')}>
                <span aria-hidden className="text-[16px] leading-5">{t.icon}</span>
                <span className="min-w-0">
                  <span className="block text-[13px] font-semibold text-content">{t.name}</span>
                  <span className="block text-[11px] text-content-muted">{t.description}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </Modal>
  )
}


/* ───── page view ───── */

/* ───── page view / edit / history ───── */

function useIssueChips(project: plane.Project | undefined, refs: string[]): Pick<MarkdownHooks, 'issueKeys' | 'resolveIssue'> & { byKey: Map<string, { project: string; id: string }> } {
  const projects = useProjects()
  const identifiers = new Set((projects.data ?? []).map((p) => p.identifier))
  const referenced = [...new Set(refs.map((r) => r.split('-')[0]))].filter((k) => identifiers.has(k))
  const toLoad = (projects.data ?? []).filter((p) => p.id === project?.id || referenced.includes(p.identifier)).slice(0, 4)
  const data = useProjectsData(toLoad, { snapshot: false })
  return useMemo(() => {
    const stateName = new Map(data.states.map((s) => [s.id, s.name]))
    const map = new Map<string, IssueChipInfo>()
    const byKey = new Map<string, { project: string; id: string }>()
    for (const i of data.items) {
      if (!i.key) continue
      map.set(i.key, { name: i.name, group: i.group, stateName: stateName.get(i.state) })
      byKey.set(i.key, { project: i.project, id: i.id })
    }
    return { issueKeys: identifiers.size ? identifiers : undefined, resolveIssue: (k: string) => map.get(k), byKey }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.updatedAt, data.items.length, projects.data])
}

const IconLock = ({ size = 13 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>
)
const IconPrinter = ({ size = 13 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M6 9V3h12v6" /><rect x="3" y="9" width="18" height="8" rx="2" /><path d="M7 14h10v7H7z" /></svg>
)
const IconHistory = ({ size = 13 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5M12 7v5l3 2" /></svg>
)
const IconPencil = ({ size = 13 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z" /></svg>
)

/** Print just the document (see the print rules in the console stylesheet). */
function printDocument() {
  document.body.classList.add('adhar-printing')
  const done = () => {
    document.body.classList.remove('adhar-printing')
    globalThis.removeEventListener('afterprint', done)
  }
  globalThis.addEventListener('afterprint', done)
  globalThis.print()
}

function PageView({ page, pages, project, mode, knownLabels, onMode, onOpen, onWiki, onLabel, onAddChild }: {
  page: PageMeta
  pages: PageMeta[]
  project?: plane.Project
  mode?: string
  knownLabels: string[]
  onMode(mode?: string): void
  onOpen(id?: string, mode?: string): void
  onWiki(title: string): void
  onLabel(label: string): void
  onAddChild(): void
}) {
  const body = usePageBody(page.id)
  const pageFav = useFavourites('page')
  const m = usePageMutations()
  const toast = useToast()
  const open = useOpenDefine()
  const user = useOptionalUser()
  const [draft, setDraft] = useState<string | null>(null)
  const [aiOpen, setAiOpen] = useState(false)
  const [title, setTitle] = useState(page.title)
  const [base, setBase] = useState(page.version)
  const [conflict, setConflict] = useState<PageMeta | null>(null)
  const [exporting, setExporting] = useState(false)
  const [moving, setMoving] = useState(false)
  const editing = mode === 'edit'
  const history = mode === 'history'
  const text = body.data?.body ?? ''
  const chips = useIssueChips(project, [...(page.issueRefs ?? []), ...(draft ? (draft.match(/\b[A-Z][A-Z0-9]{1,11}-\d+\b/g) ?? []) : [])])
  const wikiExists = (t: string) => pages.some((p) => p.title.toLowerCase() === t.toLowerCase() && !p.archived)
  const kids = useMemo(() => pages.filter((p) => p.parent === page.id && !p.archived).sort((a, b) => a.order - b.order), [pages, page.id])
  const headings = useMemo(() => pageHeadings(text), [text])
  const linkedFrom = useMemo(() => backlinks(page, pages), [page, pages])
  const words = useMemo(() => page.words ?? wordCount(text), [page.words, text])
  const onIssue = (key: string) => {
    const hit = chips.byKey.get(key)
    open('issues', hit ? { project: hit.project, issue: hit.id, q: jql({ key }) } : { q: jql({ key }) })
  }
  const hooks: MarkdownHooks = {
    ...chips,
    wikiExists,
    onWiki,
    onIssue,
    childPages: kids.map((k) => ({ id: k.id, title: k.title, icon: k.icon, excerpt: k.excerpt.slice(0, 140) })),
    onOpenPage: (id) => onOpen(id),
  }

  // Enter edit mode with the latest body.
  useEffect(() => {
    if (editing && draft === null && body.data) {
      setDraft(body.data.body)
      setTitle(page.title)
      setBase(page.version)
    }
    if (!editing) setDraft(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, body.data])

  // Warn before leaving with unsaved edits.
  const dirty = editing && draft !== null && (draft !== text || title !== page.title)
  useEffect(() => {
    if (!dirty) return
    const h = (e: BeforeUnloadEvent) => e.preventDefault()
    globalThis.addEventListener('beforeunload', h)
    return () => globalThis.removeEventListener('beforeunload', h)
  }, [dirty])

  const canEdit = !page.locked && !page.archived

  // `E` edits, like most wikis.
  useEffect(() => {
    if (editing || history || !canEdit) return
    const h = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'e' || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return
      const t = e.target as HTMLElement | null
      if (t?.closest?.('input, textarea, select, [contenteditable="true"], [role="dialog"]')) return
      e.preventDefault()
      onMode('edit')
    }
    globalThis.addEventListener('keydown', h)
    return () => globalThis.removeEventListener('keydown', h)
  }, [editing, history, canEdit, onMode])

  const save = (force = false) => {
    if (draft === null) return
    m.save.mutate(
      { page, title: title.trim() || 'Untitled', body: draft, baseVersion: base, issueKeys: chips.issueKeys, force },
      {
        onSuccess: (p) => {
          clearPageDraft(page.id)
          toast.success(`Saved v${p.version}`)
          setConflict(null)
          onMode(undefined)
        },
        onError: (e) => {
          if (e instanceof PageConflictError) setConflict(e.latest)
          else toast.error("Couldn't save the page", { description: e instanceof Error ? e.message : classifyError(e).message })
        },
      },
    )
  }

  const patch = (p: Parameters<typeof m.update.mutate>[0]['patch'], ok?: string) =>
    m.update.mutate({ page, patch: p }, { onSuccess: () => ok && toast.success(ok), onError: (e) => toast.error("Couldn't update the page", { description: classifyError(e).message }) })

  const crumbs = ancestors(page.id, pages)
  const owner = page.owner ?? page.history[0]?.by
  const contributors = page.contributors?.length ? page.contributors : [...new Set(page.history.map((h) => h.by).filter((x): x is string => !!x))]

  const duplicate = () => {
    if (body.isLoading || body.error) return toast.error('The page is still loading — try again in a moment')
    m.create.mutate(
      { project: page.project, parent: page.parent, title: `${page.title} (copy)`, template: page.template, published: false, order: pages.filter((p) => p.parent === page.parent).length, body: text, status: 'rough', labels: page.labels, icon: page.icon },
      {
        onSuccess: (p) => {
          toast.success('Duplicated as a private draft')
          onOpen(p.id)
        },
        onError: (e) => toast.error("Couldn't duplicate", { description: classifyError(e).message }),
      },
    )
  }
  const download = () => {
    if (body.isLoading || body.error) return toast.error('The page is still loading — try again in a moment')
    const url = URL.createObjectURL(new Blob([`# ${page.title}\n\n${text}`], { type: 'text/markdown' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `${page.title.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'page'}.md`
    a.click()
    URL.revokeObjectURL(url)
  }
  const remove = async () => {
    const desc = descendants(page.id, pages)
    if (!(await confirmAction({ title: `Delete “${page.title}”?`, description: `${desc.length ? `Its ${desc.length} sub-page${desc.length === 1 ? ' is' : 's are'} deleted too, with` : 'This removes'} all versions and comments. This can't be undone.` }))) return
    m.remove.mutate({ pages: [page, ...pages.filter((p) => desc.includes(p.id))] }, {
      onSuccess: () => {
        toast.success('Page deleted')
        onOpen(undefined)
      },
      onError: (e) => toast.error("Couldn't delete", { description: classifyError(e).message }),
    })
  }

  const actions: ActionItem[] = [
    { id: 'child', label: 'Add sub-page', icon: <IconPlus />, run: onAddChild },
    { id: 'copy', label: 'Copy link', icon: <IconLink />, run: () => void navigator.clipboard?.writeText(defineLink({ page: page.id, mode: undefined })).then(() => toast.success('Link copied')) },
    { id: 'duplicate', label: 'Duplicate', icon: <IconCopy />, run: duplicate },
    { id: 'move', label: 'Move…', icon: <IconFlow />, run: () => setMoving(true) },
    'divider',
    { id: 'width', label: page.fullWidth ? 'Reading width' : 'Full width', icon: <IconColumns />, run: () => patch({ fullWidth: !page.fullWidth }) },
    ...(user?.name && owner !== user.name ? [{ id: 'owner', label: 'Make me the owner', icon: <IconPeople />, run: () => patch({ owner: user.name }, 'You own this page now') }] : []),
    { id: 'lock', label: page.locked ? 'Unlock editing' : 'Lock editing', icon: <IconLock />, run: () => patch({ locked: !page.locked }, page.locked ? 'Page unlocked' : 'Page locked') },
    { id: 'publish', label: page.published === false ? 'Publish to everyone' : 'Make private draft', icon: <IconEye />, run: () => patch({ published: page.published === false }, page.published === false ? 'Page published' : 'Page is now a private draft') },
    'divider',
    { id: 'print', label: 'Print or save as PDF', icon: <IconPrinter />, run: printDocument },
    { id: 'download', label: 'Download Markdown', icon: <IconDownload />, run: download },
    { id: 'export', label: 'Export to repo as PR…', icon: <IconPr />, run: () => setExporting(true) },
    'divider',
    { id: 'archive', label: page.archived ? 'Restore from archive' : 'Archive', icon: <IconArchive />, run: () => patch({ archived: !page.archived }, page.archived ? 'Page restored' : 'Page archived') },
    ...(page.createdBy === user?.id || !page.createdBy ? [{ id: 'delete', label: 'Delete…', icon: <IconTrash />, danger: true, run: () => void remove() }] : []),
  ]

  const reading = !editing && !history
  const rail = reading

  return (
    <div className={cn('grid grid-cols-1 gap-8', rail && 'xl:grid-cols-[minmax(0,1fr)_232px]')}>
      <article className={cn('adhar-print-root min-w-0 space-y-5', reading && !page.fullWidth && 'mx-auto w-full max-w-3xl')}>
        <div className="flex flex-wrap items-center justify-between gap-2" data-print-hide>
          <nav aria-label="Breadcrumb" className="flex min-w-0 flex-wrap items-center gap-1 text-[12px] text-content-subtle">
            <button type="button" className="hover:text-content" onClick={() => onOpen(undefined)}>Pages</button>
            {crumbs.map((c) => (
              <span key={c.id} className="inline-flex min-w-0 items-center gap-1"><span aria-hidden>/</span><button type="button" className="truncate hover:text-content" onClick={() => onOpen(c.id)}>{c.title}</button></span>
            ))}
          </nav>
          <div className="flex flex-wrap items-center gap-2">
            {editing
              ? (
                <>
                  <span className="hidden text-[11px] text-content-subtle sm:inline">{dirty ? 'Unsaved changes · backed up on this device' : 'No changes'}</span>
                  <Button size="sm" onClick={async () => {
                    if (dirty && !(await confirmAction({ title: 'Discard your changes?', description: 'Edits since the last save are lost.', confirmLabel: 'Discard' }))) return
                    clearPageDraft(page.id)
                    onMode(undefined)
                  }}>
                    Cancel
                  </Button>
                  <Button size="sm" leading={<SparkIcon />} onClick={() => setAiOpen(true)}>Adhar AI</Button>
                  <Button size="sm" variant="primary" loading={m.save.isPending} disabled={!dirty} onClick={() => save()}>Save</Button>
                </>
              )
              : history
              ? <Button size="sm" onClick={() => onMode(undefined)}>Close history</Button>
              : (
                <>
                  {pageFav.enabled ? <FavStar on={pageFav.has(page.id)} onToggle={() => pageFav.toggle(page.id)} label={page.title} /> : null}
                  <Button size="sm" leading={<IconHistory />} onClick={() => onMode('history')}>History</Button>
                  <ActionMenu items={actions} />
                  <Button size="sm" variant="primary" leading={<IconPencil />} disabled={!canEdit} onClick={() => onMode('edit')} title={page.locked ? 'Unlock the page to edit it' : 'Edit (E)'}>Edit</Button>
                </>
              )}
          </div>
        </div>

        <header className="space-y-3">
          {editing
            ? (
              <div className="flex items-center gap-2">
                <IconPicker value={page.icon} onChange={(icon) => patch({ icon })}>
                  <span className="grid size-10 place-items-center text-[24px]">{page.icon ?? <PageGlyph />}</span>
                </IconPicker>
                <Input value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Page title" className="h-10 text-[18px] font-semibold" />
              </div>
            )
            : (
              <div className="flex items-start gap-2">
                {page.icon || canEdit
                  ? (
                    <IconPicker value={page.icon} onChange={(icon) => patch({ icon })} disabled={!canEdit}>
                      <span className={cn('grid size-11 place-items-center text-[30px] leading-none', !page.icon && 'text-content-subtle opacity-60')}>{page.icon ?? <PageGlyph />}</span>
                    </IconPicker>
                  )
                  : null}
                <h1 className="min-w-0 flex-1 pt-1 text-[28px] font-bold leading-tight tracking-tight text-content">{page.title || 'Untitled'}</h1>
              </div>
            )}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[12px] text-content-muted">
            {owner ? <span className="inline-flex items-center gap-1.5"><Avatar name={owner} size={20} /> Owned by <span className="font-medium text-content">{owner}</span></span> : null}
            <span className="inline-flex items-center gap-1" title={new Date(page.updatedAt).toLocaleString()}><IconClock /> Updated {formatRelative(page.updatedAt)}{page.updatedByName && page.updatedByName !== owner ? ` by ${page.updatedByName}` : ''}</span>
            {words ? <span>{readMinutes(words)} min read</span> : null}
            <StatusMenu status={page.status} disabled={!canEdit} onChange={(s) => patch({ status: s }, `Status: ${PAGE_STATUS[s].label}`)} />
            {page.published === false ? <StatusBadge kind="unknown">Private draft</StatusBadge> : null}
            {page.locked ? <StatusBadge kind="paused">Locked</StatusBadge> : null}
            {page.archived ? <StatusBadge kind="failed">Archived</StatusBadge> : null}
          </div>
          <LabelEditor labels={page.labels ?? []} known={knownLabels} readOnly={!canEdit} onOpen={onLabel} onChange={(labels) => patch({ labels })} />
        </header>

        {aiOpen && draft !== null
          ? (
            <AiDraftModal
              task={draft.trim().length > 80 ? 'page-improve' : 'page'}
              title={draft.trim().length > 80 ? 'Revise this page with Adhar AI' : 'Draft this page with Adhar AI'}
              description="The draft replaces the editor's text; nothing is saved until you press Save."
              placeholder={draft.trim().length > 80 ? 'What should change? e.g. "tighten it", "add a rollout section", "turn the notes into decisions and actions"…' : 'What is this page? e.g. "runbook for rotating the registry credentials", "notes from the sprint review"…'}
              context={[{ description: 'Page title', value: title || page.title }, ...(draft.trim() ? [{ description: 'Current page text', value: draft.slice(0, 12000) }] : [])]}
              applyLabel="Put in the editor"
              onApply={(md) => setDraft(`${md}\n`)}
              onClose={() => setAiOpen(false)}
            />
          )
          : null}

        {conflict
          ? (
            <div className="flex flex-wrap items-center gap-3 rounded-lg bg-amber-50 px-3 py-2 text-[12px] text-amber-900 dark:bg-amber-500/10 dark:text-amber-200">
              <span className="flex-1">{conflict.updatedByName ?? 'Someone'} saved v{conflict.version} while you were editing. Your text is still here.</span>
              <Button size="xs" onClick={() => {
                void navigator.clipboard?.writeText(draft ?? '')
                toast.info('Your draft is on the clipboard')
                setDraft(null)
                setConflict(null)
                void body.refetch().then((r) => {
                  setDraft(r.data?.body ?? '')
                  setBase(conflict.version)
                })
              }}>
                Load theirs (copy mine)
              </Button>
              <Button size="xs" variant="danger" onClick={() => save(true)}>Overwrite with mine</Button>
            </div>
          )
          : null}

        {body.isLoading ? <Loading variant="document" label="Loading the page…" /> : body.error ? <SourceNote {...classifyError(body.error)} /> : editing && draft !== null
          ? <PageEditor value={draft} onChange={setDraft} onSave={() => dirty && save()} hooks={hooks} autoFocus draftKey={page.id} baseline={text} />
          : history
          ? <HistoryPanel page={page} current={text} onRestore={(restored) => {
            m.save.mutate({ page, title: page.title, body: restored.body, baseVersion: page.version, note: `Restored v${restored.v}`, issueKeys: chips.issueKeys }, {
              onSuccess: (p) => {
                toast.success(`Restored v${restored.v} as v${p.version}`)
                onMode(undefined)
              },
              onError: (e) => toast.error("Couldn't restore", { description: e instanceof Error ? e.message : classifyError(e).message }),
            })
          }} />
          : text.trim()
          ? (
            <PageMarkdown
              text={text}
              className="text-[15px] leading-7"
              hooks={{
                ...hooks,
                anchors: true,
                onToggleTask: canEdit
                  ? (n) => m.save.mutate({ page, title: page.title, body: toggleTaskAt(text, n), baseVersion: page.version, note: 'Checked a task', issueKeys: chips.issueKeys }, {
                    onError: (e) => toast.error("Couldn't update the task", { description: e instanceof Error ? e.message : classifyError(e).message }),
                  })
                  : undefined,
              }}
            />
          )
          : (
            <div className="rounded-xl border border-dashed border-edge-default px-6 py-10 text-center">
              <p className="text-[13px] text-content-muted">This page is empty.</p>
              {canEdit ? <Button size="sm" variant="primary" className="mt-3" leading={<IconPencil />} onClick={() => onMode('edit')}>Start writing</Button> : null}
            </div>
          )}

        {reading && kids.length && !/\[\[children\]\]/i.test(text) ? <SubPages pages={kids} onOpen={onOpen} /> : null}
        {!editing ? <div data-print-hide><CommentsPanel pageId={page.id} /></div> : null}
      </article>

      {rail
        ? (
          <aside className="hidden min-w-0 xl:block" data-print-hide>
            <div className="sticky top-4 space-y-6">
              <OnThisPage headings={headings} />
              <RailSection title="Page details">
                <dl className="space-y-1.5 text-[12px]">
                  <DetailRow label="Owner">{owner ?? '—'}</DetailRow>
                  <DetailRow label="Created"><span title={new Date(page.createdAt).toLocaleString()}>{formatRelative(page.createdAt)}</span></DetailRow>
                  <DetailRow label="Updated"><span title={new Date(page.updatedAt).toLocaleString()}>{formatRelative(page.updatedAt)}</span></DetailRow>
                  <DetailRow label="Version"><button type="button" onClick={() => onMode('history')} className="hover:text-brand-700 hover:underline dark:hover:text-brand-300">v{page.version}</button></DetailRow>
                  <DetailRow label="Length">{words.toLocaleString()} words</DetailRow>
                </dl>
                {contributors.length
                  ? (
                    <div className="mt-3">
                      <div className="mb-1.5 text-[11px] text-content-subtle">Contributors</div>
                      <div className="flex flex-wrap gap-1">{contributors.slice(-8).reverse().map((n) => <Avatar key={n} name={n} size={24} />)}</div>
                    </div>
                  )
                  : null}
              </RailSection>
              {page.issueRefs?.length
                ? (
                  <RailSection title={`Linked work (${page.issueRefs.length})`}>
                    <ul className="space-y-1">
                      {page.issueRefs.slice(0, 12).map((k) => {
                        const info = chips.resolveIssue?.(k)
                        return (
                          <li key={k}>
                            <button type="button" onClick={() => onIssue(k)} className="flex w-full items-baseline gap-2 rounded px-1 py-0.5 text-left text-[12px] hover:bg-surface-sunken">
                              <span className={cn('shrink-0 font-mono text-[11px] text-content-muted', (info?.group === 'completed' || info?.group === 'cancelled') && 'line-through')}>{k}</span>
                              <span className="truncate text-content">{info?.name ?? ''}</span>
                            </button>
                          </li>
                        )
                      })}
                    </ul>
                  </RailSection>
                )
                : null}
              {linkedFrom.length
                ? (
                  <RailSection title={`Linked from (${linkedFrom.length})`}>
                    <ul className="space-y-0.5">
                      {linkedFrom.map((p) => (
                        <li key={p.id}>
                          <button type="button" onClick={() => onOpen(p.id)} className="flex w-full items-start gap-2 rounded px-1 py-0.5 text-left text-[12px] text-content hover:bg-surface-sunken">
                            <PageGlyph icon={p.icon} />
                            <span className="truncate">{p.title}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </RailSection>
                )
                : null}
            </div>
          </aside>
        )
        : null}

      {exporting ? <ExportModal page={page} pages={pages} project={project} onClose={() => setExporting(false)} /> : null}
      {moving
        ? (
          <MoveModal
            page={page}
            pages={pages}
            onClose={() => setMoving(false)}
            onMove={(parent) => {
              patch({ parent, order: pages.filter((p) => p.parent === parent).length }, 'Page moved')
              setMoving(false)
            }}
          />
        )
        : null}
    </div>
  )
}

function RailSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-content-subtle">{title}</h2>
      {children}
    </section>
  )
}

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-content-subtle">{label}</dt>
      <dd className="min-w-0 truncate text-right text-content">{children}</dd>
    </div>
  )
}

function SubPages({ pages, onOpen }: { pages: PageMeta[]; onOpen(id: string): void }) {
  return (
    <section data-print-hide>
      <h2 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-content-subtle">Sub-pages ({pages.length})</h2>
      <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {pages.map((k) => (
          <li key={k.id}>
            <button type="button" onClick={() => onOpen(k.id)} className="card-hover flex w-full items-start gap-2.5 rounded-lg border border-edge-default bg-surface-raised px-3 py-2.5 text-left">
              <PageGlyph icon={k.icon} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium text-content">{k.title}</span>
                <span className="block truncate text-[11px] text-content-subtle">{k.excerpt || 'Empty page'}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}

function HistoryPanel({ page, current, onRestore }: { page: PageMeta; current: string; onRestore(v: { v: number; body: string }): void }) {
  const versions = [...page.history].reverse()
  const [sel, setSel] = useState<number | undefined>(versions[1]?.v ?? versions[0]?.v)
  const [against, setAgainst] = useState<number>(page.version)
  const a = usePageVersion(page.id, sel)
  const b = usePageVersion(page.id, against !== page.version ? against : undefined)
  const right = against === page.version ? current : b.data?.body ?? ''
  const diff = a.data ? diffLines(a.data.body, right) : []
  const stats = diffStats(diff)
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[220px_minmax(0,1fr)]">
      <ul className="max-h-128 space-y-0.5 overflow-auto rounded-xl border border-edge-default bg-surface-raised p-1.5">
        {versions.map((h) => (
          <li key={h.v}>
            <button type="button" onClick={() => setSel(h.v)} className={cn('block w-full rounded-md px-2 py-1.5 text-left', sel === h.v ? 'bg-surface-sunken' : 'hover:bg-surface-sunken/60')}>
              <div className="text-[12px] font-medium text-content">v{h.v}{h.v === page.version ? ' · current' : ''}</div>
              <div className="text-[11px] text-content-subtle">{h.by ? `${h.by} · ` : ''}{formatRelative(h.at)}{h.note ? ` · ${h.note}` : ''}</div>
            </button>
          </li>
        ))}
      </ul>
      <div className="min-w-0 space-y-2">
        <div className="flex flex-wrap items-center gap-2 text-[12px] text-content-muted">
          <span>Comparing v{sel ?? '—'} with</span>
          <Select aria-label="Compare with" value={String(against)} onChange={(e) => setAgainst(Number(e.target.value))} options={versions.map((h) => ({ value: String(h.v), label: h.v === page.version ? `v${h.v} (current)` : `v${h.v}` }))} className="h-7 py-0.5 text-[12px]" />
          {a.data ? <span><span className="text-emerald-700 dark:text-emerald-300">+{stats.added}</span> / <span className="text-rose-700 dark:text-rose-300">−{stats.removed}</span> lines</span> : null}
          {sel && sel !== page.version && a.data ? <Button size="xs" className="ml-auto" onClick={() => onRestore({ v: sel, body: a.data!.body })}>Restore v{sel}</Button> : null}
        </div>
        {a.isLoading || b.isLoading ? <Loading variant="document" label="Loading both versions…" /> : a.error ? <SourceNote {...classifyError(a.error)} /> : !a.data ? <p className="text-[12px] text-content-subtle">Pick a version.</p> : (
          <pre className="max-h-128 overflow-auto rounded-xl border border-edge-default bg-surface-raised p-0 font-mono text-[12px] leading-relaxed">
            {diff.map((l, i) => (
              <div key={i} className={cn('whitespace-pre-wrap px-3', l.op === 'add' && 'bg-emerald-50 text-emerald-900 dark:bg-emerald-500/10 dark:text-emerald-200', l.op === 'del' && 'bg-rose-50 text-rose-900 line-through decoration-rose-400/60 dark:bg-rose-500/10 dark:text-rose-200')}>
                <span className="mr-2 select-none text-content-subtle">{l.op === 'add' ? '+' : l.op === 'del' ? '−' : ' '}</span>{l.text || ' '}
              </div>
            ))}
          </pre>
        )}
      </div>
    </div>
  )
}

function CommentsPanel({ pageId }: { pageId: string }) {
  const c = usePageComments(pageId)
  const toast = useToast()
  const [text, setText] = useState('')
  const [showResolved, setShowResolved] = useState(false)
  const list = (c.data ?? []).filter((x) => showResolved || !x.resolved)
  const resolvedCount = (c.data ?? []).filter((x) => x.resolved).length
  return (
    <section className="space-y-3 rounded-xl border border-edge-default bg-surface-raised p-4">
      <div className="flex items-center justify-between">
        <h2 className="text-[13px] font-semibold text-content">Comments {c.data?.length ? <span className="font-normal text-content-subtle">({c.data.length - resolvedCount} open)</span> : null}</h2>
        {resolvedCount ? <button type="button" className="text-[11px] text-content-subtle hover:text-content" onClick={() => setShowResolved((s) => !s)}>{showResolved ? 'Hide' : 'Show'} {resolvedCount} resolved</button> : null}
      </div>
      {c.error ? <SourceNote compact {...classifyError(c.error)} /> : null}
      <ul className="space-y-3">
        {list.map((x) => (
          <li key={x.id} className={cn('rounded-lg border border-edge-subtle p-3', x.resolved && 'opacity-60')}>
            <div className="flex flex-wrap items-baseline gap-2 text-[11px] text-content-subtle">
              <span className="font-semibold text-content">{x.by ?? 'Someone'}</span>
              <span>{formatRelative(x.at)}</span>
              <span className="ml-auto flex gap-2">
                <button type="button" className="hover:text-content" onClick={() => void c.resolve(x.id, !x.resolved)}>{x.resolved ? 'Reopen' : 'Resolve'}</button>
                {x.byId === c.userId ? <button type="button" className="hover:text-rose-600" onClick={() => void c.remove(x.id)}>Delete</button> : null}
              </span>
            </div>
            <PageMarkdown text={x.body} className="mt-1 text-[13px]" />
          </li>
        ))}
      </ul>
      <div className="space-y-2">
        <Textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder="Add a comment — markdown and @mentions work" aria-label="New comment" />
        <div className="flex justify-end">
          <Button size="sm" variant="primary" disabled={!text.trim()} loading={c.pending} onClick={() => c.add(text.trim()).then(() => setText('')).catch((e) => toast.error("Couldn't comment", { description: classifyError(e).message }))}>Comment</Button>
        </div>
      </div>
    </section>
  )
}

function MoveModal({ page, pages, onClose, onMove }: { page: PageMeta; pages: PageMeta[]; onClose(): void; onMove(parent: string | null): void }) {
  const options = pages.filter((p) => !p.archived && canMove(page.id, p.id, pages))
  const [to, setTo] = useState(page.parent ?? '')
  return (
    <Modal open onClose={onClose} width="sm" title="Move page" description={page.title} footer={<div className="flex justify-end gap-2"><Button onClick={onClose}>Cancel</Button><Button variant="primary" onClick={() => onMove(to || null)}>Move</Button></div>}>
      <Field label="New parent">
        <Select value={to} onChange={(e) => setTo(e.target.value)} options={[{ value: '', label: 'Top level' }, ...options.map((p) => ({ value: p.id, label: [...ancestors(p.id, pages).map((a) => a.title), p.title].join(' / ') }))]} />
      </Field>
    </Modal>
  )
}

/* ───── export to repo ───── */

function ExportModal({ page, pages, project, onClose }: { page: PageMeta; pages: PageMeta[]; project?: plane.Project; onClose(): void }) {
  const settings = usePageSettings(page.project)
  const repos = useGiteaRepos(true)
  const [repo, setRepo] = useState('')
  const [branch, setBranch] = useState('')
  const [folder, setFolder] = useState('docs')
  const [scope, setScope] = useState<'page' | 'tree' | 'all'>('page')
  const branches = useGiteaBranches(repo || undefined)
  const exp = useExportPagesPr()
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (settings.data) {
      setRepo(settings.data.repo)
      setBranch(settings.data.branch)
      setFolder(settings.data.folder)
    }
  }, [settings.data])
  useEffect(() => {
    if (repo && !branch) {
      const r = (repos.data ?? []).find((x) => x.name === repo)
      if (r?.default_branch) setBranch(r.default_branch)
    }
  }, [repo, branch, repos.data])
  const live = pages.filter((p) => !p.archived && p.published !== false)
  const chosen = scope === 'page' ? [page] : scope === 'tree' ? [page, ...live.filter((p) => descendants(page.id, live).includes(p.id))] : live
  const run = async () => {
    setBusy(true)
    try {
      await settings.save.mutateAsync({ repo, branch, folder })
      const files = await Promise.all(chosen.map(async (p) => {
        const b = await docStore.get<{ body: string }>('define.page-body', p.id)
        return { path: exportPath(p, pages, folder), content: `${b?.data.body ?? ''}\n` }
      }))
      const pr = await exp.mutateAsync({
        repo,
        branch,
        files,
        title: `docs: ${scope === 'page' ? page.title : `${chosen.length} pages from ${project?.name ?? 'Define'}`}`,
        body: `Exported from Define Pages${project ? ` (${project.name})` : ''}.\n\n${files.map((f) => `- \`${f.path}\``).join('\n')}`,
      })
      toast.success(`Pull request #${pr.number} opened`, { description: pr.url })
      onClose()
    } catch (e) {
      toast.error("Couldn't open the pull request", { description: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      open
      onClose={onClose}
      width="md"
      title="Export to repository"
      description="Opens a pull request with the page as markdown. The project's repo choice is remembered."
      footer={<div className="flex justify-end gap-2"><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={!repo || !branch} onClick={() => void run()}>Open pull request</Button></div>}
    >
      <div className="space-y-3">
        {repos.error ? <SourceNote compact {...classifyError(repos.error)} /> : null}
        <Field label="Repository">
          <Select value={repo} onChange={(e) => { setRepo(e.target.value); setBranch('') }} options={[{ value: '', label: repos.isLoading ? 'Loading…' : 'Pick a repository' }, ...(repos.data ?? []).map((r) => ({ value: r.name, label: r.name }))]} />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Base branch">
            <Select value={branch} onChange={(e) => setBranch(e.target.value)} options={[{ value: '', label: 'Branch…' }, ...(branches.data ?? []).map((b) => ({ value: b.name, label: b.name }))]} />
          </Field>
          <Field label="Folder"><Input value={folder} onChange={(e) => setFolder(e.target.value)} /></Field>
        </div>
        <Field label="What to export">
          <Select value={scope} onChange={(e) => setScope(e.target.value as 'page' | 'tree' | 'all')} options={[{ value: 'page', label: 'This page' }, { value: 'tree', label: 'This page and its sub-pages' }, { value: 'all', label: 'All published pages in the project' }]} />
        </Field>
        <ul className="max-h-32 overflow-auto rounded-lg bg-surface-sunken/60 px-3 py-2 font-mono text-[11px] text-content-muted">
          {chosen.map((p) => <li key={p.id}>{exportPath(p, pages, folder)}</li>)}
        </ul>
      </div>
    </Modal>
  )
}
