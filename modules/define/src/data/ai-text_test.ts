import { assert, assertEquals } from 'jsr:@std/assert@1'
import { aiPrompt, extractFenced, itemContext, itemsContext, plainText, taskLines } from './ai-text.ts'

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
