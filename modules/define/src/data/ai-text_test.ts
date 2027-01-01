import { assert, assertEquals } from 'jsr:@std/assert@1'
import { aiPrompt, draftTaskFor, FIELD_FORMAT, fieldContext, fieldText, type FieldTask, improveTaskFor, extractFenced, itemContext, itemsContext, markdownSource, newItemContext, parseDraftItem, plainText, taskLines } from './ai-text.ts'

Deno.test('prompts carry the task rules, the grounding rule and the request', () => {
  const p = aiPrompt('describe', '  make it a bug  ')
  assert(p.includes('Acceptance criteria') && p.includes('never invent') && p.endsWith('Request:\nmake it a bug'))
  assert(!aiPrompt('summary', '').includes('Request:'))
})

Deno.test('fenced replies: the tagged block wins, an unfenced reply is used whole', () => {
  assertEquals(extractFenced('Sure!\n```text\na\n```\n```markdown\n# T\nbody\n```', 'markdown'), '# T\nbody')
  assertEquals(extractFenced('```md\nx\n```', ['markdown', 'md']), 'x')
  assertEquals(extractFenced('  just words  '), 'just words')
  assertEquals(extractFenced('```markdown\nstill streaming'), 'still streaming')
})

Deno.test('breakdown lines lose bullets and numbers, duplicates and existing sub-tasks', () => {
  const reply = '```text\n1. Add the cover field to the form.\n- Add the cover field to the form\n* Write tests\n[ ] Existing one!\nok\n\n3) Ship it;\n```'
  assertEquals(taskLines(reply, ['existing one']), ['Add the cover field to the form', 'Write tests', 'Ship it'])
  assertEquals(taskLines('a line\nb line\nc line', [], 2), ['a line', 'b line'])
})

Deno.test('html becomes readable text, capped', () => {
  assertEquals(plainText('<p>One &amp; two</p><ul><li>a</li><li>b</li></ul><p>&lt;tag&gt;</p>'), 'One & two\n- a\n- b\n<tag>')
  assertEquals(plainText('<p>abcdef</p>', 3), 'abc…')
  assertEquals(plainText(null), '')
})

Deno.test('item grounding leaves out what is empty and keeps the newest comments', () => {
  const ctx = itemContext({ key: 'CON-1', name: 'Fix it', state: 'Todo', priority: 'none', description: '<p></p>', comments: [{ by: 'Ada', at: '2026-12-01T10:00:00Z', html: '<p>Works for me</p>' }, { html: '' }] })
  assertEquals(ctx.map((c) => c.description), ['Work item', 'Comments (1)'])
  assertEquals(ctx[0].value, 'CON-1: Fix it\nStatus: Todo')
  assertEquals(ctx[1].value, 'Ada (2026-12-01): Works for me')
  const many = itemContext({ key: 'K', name: 'N', comments: Array.from({ length: 40 }, (_, i) => ({ html: `<p>c${i}</p>` })) })
  assert(many[1].value.startsWith('Someone: c10') && many[1].description === 'Comments (40)')
})

Deno.test('item lists are capped with a count of what was left out', () => {
  const c = itemsContext('Done in the release', [{ key: 'A-1', name: 'One', done: true, labels: ['bug'] }, { key: 'A-2', name: 'Two', state: 'In Progress' }, { key: 'A-3', name: 'Three' }], 2)
  assertEquals(c.description, 'Done in the release (3)')
  assertEquals(c.value, 'A-1 | done | One | bug\nA-2 | In Progress | Two\n… and 1 more')
})

// ── drafting a new work item ──

Deno.test('draftTaskFor: the template type picks the drafting task', () => {
  assertEquals(draftTaskFor('bug'), 'draft-bug')
  assertEquals(draftTaskFor('story'), 'draft-story')
  assertEquals(draftTaskFor('spike'), 'draft-spike')
  assertEquals(draftTaskFor('custom'), 'draft-task')
  assertEquals(draftTaskFor(undefined), 'draft-task')
})

Deno.test('the story and bug prompts ask for the sections a team expects, and carry the request', () => {
  const story = aiPrompt('draft-story', 'let people export invoices')
  assert(story.includes('As a **<role>**') && story.includes('## Acceptance criteria'))
  assert(story.endsWith('Request:\nlet people export invoices'))
  const bug = aiPrompt('draft-bug', '')
  for (const h of ['## Steps to reproduce', '## Expected', '## Actual', '## Environment', '## Impact']) assert(bug.includes(h), h)
  assert(bug.includes('never invent'))
})

Deno.test('parseDraftItem: title, priority and body come apart', () => {
  const d = parseDraftItem('Here you go:\n```markdown\n# Checkout button does nothing on Safari.\nPriority: High\n\n## Steps to reproduce\n1. Add a coupon\n```\n')
  assertEquals(d, { title: 'Checkout button does nothing on Safari', priority: 'high', body: '## Steps to reproduce\n1. Add a coupon' })
})

Deno.test('parseDraftItem: no priority line, an unknown priority, and a reply with no fence', () => {
  assertEquals(parseDraftItem('```markdown\n# Export invoices\n\nAs a **finance lead**…\n```'), { title: 'Export invoices', priority: undefined, body: 'As a **finance lead**…' })
  assertEquals(parseDraftItem('# T\nPriority: critical\n\nBody').priority, undefined)
  assertEquals(parseDraftItem('Just a paragraph.'), { title: '', priority: undefined, body: 'Just a paragraph.' })
})

Deno.test('parseDraftItem: a reply still streaming never leaks a half-written priority line into the body', () => {
  assertEquals(parseDraftItem('```markdown\n# Export inv'), { title: 'Export inv', priority: undefined, body: '' })
  assertEquals(parseDraftItem('```markdown\n# Export invoices\nPrior'), { title: 'Export invoices', priority: undefined, body: '' })
  assertEquals(parseDraftItem('```markdown\n# Export invoices\nPriority: med'), { title: 'Export invoices', priority: undefined, body: '' })
  assertEquals(parseDraftItem('```markdown\n# Export invoices\nPriority: medium\n\nAs a').body, 'As a')
})

Deno.test('newItemContext: only what is known is sent', () => {
  assertEquals(newItemContext({ type: 'Bug' }), [{ description: 'New work item', value: 'Type: Bug' }])
  const c = newItemContext({ type: 'Story', project: 'WEB · Web app', title: ' Export ', template: '## Acceptance criteria\n- [ ] \n', notes: ' finance asked twice ', epic: 'Billing', labels: ['story'] })
  assertEquals(c.map((x) => x.description), ['New work item', 'Template', 'Notes written so far'])
  assertEquals(c[0].value, 'Type: Story\nProject: WEB · Web app\nTitle so far: Export\nEpic: Billing\nLabels: story')
  assertEquals(c[2].value, 'finance asked twice')
})

Deno.test('field tasks: every one is grounded, and a plain-text one asks for no markup', () => {
  for (const t of Object.keys(FIELD_FORMAT) as FieldTask[]) {
    const p = aiPrompt(t, 'shorter')
    assert(p.includes('never invent') && p.endsWith('Request:\nshorter'), t)
    assertEquals(p.includes('```text'), FIELD_FORMAT[t] === 'text', t)
  }
  assertEquals(improveTaskFor('comment'), 'improve')
  assertEquals(improveTaskFor('sprint-goal'), 'improve-text')
})

Deno.test('fieldText: Markdown is kept for a rich field, stripped for a plain one', () => {
  assertEquals(fieldText('comment', '```markdown\n**Done** in #12\n```'), '**Done** in #12')
  assertEquals(fieldText('sprint-goal', '```text\n"Ship **team switching** end to end"\n```'), 'Ship team switching end to end')
  assertEquals(fieldText('epic-description', '# Scope\n- Sign-in for all.  \n\n\n\nNothing else.'), 'Scope\nSign-in for all.\n\nNothing else.')
})

Deno.test('fieldContext: empty facts are left out and the current text is named as the one to improve', () => {
  assertEquals(fieldContext('Sprint', { Name: ' Sprint 4 ', Goal: '', Dates: undefined }), [{ description: 'Sprint', value: 'Name: Sprint 4' }])
  assertEquals(fieldContext('Sprint', {}, '  rough notes '), [{ description: 'Text to improve', value: 'rough notes' }])
})

Deno.test('markdownSource keeps what a revision must not lose', () => {
  const html = '<h2>Scope</h2><p>See <a href="https://x.test/a">the spec</a> and <strong>ship</strong> it.</p><ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>done</p></li><li data-type="taskItem" data-checked="false"><p>open</p></li></ul><ul><li><p>plain</p></li></ul>'
  const out = markdownSource(html)
  assert(out.includes('## Scope'))
  assert(out.includes('[the spec](https://x.test/a)'))
  assert(out.includes('**ship**'))
  assert(out.includes('- [x] done'))
  assert(out.includes('- [ ] open'))
  assert(out.includes('- plain'))
  assertEquals(markdownSource(null), '')
})
