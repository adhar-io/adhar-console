import { assert, assertEquals } from 'jsr:@std/assert@1'
import { attachmentProblem, favouriteId, favouritesFirst, linkProblem, moveBody, myDrafts, reactionsOf, toggleFavourite, toggleReaction, uploadTarget } from './item-extras.ts'

Deno.test('reactions toggle per person and disappear when nobody is left', () => {
  const base = { projectId: 'p', issueId: 'i' }
  let d = toggleReaction(undefined, base, 'item', '👍', 'Ada@X.io')
  d = toggleReaction(d, base, 'item', '👍', 'bob@x.io')
  d = toggleReaction(d, base, 'c1', '🎉', 'ada@x.io')
  assertEquals(reactionsOf(d, 'item', 'ada@x.io'), [{ emoji: '👍', count: 2, mine: true, who: ['ada@x.io', 'bob@x.io'] }])
  d = toggleReaction(d, base, 'item', '👍', 'ada@x.io')
  assertEquals(reactionsOf(d, 'item', 'ada@x.io')[0].mine, false)
  d = toggleReaction(d, base, 'c1', '🎉', 'ada@x.io')
  assertEquals([d.by.c1, reactionsOf(d, 'c1')], [undefined, []])
})

Deno.test('upload target is read from the shapes Plane has answered with', () => {
  assertEquals(uploadTarget({ upload_data: { url: 'https://s3/x', fields: { key: 'k', policy: 'p', n: 1 } }, asset_id: 'a1' }), { id: 'a1', url: 'https://s3/x', fields: { key: 'k', policy: 'p' } })
  assertEquals((uploadTarget({ upload_data: { url: 'https://s3/x' }, attachment: { id: 'a2' } }) as { id: string }).id, 'a2')
  assert('error' in uploadTarget({ detail: 'ok' }))
  assert('error' in uploadTarget({ upload_data: { url: 'https://s3/x' } }))
  assertEquals([attachmentProblem({ name: 'a', size: 0 }), attachmentProblem({ name: 'a', size: 10 }), typeof attachmentProblem({ name: 'a', size: 30 * 1024 * 1024 })], ['a is empty.', null, 'string'])
})

Deno.test('drafts are personal, per project, newest first', () => {
  const d = (owner: string, projectId: string, updatedAt: string) => ({ id: updatedAt, data: { owner, projectId, name: 'n', updatedAt } })
  const docs = [d('ada@x.io', 'p1', '1'), d('bob@x.io', 'p1', '2'), d('ada@x.io', 'p1', '3'), d('ada@x.io', 'p2', '4')]
  assertEquals(myDrafts(docs, 'Ada@x.io', 'p1').map((x) => x.id), ['3', '1'])
  assertEquals(myDrafts(docs, 'ada@x.io').length, 3)
  assertEquals(myDrafts(docs, undefined), [])
})

Deno.test('favourites toggle and lead the list', () => {
  let f = toggleFavourite(undefined, 'cycle', 'c2')
  f = toggleFavourite(f, 'module', 'm1')
  assertEquals(f, { cycle: ['c2'], module: ['m1'] })
  assertEquals(favouritesFirst([{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }], f.cycle).map((x) => x.id), ['c2', 'c1', 'c3'])
  assertEquals(toggleFavourite(f, 'cycle', 'c2').cycle, [])
  assertEquals(favouriteId('Ada.L@X.io'), 'ada-l-x-io')
})

Deno.test('links must be web addresses', () => {
  assertEquals([linkProblem('https://x.io/a'), linkProblem('http://x.io'), typeof linkProblem('ftp://x'), typeof linkProblem('nope')], [null, null, 'string', 'string'])
})

Deno.test('moving maps the status by group and keeps only assignees who are members there', () => {
  const r = moveBody(
    { name: 'Fix', description_html: '<p>d</p>', priority: 'high', target_date: '2026-12-20', assignees: ['u1', 'u2'], state: 's-prog' },
    { states: [{ id: 's-prog', group: 'started' }] },
    { states: [{ id: 't-todo', group: 'unstarted', default: true }, { id: 't-prog', group: 'started' }], memberIds: ['u2'] },
  )
  assertEquals(r.body, { name: 'Fix', description_html: '<p>d</p>', priority: 'high', state: 't-prog', target_date: '2026-12-20', assignees: ['u2'] })
  assertEquals(r.dropped, ['1 assignee not in the target project'])
  const fallback = moveBody({ name: 'X', assignees: [], state: 'gone' }, { states: [] }, { states: [{ id: 't-todo', default: true }], memberIds: [] })
  assertEquals([fallback.body.state, fallback.dropped], ['t-todo', []])
})
