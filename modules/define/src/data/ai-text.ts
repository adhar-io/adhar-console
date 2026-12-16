/**
 * Prompts and reply parsing for Adhar AI in Define (pure; tested in
 * `ai-text_test.ts`). The model only ever sees what is passed here, and
 * nothing it writes is saved until a person applies it.
 */

export type AiTask = 'describe' | 'summary' | 'breakdown' | 'page' | 'page-improve' | 'release-notes' | 'sprint-summary'

const GROUND = 'Use only the facts in the context and the request. Where something is not known, say so or leave it as an open question — never invent names, numbers, dates or decisions.'

const RULES: Record<AiTask, string> = {
  describe: [
    'You write the description of a work item for a software team.',
    'Reply with ONE fenced ```markdown block and nothing else of substance.',
    'Structure: a one-paragraph summary, then "## Why", "## Scope" and "## Acceptance criteria" (a checklist of testable statements). For a bug use "## Steps to reproduce", "## Expected" and "## Actual" instead of Scope.',
    'Keep it short enough to read in a minute.',
    GROUND,
  ].join(' '),
  summary: [
    'You summarise a work item and its discussion for someone joining late.',
    'Reply with ONE fenced ```markdown block: a two-sentence status, then "**Decided:**", "**Open:**" and "**Next:**" bullet lists (omit a list that would be empty).',
    'Name who said what only where the context names them.',
    GROUND,
  ].join(' '),
  breakdown: [
    'You break a work item down into sub-tasks a developer can finish in a day or less.',
    'Reply with ONE fenced ```text block: one sub-task title per line, imperative mood, at most 12 words each, between 3 and 10 lines, no numbering, no bullets.',
    'Do not repeat sub-tasks that already exist.',
    GROUND,
  ].join(' '),
  page: [
    'You write a project wiki page in Markdown: meeting notes, a runbook, a decision record, an onboarding guide or a plan.',
    'Reply with ONE fenced ```markdown block containing the page, starting with "# <title>".',
    GROUND,
  ].join(' '),
  'page-improve': [
    'You revise an existing wiki page written in Markdown.',
    'Keep its facts, headings and links; tighten wording, fix structure and fill gaps only where the context supports it.',
    'Reply with ONE fenced ```markdown block containing the complete revised page.',
    GROUND,
  ].join(' '),
  'release-notes': [
    'You write release notes for the people who use the product.',
    'Reply with ONE fenced ```markdown block: a one-sentence headline, then "## New", "## Improved" and "## Fixed" bullet lists built from the work items in the context (omit an empty list). Put each item\'s key in parentheses at the end of its bullet.',
    'Describe the effect for a user, not the implementation.',
    GROUND,
  ].join(' '),
  'sprint-summary': [
    'You write a sprint review summary for stakeholders.',
    'Reply with ONE fenced ```markdown block: "## Outcome" (two sentences), "## Delivered", "## Not finished" and "## Risks" bullet lists drawn from the sprint data in the context.',
    GROUND,
  ].join(' '),
}

export function aiPrompt(task: AiTask, request: string): string {
  const r = request.trim()
  return r ? `${RULES[task]}\n\nRequest:\n${r}` : RULES[task]
}

/** The first fenced block (preferring `lang`), or the whole reply when there is no fence. */
export function extractFenced(text: string, lang?: string | string[]): string {
  const langs = (Array.isArray(lang) ? lang : lang ? [lang] : []).map((l) => l.toLowerCase())
  const blocks = [...text.matchAll(/```([\w+-]*)[^\n]*\n([\s\S]*?)(?:```|$)/g)].map((m) => ({ lang: m[1].toLowerCase(), body: m[2] }))
  const pick = blocks.find((b) => langs.includes(b.lang)) ?? blocks[0]
  return (pick ? pick.body : text).trim()
}

/** Sub-task titles from a breakdown reply: de-bulleted, de-duplicated, skipping ones that exist. */
export function taskLines(reply: string, existing: string[] = [], max = 12): string[] {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  const seen = new Set(existing.map(norm))
  const out: string[] = []
  for (const raw of extractFenced(reply, 'text').split('\n')) {
    const line = raw.replace(/^\s*(?:[-*•]|\d+[.)]|\[[ x]?\])\s*/i, '').replace(/\s+/g, ' ').trim().replace(/[.;]$/, '')
    if (line.length < 3 || line.length > 160) continue
    const k = norm(line)
    if (!k || seen.has(k)) continue
    seen.add(k)
    out.push(line)
    if (out.length >= max) break
  }
  return out
}

/** HTML → readable text for grounding (tags dropped, entities decoded, capped). */
export function plainText(html: string | null | undefined, max = 4000): string {
  const t = (html ?? '')
    .replace(/<(br|\/p|\/li|\/h[1-6]|\/div)\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
  return t.length > max ? `${t.slice(0, max)}…` : t
}

export interface AiContextEntry {
  description: string
  value: string
}

export interface ItemFacts {
  key: string
  name: string
  state?: string
  priority?: string
  assignees?: string[]
  labels?: string[]
  due?: string | null
  description?: string | null
  parent?: string
  subtasks?: string[]
  comments?: Array<{ by?: string; at?: string; html?: string | null }>
}

/** Grounding for one work item. Empty parts are left out so the chips shown to the user are honest. */
export function itemContext(f: ItemFacts): AiContextEntry[] {
  const head = [
    `${f.key}: ${f.name}`,
    f.state ? `Status: ${f.state}` : '',
    f.priority && f.priority !== 'none' ? `Priority: ${f.priority}` : '',
    f.assignees?.length ? `Assignees: ${f.assignees.join(', ')}` : '',
    f.labels?.length ? `Labels: ${f.labels.join(', ')}` : '',
    f.due ? `Due: ${f.due}` : '',
    f.parent ? `Parent: ${f.parent}` : '',
  ].filter(Boolean).join('\n')
  const out: AiContextEntry[] = [{ description: 'Work item', value: head }]
  const desc = plainText(f.description)
  if (desc) out.push({ description: 'Description', value: desc })
  if (f.subtasks?.length) out.push({ description: 'Existing sub-tasks', value: f.subtasks.map((s) => `- ${s}`).join('\n') })
  const comments = (f.comments ?? []).map((c) => ({ ...c, text: plainText(c.html, 800) })).filter((c) => c.text)
  // Newest discussion matters most; keep the last 30.
  if (comments.length) out.push({ description: `Comments (${comments.length})`, value: comments.slice(-30).map((c) => `${c.by ?? 'Someone'}${c.at ? ` (${c.at.slice(0, 10)})` : ''}: ${c.text}`).join('\n\n') })
  return out
}

/** Grounding for a list of work items (release notes, sprint summaries), capped. */
export function itemsContext(description: string, items: Array<{ key: string; name: string; state?: string; done?: boolean; labels?: string[] }>, max = 120): AiContextEntry {
  const rows = items.slice(0, max).map((i) => `${i.key} | ${i.done ? 'done' : i.state ?? 'open'} | ${i.name}${i.labels?.length ? ` | ${i.labels.join(', ')}` : ''}`)
  return { description: `${description} (${items.length})`, value: rows.join('\n') + (items.length > max ? `\n… and ${items.length - max} more` : '') }
}
