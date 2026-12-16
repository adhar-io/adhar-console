/**
 * Spec documents — requirements, technical designs, RFCs and UX specs written
 * in Markdown. Pure helpers: templates, Markdown in and out, outline and how
 * much of a document is still an empty heading.
 */

export type SpecDocStatus = 'draft' | 'in-review' | 'approved' | 'changes-requested'

export interface SpecDocument {
  id: string
  title: string
  /** Template it started from (see DOC_TEMPLATES). */
  template: string
  body: string
  tags: string[]
  created_at: string
  updated_at: string
  updated_by?: string
  project?: string
  team?: string
}

export interface DocTemplate {
  id: string
  label: string
  description: string
  body: string
}

const sections = (...names: (string | [string, string])[]) =>
  names.map((n) => (typeof n === 'string' ? `## ${n}\n\n` : `## ${n[0]}\n\n${n[1]}\n\n`)).join('').trimEnd() + '\n'

export const DOC_TEMPLATES: DocTemplate[] = [
  {
    id: 'prd',
    label: 'Product requirements',
    description: 'The problem, who has it, what done looks like, and what is out of scope.',
    body: sections(
      'Problem',
      'Users and needs',
      'Goals',
      'Non-goals',
      ['Requirements', '| # | Requirement | Priority | Notes |\n|---|---|---|---|\n| 1 |  | Must |  |'],
      'User flows',
      'Success measures',
      'Risks and open questions',
      'Rollout',
    ),
  },
  {
    id: 'tdd',
    label: 'Technical design',
    description: 'Architecture, interfaces, data, and how it is rolled out and operated.',
    body: sections(
      'Summary',
      'Context',
      'Goals and non-goals',
      ['Architecture', '```mermaid\nflowchart LR\n  client --> service --> store\n```'],
      'Interfaces and APIs',
      'Data model',
      'Security and privacy',
      'Performance and capacity',
      'Observability',
      'Rollout and rollback',
      'Alternatives considered',
      'Open questions',
    ),
  },
  {
    id: 'rfc',
    label: 'RFC',
    description: 'A proposal for others to comment on before it is decided.',
    body: sections('Summary', 'Motivation', 'Proposal', 'Drawbacks', 'Alternatives', 'Unresolved questions', 'Decision'),
  },
  {
    id: 'ux',
    label: 'UX specification',
    description: 'Screens, states, content and accessibility for a feature.',
    body: sections(
      'Overview',
      'Users and scenarios',
      'Information architecture',
      ['Screens', '| Screen | Purpose | Entry points |\n|---|---|---|\n|  |  |  |'],
      ['States', '- Empty\n- Loading\n- Error\n- Success'],
      'Content and tone',
      'Accessibility',
      'Responsive behaviour',
      'Analytics events',
      'Open questions',
    ),
  },
  {
    id: 'nfr',
    label: 'Non-functional requirements',
    description: 'Availability, performance, security and compliance targets.',
    body: sections(
      ['Availability', '| Target | Measure | How it is verified |\n|---|---|---|\n|  |  |  |'],
      'Performance',
      'Scalability',
      'Security',
      'Privacy and compliance',
      'Operability',
      'Disaster recovery',
    ),
  },
  { id: 'blank', label: 'Blank', description: 'An empty Markdown document.', body: '' },
]

export const templateLabel = (id: string) => DOC_TEMPLATES.find((t) => t.id === id)?.label ?? 'Document'

/* ───── Markdown in and out ───── */

const cleanTitle = (s: string) => s.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim()

/** A Markdown file as a document: its first `# ` heading is the title, the rest the body. */
export function docFromMarkdown(text: string, fileName = ''): { title: string; body: string } {
  let src = text.replace(/\r\n?/g, '\n')
  // Front matter is repository metadata, not prose.
  let fmTitle = ''
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(src)
  if (fm) {
    fmTitle = /^title:\s*["']?(.+?)["']?\s*$/m.exec(fm[1])?.[1] ?? ''
    src = src.slice(fm[0].length)
  }
  const h1 = /^[ \t]*#[ \t]+(.+?)[ \t]*#*[ \t]*$/m.exec(src)
  const before = h1 ? src.slice(0, h1.index).trim() : 'x'
  if (h1 && !before) {
    return { title: h1[1].trim(), body: src.slice(h1.index + h1[0].length).replace(/^\n+/, '').trimEnd() + '\n' }
  }
  const fromFile = cleanTitle(fileName.replace(/\.[^.]+$/, ''))
  const title = fmTitle || (fromFile ? fromFile.replace(/^./, (c) => c.toUpperCase()) : 'Imported document')
  return { title, body: src.trim() ? src.trim() + '\n' : '' }
}

export function docToMarkdown(d: Pick<SpecDocument, 'title' | 'body'>): string {
  return `# ${d.title.trim() || 'Untitled'}\n\n${d.body.trimEnd()}\n`
}

export function docFileName(title: string): string {
  const slug = title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80)
  return `${slug || 'document'}.md`
}

/* ───── outline ───── */

export interface OutlineItem {
  level: number
  text: string
  /** 1-based line of the heading in the body. */
  line: number
  /** No text between this heading and the next one of the same or higher level. */
  empty: boolean
}

export function docOutline(body: string): OutlineItem[] {
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  const heads: OutlineItem[] = []
  let fence: string | null = null
  const content: number[] = []
  lines.forEach((raw, i) => {
    const f = /^[ \t]*(```|~~~)/.exec(raw)
    if (f) {
      if (!fence) fence = f[1]
      else if (fence === f[1]) fence = null
      if (heads.length) content[heads.length - 1]++
      return
    }
    const h = fence ? null : /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(raw)
    if (h) {
      heads.push({ level: h[1].length, text: h[2], line: i + 1, empty: true })
      content.push(0)
    } else if (heads.length && raw.trim() && !/^<!--.*-->$/.test(raw.trim())) {
      content[heads.length - 1]++
    }
  })
  // A heading is filled when it, or any heading nested under it, has text.
  for (let i = heads.length - 1; i >= 0; i--) {
    let filled = content[i] > 0
    for (let j = i + 1; j < heads.length && heads[j].level > heads[i].level; j++) filled ||= !heads[j].empty
    heads[i].empty = !filled
  }
  return heads
}

/** Sections written out of sections present, counted on the document's top heading level. */
export function docProgress(body: string): { done: number; total: number } {
  const o = docOutline(body)
  if (!o.length) return { done: 0, total: 0 }
  const top = Math.min(...o.map((h) => h.level))
  const tops = o.filter((h) => h.level === top)
  return { done: tops.filter((h) => !h.empty).length, total: tops.length }
}

export function docWordCount(body: string): number {
  return (body.replace(/```[\s\S]*?```/g, ' ').match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? []).length
}

export function docMatches(d: SpecDocument, q: string): boolean {
  const n = q.trim().toLowerCase()
  if (!n) return true
  return d.title.toLowerCase().includes(n) || d.tags.some((t) => t.toLowerCase().includes(n)) || d.body.toLowerCase().includes(n)
}
