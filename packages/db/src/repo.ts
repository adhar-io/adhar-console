import { and, asc, desc, eq, gte, inArray, lt, lte, sql, type SQL } from 'drizzle-orm'
import type { Db } from './client.ts'
import { documents, notificationState, userPreferences, users } from './schema.ts'
import type { DocumentRow } from './schema.ts'

/**
 * Data-access functions for the console's own state. Thin, typed wrappers over
 * Drizzle so the API routes stay declarative and the SQL lives in one place.
 */

/**
 * Upsert the `users` row: who last WROTE console data (preferences,
 * documents, notification state), and when — the ids that `created_by` /
 * `updated_by` carry. It is not a user store and nothing reads it for
 * identity, membership or access: Keycloak is the only user store. The
 * workspace and organisation endpoints, which manage membership, no longer
 * write it; the table stays for a rollback to an older console.
 */
export async function touchUser(
  db: Db,
  user: { id: string; email: string; name: string },
): Promise<void> {
  await db
    .insert(users)
    .values({ id: user.id, email: user.email, name: user.name })
    .onConflictDoUpdate({
      target: users.id,
      set: { email: user.email, name: user.name, lastSeenAt: new Date() },
    })
}

/** Read a preference document for (user, scope). Returns null when unset. */
export async function getPreferences(
  db: Db,
  userId: string,
  scope: string,
): Promise<Record<string, unknown> | null> {
  const rows = await db
    .select({ data: userPreferences.data })
    .from(userPreferences)
    .where(and(eq(userPreferences.userId, userId), eq(userPreferences.scope, scope)))
    .limit(1)
  return rows[0]?.data ?? null
}

/**
 * Every user's preference document for one scope. For server-side sweeps that
 * must see all users at once — the organisation directory is rebuilt from
 * everyone's `organizations` registry — never for a request on one user's
 * behalf, which reads its own row with `getPreferences`.
 */
export async function listPreferencesByScope(
  db: Db,
  scope: string,
): Promise<Array<{ userId: string; data: Record<string, unknown> }>> {
  return await db
    .select({ userId: userPreferences.userId, data: userPreferences.data })
    .from(userPreferences)
    .where(eq(userPreferences.scope, scope))
}

/** Upsert a preference document for (user, scope). */
export async function setPreferences(
  db: Db,
  userId: string,
  scope: string,
  data: Record<string, unknown>,
): Promise<void> {
  await db
    .insert(userPreferences)
    .values({ userId, scope, data })
    .onConflictDoUpdate({
      target: [userPreferences.userId, userPreferences.scope],
      set: { data, updatedAt: new Date() },
    })
}

export interface NotificationStateEntry {
  notificationId: string
  read: boolean
  dismissed: boolean
}

/** All notification interaction rows for a user. */
export async function getNotificationState(
  db: Db,
  userId: string,
): Promise<NotificationStateEntry[]> {
  const rows = await db
    .select({
      notificationId: notificationState.notificationId,
      read: notificationState.read,
      dismissed: notificationState.dismissed,
    })
    .from(notificationState)
    .where(eq(notificationState.userId, userId))
  return rows
}

/** Upsert one notification's read/dismissed flags (partial update). */
export async function setNotificationState(
  db: Db,
  userId: string,
  notificationId: string,
  patch: { read?: boolean; dismissed?: boolean },
): Promise<void> {
  await db
    .insert(notificationState)
    .values({
      userId,
      notificationId,
      read: patch.read ?? false,
      dismissed: patch.dismissed ?? false,
    })
    .onConflictDoUpdate({
      target: [notificationState.userId, notificationState.notificationId],
      set: {
        ...(patch.read !== undefined ? { read: patch.read } : {}),
        ...(patch.dismissed !== undefined ? { dismissed: patch.dismissed } : {}),
        updatedAt: new Date(),
      },
    })
}

/** Bulk-set a flag across many notifications (mark-all-read / dismiss-all). */
export async function setNotificationStateBulk(
  db: Db,
  userId: string,
  ids: string[],
  patch: { read?: boolean; dismissed?: boolean },
): Promise<void> {
  if (ids.length === 0) return
  for (const id of ids) {
    await setNotificationState(db, userId, id, patch)
  }
}

/* ─────────────── generic tenant-scoped document store ─────────────── */

export interface StoredDocument {
  id: string
  data: Record<string, unknown>
  createdBy: string | null
  updatedBy: string | null
  createdAt: string
  updatedAt: string
}

function toStored(row: DocumentRow): StoredDocument {
  return {
    id: row.id,
    data: row.data,
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

/** All documents of a kind for a tenant, oldest-first (stable ordering). */
export async function listDocuments(
  db: Db,
  tenant: string,
  kind: string,
): Promise<StoredDocument[]> {
  const rows = await db
    .select()
    .from(documents)
    .where(and(eq(documents.tenant, tenant), eq(documents.kind, kind)))
    .orderBy(asc(documents.createdAt))
  return rows.map(toStored)
}

/**
 * The tenants holding at least one document of any of `kinds` — what a
 * cross-tenant migration has to visit. Distinct, in no particular order.
 */
export async function listTenantsWithKinds(db: Db, kinds: string[]): Promise<string[]> {
  if (kinds.length === 0) return []
  const rows = await db
    .selectDistinct({ tenant: documents.tenant })
    .from(documents)
    .where(inArray(documents.kind, kinds))
  return rows.map((r) => r.tenant)
}

export interface DocumentQuery {
  /** Case-insensitive substring match against the given JSON paths (`a.b.c`) OR'd together. */
  search?: { text: string; paths: string[] }
  /** Exact-match filters on JSON paths (`a.b` = value). */
  equals?: Array<{ path: string; value: string }>
  /** Prefix match on a JSON path (e.g. action starts with "team."). */
  startsWith?: Array<{ path: string; value: string }>
  /** ISO bounds on a JSON timestamp path (defaults to `created_at` when path is omitted). */
  range?: { path?: string; from?: string; to?: string }
  /** Sort by a JSON path or the row's created_at. */
  sort?: { path?: string; direction: 'asc' | 'desc' }
  limit: number
  offset: number
}

export interface DocumentPage {
  items: StoredDocument[]
  total: number
}

/** `data->'a'->>'b'` for a dotted path. */
function jsonPath(path: string): SQL {
  const parts = path.split('.').filter(Boolean)
  if (!parts.length) return sql`${documents.data}::text`
  let expr: SQL = sql`${documents.data}`
  parts.forEach((part, i) => {
    expr = i === parts.length - 1 ? sql`${expr}->>${part}` : sql`${expr}->${part}`
  })
  return expr
}

/**
 * Server-side paginated query over documents of one kind — filters, search
 * and ordering run in Postgres so a kind with millions of rows (the audit
 * trail) never gets loaded into memory. Returns the page plus the total
 * matching count for the pager.
 */
export async function queryDocuments(
  db: Db,
  tenant: string,
  kind: string,
  q: DocumentQuery,
): Promise<DocumentPage> {
  const where: SQL[] = [eq(documents.tenant, tenant), eq(documents.kind, kind)]
  if (q.search?.text.trim()) {
    const needle = `%${q.search.text.trim().replace(/[%_\\]/g, (c) => `\\${c}`)}%`
    const ors = q.search.paths.map((path) => sql`${jsonPath(path)} ILIKE ${needle}`)
    if (ors.length) where.push(sql`(${sql.join(ors, sql` OR `)})`)
  }
  for (const f of q.equals ?? []) where.push(sql`${jsonPath(f.path)} = ${f.value}`)
  for (const f of q.startsWith ?? []) {
    const prefix = `${f.value.replace(/[%_\\]/g, (c) => `\\${c}`)}%`
    where.push(sql`${jsonPath(f.path)} ILIKE ${prefix}`)
  }
  if (q.range?.from || q.range?.to) {
    if (q.range.path) {
      if (q.range.from) where.push(sql`${jsonPath(q.range.path)} >= ${q.range.from}`)
      if (q.range.to) where.push(sql`${jsonPath(q.range.path)} <= ${q.range.to}`)
    } else {
      if (q.range.from) where.push(gte(documents.createdAt, new Date(q.range.from)))
      if (q.range.to) where.push(lte(documents.createdAt, new Date(q.range.to)))
    }
  }
  const cond = and(...where)
  const orderExpr = q.sort?.path ? jsonPath(q.sort.path) : documents.createdAt
  const order = q.sort?.direction === 'asc' ? asc(orderExpr) : desc(orderExpr)
  const [rows, counted] = await Promise.all([
    db.select().from(documents).where(cond).orderBy(order, desc(documents.createdAt)).limit(q.limit).offset(q.offset),
    db.select({ n: sql<number>`count(*)::int` }).from(documents).where(cond),
  ])
  return { items: rows.map(toStored), total: counted[0]?.n ?? 0 }
}

/** One document by (tenant, kind, id). Null when absent. */
export async function getDocument(
  db: Db,
  tenant: string,
  kind: string,
  id: string,
): Promise<StoredDocument | null> {
  const rows = await db
    .select()
    .from(documents)
    .where(and(eq(documents.tenant, tenant), eq(documents.kind, kind), eq(documents.id, id)))
    .limit(1)
  return rows[0] ? toStored(rows[0]) : null
}

/** Upsert a document. Preserves createdBy/createdAt on update. */
export async function putDocument(
  db: Db,
  tenant: string,
  kind: string,
  id: string,
  data: Record<string, unknown>,
  userId: string,
): Promise<StoredDocument> {
  const rows = await db
    .insert(documents)
    .values({ tenant, kind, id, data, createdBy: userId, updatedBy: userId })
    .onConflictDoUpdate({
      target: [documents.tenant, documents.kind, documents.id],
      set: { data, updatedBy: userId, updatedAt: new Date() },
    })
    .returning()
  return toStored(rows[0])
}

/**
 * Insert a document only if (tenant, kind, id) is free. True when this call
 * wrote it, false when one already existed (and was left untouched) — an
 * atomic claim: of any number of concurrent callers with the same id, across
 * processes, exactly one gets true. The automation engine claims each
 * (rule, event) firing this way so it acts once.
 */
export async function insertDocumentIfAbsent(
  db: Db,
  tenant: string,
  kind: string,
  id: string,
  data: Record<string, unknown>,
  userId: string,
): Promise<boolean> {
  const rows = await db
    .insert(documents)
    .values({ tenant, kind, id, data, createdBy: userId, updatedBy: userId })
    .onConflictDoNothing({ target: [documents.tenant, documents.kind, documents.id] })
    .returning({ id: documents.id })
  return rows.length > 0
}

/**
 * Merge `patch` into an EXISTING document's top-level keys in one statement
 * (`data = data || patch`), leaving every other key as the row holds it NOW —
 * not as some earlier read of it did. Two writers changing different keys of
 * one document (a revocation and a redemption of the same invitation) cannot
 * undo each other this way; a get-then-putDocument can, because the second
 * put writes back the whole stale copy.
 *
 * `unlessSet`: write only while that top-level key is absent (first writer
 * wins, e.g. `revokedAt`). Returns the document after the write, or null when
 * there is no such document or the guard held it back.
 */
export async function mergeDocument(
  db: Db,
  tenant: string,
  kind: string,
  id: string,
  patch: Record<string, unknown>,
  userId: string,
  opts: { unlessSet?: string } = {},
): Promise<StoredDocument | null> {
  const rows = await db
    .update(documents)
    .set({ data: sql`${documents.data} || ${JSON.stringify(patch)}::jsonb`, updatedBy: userId, updatedAt: new Date() })
    .where(and(
      eq(documents.tenant, tenant),
      eq(documents.kind, kind),
      eq(documents.id, id),
      ...(opts.unlessSet ? [sql`NOT (${documents.data} ? ${opts.unlessSet}::text)`] : []),
    ))
    .returning()
  return rows[0] ? toStored(rows[0]) : null
}

/**
 * Append `item` to the array at top-level key `key` of an EXISTING document,
 * in one statement — the array as the row holds it now, every other key
 * untouched (see `mergeDocument`). A missing or non-array value starts a new
 * array. Null when there is no such document.
 */
export async function appendToDocumentArray(
  db: Db,
  tenant: string,
  kind: string,
  id: string,
  key: string,
  item: unknown,
  userId: string,
): Promise<StoredDocument | null> {
  const current = sql`${documents.data} -> ${key}::text`
  const rows = await db
    .update(documents)
    .set({
      data: sql`jsonb_set(${documents.data}, ARRAY[${key}::text], (CASE WHEN jsonb_typeof(${current}) = 'array' THEN ${current} ELSE '[]'::jsonb END) || jsonb_build_array(${JSON.stringify(item)}::jsonb))`,
      updatedBy: userId,
      updatedAt: new Date(),
    })
    .where(and(eq(documents.tenant, tenant), eq(documents.kind, kind), eq(documents.id, id)))
    .returning()
  return rows[0] ? toStored(rows[0]) : null
}

export interface DocumentSummary {
  id: string
  createdAt: string
  updatedAt: string
  /** The requested top-level `data` keys, as stored (absent keys are null). */
  fields: Record<string, unknown>
}

/**
 * The newest documents of a kind WITHOUT their bodies — id, timestamps and a
 * handful of top-level `data` keys — newest `updated_at` first. For kinds whose
 * documents are large (an AI conversation carries its whole transcript), where
 * a listing must not pull every body out of Postgres.
 */
export async function listDocumentSummaries(
  db: Db,
  tenant: string,
  kind: string,
  opts: { fields: string[]; limit: number },
): Promise<DocumentSummary[]> {
  const pairs = opts.fields.map((f) => sql`${f}::text, ${documents.data}->(${f}::text)`)
  const picked = pairs.length
    ? sql<Record<string, unknown>>`jsonb_build_object(${sql.join(pairs, sql`, `)})`
    : sql<Record<string, unknown>>`'{}'::jsonb`
  const rows = await db
    .select({ id: documents.id, createdAt: documents.createdAt, updatedAt: documents.updatedAt, fields: picked })
    .from(documents)
    .where(and(eq(documents.tenant, tenant), eq(documents.kind, kind)))
    .orderBy(desc(documents.updatedAt))
    .limit(opts.limit)
  return rows.map((r) => ({
    id: r.id,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    fields: r.fields ?? {},
  }))
}

/** Delete several documents of one kind. Returns how many rows went. */
export async function deleteDocuments(
  db: Db,
  tenant: string,
  kind: string,
  ids: string[],
): Promise<number> {
  if (ids.length === 0) return 0
  const rows = await db
    .delete(documents)
    .where(and(eq(documents.tenant, tenant), eq(documents.kind, kind), inArray(documents.id, ids)))
    .returning({ id: documents.id })
  return rows.length
}

/**
 * Retention sweep: delete every document of a kind last written (`updated`)
 * or created (`created`) before `before`. Returns how many rows went.
 */
export async function deleteDocumentsBefore(
  db: Db,
  tenant: string,
  kind: string,
  before: Date,
  column: 'created' | 'updated' = 'updated',
): Promise<number> {
  const col = column === 'created' ? documents.createdAt : documents.updatedAt
  const rows = await db
    .delete(documents)
    .where(and(eq(documents.tenant, tenant), eq(documents.kind, kind), lt(col, before)))
    .returning({ id: documents.id })
  return rows.length
}

/** Delete a document. Returns true when a row was removed. */
export async function deleteDocument(
  db: Db,
  tenant: string,
  kind: string,
  id: string,
): Promise<boolean> {
  const rows = await db
    .delete(documents)
    .where(and(eq(documents.tenant, tenant), eq(documents.kind, kind), eq(documents.id, id)))
    .returning({ id: documents.id })
  return rows.length > 0
}
