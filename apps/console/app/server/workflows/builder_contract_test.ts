import { assert, assertEquals } from 'jsr:@std/assert@1'
import {
  buildAll,
  opts,
  picture,
} from '../../../../../modules/platform/src/workflows/canvas/build-kit.ts'
import { prepareTestRun } from '../../../../../modules/platform/src/workflows/data/drafts.ts'
import * as S from '../../../../../modules/platform/src/workflows/model/session.ts'
import { hasErrors } from '../../../../../modules/platform/src/workflows/model/validate.ts'
import { draftExpiry, parseTestRun, stampDraft, testRunManifest } from './drafts.ts'

/**
 * The builder upgrade (design 0029 §9) did not break the server half of the
 * designer: a workflow made from EVERY palette entry — every node kind, every
 * inspector field filled, a sub-flow with a step inside, an exit lane —
 * passes the BFF's test-run request validation and draft stamping, and what
 * the server would apply opens in the designer as the same graph with no
 * errors. (The 6-step version of this is `designer_contract_test.ts`.)
 */

Deno.test('a workflow of every palette entry passes the BFF test-run validation and stamping, and reopens as the same graph', () => {
  const { s } = buildAll()
  const now = new Date('2026-12-02T09:00:00Z')
  const prepared = prepareTestRun(S.text(s.session), now, 'shop-dev')
  assert(prepared.ok)
  const body = parseTestRun({ yaml: prepared.yaml, parameters: { go: 'yes' } })
  assert(body.ok, body.ok ? '' : body.detail)
  const stamped = stampDraft(body.value.yaml, {
    namespace: 'shop-dev',
    kubeUser: 'oidc:ana',
    expires: draftExpiry(now.getTime()),
  })
  assert(stamped.ok, stamped.ok ? '' : stamped.detail)
  const back = S.open(stamped.value.yaml, opts)
  assert(
    !hasErrors(back.graph.diagnostics),
    JSON.stringify(back.graph.diagnostics.filter((d) => d.level === 'error')),
  )
  // Same cards, same connections, same places: the draft is the canvas.
  assertEquals(picture(back.graph), picture(s.session.graph))
  const run = testRunManifest('shop-dev', stamped.value.name, body.value.parameters) as {
    spec: { workflowTemplateRef: { name: string } }
  }
  assertEquals(run.spec.workflowTemplateRef.name, stamped.value.name)
})
