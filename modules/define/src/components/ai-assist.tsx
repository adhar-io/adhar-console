import { type ReactNode, useEffect, useRef, useState } from 'react'
import { Button, Checkbox, Modal, useToast } from '@adhar/shell-ui'
import type { plane } from '@adhar/api-clients'
import { memberDisplayName, planeError, useComments, useCreateComment, useCreateIssue } from '../data/plane.ts'
import { askAdharAi, useAiConfigured } from '../data/ai.ts'
import { type AiContextEntry, aiPrompt, type AiTask, extractFenced, itemContext, taskLines } from '../data/ai-text.ts'
import { markdownToHtml } from '../data/work-text.ts'
import { PageMarkdown } from './page-markdown.tsx'
import { Segmented } from './planning-ui.tsx'
import type { PanelCtx } from './issue-panels.tsx'

/**
 * Adhar AI in Define. Every use is the same shape: a task, an optional
 * request, the grounding shown as chips, a streamed draft, and an explicit
 * apply — nothing is written to Plane until the person presses it.
 */

export function SparkIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d="M12 2l1.9 5.6L19.5 9l-5.6 1.9L12 16.5l-1.9-5.6L4.5 9l5.6-1.4L12 2z" />
    </svg>
  )
}

const INPUT = 'block w-full rounded-lg border border-edge-default bg-surface-raised px-3 py-2 text-sm text-content placeholder:text-content-subtle focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-400/20'

/** One streamed run: state, start, stop. Resets when `resetKey` changes. */
export function useAiRun(resetKey: unknown) {
  const [reply, setReply] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const abort = useRef<AbortController | null>(null)
  useEffect(() => {
    abort.current?.abort()
    setReply('')
    setError(null)
    setBusy(false)
    return () => abort.current?.abort()
  }, [resetKey])
  const run = async (task: AiTask, request: string, context: AiContextEntry[]) => {
    abort.current?.abort()
    const ctrl = new AbortController()
    abort.current = ctrl
    setBusy(true)
    setError(null)
    setReply('')
    try {
      const text = await askAdharAi({ prompt: aiPrompt(task, request), context, signal: ctrl.signal, onDelta: setReply })
      if (ctrl.signal.aborted) return
      setReply(text)
      if (!text.trim()) setError('Adhar AI returned an empty reply.')
    } catch (e) {
      if (!ctrl.signal.aborted) setError((e as Error).message)
    } finally {
      if (!ctrl.signal.aborted) setBusy(false)
    }
  }
  return { reply, busy, error, run }
}

export function AiNotConfigured() {
  return (
    <div className="rounded-lg bg-amber-50 p-4 text-[12.5px] text-amber-900 dark:bg-amber-500/10 dark:text-amber-200">
      <div className="font-semibold">Adhar AI is not configured on this cluster</div>
      <p className="mt-1">A platform admin sets the model on the console deployment (<code className="font-mono">AI_BASE_URL</code> / <code className="font-mono">AI_MODEL</code>). Everything else here works without it.</p>
    </div>
  )
}

export function Grounding({ context }: { context: AiContextEntry[] }) {
  if (!context.length) return null
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-content-subtle">
      <span>Adhar AI reads:</span>
      {context.map((c) => <span key={c.description} className="rounded-full bg-surface-sunken px-2 py-0.5 text-content-muted">{c.description}</span>)}
    </div>
  )
}

function Draft({ busy, children }: { busy: boolean; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-content-subtle">{busy ? 'Writing…' : 'Draft'}</span>
      <div className="max-h-[42vh] overflow-auto rounded-lg border border-edge-default bg-surface-sunken/50 p-3">{children}</div>
    </div>
  )
}

/**
 * A Markdown draft for one purpose (a page, release notes, a sprint summary):
 * request → streamed draft → apply.
 */
export function AiDraftModal({ task, title, description, placeholder, initialRequest = '', requestOptional, context, applyLabel, onApply, onClose }: {
  task: AiTask
  title: string
  description?: string
  placeholder?: string
  initialRequest?: string
  /** The context alone is enough to write from (a summary), so Generate works with an empty request. */
  requestOptional?: boolean
  context: AiContextEntry[]
  applyLabel: string
  onApply(markdown: string): void
  onClose(): void
}) {
  const configured = useAiConfigured()
  const [request, setRequest] = useState(initialRequest)
  const ai = useAiRun(task)
  const text = ai.reply ? extractFenced(ai.reply, ['markdown', 'md']) : ''
  const can = requestOptional || !!request.trim()
  return (
    <Modal
      open
      onClose={onClose}
      width="xl"
      branded
      title={title}
      description={description}
      footer={
        <>
          <Button size="sm" variant="ghost" onClick={onClose}>Close</Button>
          {configured
            ? (
              <>
                <Button size="sm" loading={ai.busy} disabled={ai.busy || !can} leading={ai.busy ? undefined : <SparkIcon />} onClick={() => void ai.run(task, request, context)}>{ai.reply ? 'Regenerate' : 'Generate'}</Button>
                <Button size="sm" variant="primary" disabled={ai.busy || !text} onClick={() => { onApply(text); onClose() }}>{applyLabel}</Button>
              </>
            )
            : null}
        </>
      }
    >
      {configured === false ? <AiNotConfigured /> : (
        <div className="space-y-3">
          <textarea autoFocus rows={3} value={request} onChange={(e) => setRequest(e.target.value)} onKeyDown={(e) => (e.metaKey || e.ctrlKey) && e.key === 'Enter' && can && void ai.run(task, request, context)} placeholder={placeholder} aria-label="Request" className={`resize-y ${INPUT}`} />
          <Grounding context={context} />
          {ai.error ? <div className="rounded-lg bg-rose-50 px-3 py-2 text-[12px] text-rose-800 dark:bg-rose-500/10 dark:text-rose-300">{ai.error}</div> : null}
          {ai.reply ? <Draft busy={ai.busy}><PageMarkdown text={text} className="text-[13px]" /></Draft> : null}
        </div>
      )}
    </Modal>
  )
}

type ItemMode = 'describe' | 'summary' | 'breakdown'
const MODE: Record<ItemMode, { label: string; placeholder: string; hint: string }> = {
  describe: { label: 'Write description', placeholder: 'Anything to add? e.g. "it is a bug seen on Safari", "must work offline"…', hint: 'Drafts a description with acceptance criteria from the title, the current description and the discussion.' },
  summary: { label: 'Summarise', placeholder: 'Optional focus, e.g. "what is still blocking this?"', hint: 'Sums up the item and its comments: status, what was decided, what is open.' },
  breakdown: { label: 'Break into sub-tasks', placeholder: 'Optional guidance, e.g. "backend first", "include tests and docs"…', hint: 'Proposes sub-tasks; you choose which ones to create.' },
}

/** Adhar AI for one work item: write its description, summarise it, or break it down. */
export function ItemAiModal({ c, onClose, onDescription }: { c: PanelCtx; onClose(): void; onDescription(html: string): void }) {
  const toast = useToast()
  const configured = useAiConfigured()
  const comments = useComments(c.projectId, c.item.id)
  const createComment = useCreateComment(c.projectId, c.item.id)
  const createIssue = useCreateIssue(c.projectId)
  const [mode, setMode] = useState<ItemMode>(c.item.description_stripped ? 'summary' : 'describe')
  const [request, setRequest] = useState('')
  const [off, setOff] = useState<Set<string>>(new Set())
  const [creating, setCreating] = useState(false)
  const ai = useAiRun(mode)
  useEffect(() => setOff(new Set()), [ai.reply])

  const name = (id?: string | null) => (id && c.memberById.get(id) ? memberDisplayName(c.memberById.get(id)) : undefined)
  const children = c.siblings.filter((i) => i.parent === c.item.id)
  const parent = c.item.parent ? c.siblings.find((i) => i.id === c.item.parent) : undefined
  const context = itemContext({
    key: c.itemKey,
    name: c.item.name,
    state: c.stateById.get(c.item.state)?.name,
    priority: c.item.priority,
    assignees: c.item.assignees.map((a) => name(a)).filter((n): n is string => !!n),
    due: c.item.target_date,
    description: c.item.description_html,
    parent: parent ? `${c.keyOf(parent)} ${parent.name}` : undefined,
    subtasks: children.map((i) => i.name),
    comments: (comments.data ?? []).map((m) => ({ by: name((m as plane.Comment & { actor?: string; created_by?: string }).actor ?? (m as { created_by?: string }).created_by), at: m.created_at, html: m.comment_html })),
  })
  const md = ai.reply && mode !== 'breakdown' ? extractFenced(ai.reply, ['markdown', 'md']) : ''
  const tasks = ai.reply && mode === 'breakdown' ? taskLines(ai.reply, children.map((i) => i.name)) : []
  const picked = tasks.filter((t) => !off.has(t))
  const defaultState = c.states.find((s) => s.project === c.projectId && s.default)?.id ?? c.states.find((s) => s.project === c.projectId)?.id

  const createTasks = async () => {
    setCreating(true)
    let n = 0
    try {
      // One at a time: the Plane key is shared and rate-limited.
      for (const t of picked) {
        await createIssue.mutateAsync({ name: t, parent: c.item.id, state: defaultState, priority: 'none' } as Partial<plane.Issue>)
        n++
      }
      toast.success(`Created ${n} sub-task${n === 1 ? '' : 's'}`)
      onClose()
    } catch (e) {
      toast.error(planeError(e, n ? `Created ${n} of ${picked.length}, then Plane refused.` : "Couldn't create the sub-tasks."))
    } finally {
      setCreating(false)
    }
  }

  return (
    <Modal
      open
      onClose={creating ? () => {} : onClose}
      width="xl"
      branded
      title={<span className="inline-flex items-center gap-2"><SparkIcon /> Adhar AI · {c.itemKey}</span>}
      description={c.item.name}
      footer={
        <>
          <Button size="sm" variant="ghost" onClick={onClose} disabled={creating}>Close</Button>
          {configured
            ? (
              <>
                <Button size="sm" loading={ai.busy} disabled={ai.busy || creating} leading={ai.busy ? undefined : <SparkIcon />} onClick={() => void ai.run(mode, request, context)}>{ai.reply ? 'Regenerate' : 'Generate'}</Button>
                {mode === 'describe'
                  ? <Button size="sm" variant="primary" disabled={ai.busy || !md} onClick={() => { onDescription(markdownToHtml(md)); onClose() }}>{c.item.description_stripped ? 'Replace description' : 'Use as description'}</Button>
                  : mode === 'summary'
                  ? (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={ai.busy || !md}
                      loading={createComment.isPending}
                      onClick={() =>
                        createComment.mutate({ comment_html: `<p><strong>Summary by Adhar AI</strong></p>${markdownToHtml(md)}` }, {
                          onSuccess: () => { toast.success('Summary posted as a comment'); onClose() },
                          onError: (e) => toast.error(planeError(e, "Couldn't post the comment.")),
                        })}
                    >
                      Post as comment
                    </Button>
                  )
                  : <Button size="sm" variant="primary" disabled={ai.busy || !picked.length} loading={creating} onClick={createTasks}>Create {picked.length || ''} sub-task{picked.length === 1 ? '' : 's'}</Button>}
              </>
            )
            : null}
        </>
      }
    >
      {configured === false ? <AiNotConfigured /> : (
        <div className="space-y-3">
          <Segmented<ItemMode> label="What should Adhar AI do?" value={mode} onChange={setMode} options={(Object.keys(MODE) as ItemMode[]).map((m) => ({ value: m, label: MODE[m].label }))} />
          <p className="text-[12px] text-content-muted">{MODE[mode].hint}</p>
          <textarea rows={2} value={request} onChange={(e) => setRequest(e.target.value)} onKeyDown={(e) => (e.metaKey || e.ctrlKey) && e.key === 'Enter' && void ai.run(mode, request, context)} placeholder={MODE[mode].placeholder} aria-label="Request" className={`resize-y ${INPUT}`} />
          <Grounding context={context} />
          {ai.error ? <div className="rounded-lg bg-rose-50 px-3 py-2 text-[12px] text-rose-800 dark:bg-rose-500/10 dark:text-rose-300">{ai.error}</div> : null}
          {ai.reply
            ? mode === 'breakdown'
              ? (
                <Draft busy={ai.busy}>
                  {tasks.length
                    ? (
                      <ul className="space-y-1.5">
                        {tasks.map((t) => (
                          <li key={t}>
                            <Checkbox label={t} checked={!off.has(t)} disabled={ai.busy || creating} onChange={(e) => {
                              const next = new Set(off)
                              if (e.target.checked) next.delete(t)
                              else next.add(t)
                              setOff(next)
                            }} />
                          </li>
                        ))}
                      </ul>
                    )
                    : <p className="text-[12px] text-content-muted">{ai.busy ? 'Thinking…' : 'No new sub-tasks were proposed.'}</p>}
                </Draft>
              )
              : <Draft busy={ai.busy}><PageMarkdown text={md} className="text-[13px]" /></Draft>
            : null}
        </div>
      )}
    </Modal>
  )
}
