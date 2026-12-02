import { assert, assertEquals, assertThrows } from 'jsr:@std/assert@^1.0.0'
import { getIn } from '../doc.ts'
import { OpError } from '../ops.ts'
import { findNode } from '../project.ts'
import * as S from '../session.ts'
import { platformCatalogue } from '../testdata.ts'
import { hasErrors } from '../validate.ts'
import { copySteps, pastePlan, readClip, rewriteDepends } from './clipboard.ts'

/**
 * Copy and paste of several steps (design 0029 §9 #8: "copy and paste of N
 * nodes KEEPING the edges between them"; the single-step paste of 0026 drops
 * every `depends`). A copied chain pastes as a chain; a dependency on a step
 * that was not copied is left out (and counted); `{{tasks.x…}}` reads follow
 * the renamed copies.
 */

const opts = { catalogue: platformCatalogue() }
const DOC = `apiVersion: argoproj.io/v1alpha1
kind: WorkflowTemplate
metadata:
  name: c
spec:
  entrypoint: main
  templates:
    - name: main
      dag:
        tasks:
          - name: fetch
            template: fetch
          - name: build
            depends: fetch
            template: build
          - name: report
            depends: build.Failed && fetch
            when: "{{tasks.build.outputs.result}} != ''"
            template: build
    - name: fetch
      container:
        image: docker.io/library/busybox:1.37
    - name: build
      container:
        image: docker.io/library/busybox:1.37
`

function pasteAll(text: string, uids: string[]) {
  const s = S.open(text, opts)
  const clip = copySteps(s.doc, s.graph, uids)!
  const plan = pastePlan(s.graph, s.graph.entry, readClip(clip))
  let session = s
  for (const op of plan.ops) session = S.apply(session, op, opts).session
  return { before: s, after: session, plan }
}

Deno.test('a copied chain pastes as a chain: build → report keeps its connection, renamed', () => {
  const { after, plan } = pasteAll(DOC, ['build', 'report'])
  assertEquals(plan.uids, ['build-2', 'report-2'])
  const report2 = findNode(after.graph, 'report-2')!
  // build.Failed is kept (both copied) with its condition; fetch was not copied: dropped and counted.
  assertEquals(getIn(after.doc, [...report2.path, 'depends']), 'build-2.Failed')
  assertEquals(plan.dropped, 2, 'build→fetch and report→fetch')
  assertEquals(getIn(after.doc, [...findNode(after.graph, 'build-2')!.path, 'depends']), undefined)
  // The read of the copied step follows the copy.
  assertEquals(
    getIn(after.doc, [...report2.path, 'when']),
    "{{tasks.build-2.outputs.result}} != ''",
  )
  // Both copies share ONE copy of the template they shared.
  assertEquals(getIn(after.doc, [...report2.path, 'template']), 'build-2')
  assertEquals(getIn(after.doc, [...findNode(after.graph, 'build-2')!.path, 'template']), 'build-2')
  assert(!hasErrors(after.graph.diagnostics), JSON.stringify(after.graph.diagnostics))
  // The originals are untouched.
  assertEquals(
    getIn(after.doc, [...findNode(after.graph, 'report')!.path, 'depends']),
    'build.Failed && fetch',
  )
})

Deno.test('pasted copies sit next to where the originals were', () => {
  const { before, after } = pasteAll(DOC, ['fetch'])
  const was = findNode(before.graph, 'fetch')!.position
  const now = findNode(after.graph, 'fetch-2')!.position
  assertEquals([now.x - was.x, now.y - was.y], [32, 32])
})

Deno.test('an expression depends is kept whole or not at all', () => {
  const names = new Map([['a', 'a-2'], ['b', 'b-2']])
  assertEquals(rewriteDepends('a || b', names), 'a-2 || b-2')
  assertEquals(rewriteDepends('a || c', names), undefined)
  assertEquals(rewriteDepends('a && c', names), 'a-2')
  // A new name that is another copy's old name is not renamed twice.
  assertEquals(rewriteDepends('a || b', new Map([['a', 'b'], ['b', 'b-2']])), 'b || b-2')
})

Deno.test('the clipboard is readable YAML; the old single-step form still pastes; junk is refused', () => {
  const s = S.open(DOC, opts)
  const clip = copySteps(s.doc, s.graph, ['fetch'])!
  assert(clip.startsWith('steps:'), clip)
  assertEquals(readClip('task:\n  name: x\n  template: y\n').length, 1)
  assertThrows(() => readClip('just: words'), OpError)
  assertThrows(() => readClip(': : :'), OpError)
  assertEquals(copySteps(s.doc, s.graph, ['nope']), null)
})
