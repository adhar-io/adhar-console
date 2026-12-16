/**
 * CSV import for work items: read the file, match its columns, and resolve
 * names (status, people, labels, sprint, epic) against the project. Pure —
 * the Issues view runs the resulting plan against Plane.
 *
 * It reads what the console's own CSV export writes, and the usual headers of
 * a Jira or spreadsheet export (Summary, Issue Type is ignored, Story Points…).
 */

/* ───── CSV ───── */

/** RFC 4180 parser: quoted fields, doubled quotes, newlines inside quotes; `,` `;` or tab separated. */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^﻿/, '')
  // The separator is whichever of , ; TAB the header line uses most (outside quotes).
  const firstLine = src.split(/\r?\n/, 1)[0] ?? ''
  let inQ = false
  const counts: Record<string, number> = { ',': 0, ';': 0, '\t': 0 }
  for (const ch of firstLine) {
    if (ch === '"') inQ = !inQ
    else if (!inQ && ch in counts) counts[ch]++
  }
  const sep = counts['\t'] > counts[','] && counts['\t'] >= counts[';'] ? '\t' : counts[';'] > counts[','] ? ';' : ','
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"'
          i++
        } else quoted = false
      } else cell += ch
    } else if (ch === '"' && cell === '') quoted = true
    else if (ch === sep) {
      row.push(cell)
      cell = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++
      row.push(cell)
      cell = ''
      rows.push(row)
      row = []
    } else cell += ch
  }
  if (cell !== '' || row.length) {
    row.push(cell)
    rows.push(row)
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''))
}

/* ───── columns ───── */

export type ImportField = 'title' | 'description' | 'status' | 'priority' | 'assignees' | 'labels' | 'estimate' | 'start' | 'due' | 'sprint' | 'epic'

export const IMPORT_FIELD_LABEL: Record<ImportField, string> = {
  title: 'Title', description: 'Description', status: 'Status', priority: 'Priority', assignees: 'Assignees', labels: 'Labels',
  estimate: 'Estimate', start: 'Start date', due: 'Due date', sprint: 'Sprint', epic: 'Epic',
}

const HEADERS: Record<ImportField, string[]> = {
  title: ['title', 'name', 'summary', 'subject', 'work item', 'issue'],
  description: ['description', 'details', 'body'],
  status: ['status', 'state'],
  priority: ['priority'],
  assignees: ['assignees', 'assignee', 'assigned to', 'owner'],
  labels: ['labels', 'label', 'tags'],
  estimate: ['estimate', 'est.', 'points', 'story points', 'story point estimate'],
  start: ['start', 'start date'],
  due: ['due', 'due date', 'target date', 'target'],
  sprint: ['sprint', 'cycle'],
  epic: ['epic', 'module', 'epic name', 'epic link'],
}

/** Which column holds which field, from the header row. */
export function matchColumns(header: string[]): Partial<Record<ImportField, number>> {
  const out: Partial<Record<ImportField, number>> = {}
  const norm = header.map((h) => h.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' '))
  for (const f of Object.keys(HEADERS) as ImportField[]) {
    // Aliases are in order of preference: "Title" beats "Issue" when a file has both.
    for (const alias of HEADERS[f]) {
      const i = norm.findIndex((h, idx) => h === alias && !Object.values(out).includes(idx))
      if (i >= 0) {
        out[f] = i
        break
      }
    }
  }
  return out
}

/* ───── resolving ───── */

export interface ImportContext {
  states: Array<{ id: string; name: string; group: string }>
  labels: Array<{ id: string; name: string }>
  members: Array<{ id: string; name: string; email?: string }>
  cycles: Array<{ id: string; name: string; status?: string }>
  modules: Array<{ id: string; name: string }>
}

export interface ImportRow {
  /** 1-based line among the data rows. */
  row: number
  body: {
    name: string
    description_html?: string
    state?: string
    priority?: string
    assignees?: string[]
    labels?: string[]
    estimate_point?: number
    start_date?: string
    target_date?: string
  }
  cycle?: string
  module?: string
}

export interface ImportPlan {
  rows: ImportRow[]
  /** Rows left out, with the reason. */
  skipped: Array<{ row: number; reason: string }>
  /** Values that matched nothing and were left empty: "status “QA” (3 rows)". */
  notes: string[]
  columns: Partial<Record<ImportField, number>>
  /** Header cells no field was matched to. */
  ignored: string[]
}

const PRIORITIES: Record<string, string> = {
  urgent: 'urgent', highest: 'urgent', critical: 'urgent', blocker: 'urgent', p0: 'urgent',
  high: 'high', major: 'high', p1: 'high',
  medium: 'medium', normal: 'medium', p2: 'medium',
  low: 'low', minor: 'low', lowest: 'low', trivial: 'low', p3: 'low',
  none: 'none', '': 'none',
}

/** `2026-12-16`, `16/12/2026`, `12/16/2026`, `16 Dec 2026` → `yyyy-mm-dd`; undefined when unreadable. */
export function importDay(raw: string): string | undefined {
  const s = raw.trim()
  if (!s) return undefined
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s)
  const pad = (n: number | string) => String(n).padStart(2, '0')
  const ok = (y: number, m: number, d: number) => (m >= 1 && m <= 12 && d >= 1 && d <= 31 && y > 1990 && y < 2200 ? `${y}-${pad(m)}-${pad(d)}` : undefined)
  if (iso) return ok(+iso[1], +iso[2], +iso[3])
  const dmy = /^(\d{1,2})[/.](\d{1,2})[/.](\d{4})$/.exec(s)
  if (dmy) {
    const a = +dmy[1]
    const b = +dmy[2]
    // Day first unless that cannot be (13/… cannot be a month).
    return b > 12 && a <= 12 ? ok(+dmy[3], a, b) : ok(+dmy[3], b, a)
  }
  const t = Date.parse(/\d{4}/.test(s) ? `${s} UTC` : '')
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : undefined
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const list = (s: string) => s.split(/[;,|]/).map((x) => x.trim()).filter(Boolean)
const lc = (s?: string) => (s ?? '').trim().toLowerCase()

export const MAX_IMPORT_ROWS = 200

/** Turn parsed CSV rows (header first) into the work items to create. */
export function planImport(table: string[][], ctx: ImportContext): ImportPlan {
  const header = table[0] ?? []
  const columns = matchColumns(header)
  const plan: ImportPlan = { rows: [], skipped: [], notes: [], columns, ignored: header.filter((h, i) => h.trim() && !Object.values(columns).includes(i)) }
  if (columns.title === undefined) return plan
  const misses = new Map<string, number>()
  const miss = (what: string, value: string) => misses.set(`${what} “${value}”`, (misses.get(`${what} “${value}”`) ?? 0) + 1)
  const get = (r: string[], f: ImportField) => (columns[f] === undefined ? '' : (r[columns[f]!] ?? '').trim())
  table.slice(1).forEach((r, idx) => {
    const row = idx + 1
    const name = get(r, 'title')
    if (!name) return void plan.skipped.push({ row, reason: 'no title' })
    if (plan.rows.length >= MAX_IMPORT_ROWS) return void plan.skipped.push({ row, reason: `over the ${MAX_IMPORT_ROWS}-row limit for one import` })
    const body: ImportRow['body'] = { name: name.slice(0, 255) }
    const out: ImportRow = { row, body }
    const desc = get(r, 'description')
    if (desc) body.description_html = desc.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('')
    const status = get(r, 'status')
    if (status) {
      const st = ctx.states.find((s) => lc(s.name) === lc(status)) ?? ctx.states.find((s) => lc(s.group) === lc(status))
      if (st) body.state = st.id
      else miss('status', status)
    }
    const pr = get(r, 'priority')
    if (pr) {
      const p = PRIORITIES[lc(pr)]
      if (p) body.priority = p
      else miss('priority', pr)
    }
    const people = list(get(r, 'assignees')).flatMap((who) => {
      const m = ctx.members.find((x) => lc(x.name) === lc(who) || lc(x.email) === lc(who) || lc(x.email?.split('@')[0]) === lc(who))
      if (!m) miss('assignee', who)
      return m ? [m.id] : []
    })
    if (people.length) body.assignees = [...new Set(people)]
    const labels = list(get(r, 'labels')).flatMap((l) => {
      const m = ctx.labels.find((x) => lc(x.name) === lc(l))
      if (!m) miss('label', l)
      return m ? [m.id] : []
    })
    if (labels.length) body.labels = [...new Set(labels)]
    const est = get(r, 'estimate')
    if (est) {
      const n = Number(est.replace(',', '.'))
      if (Number.isFinite(n) && n >= 0) body.estimate_point = n
      else miss('estimate', est)
    }
    for (const [f, key] of [['start', 'start_date'], ['due', 'target_date']] as const) {
      const v = get(r, f)
      if (!v) continue
      const d = importDay(v)
      if (d) body[key] = d
      else miss(f === 'start' ? 'start date' : 'due date', v)
    }
    if (body.start_date && body.target_date && body.start_date > body.target_date) {
      // Plane refuses a start after the due date; keep the due date.
      delete body.start_date
      miss('start date', 'after the due date')
    }
    const sprint = get(r, 'sprint')
    if (sprint) {
      const c = ctx.cycles.find((x) => lc(x.name) === lc(sprint))
      if (!c) miss('sprint', sprint)
      else if (c.status === 'completed') miss('sprint (already completed)', sprint)
      else out.cycle = c.id
    }
    const epic = get(r, 'epic')
    if (epic) {
      const m = ctx.modules.find((x) => lc(x.name) === lc(epic))
      if (m) out.module = m.id
      else miss('epic', epic)
    }
    plan.rows.push(out)
  })
  plan.notes = [...misses].map(([k, n]) => `${k} (${n} row${n === 1 ? '' : 's'})`)
  return plan
}

/** Plane requests an import makes: one per item, plus one per sprint and per epic used. */
export function importRequests(plan: ImportPlan): number {
  return plan.rows.length + new Set(plan.rows.map((r) => r.cycle).filter(Boolean)).size + new Set(plan.rows.map((r) => r.module).filter(Boolean)).size
}
