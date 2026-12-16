import { assert, assertEquals } from 'jsr:@std/assert@1'
import { DOC_TEMPLATES, docFileName, docFromMarkdown, docOutline, docProgress, docToMarkdown, docWordCount } from './spec-docs.ts'

Deno.test('a Markdown file becomes a title and a body', () => {
  assertEquals(docFromMarkdown('# Checkout redesign\n\n## Problem\n\nSlow.\n', 'x.md'), { title: 'Checkout redesign', body: '## Problem\n\nSlow.\n' })
  // No leading H1: the file name titles it and nothing is cut from the body.
  assertEquals(docFromMarkdown('Intro\n\n# Later heading\n', 'payment_flow-v2.md'), { title: 'Payment flow v2', body: 'Intro\n\n# Later heading\n' })
  assertEquals(docFromMarkdown('---\ntitle: "Search RFC"\nowner: a\n---\n\n## Summary\n'), { title: 'Search RFC', body: '## Summary\n' })
  assertEquals(docFromMarkdown('', ''), { title: 'Imported document', body: '' })
})

Deno.test('export and import round-trip', () => {
  const d = { title: 'Pricing page', body: '## Goals\n\n- one\n' }
  assertEquals(docFromMarkdown(docToMarkdown(d)), d)
  assertEquals(docFileName('Pricing page — v2!'), 'pricing-page-v2.md')
  assertEquals(docFileName('  '), 'document.md')
})

Deno.test('the outline knows which sections are still empty', () => {
  const body = '## Problem\n\nIt is slow.\n\n## Goals\n\n## Design\n\n### API\n\n```\n# not a heading\n```\n\n## Risks\n<!-- todo -->\n'
  assertEquals(docOutline(body).map((h) => [h.level, h.text, h.empty]), [[2, 'Problem', false], [2, 'Goals', true], [2, 'Design', false], [3, 'API', false], [2, 'Risks', true]])
  assertEquals(docProgress(body), { done: 2, total: 4 })
  assertEquals(docProgress('just text'), { done: 0, total: 0 })
  assertEquals(docOutline(body)[3].line, 9)
})

Deno.test('templates start with every section empty or scaffolded, and words are counted outside code', () => {
  assertEquals(new Set(DOC_TEMPLATES.map((t) => t.id)).size, DOC_TEMPLATES.length)
  const rfc = DOC_TEMPLATES.find((t) => t.id === 'rfc')!
  assertEquals(docProgress(rfc.body), { done: 0, total: 7 })
  assert(DOC_TEMPLATES.find((t) => t.id === 'tdd')!.body.includes('```mermaid'))
  assertEquals(docWordCount('Two words\n\n```\nignored code here\n```\n'), 2)
})
