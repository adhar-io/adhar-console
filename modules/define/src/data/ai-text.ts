/**
 * Prompts and reply parsing for Adhar AI in Define (pure; tested in
 * `ai-text_test.ts`). The model only ever sees what is passed here, and
 * nothing it writes is saved until a person applies it.
 */

export type AiTask = 'describe' | 'summary' | 'breakdown' | 'page' | 'page-improve' | 'release-notes' | 'sprint-summary' | DraftTask | FieldTask

/**
 * Writing one field of a form. The Markdown ones fill a rich description or a
 * comment; the rest fill a plain text box, so they reply without any markup.
 */
export type FieldTask =
  | 'improve'
  | 'improve-text'
  | 'comment'
  | 'intake-request'
  | 'project-description'
  | 'sprint-goal'
  | 'sprint-description'
  | 'epic-description'
  | 'release-description'
  | 'objective-why'

/** What a field task writes: Markdown, or plain prose for a plain text box. */
export const FIELD_FORMAT: Record<FieldTask, 'markdown' | 'text'> = {
  improve: 'markdown',
  'improve-text': 'text',
  comment: 'markdown',
  'intake-request': 'markdown',
  'project-description': 'text',
  'sprint-goal': 'text',
  'sprint-description': 'text',
  'epic-description': 'text',
  'release-description': 'text',
  'objective-why': 'text',
}

/** Drafting a work item that does not exist yet, by type. */
export type DraftTask = 'draft-story' | 'draft-bug' | 'draft-task' | 'draft-spike'

const GROUND = 'Use only the facts in the context and the request. Where something is not known, say so or leave it as an open question — never invent names, numbers, dates or decisions.'

/**
 * The reply shape every new-item draft shares, so one parser (`parseDraftItem`)
 * can fill the form: a title line, an optional priority line, then the body.
 */
const DRAFT_SHAPE = [
  'Reply with ONE fenced ```markdown block and nothing else of substance.',
  'Its first line is "# " followed by the title: at most 12 words, specific, no trailing full stop. When the context already gives a title, keep it unless it is vague.',
  'Its second line is "Priority: " followed by exactly one of urgent, high, medium or low, judged from the impact the notes describe; leave the line out when the notes give no basis for a judgement.',
  'Then a blank line and the description.',
  'When the context includes a template, keep its headings and fill them in.',
  'Where the notes do not say something a section needs, write "_Not stated — please add._" there instead of guessing.',
].join(' ')

const PLAIN = 'Reply with ONE fenced ```text block and nothing else of substance: plain prose, no Markdown, no headings, no bullet characters, no quotation marks around it.'

const RULES: Record<AiTask, string> = {
  improve: [
    'You revise text a person wrote for a work item, a request or a comment in a software team\'s planning tool.',
    'The text to revise is the context entry "Text to improve". Keep every fact, name, number, link and checklist item in it; fix grammar, tighten wording and give it a clear structure. Add nothing the text or the rest of the context does not support.',
    'Keep its language and its point of view. When the request asks for a change (shorter, more formal, add acceptance criteria), do that.',
    'Reply with ONE fenced ```markdown block containing the complete revised text.',
    GROUND,
  ].join(' '),
  'improve-text': [
    'You revise a short piece of plain text a person wrote in a form of a software team\'s planning tool.',
    'The text to revise is the context entry "Text to improve". Keep every fact, name and number in it; fix grammar and tighten wording. Keep it about as long as it was unless the request says otherwise.',
    PLAIN,
    GROUND,
  ].join(' '),
  comment: [
    'You draft a comment on a work item, written in the first person for the person who will post it.',
    'Answer what the discussion last asked, or move the item forward: say what is known, what is decided and what is needed next, in at most six sentences or a short list.',
    'Do not greet, do not sign, and do not @mention anyone the context does not name.',
    'Reply with ONE fenced ```markdown block.',
    GROUND,
  ].join(' '),
  'intake-request': [
    'You write up a request a team received, so the people triaging it can decide without asking again.',
    'Reply with ONE fenced ```markdown block: a one-paragraph summary of what is asked, then "## Why it matters", "## What is needed" (a short list) and "## Open questions" (only for things the notes leave undecided).',
    GROUND,
  ].join(' '),
  'project-description': [
    'You write the description of a software project for a list of projects: what it delivers and for whom, in one or two sentences, at most 40 words.',
    PLAIN,
    GROUND,
  ].join(' '),
  'sprint-goal': [
    'You write a sprint goal: ONE sentence, at most 20 words, naming the outcome the team commits to — not a list of tasks.',
    PLAIN,
    GROUND,
  ].join(' '),
  'sprint-description': [
    'You write the notes for a sprint: two to four sentences on its focus, what is deliberately left out and anything the team must watch.',
    PLAIN,
    GROUND,
  ].join(' '),
  'epic-description': [
    'You write the description of an epic (a deliverable that groups related work items): two to four sentences on the outcome, who it is for and where its scope ends.',
    PLAIN,
    GROUND,
  ].join(' '),
  'release-description': [
    'You write the description of a planned release: two to four sentences on its highlights, who it is for and its known risks.',
    PLAIN,
    GROUND,
  ].join(' '),
  'objective-why': [
    'You write why an objective (as in OKRs) matters: two or three sentences on the problem it answers and what changes when it is met. Do not restate the key results.',
    PLAIN,
    GROUND,
  ].join(' '),
  'draft-story': [
    'You turn rough notes into a user story for a software team.',
    DRAFT_SHAPE,
    'The title says what the user will be able to do.',
    'The description opens with one sentence in the form "As a **<role>**, I want **<capability>** so that **<benefit>**.", then "## Acceptance criteria" as a checklist ("- [ ] …") of three to seven statements a tester can check, each one observable behaviour, using Given / When / Then where it makes a criterion clearer.',
    'Add "## Out of scope" only when the notes name something to leave out, and "## Open questions" only for things the notes leave undecided.',
    GROUND,
  ].join(' '),
  'draft-bug': [
    'You turn rough notes into a bug report a developer can act on without asking again.',
    DRAFT_SHAPE,
    'The title says what is broken and where, not how to fix it.',
    'The description has "## Steps to reproduce" (a numbered list, one action per step), "## Expected", "## Actual", "## Environment" (version, browser or device, account or data involved) and "## Impact" (who is affected and how badly).',
    'Quote error messages exactly as the notes give them.',
    GROUND,
  ].join(' '),
  'draft-task': [
    'You turn rough notes into a task for a software team.',
    DRAFT_SHAPE,
    'The title starts with a verb.',
    'The description is a short paragraph on what to do and why, then "## Done when" as a checklist ("- [ ] …") of two to five checkable statements.',
    GROUND,
  ].join(' '),
  'draft-spike': [
    'You turn rough notes into a time-boxed research spike for a software team.',
    DRAFT_SHAPE,
    'The description has "## Question to answer", "## Time box", "## What to try" (a short list) and "## Findings" left empty for the person doing the work.',
    GROUND,
  ].join(' '),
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

/** The reply of a field task as the text to put in the field. */
export function fieldText(task: FieldTask, reply: string): string {
  if (FIELD_FORMAT[task] === 'markdown') return extractFenced(reply, ['markdown', 'md'])
  // One line breaks only where the model meant a paragraph; stray markup is dropped.
  return extractFenced(reply, ['text', 'txt'])
    .replace(/^\s*(?:#{1,6}|[-*•])\s+/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/^["“](.*)["”]$/s, '$1')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** The task that revises what is already in a field of this task. */
export function improveTaskFor(task: FieldTask): FieldTask {
  return FIELD_FORMAT[task] === 'markdown' ? 'improve' : 'improve-text'
}

/**
 * Grounding for one field of a form: what the form is about (label → value,
 * empty ones left out) and, when revising, the text already in the field.
 */
export function fieldContext(about: string, facts: Record<string, string | null | undefined>, current?: string): AiContextEntry[] {
  const head = Object.entries(facts).filter(([, v]) => v?.trim()).map(([k, v]) => `${k}: ${v!.trim()}`).join('\n')
  const out: AiContextEntry[] = []
  if (head) out.push({ description: about, value: head })
  const text = current?.trim()
  if (text) out.push({ description: 'Text to improve', value: text.length > 6000 ? `${text.slice(0, 6000)}…` : text })
  return out
}

/** The drafting task for a template's type (`bug`, `story`, `spike`; anything else is a task). */
export function draftTaskFor(type: string | undefined): DraftTask {
  return type === 'bug' ? 'draft-bug' : type === 'story' ? 'draft-story' : type === 'spike' ? 'draft-spike' : 'draft-task'
}

export type DraftPriority = 'urgent' | 'high' | 'medium' | 'low'
export interface DraftItem {
  title: string
  priority?: DraftPriority
  body: string
}

/**
 * A new-item draft split into the form's fields. Works on a reply that is
 * still streaming: whatever has arrived so far is returned, and a half-written
 * "Priority:" line is held back rather than shown in the description.
 */
export function parseDraftItem(reply: string): DraftItem {
  const lines = extractFenced(reply, ['markdown', 'md']).split('\n')
  let title = ''
  let priority: DraftPriority | undefined
  let i = 0
  while (i < lines.length && !lines[i].trim()) i++
  const h = /^#\s+(.*)$/.exec(lines[i] ?? '')
  if (h) {
    title = h[1].replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim().replace(/\.$/, '').slice(0, 200)
    i++
  }
  while (i < lines.length && !lines[i].trim()) i++
  const p = /^\**priority\**\s*:\**\s*(\w*)/i.exec(lines[i] ?? '')
  if (p) {
    const v = p[1].toLowerCase()
    if (v === 'urgent' || v === 'high' || v === 'medium' || v === 'low') priority = v
    i++
  } else if (i === lines.length - 1 && /^\**p(r(i(o(r(i(t(y)?)?)?)?)?)?)?\**:?$/i.test(lines[i].trim())) {
    // The line is still arriving.
    i++
  }
  return { title, priority, body: lines.slice(i).join('\n').trim() }
}

/** Grounding for a work item being created. Empty parts are left out. */
export function newItemContext(f: { project?: string; type: string; template?: string; title?: string; notes?: string; parent?: string; epic?: string; sprint?: string; labels?: string[] }): AiContextEntry[] {
  const head = [
    `Type: ${f.type}`,
    f.project ? `Project: ${f.project}` : '',
    f.title?.trim() ? `Title so far: ${f.title.trim()}` : '',
    f.parent ? `Parent: ${f.parent}` : '',
    f.epic ? `Epic: ${f.epic}` : '',
    f.sprint ? `Sprint: ${f.sprint}` : '',
    f.labels?.length ? `Labels: ${f.labels.join(', ')}` : '',
  ].filter(Boolean).join('\n')
  const out: AiContextEntry[] = [{ description: 'New work item', value: head }]
  if (f.template?.trim()) out.push({ description: 'Template', value: f.template.trim() })
  const notes = f.notes?.trim()
  if (notes) out.push({ description: 'Notes written so far', value: notes.length > 4000 ? `${notes.slice(0, 4000)}…` : notes })
  return out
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

/**
 * Editor HTML → Markdown-ish text for "Improve what I wrote": unlike
 * `plainText` it keeps what a revision must not lose — headings, links,
 * emphasis, code and ticked / unticked checklist items.
 */
export function markdownSource(html: string | null | undefined, max = 6000): string {
  const t = (html ?? '')
    .replace(/<h([1-6])[^>]*>/gi, (_m, n: string) => `${'#'.repeat(Number(n))} `)
    .replace(/<li[^>]*data-checked="(true|false)"[^>]*>\s*(?:<p[^>]*>)?/gi, (_m, on: string) => `- [${on === 'true' ? 'x' : ' '}] `)
    .replace(/<a\b[^>]*\bhref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => {
      const text = label.replace(/<[^>]+>/g, '').trim()
      return !text || text === href ? href : `[${text}](${href})`
    })
    .replace(/<\/?(?:strong|b)>/gi, '**')
    .replace(/<\/?(?:em|i)>/gi, '_')
    .replace(/<\/?code>/gi, '`')
    .replace(/<li[^>]*>\s*<p[^>]*>/gi, '<li>')
  return plainText(t, max)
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
