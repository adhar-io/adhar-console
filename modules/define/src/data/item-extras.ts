/**
 * Console-side companions to a Plane work item, for what Plane's public API
 * does not offer (verified against Plane's API url table): reactions, hiding
 * a relation, an archive ledger, drafts, favourites and epic links. Pure
 * models; tested in `item-extras_test.ts`.
 */

/* ───── reactions (doc id = work item id) ───── */

export const REACTIONS = ['👍', '👎', '🎉', '❤️', '😄', '👀', '🚀', '🤔'] as const

/** `target` is `item` or a comment id; each emoji lists the lower-cased emails that reacted. */
export interface ReactionDoc {
  projectId: string
  issueId: string
  by: Record<string, Record<string, string[]>>
}

export function toggleReaction(doc: ReactionDoc | undefined, base: { projectId: string; issueId: string }, target: string, emoji: string, email: string): ReactionDoc {
  const me = email.toLowerCase()
  const by = { ...(doc?.by ?? {}) }
  const t = { ...(by[target] ?? {}) }
  const cur = t[emoji] ?? []
  const next = cur.includes(me) ? cur.filter((x) => x !== me) : [...cur, me]
  if (next.length) t[emoji] = next
  else delete t[emoji]
  if (Object.keys(t).length) by[target] = t
  else delete by[target]
  return { projectId: doc?.projectId ?? base.projectId, issueId: doc?.issueId ?? base.issueId, by }
}

export function reactionsOf(doc: ReactionDoc | undefined, target: string, email?: string): Array<{ emoji: string; count: number; mine: boolean; who: string[] }> {
  const t = doc?.by?.[target] ?? {}
  const me = (email ?? '').toLowerCase()
  // Keep the palette's order so chips do not jump around as people react.
  return REACTIONS.filter((e) => t[e]?.length).map((e) => ({ emoji: e, count: t[e].length, mine: !!me && t[e].includes(me), who: t[e] }))
}

/* ───── attachments ───── */

export interface UploadTarget {
  id: string
  url: string
  fields: Record<string, string>
}

/** Read Plane's answer to "register an attachment": the signed form and the attachment's id. */
export function uploadTarget(raw: unknown): UploadTarget | { error: string } {
  const r = (raw ?? {}) as Record<string, unknown>
  const up = (r.upload_data ?? r.presigned_url ?? r.presigned_post) as { url?: unknown; fields?: unknown } | undefined
  const att = r.attachment as { id?: unknown } | undefined
  const id = [r.asset_id, att?.id, r.id].find((v): v is string => typeof v === 'string' && v.length > 0)
  if (!up || typeof up.url !== 'string' || !up.url) return { error: 'Plane did not return an upload address — this Plane version may not support uploads through its API.' }
  if (!id) return { error: 'Plane did not say which attachment it created.' }
  const fields: Record<string, string> = {}
  for (const [k, v] of Object.entries((up.fields ?? {}) as Record<string, unknown>)) if (typeof v === 'string') fields[k] = v
  return { id, url: up.url, fields }
}

/** Plane's own ceiling is configurable; the console refuses what would certainly be refused. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024

export function attachmentProblem(f: { name: string; size: number }): string | null {
  if (!f.size) return `${f.name} is empty.`
  if (f.size > MAX_ATTACHMENT_BYTES) return `${f.name} is larger than 25 MB.`
  return null
}

/* ───── hidden relations (doc id = work item id) ───── */

/** `type:otherIssueId` keys hidden in the console. Plane keeps the relation — its API cannot remove one. */
export interface RelationHideDoc {
  projectId: string
  hidden: string[]
}

export const relationKey = (type: string, other: string) => `${type}:${other}`

/* ───── archive ledger (doc id = work item id) ───── */

/** Items the console archived: Plane's API cannot list archived items, so the console remembers them. */
export interface ArchivedDoc {
  projectId: string
  issueId: string
  key: string
  name: string
  at: string
  by?: string
}

/* ───── drafts (server-assigned id) ───── */

export interface DraftDoc {
  projectId: string
  /** Lower-cased email: drafts are personal. */
  owner: string
  name: string
  /** Markdown, as typed in the new-item dialog. */
  description_md?: string
  priority?: string
  state?: string
  assignees?: string[]
  labels?: string[]
  estimate?: string
  start_date?: string
  target_date?: string
  cycle?: string
  module?: string
  templateId?: string
  updatedAt: string
}

export function myDrafts<T extends { data: DraftDoc }>(docs: T[], email: string | undefined, projectId?: string): T[] {
  const me = (email ?? '').toLowerCase()
  if (!me) return []
  return docs.filter((d) => d.data.owner === me && (!projectId || d.data.projectId === projectId)).sort((a, b) => b.data.updatedAt.localeCompare(a.data.updatedAt))
}

/* ───── favourites (doc id = the person's email, made store-safe) ───── */

export type FavKind = 'cycle' | 'module' | 'page'
export type FavouriteDoc = Partial<Record<FavKind, string[]>>

export const favouriteId = (email: string) => email.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'anon'

export function toggleFavourite(doc: FavouriteDoc | undefined, kind: FavKind, id: string): FavouriteDoc {
  const cur = doc?.[kind] ?? []
  return { ...(doc ?? {}), [kind]: cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id] }
}

/** Favourites first, keeping the given order otherwise. */
export function favouritesFirst<T extends { id: string }>(list: T[], fav: string[] | undefined): T[] {
  if (!fav?.length) return list
  const s = new Set(fav)
  return [...list.filter((x) => s.has(x.id)), ...list.filter((x) => !s.has(x.id))]
}

/* ───── epic links (doc id = module id) ───── */

export interface EpicLinkDoc {
  projectId: string
  links: Array<{ id: string; url: string; title?: string; by?: string; at: string }>
}

export function linkProblem(url: string): string | null {
  try {
    const u = new URL(url.trim())
    return u.protocol === 'https:' || u.protocol === 'http:' ? null : 'Use an http(s) address.'
  } catch {
    return 'That is not a web address.'
  }
}

/* ───── moving an item to another project ───── */

export interface MoveSource {
  name: string
  description_html?: string | null
  priority?: string
  start_date?: string | null
  target_date?: string | null
  assignees: string[]
  state: string
}

/**
 * The body for the copy created in the target project. Plane ids do not carry
 * across projects: the status is matched by group (else the target's default),
 * assignees are kept only if they are members there, and labels, sprint, epic
 * and parent are left behind.
 */
export function moveBody(
  src: MoveSource,
  from: { states: Array<{ id: string; group?: string }> },
  to: { states: Array<{ id: string; group?: string; default?: boolean }>; memberIds: string[] },
): { body: Record<string, unknown>; dropped: string[] } {
  const group = from.states.find((s) => s.id === src.state)?.group
  const state = to.states.find((s) => s.group === group) ?? to.states.find((s) => s.default) ?? to.states[0]
  const members = new Set(to.memberIds)
  const assignees = src.assignees.filter((a) => members.has(a))
  const dropped: string[] = []
  if (assignees.length < src.assignees.length) dropped.push(`${src.assignees.length - assignees.length} assignee${src.assignees.length - assignees.length === 1 ? '' : 's'} not in the target project`)
  return {
    body: {
      name: src.name,
      ...(src.description_html ? { description_html: src.description_html } : {}),
      priority: src.priority ?? 'none',
      ...(state ? { state: state.id } : {}),
      ...(src.start_date ? { start_date: src.start_date } : {}),
      ...(src.target_date ? { target_date: src.target_date } : {}),
      assignees,
    },
    dropped,
  }
}
