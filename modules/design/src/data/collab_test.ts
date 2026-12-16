import { assert, assertEquals } from 'jsr:@std/assert@1'
import { addComment, addReply, addVersion, canRemove, collabId, decideReview, MAX_VERSIONS, parseCollabId, removeComment, requestReview, setResolved, summarise } from './collab.ts'

const ADA = { id: 'u1', name: 'Ada' }
const BOB = { id: 'u2', name: 'Bob' }
const T = Date.parse('2026-12-16T10:00:00Z')

Deno.test('comments: thread, reply, resolve and remove', () => {
  let d = addComment(null, ADA, '  Is the cache needed?  ', T, 'GET /pets')
  assertEquals(d.comments.map((c) => [c.by, c.body, c.anchor]), [['Ada', 'Is the cache needed?', 'GET /pets']])
  assertEquals(addComment(d, ADA, '   ', T).comments.length, 1)
  const id = d.comments[0].id
  d = setResolved(d, id, true, BOB)
  assertEquals([d.comments[0].resolved, d.comments[0].resolvedBy], [true, 'Bob'])
  // A reply re-opens the thread.
  d = addReply(d, id, BOB, 'Yes, for the list call.', T + 1)
  assertEquals([d.comments[0].resolved, d.comments[0].replies?.length], [false, 1])
  assertEquals(summarise(d), { open: 1, comments: 2, versions: 0, state: 'draft' })
  d = removeComment(d, id, d.comments[0].replies![0].id)
  assertEquals(d.comments[0].replies, [])
  assertEquals(removeComment(d, id).comments, [])
})

Deno.test('only the author may remove a comment', () => {
  const c = addComment(null, ADA, 'x', T).comments[0]
  assert(canRemove(c, ADA))
  assert(!canRemove(c, BOB))
  assert(!canRemove(c, null))
  // Without an id on the comment, the name decides.
  assert(canRemove({ ...c, byId: undefined }, { name: 'Ada' }))
})

Deno.test('versions are numbered upward and the oldest unlabelled ones are dropped past the cap', () => {
  let doc = addVersion(null, ADA, 'graph TD', T, ' first draft ').doc
  assertEquals(doc.versions.map((v) => [v.v, v.label, v.chars]), [[1, 'first draft', 8]])
  let dropped: number[] = []
  for (let i = 0; i < MAX_VERSIONS; i++) {
    const r = addVersion(doc, BOB, 'x', T + i)
    doc = r.doc
    dropped = dropped.concat(r.dropped)
  }
  assertEquals(doc.versions.length, MAX_VERSIONS)
  // v1 is labelled, so v2 went instead.
  assertEquals(dropped, [2])
  assertEquals(doc.versions[0].v, 1)
  assertEquals(doc.versions.at(-1)!.v, MAX_VERSIONS + 1)
})

Deno.test('a review is requested by one person and decided by another', () => {
  const asked = requestReview(null, ADA, T, 'ready for arch review')
  assertEquals([asked.review?.state, asked.review?.requestedBy, asked.review?.note], ['in-review', 'Ada', 'ready for arch review'])
  assertEquals(decideReview(asked, ADA, 'approved', T + 1), { error: 'Someone other than the requester decides a review.' })
  assertEquals(decideReview(null, BOB, 'approved', T + 1), { error: 'There is no open review to decide.' })
  const done = decideReview(asked, BOB, 'changes-requested', T + 2, 'split the diagram')
  assert(!('error' in done))
  assertEquals([done.review?.state, done.review?.decidedBy, done.review?.note], ['changes-requested', 'Bob', 'split the diagram'])
  assertEquals(done.reviewLog?.map((e) => [e.by, e.state]), [['Ada', 'in-review'], ['Bob', 'changes-requested']])
  // Anyone can take it back to draft.
  const draft = decideReview(done, ADA, 'draft', T + 3)
  assert(!('error' in draft))
  assertEquals(draft.review, { state: 'draft' })
})

Deno.test('collab ids keep artefact ids that contain dots', () => {
  assertEquals(collabId('api-spec', 'cat.pets.v1'), 'api-spec.cat.pets.v1')
  assertEquals(parseCollabId('api-spec.cat.pets.v1'), { type: 'api-spec', id: 'cat.pets.v1' })
  assertEquals(parseCollabId('nodot'), null)
})
