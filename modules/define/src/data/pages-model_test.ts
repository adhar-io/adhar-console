import { assertEquals } from 'jsr:@std/assert@1'
import {
  ancestors,
  buildTree,
  canMove,
  descendants,
  diffLines,
  diffStats,
  exportPath,
  extractIssueRefs,
  extractMentions,
  extractWikiLinks,
  type PageMeta,
  parseInline,
  parseMarkdown,
  plainText,
  safeHref,
  searchPages,
  taskOrdinal,
  backlinks,
  normaliseLabel,
  pageHeadings,
  readMinutes,
  reviewReason,
  safeImage,
  wordCount,
  TEMPLATES,
  toggleTaskAt, flattenTree, sortTree, treeKeyMove,
} from './pages-model.ts'

const page = (id: string, parent: string | null, title = id, order = 0, excerpt = ''): PageMeta => ({
  id, project: 'p1', parent, title, order, version: 1, excerpt, createdAt: '2026-10-01', updatedAt: '2026-10-01', history: [],
})

Deno.test('page tree: nesting, order, breadcrumbs, loop-safe moves', () => {
  const pages = [page('a', null, 'Alpha', 1), page('b', null, 'Beta', 0), page('c', 'a', 'Child'), page('d', 'c', 'Deep'), page('o', 'missing', 'Orphan', 2)]
  const tree = buildTree(pages)
  assertEquals(tree.map((n) => n.page.id), ['b', 'a', 'o'])
  assertEquals(tree[1].children[0].children[0].page.id, 'd')
  assertEquals(tree[1].children[0].children[0].depth, 2)
  assertEquals(ancestors('d', pages).map((p) => p.id), ['a', 'c'])
  assertEquals(canMove('a', 'd', pages), false)
  assertEquals(canMove('d', 'b', pages), true)
  assertEquals(canMove('a', 'a', pages), false)
  assertEquals(descendants('a', pages).sort(), ['c', 'd'])
  // A stored cycle does not lose pages.
  const loop = [page('x', 'y'), page('y', 'x')]
  assertEquals(buildTree(loop).length + buildTree(loop).flatMap((n) => n.children).length, 2)
})

Deno.test('markdown parses to a safe AST', () => {
  const blocks = parseMarkdown('# Title\n\nHello **bold** and _it_ with `code`.\n\n- [x] done\n- [ ] todo\n\n1. one\n2. two\n\n> quote\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n```ts\nconst x = 1\n```\n\n---')
  assertEquals(blocks.map((b) => b.t), ['h', 'p', 'ul', 'ol', 'quote', 'table', 'code', 'hr'])
  const ul = blocks[2] as { t: 'ul'; items: Array<{ checked?: boolean }> }
  assertEquals(ul.items.map((i) => i.checked), [true, false])
  const code = blocks[6] as { t: 'code'; lang: string; v: string }
  assertEquals([code.lang, code.v], ['ts', 'const x = 1'])
})

Deno.test('links are sanitised — javascript: and data: never become hrefs', () => {
  assertEquals(safeHref('javascript:alert(1)'), null)
  assertEquals(safeHref('data:text/html,x'), null)
  assertEquals(safeHref('//evil.example'), null)
  assertEquals(safeHref('https://x.io/a'), 'https://x.io/a')
  assertEquals(safeHref('/define?section=pages'), '/define?section=pages')
  assertEquals(parseInline('[click](javascript:alert(1))')[0], { t: 'text', v: 'click' })
  assertEquals(parseInline('<img src=x onerror=alert(1)>'), [{ t: 'text', v: '<img src=x onerror=alert(1)>' }])
})

Deno.test('mentions, issue references and wiki links', () => {
  const md = 'Ping @alice and @[Bob Smith] about CON-12 and ABC-3, see [[Onboarding]]. mail a@b.io. Not x-CON-9.'
  assertEquals(extractMentions(md), ['alice', 'Bob Smith'])
  assertEquals(extractIssueRefs(md), ['CON-12', 'ABC-3'])
  assertEquals(extractIssueRefs(md, new Set(['CON'])), ['CON-12'])
  assertEquals(extractWikiLinks(md), ['Onboarding'])
  assertEquals(plainText('# T\n\n- [x] **a** [b](https://x)'), 'T a b')
})

Deno.test('line diff between versions', () => {
  const a = 'one\ntwo\nthree\nfour'
  const b = 'one\n2\nthree\nfour\nfive'
  const d = diffLines(a, b)
  assertEquals(d, [
    { op: 'eq', text: 'one' },
    { op: 'del', text: 'two' },
    { op: 'add', text: '2' },
    { op: 'eq', text: 'three' },
    { op: 'eq', text: 'four' },
    { op: 'add', text: 'five' },
  ])
  assertEquals(diffStats(d), { added: 2, removed: 1 })
  assertEquals(diffStats(diffLines('same', 'same')), { added: 0, removed: 0 })
})

Deno.test('search ranks title matches first; export paths follow the tree', () => {
  const pages = [page('a', null, 'Deploy runbook', 0, 'how to roll back a deploy'), page('b', null, 'Notes', 0, 'deploy happened on monday'), page('c', 'a', 'Rollback Steps!')]
  const hits = searchPages(pages, 'deploy')
  assertEquals(hits.map((h) => h.page.id), ['a', 'b'])
  assertEquals(searchPages(pages, 'deploy monday').map((h) => h.page.id), ['b'])
  assertEquals(exportPath(pages[2], pages), 'docs/deploy-runbook/rollback-steps.md')
  assertEquals(exportPath(pages[2], pages, '/wiki/'), 'wiki/deploy-runbook/rollback-steps.md')
})

Deno.test('templates render with context', () => {
  const prd = TEMPLATES.find((t) => t.id === 'prd')!.body({ title: 'Search', date: '2026-10-21', author: 'ada' })
  assertEquals(prd.startsWith('# Search'), true)
  assertEquals(extractMentions(prd), ['ada'])
  assertEquals(TEMPLATES.map((t) => t.id), ['blank', 'prd', 'rfc', 'retro', 'meeting', 'runbook', 'space-home', 'adr', 'postmortem', 'howto', 'release-notes', 'onboarding', 'api'])
  // Every template renders and parses without leaving raw macro text behind.
  for (const t of TEMPLATES) {
    const md = t.body({ title: 'X', date: '2026-12-26', author: 'ada' })
    assertEquals(md.startsWith('# '), true, t.id)
    assertEquals(plainText(md).includes('[[toc]]') || plainText(md).includes(':::'), false, t.id)
  }
})

Deno.test('task toggles map rendered checkboxes back to source lines', () => {
  const md = '- [ ] a\n- plain\n- [x] b\n\n```\n- [ ] not a task\n```\n\n- [ ] c'
  const blocks = parseMarkdown(md)
  assertEquals(taskOrdinal(blocks, 0, 2), 1)
  assertEquals(toggleTaskAt(md, taskOrdinal(blocks, 0, 2)).split('\n')[2], '- [ ] b')
  const lastBlock = blocks.findLastIndex((b) => b.t === 'ul')
  assertEquals(toggleTaskAt(md, taskOrdinal(blocks, lastBlock, 0)).split('\n').at(-1), '- [x] c')
  assertEquals(toggleTaskAt(md, 0).split('\n')[0], '- [x] a')
})

Deno.test('documentation blocks: callouts, expands, toc and children macros', () => {
  const md = [
    '# Guide',
    '',
    '[[toc]]',
    '',
    '> [!WARNING] Read first',
    '> Back up the **database**.',
    '>',
    '> - step one',
    '',
    ':::expand Troubleshooting',
    '## Logs',
    'Check `kubectl logs`.',
    ':::',
    '',
    '> plain quote',
    '',
    '[[children]]',
  ].join('\n')
  const blocks = parseMarkdown(md)
  assertEquals(blocks.map((b) => b.t), ['h', 'toc', 'callout', 'expand', 'quote', 'children'])
  const callout = blocks[2] as Extract<(typeof blocks)[number], { t: 'callout' }>
  assertEquals(callout.kind, 'warning')
  assertEquals(callout.blocks.map((b) => b.t), ['p', 'ul'])
  const expand = blocks[3] as Extract<(typeof blocks)[number], { t: 'expand' }>
  assertEquals(expand.blocks.map((b) => b.t), ['h', 'p'])
  // GitHub alert aliases map onto the five kinds.
  assertEquals((parseMarkdown('> [!INFO]\n> x')[0] as { kind: string }).kind, 'note')
  assertEquals((parseMarkdown('> [!DANGER]\n> x')[0] as { kind: string }).kind, 'caution')
  // An unclosed expand swallows the rest instead of crashing.
  assertEquals(parseMarkdown(':::expand Open\ntext').map((b) => b.t), ['expand'])
  // Mentions and issue keys inside nested blocks are still found.
  assertEquals(extractMentions('> [!NOTE]\n> ask @ada'), ['ada'])
  assertEquals(extractWikiLinks(':::expand More\nsee [[Runbook]]\n:::'), ['Runbook'])
})

Deno.test('headings get unique anchors and feed the table of contents', () => {
  const md = '# Setup\n\n## Install\n\n## Install\n\n#### Too deep\n\n> [!TIP]\n> ### Inside a callout'
  assertEquals(pageHeadings(md), [
    { id: 'setup', level: 1, text: 'Setup' },
    { id: 'install', level: 2, text: 'Install' },
    { id: 'install-2', level: 2, text: 'Install' },
    { id: 'inside-a-callout', level: 3, text: 'Inside a callout' },
  ])
})

Deno.test('images are limited to http(s) and in-app paths', () => {
  assertEquals(safeImage('https://x.io/a.png'), 'https://x.io/a.png')
  assertEquals(safeImage('/api/svc/gitea/raw/x.png'), '/api/svc/gitea/raw/x.png')
  assertEquals(safeImage('javascript:alert(1)'), null)
  assertEquals(safeImage('data:image/svg+xml,<svg onload=alert(1)>'), null)
  assertEquals(parseInline('![diagram](https://x.io/d.png)')[0], { t: 'img', src: 'https://x.io/d.png', alt: 'diagram' })
  assertEquals(parseInline('![x](javascript:alert(1))')[0], { t: 'text', v: 'x' })
})

Deno.test('word count, reading time, labels, backlinks and review reasons', () => {
  assertEquals(wordCount('# Title\n\nOne two three.\n\n```\nignored code words\n```'), 4)
  assertEquals(readMinutes(10), 1)
  assertEquals(readMinutes(1100), 5)
  assertEquals(normaliseLabel('  Run Books!! '), 'run-books')
  assertEquals(normaliseLabel('API_v2'), 'api-v2')
  const target = { ...page('t', null, 'Runbook'), links: [] }
  const linking = { ...page('a', null, 'Ops'), links: ['runbook'] }
  const archived = { ...page('b', null, 'Old'), links: ['runbook'], archived: true }
  assertEquals(backlinks(target, [target, linking, archived]).map((p) => p.id), ['a'])
  const now = Date.parse('2026-12-26')
  assertEquals(reviewReason({ ...page('r', null), status: 'in-review' }, now), 'Waiting for review')
  assertEquals(reviewReason({ ...page('r', null), status: 'verified', updatedAt: '2026-12-01' }, now), null)
  assertEquals(reviewReason({ ...page('r', null), status: 'verified', updatedAt: '2026-06-01' }, now)?.startsWith('Verified, but unchanged'), true)
  assertEquals(reviewReason({ ...page('r', null), status: 'outdated', archived: true }, now), null)
})

Deno.test('search matches labels too', () => {
  const pages = [{ ...page('a', null, 'Rotate keys', 0, 'how to rotate'), labels: ['security'] }, page('b', null, 'Other')]
  assertEquals(searchPages(pages, 'security').map((h) => h.page.id), ['a'])
})

Deno.test('the page list sorts every level and keeps manual order by default', () => {
  const pages = [
    { ...page('b', null, 'Beta', 0), updatedAt: '2026-01-03' },
    { ...page('a', null, 'alpha', 1), updatedAt: '2026-01-01' },
    { ...page('a2', 'a', 'Zed', 0), updatedAt: '2026-01-02' },
    { ...page('a1', 'a', 'Item 10', 1), updatedAt: '2026-01-05' },
    { ...page('a0', 'a', 'Item 9', 2), updatedAt: '2026-01-04' },
  ]
  const tree = buildTree(pages)
  assertEquals(sortTree(tree, 'manual'), tree)
  const byTitle = sortTree(tree, 'title')
  assertEquals(byTitle.map((n) => n.page.id), ['a', 'b'])
  assertEquals(byTitle[0].children.map((n) => n.page.id), ['a0', 'a1', 'a2'])
  const byDate = sortTree(tree, 'updated')
  assertEquals(byDate.map((n) => n.page.id), ['b', 'a'])
  assertEquals(byDate[1].children.map((n) => n.page.id), ['a1', 'a0', 'a2'])
  // The input is not mutated.
  assertEquals(tree.map((n) => n.page.id), ['b', 'a'])
})

Deno.test('visible rows follow what is expanded, and the arrow keys walk them', () => {
  const tree = buildTree([page('a', null, 'A', 0), page('a1', 'a', 'A1', 0), page('a1x', 'a1', 'A1x', 0), page('b', null, 'B', 1)])
  assertEquals(flattenTree(tree, new Set()).map((r) => r.id), ['a', 'b'])
  const rows = flattenTree(tree, new Set(['a']))
  assertEquals(rows.map((r) => [r.id, r.depth, r.parent, r.hasChildren, r.open]), [
    ['a', 0, null, true, true],
    ['a1', 1, 'a', true, false],
    ['b', 0, null, false, false],
  ])
  assertEquals(treeKeyMove(rows, 'a', 'ArrowDown'), { focus: 'a1' })
  assertEquals(treeKeyMove(rows, 'b', 'ArrowDown'), { focus: 'b' })
  assertEquals(treeKeyMove(rows, 'a', 'ArrowUp'), { focus: 'a' })
  assertEquals(treeKeyMove(rows, 'a1', 'End'), { focus: 'b' })
  assertEquals(treeKeyMove(rows, 'b', 'Home'), { focus: 'a' })
  // Right: open a closed branch, step into an open one, nothing on a leaf.
  assertEquals(treeKeyMove(rows, 'a1', 'ArrowRight'), { expand: 'a1' })
  assertEquals(treeKeyMove(rows, 'a', 'ArrowRight'), { focus: 'a1' })
  assertEquals(treeKeyMove(rows, 'b', 'ArrowRight'), null)
  // Left: close an open branch, else step out to the parent.
  assertEquals(treeKeyMove(rows, 'a', 'ArrowLeft'), { collapse: 'a' })
  assertEquals(treeKeyMove(rows, 'a1', 'ArrowLeft'), { focus: 'a' })
  assertEquals(treeKeyMove(rows, 'b', 'ArrowLeft'), null)
  // A row that is not in the list starts from the top; other keys are ignored.
  assertEquals(treeKeyMove(rows, undefined, 'ArrowDown'), { focus: 'a' })
  assertEquals(treeKeyMove(rows, 'a', 'Enter'), null)
  assertEquals(treeKeyMove([], 'a', 'ArrowDown'), null)
})
