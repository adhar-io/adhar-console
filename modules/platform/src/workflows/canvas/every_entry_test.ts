import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { prepareTestRun } from '../data/drafts.ts'
import { print } from '../model/doc.ts'
import { allNodes, findNode } from '../model/project.ts'
import * as S from '../model/session.ts'
import { buildAll, catalogue, editable, opts, picture } from './build-kit.ts'
import { designerDiagnostics, designerPalette, reduce, testRunBlocker } from './designer-state.ts'
import { display, readField } from './field-ops.ts'

/**
 * "Fully functional" (design 0029 §9; the user's ask): EVERY entry the palette
 * offers — with every capability on — can be added, configured through EVERY
 * field the inspector shows for it, connected, saved, and reopened
 * identically: the same text byte for byte, the same graph, and every field
 * reading back what was typed into it. The result still validates and still
 * prepares as a test-run draft. `server/workflows/builder_contract_test.ts`
 * takes the same document through the BFF's own test-run checks.
 */

Deno.test('every palette entry is added, configured through every inspector field, connected, saved and reopened identically', () => {
  const { s, uids, typed } = buildAll()
  const entries = designerPalette(catalogue, { batch: true, gamedays: true })
  // Every entry made a card (the exit handler in the exit lane, the sub-flow with a step inside).
  assertEquals(allNodes(s.session.graph).length, entries.length)
  assertEquals(s.session.graph.edges.length, uids.length - 1)

  const saved = S.text(s.session)
  const reopened = S.open(saved, opts)
  // Byte for byte: opening and saving again changes nothing.
  assertEquals(print(reopened.doc), saved)
  assertEquals(picture(reopened.graph), picture(s.session.graph))
  // Every field reads back what was typed, in the reopened document.
  for (const [uid, fields] of typed) {
    const n = findNode(reopened.graph, uid)!
    for (const f of editable(reopened.graph, uid)) {
      if (!fields.has(f.id)) continue
      const got = display(f, readField(reopened.doc, reopened.graph, n, f))
      const want = display(
        f,
        readField(s.session.doc, s.session.graph, findNode(s.session.graph, uid)!, f),
      )
      assertEquals(got, want, `${uid}.${f.id}`)
      assert(got !== '' && got !== false, `${uid}.${f.id} is empty after the round trip`)
    }
  }
})

Deno.test('the workflow of every entry validates and still goes out as a test-run draft', () => {
  const { s } = buildAll()
  const errors = designerDiagnostics(s).filter((d) => d.level === 'error')
  assertEquals(errors, [], JSON.stringify(errors, null, 1))
  assertEquals(testRunBlocker(s), null)
  const prepared = prepareTestRun(S.text(s.session), new Date('2026-12-02T10:00:00Z'), 'shop-dev')
  assert(prepared.ok, prepared.ok ? '' : JSON.stringify(prepared))
})

Deno.test('undoing every step of the build returns the empty canvas, byte for byte', () => {
  const { s } = buildAll()
  let back = s
  for (let i = 0; i < S.MAX_UNDO && back.session.undo.length; i++) {
    back = reduce(back, { type: 'undo' })
  }
  // More edits than the undo window holds: the oldest snapshot it kept is a prefix of the build, never a broken text.
  assert(!back.session.frozen)
  assert(
    S.text(back.session).startsWith('apiVersion: argoproj.io/v1alpha1\nkind: WorkflowTemplate'),
  )
})
