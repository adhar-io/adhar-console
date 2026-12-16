/**
 * Collaborate drawer — comments, saved versions and a review round for one
 * Design artefact. Every editor opens the same drawer through `CollabButton`.
 */

import { useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button, EmptyState, Tabs, useDrawerWidth, useOptionalUser, useOverlayDismiss, useToast } from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import { addComment, addReply, canRemove, type CollabDoc, type CollabType, type CommentThread, decideReview, removeComment, requestReview, setResolved, summarise, type Who } from '../data/collab.ts'
import { useCollab, useCollabChange, useCollabIndex, useSaveVersion, useVersionContent } from '../data/collab-store.ts'
import { lineDiff } from '../data/platform-model.ts'
import { useNotifyOrg } from '../data/platform.ts'
import { REVIEW_META, ReviewBadge } from './integrations.tsx'
import { IconX } from './ux-kit.tsx'
import { Icon, useConfirm } from './ui-bits.tsx'

export interface CollabTarget {
  type: CollabType
  id: string
  /** The artefact's name, for the drawer title and notifications. */
  title: string
  /** What one artefact of this type is called: "diagram", "persona". */
  noun: string
  /** Link to the artefact, sent with a review request. */
  href?: string
  /** The artefact as text, for a saved version. Without it there is no History tab. */
  snapshot?(): string
  /** Put a saved version back. */
  onRestore?(content: string): void | Promise<void>
  /** The artefact has its own review flow (ADRs, wireframes): leave the Review tab out. */
  hideReview?: boolean
  /** Things inside the artefact a comment can be about (operations, stages, frames). */
  anchors?: string[]
}

const TEXTAREA = 'block w-full resize-y rounded-md border border-edge-default bg-surface-raised px-2.5 py-2 text-sm text-content placeholder:text-content-subtle focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500/25'
const INPUT = 'h-9 w-full rounded-md border border-edge-default bg-surface-raised px-2.5 text-sm text-content placeholder:text-content-subtle focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500/25'

function ChatGlyph({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M20 14.5a2 2 0 0 1-2 2H9l-5 4v-15a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2Z" />
    </svg>
  )
}

/** The button every editor shows; opens the drawer. */
export function CollabButton(target: CollabTarget & { size?: 'sm' | 'md' }) {
  const [open, setOpen] = useState(false)
  const collab = useCollab(target.type, target.id)
  const s = summarise(collab.data)
  return (
    <>
      <Button size={target.size ?? 'sm'} variant="secondary" onClick={() => setOpen(true)} title="Comments, versions and review">
        <ChatGlyph />
        Collaborate
        {s.open ? <span className="rounded-full bg-brand-600 px-1.5 text-[10px] font-semibold leading-4 text-white">{s.open}</span> : null}
        {s.state !== 'draft' && !target.hideReview ? <ReviewBadge review={collab.data?.review} /> : null}
      </Button>
      {open ? <CollabDrawer target={target} onClose={() => setOpen(false)} /> : null}
    </>
  )
}

/** Small marks for a list card: open comments and review state. Renders nothing when there is nothing to say. */
export function CollabMarks({ type, id, index }: { type: CollabType; id: string; index: ReturnType<typeof useCollabIndex> }) {
  const e = index.of(type, id)
  if (!e || (!e.open && e.state === 'draft')) return null
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5">
      {e.open ? (
        <span className="inline-flex items-center gap-1 text-[11px] text-content-muted" title={`${e.open} open comment${e.open === 1 ? '' : 's'}`}>
          <ChatGlyph size={12} />
          {e.open}
        </span>
      ) : null}
      {e.state !== 'draft' ? <span className={cn('inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium ring-1 ring-inset', REVIEW_META[e.state].tone)}>{REVIEW_META[e.state].label}</span> : null}
    </span>
  )
}

type TabId = 'comments' | 'history' | 'review'

function CollabDrawer({ target, onClose }: { target: CollabTarget; onClose(): void }) {
  const [tab, setTab] = useState<TabId>('comments')
  const width = useDrawerWidth('design.collab', { base: 'max-w-xl' })
  const collab = useCollab(target.type, target.id, true)
  const user = useOptionalUser()
  const who: Who | null = user ? { id: user.id || user.email, name: user.name || user.email } : null
  useOverlayDismiss(true, onClose)
  if (typeof document === 'undefined') return null
  const doc = collab.data
  const s = summarise(doc)

  return createPortal(
    <div className="fixed inset-0 z-[70] flex justify-end" role="dialog" aria-modal="true" aria-label={`Collaborate on ${target.title}`}>
      <button type="button" aria-label="Close" className="absolute inset-0 bg-scrim/40" onClick={onClose} />
      <aside className={cn('relative flex h-full w-full flex-col overflow-hidden border-l border-edge-default bg-surface-app', width.className)}>
        <header className="flex items-center gap-3 border-b border-edge-default px-5 py-3">
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold text-content">{target.title}</div>
            <div className="text-xs text-content-muted">Comments, versions and review for this {target.noun}</div>
          </div>
          {target.hideReview ? null : <ReviewBadge review={doc?.review} />}
          <button type="button" onClick={onClose} aria-label="Close" className="rounded p-1.5 text-content-muted hover:bg-surface-hover hover:text-content">
            <IconX />
          </button>
        </header>
        <div className="border-b border-edge-default px-5 pt-2">
          <Tabs<TabId>
            ariaLabel="Collaborate"
            value={tab}
            onChange={setTab}
            tabs={[
              { id: 'comments', label: 'Comments', badge: s.open || undefined },
              { id: 'history', label: 'History', badge: s.versions || undefined, hidden: !target.snapshot },
              { id: 'review', label: 'Review', hidden: target.hideReview },
            ]}
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {collab.error ? (
            <EmptyState tone="error" compact title="Couldn’t load the conversation" description={collab.error.message} action={<Button size="sm" onClick={() => void collab.refetch()}>Try again</Button>} />
          ) : collab.isLoading || !doc ? (
            <div className="space-y-2" aria-busy="true">
              {[0, 1, 2].map((i) => <div key={i} className="h-16 animate-pulse rounded-md bg-surface-sunken" />)}
            </div>
          ) : tab === 'comments' ? (
            <Comments target={target} doc={doc} who={who} />
          ) : tab === 'history' ? (
            <History target={target} doc={doc} who={who} />
          ) : (
            <Review target={target} doc={doc} who={who} />
          )}
        </div>
      </aside>
    </div>,
    document.body,
  )
}

/* ───────────────────────────── comments ───────────────────────────── */

function Comments({ target, doc, who }: { target: CollabTarget; doc: CollabDoc; who: Who | null }) {
  const change = useCollabChange(target.type, target.id)
  const toast = useToast()
  const [ask, confirmDialog] = useConfirm()
  const [body, setBody] = useState('')
  const [anchor, setAnchor] = useState('')
  const [showResolved, setShowResolved] = useState(false)
  const fail = (e: Error) => toast.error('Could not save the comment', { description: e.message })

  const open = doc.comments.filter((c) => !c.resolved)
  const resolved = doc.comments.filter((c) => c.resolved)
  const shown = showResolved ? doc.comments : open

  const post = () => {
    if (!who || !body.trim()) return
    change.mutate((d) => addComment(d, who, body, Date.now(), anchor), { onSuccess: () => { setBody(''); setAnchor('') }, onError: fail })
  }

  return (
    <div className="space-y-4">
      <form onSubmit={(e) => { e.preventDefault(); post() }} className="space-y-2">
        <textarea
          className={TEXTAREA}
          rows={3}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') post() }}
          placeholder={who ? `Comment on this ${target.noun}…` : 'Sign in to comment'}
          disabled={!who}
          aria-label="New comment"
        />
        <div className="flex items-center gap-2">
          {target.anchors?.length ? (
            <select className={cn(INPUT, 'max-w-[55%]')} value={anchor} onChange={(e) => setAnchor(e.target.value)} aria-label="About">
              <option value="">About the whole {target.noun}</option>
              {target.anchors.map((a) => <option key={a} value={a}>{a}</option>)}
            </select>
          ) : null}
          <span className="flex-1" />
          <Button type="submit" size="sm" variant="primary" disabled={!who || !body.trim() || change.isPending}>Comment</Button>
        </div>
      </form>

      {doc.comments.length === 0 ? (
        <EmptyState compact bare icon={<ChatGlyph size={22} />} title="No comments yet" description={`Ask a question or leave feedback — everyone who can open this ${target.noun} sees it.`} />
      ) : (
        <>
          {resolved.length ? (
            <div className="flex items-center justify-between text-xs text-content-muted">
              <span>{open.length} open · {resolved.length} resolved</span>
              <button type="button" className="font-medium text-brand-600 hover:underline dark:text-brand-400" onClick={() => setShowResolved((v) => !v)}>
                {showResolved ? 'Hide resolved' : 'Show resolved'}
              </button>
            </div>
          ) : null}
          {shown.length === 0 ? <p className="py-6 text-center text-sm text-content-muted">Every comment is resolved.</p> : null}
          <ul className="space-y-3">
            {shown.map((c) => (
              <Thread
                key={c.id}
                c={c}
                who={who}
                busy={change.isPending}
                onReply={(text) => who && change.mutate((d) => addReply(d, c.id, who, text, Date.now()), { onError: fail })}
                onResolve={(v) => who && change.mutate((d) => setResolved(d, c.id, v, who), { onError: fail })}
                onRemove={(replyId) =>
                  ask({
                    title: replyId ? 'Delete this reply?' : 'Delete this comment?',
                    description: replyId ? undefined : 'Its replies go with it.',
                    confirmLabel: 'Delete',
                    onConfirm: () => change.mutate((d) => removeComment(d, c.id, replyId), { onError: fail }),
                  })}
              />
            ))}
          </ul>
        </>
      )}
      {confirmDialog}
    </div>
  )
}

function Thread({ c, who, busy, onReply, onResolve, onRemove }: { c: CommentThread; who: Who | null; busy: boolean; onReply(text: string): void; onResolve(v: boolean): void; onRemove(replyId?: string): void }) {
  const [reply, setReply] = useState('')
  const [replying, setReplying] = useState(false)
  const link = 'text-xs font-medium text-content-muted hover:text-content'
  return (
    <li className={cn('rounded-lg border border-edge-default bg-surface-raised p-3', c.resolved && 'opacity-70')}>
      <Entry by={c.by} at={c.at} body={c.body} anchor={c.anchor} resolvedBy={c.resolved ? c.resolvedBy : undefined} />
      {c.replies?.length ? (
        <ul className="mt-2.5 space-y-2.5 border-l border-edge-default pl-3">
          {c.replies.map((r) => (
            <li key={r.id}>
              <Entry by={r.by} at={r.at} body={r.body} />
              {canRemove(r, who) ? <button type="button" className={cn(link, 'mt-0.5')} onClick={() => onRemove(r.id)}>Delete</button> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {replying ? (
        <form
          className="mt-2.5 space-y-2"
          onSubmit={(e) => {
            e.preventDefault()
            if (!reply.trim()) return
            onReply(reply)
            setReply('')
            setReplying(false)
          }}
        >
          <textarea className={TEXTAREA} rows={2} autoFocus value={reply} onChange={(e) => setReply(e.target.value)} placeholder="Reply…" aria-label="Reply" />
          <div className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => setReplying(false)}>Cancel</Button>
            <Button type="submit" size="sm" variant="primary" disabled={!reply.trim() || busy}>Reply</Button>
          </div>
        </form>
      ) : who ? (
        <div className="mt-2 flex items-center gap-3">
          <button type="button" className={link} onClick={() => setReplying(true)}>Reply</button>
          <button type="button" className={link} onClick={() => onResolve(!c.resolved)}>{c.resolved ? 'Reopen' : 'Resolve'}</button>
          {canRemove(c, who) ? <button type="button" className={link} onClick={() => onRemove()}>Delete</button> : null}
        </div>
      ) : null}
    </li>
  )
}

function Entry({ by, at, body, anchor, resolvedBy }: { by: string; at: string; body: string; anchor?: string; resolvedBy?: string }) {
  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
        <span className="font-semibold text-content">{by}</span>
        <span className="text-content-subtle" title={new Date(at).toLocaleString()}>{formatRelative(at)}</span>
        {anchor ? <span className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[10.5px] text-content-muted">{anchor}</span> : null}
        {resolvedBy ? <span className="text-emerald-700 dark:text-emerald-400">Resolved by {resolvedBy}</span> : null}
      </div>
      <p className="mt-1 whitespace-pre-wrap break-words text-sm text-content">{body}</p>
    </div>
  )
}

/* ───────────────────────────── history ───────────────────────────── */

function History({ target, doc, who }: { target: CollabTarget; doc: CollabDoc; who: Who | null }) {
  const save = useSaveVersion(target.type, target.id)
  const toast = useToast()
  const [ask, confirmDialog] = useConfirm()
  const [label, setLabel] = useState('')
  const [sel, setSel] = useState<number | null>(null)
  const versions = useMemo(() => [...doc.versions].sort((a, b) => b.v - a.v), [doc.versions])
  const content = useVersionContent(target.type, target.id, sel)
  const current = useMemo(() => (sel != null ? target.snapshot?.() ?? '' : ''), [sel, target])
  const diff = useMemo(() => (content.data != null ? lineDiff(content.data, current) : []), [content.data, current])
  const changed = diff.filter((l) => l.op !== ' ').length

  const saveNow = () => {
    if (!who || !target.snapshot) return
    save.mutate({ who, content: target.snapshot(), label }, {
      onSuccess: (v) => { setLabel(''); toast.success(`Saved as version ${v}`) },
      onError: (e) => toast.error('Could not save the version', { description: e.message }),
    })
  }

  const restore = () => {
    const saved = content.data
    const v = sel
    if (saved == null || !target.onRestore) return
    ask({
      title: `Restore version ${v}?`,
      description: `The ${target.noun} goes back to how it was then. Save a version first if you want to keep what is there now.`,
      confirmLabel: 'Restore',
      danger: false,
      onConfirm: async () => {
        try {
          await target.onRestore?.(saved)
          toast.success(`Version ${v} restored`)
          setSel(null)
        } catch (e) {
          toast.error('Could not restore the version', { description: (e as Error).message })
        }
      },
    })
  }

  return (
    <div className="space-y-4">
      <form onSubmit={(e) => { e.preventDefault(); saveNow() }} className="flex items-center gap-2">
        <input className={INPUT} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Name this version (optional)" aria-label="Version name" maxLength={80} />
        <Button type="submit" size="sm" variant="primary" disabled={!who || save.isPending}>Save version</Button>
      </form>

      {versions.length === 0 ? (
        <EmptyState compact bare icon={<Icon name="history" size={22} />} title="No saved versions" description={`Save a version before a big change — you can compare it with the ${target.noun} later and put it back.`} />
      ) : (
        <ul className="divide-y divide-edge-default rounded-lg border border-edge-default bg-surface-raised">
          {versions.map((v) => (
            <li key={v.v}>
              <button
                type="button"
                onClick={() => setSel(sel === v.v ? null : v.v)}
                aria-expanded={sel === v.v}
                className={cn('flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-surface-hover', sel === v.v && 'bg-surface-hover')}
              >
                <span className="w-9 shrink-0 font-mono text-xs text-content-muted">v{v.v}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm text-content">{v.label || 'Saved version'}</span>
                  <span className="block text-xs text-content-muted">{v.by} · {formatRelative(v.at)}</span>
                </span>
              </button>
              {sel === v.v ? (
                <div className="border-t border-edge-default px-3 py-3">
                  {content.isLoading ? (
                    <div className="h-24 animate-pulse rounded bg-surface-sunken" />
                  ) : content.data == null ? (
                    <p className="text-sm text-content-muted">This version’s content is no longer stored.</p>
                  ) : (
                    <>
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <span className="text-xs text-content-muted">{changed === 0 ? `Same as the ${target.noun} now` : `${changed} line${changed === 1 ? '' : 's'} differ from the ${target.noun} now`}</span>
                        {target.onRestore && changed > 0 ? <Button size="sm" onClick={restore}>Restore</Button> : null}
                      </div>
                      {changed > 0 ? (
                        <pre className="max-h-72 overflow-auto rounded-md bg-surface-sunken p-2 font-mono text-[11.5px] leading-5">
                          {diff.map((l, i) => (
                            <div
                              key={i}
                              className={l.op === '+' ? 'bg-emerald-500/10 text-emerald-800 dark:text-emerald-300' : l.op === '-' ? 'bg-rose-500/10 text-rose-800 dark:text-rose-300' : 'text-content-muted'}
                            >
                              {l.op === ' ' ? ' ' : l.op === '+' ? '+' : '−'} {l.text}
                            </div>
                          ))}
                        </pre>
                      ) : null}
                      {changed > 0 ? <p className="mt-1.5 text-[11px] text-content-subtle">− in this version · + in the {target.noun} now</p> : null}
                    </>
                  )}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {confirmDialog}
    </div>
  )
}

/* ───────────────────────────── review ───────────────────────────── */

function Review({ target, doc, who }: { target: CollabTarget; doc: CollabDoc; who: Who | null }) {
  const change = useCollabChange(target.type, target.id)
  const { notify } = useNotifyOrg()
  const toast = useToast()
  const [note, setNote] = useState('')
  const state = doc.review?.state ?? 'draft'
  const open = summarise(doc).open
  const mine = !!who && doc.review?.requestedBy === who.name
  const fail = (e: Error) => toast.error('Could not update the review', { description: e.message })

  const request = () => {
    if (!who) return
    change.mutate((d) => requestReview(d, who, Date.now(), note), {
      onSuccess: () => {
        setNote('')
        toast.success('Review requested')
        void notify({ title: `Review requested: ${target.title}`, description: `${who.name} asked for a review of this ${target.noun}.`, href: target.href, key: `design-review:${target.type}.${target.id}` })
      },
      onError: fail,
    })
  }
  const decide = (next: 'approved' | 'changes-requested' | 'draft') => {
    if (!who) return
    change.mutate((d) => decideReview(d, who, next, Date.now(), note), {
      onSuccess: () => {
        setNote('')
        toast.success(next === 'approved' ? 'Approved' : next === 'changes-requested' ? 'Changes requested' : 'Back to draft')
        if (next !== 'draft') void notify({ title: `${next === 'approved' ? 'Approved' : 'Changes requested'}: ${target.title}`, description: `${who.name} reviewed this ${target.noun}.`, href: target.href, kind: next === 'approved' ? 'success' : 'warning', key: `design-review:${target.type}.${target.id}` })
      },
      onError: fail,
    })
  }

  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-edge-default bg-surface-raised p-3">
        <div className="flex items-center gap-2">
          <ReviewBadge review={doc.review} />
          <span className="text-sm text-content">
            {state === 'draft' ? `This ${target.noun} has not been sent for review.`
              : state === 'in-review' ? `${doc.review?.requestedBy ?? 'Someone'} asked for a review ${doc.review?.requestedAt ? formatRelative(doc.review.requestedAt) : ''}.`
              : `${doc.review?.decidedBy ?? 'Someone'} ${state === 'approved' ? 'approved it' : 'asked for changes'} ${doc.review?.decidedAt ? formatRelative(doc.review.decidedAt) : ''}.`}
          </span>
        </div>
        {doc.review?.note ? <p className="mt-2 whitespace-pre-wrap text-sm text-content-muted">{doc.review.note}</p> : null}
        {state === 'in-review' && open ? <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">{open} comment{open === 1 ? ' is' : 's are'} still open.</p> : null}
      </div>

      {who ? (
        <div className="space-y-2">
          <textarea className={TEXTAREA} rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder={state === 'in-review' ? 'Note for the author (optional)' : 'What should reviewers look at? (optional)'} aria-label="Review note" maxLength={500} />
          <div className="flex flex-wrap justify-end gap-2">
            {state === 'in-review' ? (
              <>
                <Button size="sm" variant="ghost" disabled={change.isPending} onClick={() => decide('draft')}>Withdraw</Button>
                <Button size="sm" disabled={change.isPending || mine} title={mine ? 'Someone other than the requester decides a review' : undefined} onClick={() => decide('changes-requested')}>Request changes</Button>
                <Button size="sm" variant="primary" disabled={change.isPending || mine} title={mine ? 'Someone other than the requester decides a review' : undefined} onClick={() => decide('approved')}>Approve</Button>
              </>
            ) : (
              <>
                {state !== 'draft' ? <Button size="sm" variant="ghost" disabled={change.isPending} onClick={() => decide('draft')}>Back to draft</Button> : null}
                <Button size="sm" variant="primary" disabled={change.isPending} onClick={request}>{state === 'draft' ? 'Request review' : 'Request review again'}</Button>
              </>
            )}
          </div>
        </div>
      ) : null}

      {doc.reviewLog?.length ? (
        <div>
          <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-content-subtle">Activity</h4>
          <ul className="space-y-1.5">
            {[...doc.reviewLog].reverse().map((e, i) => (
              <li key={i} className="text-sm text-content-muted">
                <span className="font-medium text-content">{e.by}</span>{' '}
                {e.state === 'in-review' ? 'requested a review' : e.state === 'approved' ? 'approved' : e.state === 'changes-requested' ? 'requested changes' : 'moved it back to draft'}
                <span className="text-content-subtle"> · {formatRelative(e.at)}</span>
                {e.note ? <span className="block whitespace-pre-wrap text-xs">{e.note}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}
