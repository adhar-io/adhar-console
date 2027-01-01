import type { metabase } from '@adhar/api-clients'

/**
 * Pure helpers for the SQL editor's query tabs and result filter, and for the
 * Databases page's generated SQL and table relationships (tested in
 * `bi-workbench_test.ts`).
 */

/* ─────────── query tabs ─────────── */

export interface QueryTab {
  id: string
  name: string
  sql: string
  /** The saved question this tab was opened from, if any. */
  questionId?: number
}

export const TABS_KEY = 'adhar.decide.sql-tabs'
/** A query another page wants opened (Databases → "Query table"). Read once, then removed. */
export const HANDOFF_KEY = 'adhar.decide.sql-handoff'
const MAX_TABS = 12
const MAX_SQL = 200_000

interface StorageLike {
  getItem(k: string): string | null
  setItem(k: string, v: string): void
  removeItem(k: string): void
}

const newId = () => `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`

/** "Query 3" — the lowest number no open tab is using. */
export function nextTabName(tabs: QueryTab[]): string {
  const used = new Set(tabs.map((t) => /^Query (\d+)$/.exec(t.name)?.[1]).filter(Boolean).map(Number))
  let n = 1
  while (used.has(n)) n++
  return `Query ${n}`
}

export function makeTab(tabs: QueryTab[], sql: string, name?: string): QueryTab {
  return { id: newId(), name: name?.trim() || nextTabName(tabs), sql }
}

/**
 * The tabs as last left, plus the one that was active. Falls back to a single
 * tab holding `fallbackSql` (the pre-tabs draft, or the starter text) when
 * nothing usable is stored.
 */
export function loadTabs(storage: StorageLike | undefined, fallbackSql: string): { tabs: QueryTab[]; active: string } {
  try {
    const raw = storage?.getItem(TABS_KEY)
    const parsed = raw ? (JSON.parse(raw) as { tabs?: unknown; active?: unknown }) : null
    const tabs = (Array.isArray(parsed?.tabs) ? parsed!.tabs : [])
      .filter((t): t is QueryTab => !!t && typeof (t as QueryTab).id === 'string' && typeof (t as QueryTab).name === 'string' && typeof (t as QueryTab).sql === 'string')
      .slice(0, MAX_TABS)
      .map((t) => ({ id: t.id, name: t.name.slice(0, 80), sql: t.sql, ...(typeof t.questionId === 'number' ? { questionId: t.questionId } : {}) }))
    if (tabs.length) {
      const active = typeof parsed?.active === 'string' && tabs.some((t) => t.id === parsed.active) ? parsed.active : tabs[0].id
      return { tabs, active }
    }
  } catch {
    // unreadable or blocked storage: start fresh
  }
  const first = makeTab([], fallbackSql)
  return { tabs: [first], active: first.id }
}

export function saveTabs(storage: StorageLike | undefined, tabs: QueryTab[], active: string): void {
  try {
    // A pasted dump must not fill the origin's storage quota and take every other saved setting with it.
    storage?.setItem(TABS_KEY, JSON.stringify({ tabs: tabs.slice(0, MAX_TABS).map((t) => ({ ...t, sql: t.sql.slice(0, MAX_SQL) })), active }))
  } catch {
    // quota or blocked storage: the tabs last for this visit
  }
}

/** Close a tab. The last one is never removed — it is emptied instead. */
export function closeTab(tabs: QueryTab[], id: string, active: string): { tabs: QueryTab[]; active: string } {
  const i = tabs.findIndex((t) => t.id === id)
  if (i < 0) return { tabs, active }
  if (tabs.length === 1) {
    const blank: QueryTab = { id: tabs[0].id, name: 'Query 1', sql: '' }
    return { tabs: [blank], active: blank.id }
  }
  const next = tabs.filter((t) => t.id !== id)
  return { tabs: next, active: active === id ? next[Math.min(i, next.length - 1)].id : active }
}

export const canAddTab = (tabs: QueryTab[]): boolean => tabs.length < MAX_TABS

/** Take the handed-over query, if another page left one. */
export function takeHandoff(storage: StorageLike | undefined): { sql: string; name?: string } | null {
  try {
    const raw = storage?.getItem(HANDOFF_KEY)
    if (!raw) return null
    storage?.removeItem(HANDOFF_KEY)
    const v = JSON.parse(raw) as { sql?: unknown; name?: unknown }
    return typeof v.sql === 'string' && v.sql.trim() ? { sql: v.sql, name: typeof v.name === 'string' ? v.name : undefined } : null
  } catch {
    return null
  }
}

export function leaveHandoff(storage: StorageLike | undefined, sql: string, name?: string): void {
  try {
    storage?.setItem(HANDOFF_KEY, JSON.stringify({ sql, name }))
  } catch {
    // blocked storage: the editor opens on whatever it had
  }
}

/* ─────────── result filter ─────────── */

/**
 * Rows where any cell contains every word of `q` (case-insensitive). `col:word`
 * limits a word to the column whose name starts with `col`.
 */
export function filterRows(cols: Pick<metabase.MbColumn, 'name' | 'display_name'>[], rows: metabase.MbCell[][], q: string): metabase.MbCell[][] {
  const terms = q.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!terms.length) return rows
  const names = cols.map((c) => [c.name.toLowerCase(), (c.display_name ?? '').toLowerCase()])
  const tests = terms.map((t) => {
    const m = /^([^:\s]+):(.+)$/.exec(t)
    if (m) {
      const idx = names.findIndex((n) => n.some((x) => x.startsWith(m[1])))
      if (idx >= 0) return (r: metabase.MbCell[]) => String(r[idx] ?? '').toLowerCase().includes(m[2])
    }
    return (r: metabase.MbCell[]) => r.some((c) => c != null && String(c).toLowerCase().includes(t))
  })
  return rows.filter((r) => tests.every((f) => f(r)))
}

/* ─────────── generated SQL ─────────── */

const BACKTICK_ENGINES = new Set(['mysql', 'bigquery-cloud-sdk', 'bigquery', 'databricks', 'sparksql', 'hive-like'])
const BRACKET_ENGINES = new Set(['sqlserver'])

/** An identifier as this engine wants it written; plain lower-case names are left bare. */
export function quoteIdent(engine: string | undefined, s: string): string {
  if (/^[a-z_][a-z0-9_]*$/.test(s)) return s
  if (engine && BACKTICK_ENGINES.has(engine)) return `\`${s.replace(/`/g, '``')}\``
  if (engine && BRACKET_ENGINES.has(engine)) return `[${s.replace(/]/g, ']]')}]`
  return `"${s.replace(/"/g, '""')}"`
}

export function qualifiedName(t: Pick<metabase.MbTable, 'name' | 'schema'>, engine?: string): string {
  return t.schema ? `${quoteIdent(engine, t.schema)}.${quoteIdent(engine, t.name)}` : quoteIdent(engine, t.name)
}

/** `SELECT TOP n` engines have no `LIMIT`. */
const limited = (engine: string | undefined, select: string, from: string, n: number) =>
  engine === 'sqlserver' ? `SELECT TOP ${n} ${select}\nFROM ${from}` : engine === 'oracle' ? `SELECT ${select}\nFROM ${from}\nFETCH FIRST ${n} ROWS ONLY` : `SELECT ${select}\nFROM ${from}\nLIMIT ${n}`

/** The first rows of a table. `columns: true` names every visible column instead of `*`. */
export function selectSql(t: metabase.MbTable, engine?: string, opts: { limit?: number; columns?: boolean } = {}): string {
  const fields = [...(t.fields ?? [])].filter((f) => f.visibility_type !== 'sensitive' && f.visibility_type !== 'retired').sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
  const select = opts.columns && fields.length ? `\n  ${fields.map((f) => quoteIdent(engine, f.name)).join(',\n  ')}` : '*'
  return limited(engine, select, qualifiedName(t, engine), opts.limit ?? 100)
}

export function countSql(t: Pick<metabase.MbTable, 'name' | 'schema'>, engine?: string): string {
  return `SELECT COUNT(*) AS row_count\nFROM ${qualifiedName(t, engine)}`
}

/* ─────────── relationships ─────────── */

export interface Relation {
  /** The column on this table. */
  field: string
  table: { id: number; name: string; schema?: string | null }
  /** The column on the other table. */
  otherField: string
}

/**
 * Foreign keys leaving `table` (`references`) and arriving at it
 * (`referencedBy`), from the field metadata Metabase has synced.
 */
export function relationships(tables: metabase.MbTable[], table: metabase.MbTable): { references: Relation[]; referencedBy: Relation[] } {
  const owner = new Map<number, { t: metabase.MbTable; f: metabase.MbField }>()
  for (const t of tables) for (const f of t.fields ?? []) owner.set(f.id, { t, f })
  const ref = (t: metabase.MbTable) => ({ id: t.id, name: t.name, schema: t.schema })
  const references: Relation[] = []
  for (const f of table.fields ?? []) {
    const target = f.fk_target_field_id != null ? owner.get(f.fk_target_field_id) : undefined
    if (target) references.push({ field: f.name, table: ref(target.t), otherField: target.f.name })
  }
  const mine = new Map((table.fields ?? []).map((f) => [f.id, f.name]))
  const referencedBy: Relation[] = []
  for (const t of tables) {
    if (t.id === table.id) continue
    for (const f of t.fields ?? []) {
      if (f.fk_target_field_id != null && mine.has(f.fk_target_field_id)) referencedBy.push({ field: mine.get(f.fk_target_field_id)!, table: ref(t), otherField: f.name })
    }
  }
  const by = (a: Relation, b: Relation) => a.table.name.localeCompare(b.table.name) || a.field.localeCompare(b.field)
  return { references: references.sort(by), referencedBy: referencedBy.sort(by) }
}

/** Tables under their schema, schemas and tables both in name order. */
export function groupBySchema<T extends { name: string; schema?: string | null }>(tables: T[]): Array<{ schema: string; tables: T[] }> {
  const m = new Map<string, T[]>()
  for (const t of tables) m.set(t.schema ?? '', [...(m.get(t.schema ?? '') ?? []), t])
  return [...m.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([schema, ts]) => ({ schema, tables: ts.sort((a, b) => a.name.localeCompare(b.name)) }))
}
