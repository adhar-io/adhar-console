import type { DocumentQuery } from '@adhar/db'

/**
 * Where Adhar AI keeps what it must remember server-side: each user's
 * conversation threads and the append-only audit of AI activity.
 *
 * Backed by the console's existing Postgres `documents` table (`@adhar/db`,
 * the same store as server-side sessions and the workspace audit trail), so no
 * new infrastructure and no schema migration. `openAiStore()` answers null
 * when no database is configured; callers say so (503) rather than pretend.
 *
 * The interface is deliberately the few operations the AI routes need, so the
 * tests can run the real handlers against `memoryAiStore()`.
 */

export interface AiDoc {
  id: string
  data: Record<string, unknown>
  createdBy: string | null
  updatedBy: string | null
  createdAt: string
  updatedAt: string
}

export interface AiDocSummary {
  id: string
  createdAt: string
  updatedAt: string
  fields: Record<string, unknown>
}

export interface AiStore {
  /** Newest-updated first, bodies left out: only `fields` (top-level data keys). */
  summaries(tenant: string, kind: string, fields: string[], limit: number): Promise<AiDocSummary[]>
  get(tenant: string, kind: string, id: string): Promise<AiDoc | null>
  put(tenant: string, kind: string, id: string, data: Record<string, unknown>, by: string): Promise<AiDoc>
  remove(tenant: string, kind: string, ids: string[]): Promise<number>
  /** Delete everything of a kind last updated (or created) before `before`. */
  purgeBefore(tenant: string, kind: string, before: Date, column: 'created' | 'updated'): Promise<number>
  query(tenant: string, kind: string, q: DocumentQuery): Promise<{ items: AiDoc[]; total: number }>
}

/** The Postgres-backed store, or null when no database is configured. */
export async function openAiStore(): Promise<AiStore | null> {
  const mod = await import('@adhar/db')
  const conn = await mod.getMigratedDb()
  if (!conn) return null
  return {
    summaries: async (tenant, kind, fields, limit) => await mod.listDocumentSummaries(conn, tenant, kind, { fields, limit }),
    get: (tenant, kind, id) => mod.getDocument(conn, tenant, kind, id),
    put: (tenant, kind, id, data, by) => mod.putDocument(conn, tenant, kind, id, data, by),
    remove: (tenant, kind, ids) => mod.deleteDocuments(conn, tenant, kind, ids),
    purgeBefore: (tenant, kind, before, column) => mod.deleteDocumentsBefore(conn, tenant, kind, before, column),
    query: (tenant, kind, q) => mod.queryDocuments(conn, tenant, kind, q),
  }
}

/* ─────────────────────────── in-memory (tests) ─────────────────────────── */

function pathValue(data: Record<string, unknown>, path: string): unknown {
  let node: unknown = data
  for (const part of path.split('.').filter(Boolean)) {
    node = node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined
  }
  return node
}

const asText = (v: unknown): string | undefined =>
  v === undefined || v === null ? undefined : typeof v === 'string' ? v : JSON.stringify(v)

/**
 * A process-local store with the same semantics as the Postgres one, for
 * tests. `clock` lets a test age documents for the retention checks.
 */
export function memoryAiStore(clock: () => Date = () => new Date()): AiStore & { rows: Map<string, AiDoc> } {
  const rows = new Map<string, AiDoc>()
  const key = (tenant: string, kind: string, id: string) => `${tenant}\u0000${kind}\u0000${id}`
  const of = (tenant: string, kind: string) => {
    const prefix = `${tenant}\u0000${kind}\u0000`
    return [...rows.entries()].filter(([k]) => k.startsWith(prefix))
  }
  return {
    rows,
    summaries(tenant, kind, fields, limit) {
      const list = of(tenant, kind)
        .map(([, d]) => d)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit)
        .map((d) => ({
          id: d.id,
          createdAt: d.createdAt,
          updatedAt: d.updatedAt,
          fields: Object.fromEntries(fields.map((f) => [f, d.data[f] ?? null])),
        }))
      return Promise.resolve(list)
    },
    get(tenant, kind, id) {
      const d = rows.get(key(tenant, kind, id))
      return Promise.resolve(d ? structuredClone(d) : null)
    },
    put(tenant, kind, id, data, by) {
      const now = clock().toISOString()
      const prev = rows.get(key(tenant, kind, id))
      const doc: AiDoc = {
        id,
        data: structuredClone(data),
        createdBy: prev?.createdBy ?? by,
        updatedBy: by,
        createdAt: prev?.createdAt ?? now,
        updatedAt: now,
      }
      rows.set(key(tenant, kind, id), doc)
      return Promise.resolve(structuredClone(doc))
    },
    remove(tenant, kind, ids) {
      let n = 0
      for (const id of ids) if (rows.delete(key(tenant, kind, id))) n++
      return Promise.resolve(n)
    },
    purgeBefore(tenant, kind, before, column) {
      let n = 0
      for (const [k, d] of of(tenant, kind)) {
        const at = column === 'created' ? d.createdAt : d.updatedAt
        if (at < before.toISOString() && rows.delete(k)) n++
      }
      return Promise.resolve(n)
    },
    query(tenant, kind, q) {
      let list = of(tenant, kind).map(([, d]) => d)
      for (const f of q.equals ?? []) list = list.filter((d) => asText(pathValue(d.data, f.path)) === f.value)
      for (const f of q.startsWith ?? []) {
        list = list.filter((d) => (asText(pathValue(d.data, f.path)) ?? '').toLowerCase().startsWith(f.value.toLowerCase()))
      }
      if (q.search?.text.trim()) {
        const needle = q.search.text.trim().toLowerCase()
        list = list.filter((d) => q.search!.paths.some((p) => (asText(pathValue(d.data, p)) ?? '').toLowerCase().includes(needle)))
      }
      if (q.range?.from) list = list.filter((d) => (q.range?.path ? asText(pathValue(d.data, q.range.path)) ?? '' : d.createdAt) >= q.range!.from!)
      if (q.range?.to) list = list.filter((d) => (q.range?.path ? asText(pathValue(d.data, q.range.path)) ?? '' : d.createdAt) <= q.range!.to!)
      const dir = q.sort?.direction === 'asc' ? 1 : -1
      const sortKey = (d: AiDoc) => (q.sort?.path ? asText(pathValue(d.data, q.sort.path)) ?? '' : d.createdAt)
      list.sort((a, b) => dir * sortKey(a).localeCompare(sortKey(b)))
      return Promise.resolve({ items: list.slice(q.offset, q.offset + q.limit).map((d) => structuredClone(d)), total: list.length })
    },
  }
}
