import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { Button, EmptyState, type Facet, type FacetValues, FilterBar, Markdown, Modal, PageActions, useOptionalUser, useToast, VIEW_ICONS } from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import { KIND, type Listed, newId, useCollection, useCreate, useRemove, useUpdate } from '../data/store.ts'
import { DOC_TEMPLATES, docFileName, docFromMarkdown, docMatches, docOutline, docProgress, docToMarkdown, docWordCount, type DocTemplate, type SpecDocument, templateLabel } from '../data/spec-docs.ts'
import { designHref, designLink, useDesignParams, useNewFlag, useSetDesignParams } from '../data/deep-link.ts'
import { type DesignScope, useDesignScope } from '../data/platform.ts'
import { scopeFilter } from '../data/scope.ts'
import { useCollabIndex } from '../data/collab-store.ts'
import { ErrorBlock, LoadingBlock } from '../components/async-states.tsx'
import { Icon, Menu, SaveDot, Segmented, TagInput, useConfirm } from '../components/ui-bits.tsx'
import { ScopeChip } from '../components/scope-bits.tsx'
import { useAutosave } from '../components/use-autosave.ts'
import { copyText, downloadText } from '../components/export.ts'
import { CommitToRepoModal, ImportFromRepoModal } from '../components/git-dialogs.tsx'
import { AskAiModal, SparkIcon } from '../components/ai-draft.tsx'
import { MermaidPreview } from '../components/mermaid-render.tsx'
import { CollabButton, CollabMarks } from '../components/collab-panel.tsx'
import { ImportTextModal, TransferMenu } from '../components/import-dialogs.tsx'

const PAPER_BG: React.CSSProperties = { background: '#fff' }

type SortKey = 'updated' | 'title' | 'progress'

const readMinutes = (body: string) => Math.max(1, Math.round(docWordCount(body) / 220))

/** First prose paragraph — for card excerpts. */
function docExcerpt(body: string): string {
  let fence = false
  for (const raw of body.split('\n')) {
    const l = raw.trim()
    if (/^(```|~~~)/.test(l)) {
      fence = !fence
      continue
    }
    if (fence || !l || l.startsWith('#') || l.startsWith('|') || l.startsWith('>') || /^[-*_]{3,}$/.test(l)) continue
    return l.replace(/^[-*+]\s+(\[[ x]\]\s+)?|^\d+\.\s+/i, '').replace(/[*_`]/g, '').slice(0, 240)
  }
  return ''
}

const TEMPLATE_TONE: Record<string, string> = {
  prd: 'bg-brand-500/10 text-brand-700 dark:bg-brand-500/15 dark:text-brand-200',
  tdd: 'bg-teal-50 text-teal-700 dark:bg-teal-500/15 dark:text-teal-200',
  rfc: 'bg-violet-50 text-violet-700 dark:bg-violet-500/15 dark:text-violet-200',
  ux: 'bg-rose-50 text-rose-700 dark:bg-rose-500/15 dark:text-rose-200',
  nfr: 'bg-amber-50 text-amber-800 dark:bg-amber-500/15 dark:text-amber-200',
}

function DocGlyph({ template }: { template: string }) {
  return (
    <span className={cn('flex h-9 w-9 shrink-0 items-center justify-center rounded-lg', TEMPLATE_TONE[template] ?? 'bg-surface-sunken text-content-muted')}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
        <path d="M14 3v5h5M9 13h6M9 17h4" />
      </svg>
    </span>
  )
}

function ProgressLine({ done, total }: { done: number; total: number }) {
  if (!total) return <span className="block text-[11px] text-content-subtle">No sections yet</span>
  const pct = Math.round((100 * done) / total)
  return (
    <span className="block" title={`${done} of ${total} sections written`}>
      <span className="mb-1 flex items-center justify-between text-[10.5px] text-content-subtle">
        <span>{done}/{total} sections</span>
        <span className="tabular-nums">{pct}%</span>
      </span>
      <span className="block h-1.5 overflow-hidden rounded-full bg-surface-sunken">
        <span className={cn('block h-full rounded-full', pct === 100 ? 'bg-emerald-500' : 'bg-brand-500')} style={{ width: `${pct}%` }} />
      </span>
    </span>
  )
}

function DocMenu({ d, onOpen, onDuplicate, onDelete }: { d: SpecDocument; onOpen(): void; onDuplicate(): void; onDelete(): void }) {
  return (
    <Menu
      ariaLabel={`Actions for ${d.title}`}
      variant="ghost"
      icon={<Icon name="more" />}
      items={[
        { label: 'Open', onSelect: onOpen },
        { label: 'Download Markdown', icon: <Icon name="download" />, onSelect: () => downloadText(docToMarkdown(d), docFileName(d.title), 'text/markdown') },
        { label: 'Duplicate', icon: <Icon name="copy" />, onSelect: onDuplicate },
        'separator',
        { label: 'Delete', icon: <Icon name="trash" />, danger: true, onSelect: onDelete },
      ]}
    />
  )
}

export function Specs() {
  const { items: list, isLoading, error, refetch } = useCollection<SpecDocument>(KIND.doc)
  const createDoc = useCreate<SpecDocument>(KIND.doc)
  const removeDoc = useRemove(KIND.doc)
  const params = useDesignParams()
  const setParams = useSetDesignParams()
  const toast = useToast()
  const user = useOptionalUser()
  const scope = useDesignScope()
  const collabIndex = useCollabIndex()
  const [ask, confirmDialog] = useConfirm()
  const [search, setSearch] = useState('')
  const [values, setValues] = useState<FacetValues>({})
  const [sort, setSort] = useState<SortKey>('updated')
  const [view, setView] = useState<'list' | 'cards'>(() => {
    try {
      return globalThis.localStorage?.getItem('adhar.design.specs.view') === 'cards' ? 'cards' : 'list'
    } catch {
      return 'list' // storage blocked
    }
  })
  const changeView = (v: 'list' | 'cards') => {
    setView(v)
    try {
      globalThis.localStorage?.setItem('adhar.design.specs.view', v)
    } catch { /* private mode */ }
  }
  const [newOpen, setNewOpen] = useState(false)
  const [aiOpen, setAiOpen] = useState(false)
  const [importOpen, setImportOpen] = useState<'text' | 'repo' | null>(null)
  useNewFlag(() => setNewOpen(true), !isLoading)

  const scoped = useMemo(() => scopeFilter(list, scope.lens).shown, [list, scope.lens])
  const open = (id: string | undefined) => setParams({ page: id }, { push: true })

  const create = (input: { title: string; body: string; template: string; tags?: string[] }, then: 'open' | 'stay' = 'open') => {
    const now = new Date().toISOString()
    createDoc.mutate(
      { id: newId('doc'), title: input.title, template: input.template, body: input.body, tags: input.tags ?? [], created_at: now, updated_at: now, updated_by: user?.name, ...scope.initial },
      {
        onSuccess: (d) => {
          toast.success(then === 'open' ? 'Document created' : 'Document imported', { description: d.title })
          setNewOpen(false)
          setImportOpen(null)
          if (then === 'open') open(d.id)
        },
        onError: (e) => toast.error('Could not create the document', { description: e.message }),
      },
    )
  }

  const remove = (d: SpecDocument, after?: () => void) =>
    ask({
      title: `Delete “${d.title}”?`,
      description: 'The document is removed for everyone in this workspace.',
      onConfirm: () =>
        removeDoc.mutate(d.id, {
          onSuccess: () => {
            toast.success('Document deleted')
            after?.()
          },
          onError: (e) => toast.error('Could not delete', { description: e.message }),
        }),
    })

  const status = (d: SpecDocument) => {
    const p = docProgress(d.body)
    return !p.total ? (d.body.trim() ? 'written' : 'empty') : p.done === p.total ? 'complete' : p.done ? 'progress' : 'empty'
  }
  const facets = useMemo<Facet[]>(() => {
    const count = (fn: (d: SpecDocument) => boolean) => scoped.filter(fn).length
    const tags = Array.from(new Set(scoped.flatMap((d) => d.tags))).sort()
    const types = Array.from(new Set(scoped.map((d) => d.template)))
    return [
      { id: 'type', label: 'Type', kind: 'multi', options: types.map((t) => ({ value: t, label: templateLabel(t), count: count((d) => d.template === t) })) },
      {
        id: 'status',
        label: 'Status',
        kind: 'multi',
        options: [
          { value: 'complete', label: 'Every section written', count: count((d) => status(d) === 'complete') },
          { value: 'progress', label: 'In progress', count: count((d) => status(d) === 'progress') },
          { value: 'empty', label: 'Not started', count: count((d) => status(d) === 'empty') },
        ],
      },
      ...(tags.length ? [{ id: 'tag', label: 'Tags', kind: 'multi' as const, collapsible: tags.length > 8, options: tags.map((t) => ({ value: t, label: `#${t}`, count: count((d) => d.tags.includes(t)) })) }] : []),
    ]
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scoped])
  const filtered = useMemo(() => {
    const types = values.type ?? []
    const st = values.status ?? []
    const tags = values.tag ?? []
    const out = scoped.filter((d) =>
      docMatches(d, search) &&
      (!types.length || types.includes(d.template)) &&
      (!st.length || st.includes(status(d) === 'written' ? 'progress' : status(d))) &&
      (!tags.length || tags.some((t) => d.tags.includes(t)))
    )
    const ratio = (d: SpecDocument) => {
      const p = docProgress(d.body)
      return p.total ? p.done / p.total : 1
    }
    return out.sort((a, b) =>
      sort === 'title' ? a.title.localeCompare(b.title) : sort === 'progress' ? ratio(a) - ratio(b) : (b.updated_at ?? '').localeCompare(a.updated_at ?? '')
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scoped, values, search, sort])

  if (error) return <ErrorBlock error={error} onRetry={refetch} />
  if (isLoading) return <LoadingBlock label="Loading documents…" />

  if (params.page) {
    const d = list.find((x) => x.id === params.page)
    if (!d) {
      return <EmptyState title="Document not found" description="It may have been deleted, or the link is from another workspace." action={<Button size="sm" onClick={() => open(undefined)}>Back to specs</Button>} />
    }
    return (
      <>
        <DocEditor
          key={d.id}
          doc={d}
          scope={scope}
          onBack={() => open(undefined)}
          onDuplicate={() => create({ title: `${d.title} (copy)`, body: d.body, template: d.template, tags: d.tags })}
          onDelete={() => remove(d, () => open(undefined))}
        />
        {confirmDialog}
      </>
    )
  }

  return (
    <div className="space-y-4">
      {scoped.length ? (
        <FilterBar<'list' | 'cards', SortKey>
          search={{ value: search, onChange: setSearch, placeholder: 'Search titles, tags and text…' }}
          facets={facets}
          values={values}
          onValuesChange={setValues}
          view={{
            value: view,
            onChange: changeView,
            options: [
              { value: 'list', label: 'List', icon: VIEW_ICONS.list },
              { value: 'cards', label: 'Cards', icon: VIEW_ICONS.grid },
            ],
          }}
          sort={{
            value: sort,
            onChange: setSort,
            options: [
              { value: 'updated', label: 'Recently updated' },
              { value: 'title', label: 'Title A–Z' },
              { value: 'progress', label: 'Least written first' },
            ],
          }}
          summary={filtered.length === scoped.length ? `${scoped.length} document${scoped.length === 1 ? '' : 's'}` : `${filtered.length} of ${scoped.length}`}
        />
      ) : null}
      <PageActions>
        <TransferMenu
          kinds={['doc']}
          importOnly="doc"
          fileName="specs"
          scope={scope.initial}
          importItems={[
            { label: 'Import Markdown…', hint: '.md', onSelect: () => setImportOpen('text') },
            { label: 'Import from a repository…', onSelect: () => setImportOpen('repo') },
          ]}
        />
        <Button variant="secondary" onClick={() => setAiOpen(true)} leading={<SparkIcon />}>Draft with Adhar AI</Button>
        <Button variant="primary" onClick={() => setNewOpen(true)} leading={<Icon name="plus" />}>New document</Button>
      </PageActions>

      {list.length === 0 ? (
        <EmptyState
          icon={<Icon name="layers" size={22} />}
          title="No spec documents yet"
          description="Write requirements, technical designs, RFCs and UX specifications in Markdown — with diagrams inline, comments, review and saved versions — then publish them to a repository."
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button size="sm" variant="primary" onClick={() => setNewOpen(true)}>Start from a template</Button>
              <Button size="sm" onClick={() => setImportOpen('text')} leading={<Icon name="upload" />}>Import Markdown</Button>
            </div>
          }
        />
      ) : filtered.length === 0 ? (
        <EmptyState
          compact
          icon={<Icon name="search" size={20} />}
          title="No documents match"
          description="Try a different type, status or search term."
          action={<Button size="sm" onClick={() => { setSearch(''); setValues({}) }}>Clear filters</Button>}
        />
      ) : view === 'cards' ? (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {filtered.map((d) => {
            const p = docProgress(d.body)
            const excerpt = docExcerpt(d.body)
            return (
              <div key={d.id} className="card-hover group relative flex flex-col rounded-xl border border-edge-default bg-surface-raised shadow-xs">
                <button type="button" onClick={() => open(d.id)} className="flex flex-1 flex-col p-4 text-left">
                  <span className="flex items-start gap-3">
                    <DocGlyph template={d.template} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-semibold text-content">{d.title}</span>
                      <span className="mt-0.5 block text-[11px] text-content-subtle">{templateLabel(d.template)} · {docWordCount(d.body)} words</span>
                    </span>
                  </span>
                  <span className="mt-3 line-clamp-3 min-h-[3.6em] text-[12.5px] leading-relaxed text-content-muted">{excerpt || 'Nothing written yet.'}</span>
                  <span className="mt-auto pt-3">
                    <ProgressLine done={p.done} total={p.total} />
                    <span className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-content-subtle">
                      <ScopeChip item={d} scope={scope} />
                      <CollabMarks type="doc" id={d.id} index={collabIndex} />
                      {d.tags.slice(0, 3).map((t) => <span key={t} className="rounded-full bg-surface-sunken px-1.5 py-0.5 text-[10px] text-content-muted">#{t}</span>)}
                      <span className="ml-auto">{formatRelative(d.updated_at)}</span>
                    </span>
                  </span>
                </button>
                <div className="absolute right-2 top-2 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
                  <DocMenu d={d} onOpen={() => open(d.id)} onDuplicate={() => create({ title: `${d.title} (copy)`, body: d.body, template: d.template, tags: d.tags }, 'stay')} onDelete={() => remove(d)} />
                </div>
              </div>
            )
          })}
        </div>
      ) : (
        <ul className="divide-y divide-edge-subtle overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-xs">
          {filtered.map((d) => {
            const p = docProgress(d.body)
            return (
              <li key={d.id} className="group flex items-center gap-3 px-4 py-3 transition-colors hover:bg-surface-sunken/60">
                <button type="button" onClick={() => open(d.id)} className="flex min-w-0 flex-1 items-center gap-3 text-left">
                  <DocGlyph template={d.template} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className="truncate text-sm font-semibold text-content">{d.title}</span>
                      <span className="shrink-0 rounded-full bg-surface-sunken px-2 py-0.5 text-[10px] font-medium text-content-muted">{templateLabel(d.template)}</span>
                      <CollabMarks type="doc" id={d.id} index={collabIndex} />
                    </span>
                    <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-content-subtle">
                      <ScopeChip item={d} scope={scope} />
                      <span>{docWordCount(d.body)} words · {readMinutes(d.body)} min read</span>
                      <span>Updated {formatRelative(d.updated_at)}{d.updated_by || d._updatedBy ? ` by ${d.updated_by ?? d._updatedBy}` : ''}</span>
                      {d.tags.slice(0, 3).map((t) => <span key={t}>#{t}</span>)}
                    </span>
                  </span>
                </button>
                <span className="hidden w-36 shrink-0 sm:block"><ProgressLine done={p.done} total={p.total} /></span>
                <DocMenu d={d} onOpen={() => open(d.id)} onDuplicate={() => create({ title: `${d.title} (copy)`, body: d.body, template: d.template, tags: d.tags }, 'stay')} onDelete={() => remove(d)} />
              </li>
            )
          })}
        </ul>
      )}

      <NewDocModal open={newOpen} busy={createDoc.isPending} onClose={() => setNewOpen(false)} onCreate={(t, title) => create({ title, body: t.body, template: t.id })} />
      <ImportTextModal
        open={importOpen === 'text'}
        onClose={() => setImportOpen(null)}
        title="Import a Markdown document"
        description="The first “# ” heading becomes the title; the rest is the document."
        accept=".md,.markdown,.txt"
        placeholder={'# Checkout redesign\n\n## Problem\n…'}
        busy={createDoc.isPending}
        check={(text, name) => {
          const d = docFromMarkdown(text, name)
          return d.body.trim() || text.trim() ? { ok: true, summary: `“${d.title}”, ${docWordCount(d.body)} words` } : { ok: false, error: 'This file is empty.' }
        }}
        onImport={(text, name) => create({ ...docFromMarkdown(text, name), template: 'blank', tags: ['imported'] })}
      />
      <ImportFromRepoModal
        open={importOpen === 'repo'}
        onClose={() => setImportOpen(null)}
        title="Import a document from a repository"
        accept={/\.(md|markdown)$/i}
        onImport={(f) => create({ ...docFromMarkdown(f.text, f.path.split('/').pop() ?? ''), template: 'blank', tags: ['imported'] })}
      />
      <AskAiModal
        open={aiOpen}
        onClose={() => setAiOpen(false)}
        kind="doc"
        title="Draft a document with Adhar AI"
        description="Say what the document is for; Adhar AI writes a first draft you then edit. Anything it cannot know is left as an open question."
        placeholder="Technical design for moving checkout to an event-driven order pipeline…"
        fence={['markdown', 'md']}
        applyLabel="Create document"
        renderPreview={(text) => <div className="max-h-[45vh] overflow-y-auto rounded-lg border border-edge-default p-4"><Markdown text={text} /></div>}
        onApply={(text) => create({ ...docFromMarkdown(text), template: 'blank', tags: ['ai'] })}
      />
      {confirmDialog}
    </div>
  )
}

function NewDocModal({ open, busy, onClose, onCreate }: { open: boolean; busy: boolean; onClose(): void; onCreate(t: DocTemplate, title: string): void }) {
  const [sel, setSel] = useState(DOC_TEMPLATES[0].id)
  const [title, setTitle] = useState('')
  const t = DOC_TEMPLATES.find((x) => x.id === sel) ?? DOC_TEMPLATES[0]
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New document"
      width="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={!title.trim()} onClick={() => onCreate(t, title.trim())}>Create</Button>
        </>
      }
    >
      <div className="space-y-4">
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-content-muted">Title</span>
          <input
            autoFocus
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && title.trim() && !busy) onCreate(t, title.trim()) }}
            placeholder="Checkout redesign"
            className="h-9 w-full rounded-md border border-edge-default bg-surface-raised px-2.5 text-sm text-content placeholder:text-content-subtle focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500/25"
          />
        </label>
        <div role="radiogroup" aria-label="Template" className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {DOC_TEMPLATES.map((x) => (
            <button
              key={x.id}
              type="button"
              role="radio"
              aria-checked={sel === x.id}
              onClick={() => setSel(x.id)}
              className={cn('rounded-lg border px-3 py-2.5 text-left transition-colors', sel === x.id ? 'border-transparent bg-brand-500/10' : 'border-edge-default hover:bg-surface-hover/50')}
            >
              <span className="block text-sm font-medium text-content">{x.label}</span>
              <span className="mt-0.5 block text-xs text-content-muted">{x.description}</span>
            </button>
          ))}
        </div>
      </div>
    </Modal>
  )
}

/* ─────────────────────────── editor ─────────────────────────── */

type Layout = 'write' | 'split' | 'read'
interface Draft {
  title: string
  body: string
  tags: string[]
}

function DocEditor({ doc, scope, onBack, onDuplicate, onDelete }: { doc: Listed<SpecDocument>; scope: DesignScope; onBack(): void; onDuplicate(): void; onDelete(): void }) {
  const update = useUpdate<SpecDocument>(KIND.doc)
  const toast = useToast()
  const user = useOptionalUser()
  const [draft, setDraft] = useState<Draft>({ title: doc.title, body: doc.body, tags: doc.tags ?? [] })
  const [layout, setLayout] = useState<Layout>(() => (doc.body.trim() ? 'read' : 'split'))
  const [publishOpen, setPublishOpen] = useState(false)
  const [aiOpen, setAiOpen] = useState(false)
  const [active, setActive] = useState<number | null>(null)
  const area = useRef<HTMLTextAreaElement>(null)
  const preview = useRef<HTMLDivElement>(null)
  const syncing = useRef(false)

  const save = (d: Draft) =>
    update.mutateAsync({ ...doc, title: d.title.trim() || 'Untitled', body: d.body, tags: d.tags, updated_at: new Date().toISOString(), updated_by: user?.name })
  const autosave = useAutosave(draft, save, { key: doc.id, onError: (e) => toast.error('Autosave failed', { description: e.message }) })

  const outline = useMemo(() => docOutline(draft.body), [draft.body])
  const progress = useMemo(() => docProgress(draft.body), [draft.body])
  const words = docWordCount(draft.body)
  const md = () => docToMarkdown(draft)
  const setBody = (body: string) => setDraft((d) => ({ ...d, body }))

  // Scroll spy: which heading of the rendered document is in view.
  useEffect(() => {
    if (layout === 'write') return
    const root = layout === 'split' ? preview.current : null
    const heads = [...(preview.current?.querySelectorAll('[data-doc-body] :is(h1,h2,h3,h4,h5,h6)') ?? [])]
    if (!heads.length || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver((entries) => {
      const vis = entries.filter((e) => e.isIntersecting).map((e) => heads.indexOf(e.target))
      if (vis.length) setActive(Math.min(...vis))
    }, { root, rootMargin: '0px 0px -70% 0px' })
    heads.forEach((h) => io.observe(h))
    return () => io.disconnect()
  }, [layout, draft.body])

  const jumpEditor = (line: number) => {
    const el = area.current
    if (!el) return
    const pos = draft.body.split('\n').slice(0, line - 1).join('\n').length + (line > 1 ? 1 : 0)
    requestAnimationFrame(() => {
      el.focus()
      el.setSelectionRange(pos, pos)
      el.scrollTop = Math.max(0, (line - 3) * 22)
    })
  }
  const jump = (i: number) => {
    const h = outline[i]
    if (!h) return
    if (layout !== 'write') {
      const heads = preview.current?.querySelectorAll('[data-doc-body] :is(h1,h2,h3,h4,h5,h6)')
      heads?.[i]?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      setActive(i)
    }
    if (layout !== 'read') jumpEditor(h.line)
  }

  /* ── formatting: operate on the textarea selection, keep it undoable ── */
  const edit = (fn: (v: string, s: number, e: number) => { text: string; s: number; e: number }) => {
    const el = area.current
    if (!el) return
    const r = fn(el.value, el.selectionStart, el.selectionEnd)
    el.focus()
    el.setSelectionRange(0, el.value.length)
    // execCommand keeps the browser's undo stack; fall back to a plain set.
    // deno-lint-ignore no-explicit-any
    const ok = (document as any).execCommand?.('insertText', false, r.text)
    if (!ok) setBody(r.text)
    requestAnimationFrame(() => el.setSelectionRange(r.s, r.e))
  }
  const wrap = (before: string, after = before, placeholder = 'text') =>
    edit((v, s, e) => {
      const sel = v.slice(s, e) || placeholder
      return { text: v.slice(0, s) + before + sel + after + v.slice(e), s: s + before.length, e: s + before.length + sel.length }
    })
  const prefix = (p: string | ((i: number) => string)) =>
    edit((v, s, e) => {
      const start = v.lastIndexOf('\n', s - 1) + 1
      const end = v.indexOf('\n', e) === -1 ? v.length : v.indexOf('\n', e)
      const lines = v.slice(start, end).split('\n').map((l, i) => (typeof p === 'function' ? p(i) : p) + l.replace(/^(#{1,6}\s|[-*+]\s(\[[ x]\]\s)?|\d+\.\s|>\s)/, ''))
      const block = lines.join('\n')
      return { text: v.slice(0, start) + block + v.slice(end), s: start, e: start + block.length }
    })
  const insert = (snippet: string) =>
    edit((v, s) => {
      const lead = s && v[s - 1] !== '\n' ? '\n\n' : ''
      const text = v.slice(0, s) + lead + snippet + '\n' + v.slice(s)
      return { text, s: s + lead.length, e: s + lead.length + snippet.length }
    })
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!(e.metaKey || e.ctrlKey)) return
    const k = e.key.toLowerCase()
    if (k === 'b') {
      e.preventDefault()
      wrap('**')
    } else if (k === 'i') {
      e.preventDefault()
      wrap('_')
    } else if (k === 'k') {
      e.preventDefault()
      wrap('[', '](https://)', 'link text')
    }
  }
  const syncScroll = (from: HTMLElement, to: HTMLElement | null) => {
    if (!to || syncing.current) return
    syncing.current = true
    const ratio = from.scrollTop / Math.max(1, from.scrollHeight - from.clientHeight)
    to.scrollTop = ratio * (to.scrollHeight - to.clientHeight)
    requestAnimationFrame(() => (syncing.current = false))
  }

  const paneH = 'h-[calc(100dvh-15.5rem)] min-h-[420px]'
  const reading = (
    <div
      ref={preview}
      onScroll={(e) => layout === 'split' && syncScroll(e.currentTarget, area.current)}
      className={cn('min-w-0 rounded-xl border border-edge-default bg-surface-raised shadow-xs', layout === 'split' && `${paneH} overflow-y-auto`)}
    >
      <article id={`doc-read-${doc.id}`} className={cn('mx-auto px-6 py-7 sm:px-10', layout === 'read' ? 'max-w-3xl sm:py-10' : 'max-w-none')}>
        <div className="mb-6 border-b border-edge-subtle pb-5">
          <div className="mb-2 flex flex-wrap items-center gap-2 text-[11px] text-content-subtle">
            <span className={cn('rounded-full px-2 py-0.5 text-[10.5px] font-semibold', TEMPLATE_TONE[doc.template] ?? 'bg-surface-sunken text-content-muted')}>{templateLabel(doc.template)}</span>
            <span>{words} words · {readMinutes(draft.body)} min read</span>
            <span>· Updated {formatRelative(doc.updated_at)}{doc.updated_by || doc._updatedBy ? ` by ${doc.updated_by ?? doc._updatedBy}` : ''}</span>
          </div>
          <h1 className="text-[28px] font-semibold leading-tight tracking-tight text-content">{draft.title || 'Untitled'}</h1>
          {draft.tags.length ? (
            <div className="mt-3 flex flex-wrap gap-1.5">
              {draft.tags.map((t) => <span key={t} className="rounded-full bg-surface-sunken px-2 py-0.5 text-[11px] text-content-muted">#{t}</span>)}
            </div>
          ) : null}
        </div>
        {draft.body.trim()
          ? <div data-doc-body><DocBody body={draft.body} /></div>
          : (
            <EmptyState
              bare
              compact
              icon={<Icon name="edit" size={18} />}
              title="Nothing written yet"
              description="Switch to Write, start from the outline, or let Adhar AI draft it."
              action={
                <div className="flex flex-wrap justify-center gap-2">
                  <Button size="sm" variant="primary" onClick={() => setLayout('split')} leading={<Icon name="edit" />}>Start writing</Button>
                  <Button size="sm" onClick={() => setAiOpen(true)} leading={<SparkIcon />}>Draft with AI</Button>
                </div>
              }
            />
          )}
      </article>
    </div>
  )

  return (
    <div className="space-y-3">
      {/* header */}
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-edge-default bg-surface-raised px-2 py-2 shadow-xs">
        <Button size="sm" variant="ghost" onClick={() => void autosave.flush().then(onBack)} leading={<Icon name="back" />}>Specs</Button>
        <span className="h-6 w-px bg-edge-subtle" aria-hidden />
        <DocGlyph template={doc.template} />
        <div className="min-w-48 flex-1">
          <input
            value={draft.title}
            onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            aria-label="Document title"
            placeholder="Untitled"
            className="h-8 w-full rounded-md border border-transparent bg-transparent px-1.5 text-[15px] font-semibold tracking-tight text-content placeholder:text-content-subtle hover:bg-surface-sunken/60 focus:border-brand-400 focus:bg-surface-raised focus:outline-none focus:ring-[3px] focus:ring-brand-500/15"
          />
          <div className="flex flex-wrap items-center gap-x-2 px-1.5 text-[11px] text-content-subtle">
            <span>{templateLabel(doc.template)}</span>
            <span aria-hidden>·</span>
            <span>{words} words</span>
            {progress.total ? <><span aria-hidden>·</span><span>{progress.done}/{progress.total} sections</span></> : null}
            <SaveDot state={autosave.state} />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Segmented<Layout>
            value={layout}
            onChange={setLayout}
            options={[
              { id: 'write', label: <span className="inline-flex items-center gap-1.5"><Icon name="code" /> Write</span>, title: 'Write only' },
              { id: 'split', label: <span className="inline-flex items-center gap-1.5"><Icon name="split" /> Split</span>, title: 'Write and read side by side' },
              { id: 'read', label: <span className="inline-flex items-center gap-1.5"><Icon name="eye" /> Read</span>, title: 'Read only' },
            ]}
          />
          <CollabButton
            type="doc"
            id={doc.id}
            title={draft.title || 'Untitled'}
            noun="document"
            href={designHref('specs', { page: doc.id })}
            anchors={outline.filter((h) => h.level <= 2).map((h) => h.text)}
            snapshot={() => draft.body}
            onRestore={(body) => setBody(body)}
          />
          <Button size="sm" onClick={() => setAiOpen(true)} leading={<SparkIcon />}>Ask AI</Button>
          <Menu
            label="Export"
            icon={<Icon name="download" />}
            items={[
              { label: 'Markdown (.md)', icon: <Icon name="download" />, onSelect: () => downloadText(md(), docFileName(draft.title), 'text/markdown') },
              { label: 'Publish to a repository (PR)…', icon: <Icon name="git" />, onSelect: () => setPublishOpen(true) },
              { label: 'Print or save as PDF', icon: <Icon name="eye" />, onSelect: () => printDoc(draft.title, document.getElementById(`doc-read-${doc.id}`)), disabled: layout === 'write' },
              'separator',
              { label: 'Copy as Markdown', icon: <Icon name="copy" />, onSelect: async () => ((await copyText(md())) ? toast.success('Markdown copied') : toast.error('Clipboard unavailable')) },
              { label: 'Copy link', icon: <Icon name="link" />, onSelect: async () => ((await copyText(designLink({ page: doc.id }))) ? toast.success('Link copied') : toast.error('Clipboard unavailable')) },
            ]}
          />
          <Menu
            ariaLabel="More actions"
            icon={<Icon name="more" />}
            items={[
              { label: 'Duplicate', icon: <Icon name="copy" />, onSelect: onDuplicate },
              'separator',
              { label: 'Delete', icon: <Icon name="trash" />, danger: true, onSelect: onDelete },
            ]}
          />
        </div>
      </div>

      <div className="grid gap-3 lg:grid-cols-[15rem_minmax(0,1fr)]">
        {/* rail */}
        <aside aria-label="Document outline" className="hidden self-start rounded-xl border border-edge-default bg-surface-raised shadow-xs lg:sticky lg:top-4 lg:block">
          <div className="px-3.5 pb-2 pt-3">
            <div className="flex items-center justify-between">
              <span className="text-[10.5px] font-semibold uppercase tracking-[0.06em] text-content-subtle">On this page</span>
              {progress.total ? <span className="text-[10.5px] tabular-nums text-content-subtle">{Math.round((100 * progress.done) / progress.total)}%</span> : null}
            </div>
            {progress.total ? (
              <div className="mt-2 h-1 overflow-hidden rounded-full bg-surface-sunken">
                <div className={cn('h-full rounded-full', progress.done === progress.total ? 'bg-emerald-500' : 'bg-brand-500')} style={{ width: `${(100 * progress.done) / progress.total}%` }} />
              </div>
            ) : null}
          </div>
          {outline.length ? (
            <ul className="max-h-[50vh] space-y-px overflow-y-auto px-1.5 pb-2">
              {outline.map((h, i) => (h.level > 3 ? null : (
                <li key={`${h.line}`}>
                  <button
                    type="button"
                    onClick={() => jump(i)}
                    title={h.empty ? 'Nothing written here yet' : h.text}
                    className={cn(
                      'flex w-full items-center gap-1.5 rounded-md py-1 pr-2 text-left text-[12.5px] transition-colors',
                      active === i ? 'bg-brand-500/10 font-medium text-brand-700 dark:bg-brand-500/15 dark:text-brand-200' : h.empty ? 'text-content-subtle hover:bg-surface-sunken' : 'text-content hover:bg-surface-sunken',
                    )}
                    style={{ paddingLeft: 8 + (h.level - 1) * 12 }}
                  >
                    <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', h.empty ? 'border border-edge-strong' : 'bg-brand-500')} aria-hidden />
                    <span className="truncate">{h.text}</span>
                  </button>
                </li>
              )))}
            </ul>
          ) : (
            <p className="px-3.5 pb-3 text-xs text-content-muted">Headings (“## Section”) appear here as you write.</p>
          )}
          <div className="space-y-2 border-t border-edge-subtle px-3.5 py-3">
            <span className="block text-[10.5px] font-semibold uppercase tracking-[0.06em] text-content-subtle">Tags</span>
            <TagInput value={draft.tags} onChange={(tags) => setDraft((d) => ({ ...d, tags }))} />
          </div>
          <dl className="space-y-1.5 border-t border-edge-subtle px-3.5 py-3 text-[11.5px]">
            <div className="flex justify-between gap-2"><dt className="text-content-subtle">Scope</dt><dd><ScopeChip item={doc} scope={scope} /></dd></div>
            <div className="flex justify-between gap-2"><dt className="text-content-subtle">Words</dt><dd className="tabular-nums text-content">{words}</dd></div>
            <div className="flex justify-between gap-2"><dt className="text-content-subtle">Reading time</dt><dd className="text-content">{readMinutes(draft.body)} min</dd></div>
            <div className="flex justify-between gap-2"><dt className="text-content-subtle">Created</dt><dd className="text-content">{formatRelative(doc.created_at)}</dd></div>
          </dl>
        </aside>

        {/* editor / reader */}
        <div className={cn('grid min-w-0 gap-3', layout === 'split' && 'xl:grid-cols-2')}>
          {layout !== 'read' ? (
            <div className={cn('flex min-w-0 flex-col overflow-hidden rounded-xl border border-edge-default bg-surface-raised shadow-xs focus-within:border-brand-400 focus-within:ring-[3px] focus-within:ring-brand-500/15', layout === 'split' ? paneH : 'min-h-[68vh]')}>
              <div className="flex flex-wrap items-center gap-0.5 border-b border-edge-subtle bg-surface-sunken/40 px-2 py-1.5" role="toolbar" aria-label="Formatting">
                <ToolBtn label="Heading 2" onClick={() => prefix('## ')}>H2</ToolBtn>
                <ToolBtn label="Heading 3" onClick={() => prefix('### ')}>H3</ToolBtn>
                <ToolSep />
                <ToolBtn label="Bold (⌘B)" onClick={() => wrap('**')}><b>B</b></ToolBtn>
                <ToolBtn label="Italic (⌘I)" onClick={() => wrap('_')}><i>I</i></ToolBtn>
                <ToolBtn label="Inline code" onClick={() => wrap('`', '`', 'code')}><span className="font-mono text-[11px]">{'<>'}</span></ToolBtn>
                <ToolBtn label="Link (⌘K)" onClick={() => wrap('[', '](https://)', 'link text')}><Icon name="link" size={13} /></ToolBtn>
                <ToolSep />
                <ToolBtn label="Bulleted list" onClick={() => prefix('- ')}>•</ToolBtn>
                <ToolBtn label="Numbered list" onClick={() => prefix((i) => `${i + 1}. `)}>1.</ToolBtn>
                <ToolBtn label="Checklist" onClick={() => prefix('- [ ] ')}><Icon name="check" size={13} /></ToolBtn>
                <ToolBtn label="Quote" onClick={() => prefix('> ')}>❝</ToolBtn>
                <ToolSep />
                <ToolBtn label="Table" onClick={() => insert('| Column | Column |\n| --- | --- |\n| Cell | Cell |')}><TableGlyph /></ToolBtn>
                <ToolBtn label="Code block" onClick={() => insert('```\ncode\n```')}><Icon name="code" size={13} /></ToolBtn>
                <ToolBtn label="Mermaid diagram" onClick={() => insert('```mermaid\nflowchart LR\n  A[Client] --> B[API] --> C[(DB)]\n```')}><Icon name="diagram" size={13} /></ToolBtn>
                <ToolBtn label="Divider" onClick={() => insert('---')}>—</ToolBtn>
                <span className="ml-auto hidden px-1.5 text-[10.5px] text-content-subtle md:inline">Markdown · ```mermaid renders diagrams</span>
              </div>
              <textarea
                ref={area}
                value={draft.body}
                onChange={(e) => setBody(e.target.value)}
                onKeyDown={onKeyDown}
                onScroll={(e) => layout === 'split' && syncScroll(e.currentTarget, preview.current)}
                spellCheck
                aria-label="Document, in Markdown"
                placeholder={'## Summary\n\nWrite in Markdown. ```mermaid blocks render as diagrams.'}
                className="block min-h-0 w-full flex-1 resize-none bg-transparent px-5 py-4 font-mono text-[13px] leading-[22px] text-content placeholder:text-content-subtle focus:outline-none"
              />
            </div>
          ) : null}
          {layout !== 'write' ? reading : null}
        </div>
      </div>

      <AskAiModal
        open={aiOpen}
        onClose={() => setAiOpen(false)}
        kind="doc-improve"
        title="Revise this document with Adhar AI"
        description="Say what to change or fill in; the reply replaces the document when you apply it. Save a version first to compare afterwards."
        placeholder="Fill in the rollout section and tighten the goals…"
        context={[{ description: 'Current document', value: md() }]}
        fence={['markdown', 'md']}
        applyLabel="Replace document"
        renderPreview={(text) => <div className="max-h-[45vh] overflow-y-auto rounded-lg border border-edge-default p-4"><Markdown text={text} /></div>}
        onApply={(text) => {
          const next = docFromMarkdown(text)
          setBody(next.body)
        }}
      />
      <CommitToRepoModal
        open={publishOpen}
        onClose={() => setPublishOpen(false)}
        title="Publish document to a repository"
        description="Commits the Markdown file on a new branch and opens a pull request."
        defaultFolder="docs/specs"
        defaultMessage={`docs: ${draft.title}`}
        buildFiles={() => [{ path: docFileName(draft.title), content: md() }]}
        prBody={`Spec document **${draft.title}**, published from Adhar Design.`}
        onCommitted={() => toast.success('Published', { description: docFileName(draft.title) })}
      />
    </div>
  )
}

function ToolBtn({ label, onClick, children }: { label: string; onClick(): void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      aria-label={label}
      title={label}
      className="flex h-7 min-w-7 items-center justify-center rounded-md px-1.5 text-[12px] font-semibold text-content-muted transition-colors hover:bg-surface-raised hover:text-content"
    >
      {children}
    </button>
  )
}

function ToolSep() {
  return <span className="mx-1 h-4 w-px bg-edge-default" aria-hidden />
}

function TableGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
      <rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 10h18M3 15h18M10 4v16" />
    </svg>
  )
}

/** Long-form reading styles layered over the shared (chat-sized) Markdown renderer. */
const DOC_PROSE = cn(
  'text-[14.5px] leading-7 text-content',
  '[&_h1]:mt-9 [&_h1]:text-2xl [&_h1]:font-semibold [&_h1]:tracking-tight',
  '[&_h2]:mt-9 [&_h2]:scroll-mt-6 [&_h2]:border-b [&_h2]:border-edge-subtle [&_h2]:pb-2 [&_h2]:text-[19px] [&_h2]:font-semibold [&_h2]:tracking-tight',
  '[&_h3]:mt-6 [&_h3]:scroll-mt-6 [&_h3]:text-[16px] [&_h3]:font-semibold',
  '[&_h4]:mt-5 [&_h4]:text-[14.5px] [&_h4]:font-semibold',
  '[&_li]:leading-7 [&_ul]:space-y-1 [&_ol]:space-y-1',
  '[&_blockquote]:my-4 [&_blockquote]:rounded-r-lg [&_blockquote]:bg-surface-sunken/50 [&_blockquote]:py-2 [&_blockquote]:pr-3',
  '[&_pre]:text-[12.5px] [&_pre]:leading-6 [&_table]:text-[13px] [&_hr]:my-8',
  '[&>div>:first-child]:mt-0',
)

/** Markdown with ```mermaid blocks drawn as diagrams. */
function DocBody({ body }: { body: string }) {
  const parts = useMemo(() => {
    const out: { kind: 'md' | 'mermaid'; text: string }[] = []
    const re = /^[ \t]*```[ \t]*mermaid[^\n]*\n([\s\S]*?)\n[ \t]*```[ \t]*$/gm
    let at = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(body))) {
      if (m.index > at) out.push({ kind: 'md', text: body.slice(at, m.index) })
      out.push({ kind: 'mermaid', text: m[1] })
      at = m.index + m[0].length
    }
    if (at < body.length) out.push({ kind: 'md', text: body.slice(at) })
    return out
  }, [body])
  return (
    <div className={cn('space-y-4', DOC_PROSE)}>
      {parts.map((p, i) => (
        <Fragment key={i}>
          {p.kind === 'md' ? (
            p.text.trim() ? <Markdown text={p.text} /> : null
          ) : (
            <figure className="my-5 flex justify-center overflow-x-auto rounded-xl border border-edge-default p-4" style={PAPER_BG}>
              <MermaidPreview source={p.text} quietErrors fallback="Rendering…" />
            </figure>
          )}
        </Fragment>
      ))}
    </div>
  )
}

/** Print the rendered document on its own (the browser's dialog offers "Save as PDF"). */
function printDoc(title: string, node: HTMLElement | null | undefined) {
  if (!node) return
  const w = globalThis.open('', '_blank', 'width=900,height=1000')
  if (!w) return
  w.document.title = title || 'Document'
  const style = w.document.createElement('style')
  style.textContent = 'body{font:14px/1.6 system-ui,sans-serif;color:#111;max-width:46rem;margin:2rem auto;padding:0 1.5rem}h1{font-size:1.6rem}h2{font-size:1.2rem;margin-top:1.6em}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:4px 8px;text-align:left}pre{background:#f4f4f5;padding:10px;overflow:auto}svg{max-width:100%;height:auto}'
  w.document.head.appendChild(style)
  w.document.body.appendChild(w.document.importNode(node, true))
  w.focus()
  w.print()
}
