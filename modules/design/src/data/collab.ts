/**
 * Collaboration for every Design artefact — comments, saved versions and a
 * review round — kept beside the artefact, not inside it, so an autosave of a
 * diagram never overwrites a comment made meanwhile.
 *
 *   design.collab    one document per artefact, id `<type>.<artefact id>`:
 *                    its comment threads, the list of saved versions and the
 *                    review state.
 *   design.version   one document per saved version, id
 *                    `<type>.<artefact id>.v<n>`: the artefact's content then.
 *
 * Everything here is pure (the hooks are in collab-store.ts): each function
 * takes the stored document and returns the next one, so a change is applied
 * to the copy just read from the store.
 */

import type { DesignReview, ReviewState } from './types.ts'

export type CollabType = 'adr' | 'diagram' | 'board' | 'persona' | 'journey' | 'wireframe' | 'api-spec' | 'tokens' | 'doc'

export const COLLAB_KIND = 'design.collab'
export const VERSION_KIND = 'design.version'

export interface Who {
  id?: string
  name: string
}

export interface CommentReply {
  id: string
  at: string
  by: string
  byId?: string
  body: string
}

export interface CommentThread extends CommentReply {
  /** What the comment is about inside the artefact — an operation, a stage, a shape. */
  anchor?: string
  resolved?: boolean
  resolvedBy?: string
  replies?: CommentReply[]
}

export interface VersionMeta {
  v: number
  at: string
  by: string
  label?: string
  /** Size of the saved content, for the list. */
  chars: number
}

export interface ReviewEvent {
  at: string
  by: string
  state: ReviewState
  note?: string
}

export interface CollabDoc {
  comments: CommentThread[]
  versions: VersionMeta[]
  review?: DesignReview
  reviewLog?: ReviewEvent[]
}

export const EMPTY_COLLAB: CollabDoc = { comments: [], versions: [] }

/** Versions kept per artefact; the oldest unlabelled ones go first. */
export const MAX_VERSIONS = 40
const MAX_BODY = 4_000

export const collabId = (type: CollabType, id: string) => `${type}.${id}`
export const versionId = (type: CollabType, id: string, v: number) => `${type}.${id}.v${v}`

const norm = (d: Partial<CollabDoc> | null | undefined): CollabDoc => ({
  comments: d?.comments ?? [],
  versions: d?.versions ?? [],
  review: d?.review,
  reviewLog: d?.reviewLog,
})

const rid = (now: number, n: number) => `c${now.toString(36)}${n.toString(36)}`

/* ───── comments ───── */

export function addComment(doc: Partial<CollabDoc> | null | undefined, who: Who, body: string, now: number, anchor?: string): CollabDoc {
  const d = norm(doc)
  const text = body.trim().slice(0, MAX_BODY)
  if (!text) return d
  const c: CommentThread = { id: rid(now, d.comments.length), at: new Date(now).toISOString(), by: who.name, byId: who.id, body: text, ...(anchor?.trim() ? { anchor: anchor.trim().slice(0, 120) } : {}) }
  return { ...d, comments: [...d.comments, c] }
}

export function addReply(doc: Partial<CollabDoc> | null | undefined, threadId: string, who: Who, body: string, now: number): CollabDoc {
  const d = norm(doc)
  const text = body.trim().slice(0, MAX_BODY)
  if (!text) return d
  return {
    ...d,
    comments: d.comments.map((c) => (c.id !== threadId ? c : {
      ...c,
      // An answer re-opens a resolved thread: the conversation is not over.
      resolved: false,
      resolvedBy: undefined,
      replies: [...(c.replies ?? []), { id: rid(now, (c.replies ?? []).length), at: new Date(now).toISOString(), by: who.name, byId: who.id, body: text }],
    })),
  }
}

export function setResolved(doc: Partial<CollabDoc> | null | undefined, threadId: string, resolved: boolean, who: Who): CollabDoc {
  const d = norm(doc)
  return { ...d, comments: d.comments.map((c) => (c.id === threadId ? { ...c, resolved, resolvedBy: resolved ? who.name : undefined } : c)) }
}

/** Remove a thread or one reply. Only its author may (checked by `canRemove`). */
export function removeComment(doc: Partial<CollabDoc> | null | undefined, threadId: string, replyId?: string): CollabDoc {
  const d = norm(doc)
  if (!replyId) return { ...d, comments: d.comments.filter((c) => c.id !== threadId) }
  return { ...d, comments: d.comments.map((c) => (c.id === threadId ? { ...c, replies: (c.replies ?? []).filter((r) => r.id !== replyId) } : c)) }
}

export function canRemove(c: CommentReply, who: Who | null | undefined): boolean {
  if (!who) return false
  return c.byId ? c.byId === who.id : c.by === who.name
}

/* ───── versions ───── */

/** Record a saved version; returns the document and the number given to it. */
export function addVersion(doc: Partial<CollabDoc> | null | undefined, who: Who, content: string, now: number, label?: string): { doc: CollabDoc; v: number; dropped: number[] } {
  const d = norm(doc)
  const v = d.versions.reduce((m, x) => Math.max(m, x.v), 0) + 1
  let versions = [...d.versions, { v, at: new Date(now).toISOString(), by: who.name, chars: content.length, ...(label?.trim() ? { label: label.trim().slice(0, 80) } : {}) }]
  const dropped: number[] = []
  while (versions.length > MAX_VERSIONS) {
    // Named versions are the ones people chose to keep.
    const i = versions.findIndex((x) => !x.label)
    const [gone] = versions.splice(i < 0 ? 0 : i, 1)
    dropped.push(gone.v)
    versions = [...versions]
  }
  return { doc: { ...d, versions }, v, dropped }
}

/* ───── review ───── */

export function requestReview(doc: Partial<CollabDoc> | null | undefined, who: Who, now: number, note?: string): CollabDoc {
  const d = norm(doc)
  const at = new Date(now).toISOString()
  const n = note?.trim().slice(0, 500) || undefined
  return { ...d, review: { state: 'in-review', requestedBy: who.name, requestedAt: at, note: n }, reviewLog: [...(d.reviewLog ?? []), { at, by: who.name, state: 'in-review' as const, note: n }].slice(-30) }
}

/** Approve, ask for changes, or take it back to draft. A review is decided by someone other than who asked. */
export function decideReview(doc: Partial<CollabDoc> | null | undefined, who: Who, state: Exclude<ReviewState, 'in-review'>, now: number, note?: string): CollabDoc | { error: string } {
  const d = norm(doc)
  if (state !== 'draft') {
    if (d.review?.state !== 'in-review') return { error: 'There is no open review to decide.' }
    if (d.review.requestedBy === who.name) return { error: 'Someone other than the requester decides a review.' }
  }
  const at = new Date(now).toISOString()
  const n = note?.trim().slice(0, 500) || undefined
  const review: DesignReview = state === 'draft'
    ? { state: 'draft' }
    : { ...d.review, state, decidedBy: who.name, decidedAt: at, note: n ?? d.review?.note }
  return { ...d, review, reviewLog: [...(d.reviewLog ?? []), { at, by: who.name, state, note: n }].slice(-30) }
}

/* ───── summary ───── */

export interface CollabSummary {
  open: number
  comments: number
  versions: number
  state: ReviewState
}

export function summarise(doc: Partial<CollabDoc> | null | undefined): CollabSummary {
  const d = norm(doc)
  return {
    open: d.comments.filter((c) => !c.resolved).length,
    comments: d.comments.reduce((n, c) => n + 1 + (c.replies?.length ?? 0), 0),
    versions: d.versions.length,
    state: d.review?.state ?? 'draft',
  }
}

/** `<type>.<artefact id>` → its parts (artefact ids may themselves contain dots). */
export function parseCollabId(id: string): { type: CollabType; id: string } | null {
  const i = id.indexOf('.')
  if (i <= 0) return null
  return { type: id.slice(0, i) as CollabType, id: id.slice(i + 1) }
}
