import { Fragment, useMemo, useRef, useState } from 'react'
import { Button, EmptyState, Markdown, Modal, PageActions, useOptionalUser, useToast } from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import { KIND, type Listed, newId, useCollection, useCreate, useRemove, useUpdate } from '../data/store.ts'
import { DOC_TEMPLATES, docFileName, docFromMarkdown, docMatches, docOutline, docProgress, docToMarkdown, docWordCount, type DocTemplate, type SpecDocument, templateLabel } from '../data/spec-docs.ts'
import { designHref, designLink, useDesignParams, useNewFlag, useSetDesignParams } from '../data/deep-link.ts'
import { type DesignScope, useDesignScope } from '../data/platform.ts'
import { scopeFilter } from '../data/scope.ts'
import { useCollabIndex } from '../data/collab-store.ts'
import { ErrorBlock, LoadingBlock } from '../components/async-states.tsx'
import { Icon, Menu, SaveDot, SearchBox, Segmented, TagInput, useConfirm } from '../components/ui-bits.tsx'
import { ScopeChip } from '../components/scope-bits.tsx'
import { useAutosave } from '../components/use-autosave.ts'
import { copyText, downloadText } from '../components/export.ts'
import { CommitToRepoModal, ImportFromRepoModal } from '../components/git-dialogs.tsx'
import { AskAiModal, SparkIcon } from '../components/ai-draft.tsx'
import { MermaidPreview } from '../components/mermaid-render.tsx'
import { CollabButton, CollabMarks } from '../components/collab-panel.tsx'
import { ImportTextModal, TransferMenu } from '../components/import-dialogs.tsx'

const PAPER_BG: React.CSSProperties = { background: '#fff' }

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
  const [template, setTemplate] = useState<'all' | string>('all')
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

  const filtered = useMemo(
    () => scoped.filter((d) => (template === 'all' || d.template === template) && docMatches(d, search)).sort((a, b) => (b.updated_at ?? '').localeCompare(a.updated_at ?? '')),
    [scoped, template, search],
  )
  const used = useMemo(() => DOC_TEMPLATES.filter((t) => scoped.some((d) => d.template === t.id)), [scoped])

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
        <div className="flex flex-wrap items-center gap-2">
          <Segmented<string>
            value={template}
            onChange={setTemplate}
            options={[{ id: 'all', label: `All ${scoped.length}` }, ...used.map((t) => ({ id: t.id, label: t.label }))]}
          />
          <SearchBox value={search} onChange={setSearch} placeholder="Search titles, tags and text…" className="ml-auto w-full sm:w-64" />
        </div>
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
        <EmptyState compact title="No matches" description="Try a different type or search term." />
      ) : (
        <ul className="divide-y divide-edge-default overflow-hidden rounded-xl border border-edge-default bg-surface-raised">
          {filtered.map((d) => {
            const p = docProgress(d.body)
            return (
              <li key={d.id} className="group flex items-center gap-3 px-4 py-3 hover:bg-surface-hover/50">
                <button type="button" onClick={() => open(d.id)} className="min-w-0 flex-1 text-left">
                  <span className="flex items-center gap-2">
                    <span className="truncate text-sm font-semibold text-content">{d.title}</span>
                    <span className="shrink-0 rounded bg-surface-sunken px-1.5 py-0.5 text-[10px] font-medium text-content-muted">{templateLabel(d.template)}</span>
                    <CollabMarks type="doc" id={d.id} index={collabIndex} />
                  </span>
                  <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-content-subtle">
                    <ScopeChip item={d} scope={scope} />
                    {p.total ? <span>{p.done} of {p.total} sections written</span> : <span>{docWordCount(d.body)} words</span>}
                    <span>Updated {formatRelative(d.updated_at)}{d.updated_by || d._updatedBy ? ` by ${d.updated_by ?? d._updatedBy}` : ''}</span>
                    {d.tags.slice(0, 3).map((t) => <span key={t}>#{t}</span>)}
                  </span>
                </button>
                {p.total ? (
                  <span className="hidden h-1.5 w-24 shrink-0 overflow-hidden rounded-full bg-surface-sunken sm:block" role="img" aria-label={`${p.done} of ${p.total} sections written`}>
                    <span className="block h-full rounded-full bg-brand-500" style={{ width: `${(100 * p.done) / p.total}%` }} />
                  </span>
                ) : null}
                <Menu
                  ariaLabel={`Actions for ${d.title}`}
                  variant="ghost"
                  icon={<Icon name="more" />}
                  items={[
                    { label: 'Open', onSelect: () => open(d.id) },
                    { label: 'Download Markdown', onSelect: () => downloadText(docToMarkdown(d), docFileName(d.title), 'text/markdown') },
                    { label: 'Duplicate', onSelect: () => create({ title: `${d.title} (copy)`, body: d.body, template: d.template, tags: d.tags }, 'stay') },
                    'separator',
                    { label: 'Delete', danger: true, onSelect: () => remove(d) },
                  ]}
                />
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
            onKeyDown={(e) => { if (e.key === 'Enter' && title.trim()) onCreate(t, title.trim()) }}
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
              className={cn('rounded-lg border px-3 py-2.5 text-left transition-colors', sel === x.id ? 'border-brand-500 bg-brand-500/5' : 'border-edge-default hover:bg-surface-hover/50')}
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
  const [layout, setLayout] = useState<Layout>('split')
  const [publishOpen, setPublishOpen] = useState(false)
  const [aiOpen, setAiOpen] = useState(false)
  const area = useRef<HTMLTextAreaElement>(null)

  const save = (d: Draft) =>
    update.mutateAsync({ ...doc, title: d.title.trim() || 'Untitled', body: d.body, tags: d.tags, updated_at: new Date().toISOString(), updated_by: user?.name })
  const autosave = useAutosave(draft, save, { key: doc.id, onError: (e) => toast.error('Autosave failed', { description: e.message }) })

  const outline = useMemo(() => docOutline(draft.body), [draft.body])
  const progress = useMemo(() => docProgress(draft.body), [draft.body])
  const md = () => docToMarkdown(draft)

  const jump = (line: number) => {
    const el = area.current
    if (!el) return
    if (layout === 'read') setLayout('split')
    const pos = draft.body.split('\n').slice(0, line - 1).join('\n').length + (line > 1 ? 1 : 0)
    requestAnimationFrame(() => {
      el.focus()
      el.setSelectionRange(pos, pos)
      el.scrollTop = Math.max(0, (line - 3) * 22)
    })
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="ghost" onClick={() => void autosave.flush().then(onBack)} leading={<Icon name="back" />}>Specs</Button>
        <input
          value={draft.title}
          onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))}
          aria-label="Document title"
          className="min-w-40 flex-1 rounded-md border border-transparent bg-transparent px-2 py-1 text-base font-semibold tracking-tight text-content hover:border-edge-default focus:border-edge-default focus:outline-none focus:ring-2 focus:ring-brand-400/20"
        />
        <span className="rounded bg-surface-sunken px-1.5 py-0.5 text-[10px] font-medium text-content-muted">{templateLabel(doc.template)}</span>
        <SaveDot state={autosave.state} />
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Segmented<Layout>
            value={layout}
            onChange={setLayout}
            options={[
              { id: 'write', label: <Icon name="code" />, title: 'Write only' },
              { id: 'split', label: <Icon name="split" />, title: 'Write and read side by side' },
              { id: 'read', label: <Icon name="eye" />, title: 'Read only' },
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
            onRestore={(body) => setDraft((d) => ({ ...d, body }))}
          />
          <Button size="sm" onClick={() => setAiOpen(true)} leading={<SparkIcon />}>Ask AI</Button>
          <Menu
            label="Export"
            icon={<Icon name="download" />}
            items={[
              { label: 'Markdown (.md)', onSelect: () => downloadText(md(), docFileName(draft.title), 'text/markdown') },
              { label: 'Publish to a repository (PR)…', onSelect: () => setPublishOpen(true) },
              { label: 'Print or save as PDF', onSelect: () => printDoc(draft.title, document.getElementById(`doc-read-${doc.id}`)), disabled: layout === 'write' },
              'separator',
              { label: 'Copy as Markdown', onSelect: async () => ((await copyText(md())) ? toast.success('Markdown copied') : toast.error('Clipboard unavailable')) },
              { label: 'Copy link', onSelect: async () => ((await copyText(designLink({ page: doc.id }))) ? toast.success('Link copied') : toast.error('Clipboard unavailable')) },
            ]}
          />
          <Menu
            ariaLabel="More actions"
            icon={<Icon name="more" />}
            items={[
              { label: 'Duplicate', onSelect: onDuplicate },
              'separator',
              { label: 'Delete', danger: true, onSelect: onDelete },
            ]}
          />
        </div>
      </div>

      <div className="grid gap-3 lg:grid-cols-[13rem_minmax(0,1fr)]">
        <nav aria-label="Outline" className="hidden self-start lg:sticky lg:top-4 lg:block">
          <div className="mb-1.5 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wide text-content-subtle">
            <span>Outline</span>
            {progress.total ? <span className="font-normal normal-case tracking-normal">{progress.done}/{progress.total} written</span> : null}
          </div>
          {outline.length ? (
            <ul className="space-y-0.5">
              {outline.filter((h) => h.level <= 3).map((h) => (
                <li key={`${h.line}`}>
                  <button
                    type="button"
                    onClick={() => jump(h.line)}
                    title={h.empty ? 'Nothing written here yet' : undefined}
                    className={cn('flex w-full items-center gap-1.5 truncate rounded px-1.5 py-1 text-left text-[12.5px] hover:bg-surface-hover', h.empty ? 'text-content-subtle' : 'text-content')}
                    style={{ paddingLeft: 6 + (h.level - 1) * 10 }}
                  >
                    <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', h.empty ? 'border border-edge-strong' : 'bg-brand-500')} aria-hidden />
                    <span className="truncate">{h.text}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-content-muted">Headings (“## Section”) appear here.</p>
          )}
          <div className="mt-4 space-y-1.5">
            <span className="block text-[11px] font-semibold uppercase tracking-wide text-content-subtle">Tags</span>
            <TagInput value={draft.tags} onChange={(tags) => setDraft((d) => ({ ...d, tags }))} />
            <div className="pt-1 text-[11px] text-content-subtle"><ScopeChip item={doc} scope={scope} /></div>
            <p className="text-[11px] text-content-subtle">{docWordCount(draft.body)} words</p>
          </div>
        </nav>

        <div className={cn('grid min-w-0 gap-3', layout === 'split' && 'xl:grid-cols-2')}>
          {layout !== 'read' ? (
            <textarea
              ref={area}
              value={draft.body}
              onChange={(e) => setDraft((d) => ({ ...d, body: e.target.value }))}
              spellCheck
              aria-label="Document, in Markdown"
              placeholder={'## Summary\n\nWrite in Markdown. ```mermaid blocks render as diagrams.'}
              className="block min-h-[68vh] w-full resize-y rounded-xl border border-edge-default bg-surface-raised px-4 py-3 font-mono text-[13px] leading-[22px] text-content placeholder:text-content-subtle focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500/20"
            />
          ) : null}
          {layout !== 'write' ? (
            <article id={`doc-read-${doc.id}`} className="min-h-[68vh] min-w-0 overflow-x-auto rounded-xl border border-edge-default bg-surface-raised px-6 py-5">
              <h1 className="mb-4 text-xl font-semibold tracking-tight text-content">{draft.title || 'Untitled'}</h1>
              {draft.body.trim() ? <DocBody body={draft.body} /> : <p className="text-sm text-content-muted">Nothing written yet.</p>}
            </article>
          ) : null}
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
          setDraft((d) => ({ ...d, body: next.body }))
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
    <div className="space-y-3 text-sm">
      {parts.map((p, i) => (
        <Fragment key={i}>
          {p.kind === 'md' ? (
            p.text.trim() ? <Markdown text={p.text} /> : null
          ) : (
            <div className="flex justify-center overflow-x-auto rounded-lg border border-edge-default p-3" style={PAPER_BG}>
              <MermaidPreview source={p.text} quietErrors fallback="Rendering…" />
            </div>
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
