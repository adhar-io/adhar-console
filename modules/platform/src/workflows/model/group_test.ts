import { assert, assertEquals, assertThrows } from 'jsr:@std/assert@^1.0.0'
import { getIn, splitStream } from './doc.ts'
import { applyOp, OpError } from './ops.ts'
import { findNode } from './project.ts'
import * as S from './session.ts'
import { corpusText, platformCatalogue } from './testdata.ts'
import { hasErrors } from './validate.ts'

/**
 * Group into a sub-flow (design 0029 §9 #8, `g`): the selected tasks move —
 * as written, comments and all — into a new DAG template, one task runs it in
 * their place, and the connections around them are rewired to it. Where the
 * meaning would not survive the move the operation refuses and nothing
 * changes. Undo is the session's snapshot, so one gesture is one step back.
 */

const opts = { catalogue: platformCatalogue() }
const DOC = `apiVersion: argoproj.io/v1alpha1
kind: WorkflowTemplate
metadata:
  name: g
spec:
  entrypoint: main
  templates:
    - name: main
      dag:
        tasks:
          - name: fetch
            template: step
          # the two checks run together
          - name: unit
            depends: fetch
            template: step
          - name: lint
            depends: fetch
            template: step
          - name: ship
            depends: unit && lint
            template: step
    - name: step
      container:
        image: docker.io/library/busybox:1.37
`

Deno.test('grouping two parallel checks: they move inside, the group waits for what they waited for, ship waits for the group', () => {
  const s = S.open(DOC, opts)
  const r = applyOp(s.doc, { op: 'groupNodes', nodes: ['unit', 'lint'] }, opts)
  const after = S.open(r.doc.source, opts)
  assertEquals(r.created?.uid, 'group')
  assertEquals(after.graph.nodes.map((n) => n.id), ['fetch', 'group', 'ship'])
  assertEquals(getIn(after.doc, ['spec', 'templates', 0, 'dag', 'tasks', 1]), {
    name: 'group',
    depends: 'fetch',
    template: 'group',
  })
  assertEquals(getIn(after.doc, ['spec', 'templates', 0, 'dag', 'tasks', 2, 'depends']), 'group')
  const group = findNode(after.graph, 'group')!
  assertEquals(group.kind, 'subflow')
  assertEquals(group.group?.nodes.map((n) => n.uid), ['group/unit', 'group/lint'])
  // Inside, they wait for nothing: fetch is outside and the group waits for it.
  assertEquals(getIn(after.doc, ['spec', 'templates', 1, 'dag', 'tasks', 0]), {
    name: 'unit',
    template: 'step',
  })
  // The comment travelled with its task.
  assert(r.doc.source.includes('# the two checks run together\n'), r.doc.source)
  assert(!hasErrors(after.graph.diagnostics), JSON.stringify(after.graph.diagnostics))
})

Deno.test('a chain keeps its inner connection; positions inside start at the group corner', () => {
  const withPos = DOC.replace(
    '  name: g\n',
    `  name: g\n  annotations:\n    adhar.io/designer-positions: '{"fetch":[0,0],"unit":[320,0],"lint":[320,120],"ship":[640,0]}'\n`,
  )
  const chained = withPos.replace(
    '          - name: lint\n            depends: fetch',
    '          - name: lint\n            depends: unit',
  )
  const r = applyOp(S.open(chained, opts).doc, {
    op: 'groupNodes',
    nodes: ['unit', 'lint'],
    name: 'checks',
  }, opts)
  const after = S.open(r.doc.source, opts)
  const g = findNode(after.graph, 'checks')!
  assertEquals(g.group?.edges.map((e) => e.id), ['checks/unit->checks/lint'])
  assertEquals(g.position, { x: 320, y: 0, fromAnnotation: true })
  assertEquals(findNode(after.graph, 'checks/lint')!.position, {
    x: 0,
    y: 120,
    fromAnnotation: true,
  })
})

Deno.test('refused where the meaning would not survive: outputs read across the boundary, failure edges, everything selected', () => {
  const d = S.open(DOC, opts).doc
  const reads = S.open(
    DOC.replace(
      '          - name: ship\n            depends: unit && lint',
      `          - name: ship\n            depends: unit && lint\n            when: "{{tasks.unit.outputs.result}} == ok"`,
    ),
    opts,
  ).doc
  assertThrows(
    () => applyOp(reads, { op: 'groupNodes', nodes: ['unit', 'lint'] }, opts),
    OpError,
    'passes no outputs out',
  )
  const failed =
    S.open(DOC.replace('depends: unit && lint', 'depends: unit.Failed && lint'), opts).doc
  assertThrows(
    () => applyOp(failed, { op: 'groupNodes', nodes: ['unit', 'lint'] }, opts),
    OpError,
    'as a whole',
  )
  const inward = S.open(
    DOC.replace(
      '          - name: lint\n            depends: fetch\n            template: step',
      `          - name: lint\n            depends: fetch\n            template: step\n            arguments:\n              parameters:\n                - name: v\n                  value: "{{tasks.fetch.outputs.result}}"`,
    ),
    opts,
  ).doc
  assertThrows(
    () => applyOp(inward, { op: 'groupNodes', nodes: ['unit', 'lint'] }, opts),
    OpError,
    'cannot see the steps around it',
  )
  assertThrows(
    () => applyOp(d, { op: 'groupNodes', nodes: ['fetch', 'unit', 'lint', 'ship'] }, opts),
    OpError,
    'nothing left',
  )
  assertThrows(
    () => applyOp(d, { op: 'groupNodes', nodes: ['unit'], name: 'step' }, opts),
    OpError,
    'already',
  )
  assertThrows(() => applyOp(d, { op: 'groupNodes', nodes: [] }, opts), OpError)
})

Deno.test('grouping is one undo step and undo restores the exact text', () => {
  const s0 = S.open(DOC, opts)
  const s1 = S.apply(s0, { op: 'groupNodes', nodes: ['unit', 'lint'] }, opts).session
  assertEquals(s1.undo.length, 1)
  assertEquals(S.text(S.undo(s1, opts)), DOC)
})

Deno.test('over the whole corpus: every grouping either refuses or leaves no new error', () => {
  const files: string[] = []
  const walk = (dir: URL, rel: string) => {
    for (const e of Deno.readDirSync(dir)) {
      if (e.isDirectory) walk(new URL(`${e.name}/`, dir), `${rel}${e.name}/`)
      else if (e.name.endsWith('.yaml')) files.push(`${rel}${e.name}`)
    }
  }
  walk(new URL('./corpus/', import.meta.url), '')
  let grouped = 0, refused = 0
  for (const f of files) {
    for (const part of splitStream(corpusText(f))) {
      const s = S.open(part, opts)
      if (!s.graph.editable || s.frozen) continue
      const errors = (d: typeof s.graph.diagnostics) => d.filter((x) => x.level === 'error').length
      const ids = s.graph.nodes.map((n) => n.uid).slice(0, 8)
      for (let i = 0; i + 1 < ids.length; i++) {
        try {
          const r = applyOp(s.doc, { op: 'groupNodes', nodes: [ids[i], ids[i + 1]] }, opts)
          const after = S.open(r.doc.source, opts)
          assert(!after.frozen, `${f}: ${ids[i]} + ${ids[i + 1]} broke the YAML`)
          assertEquals(
            errors(after.graph.diagnostics) <= errors(s.graph.diagnostics),
            true,
            `${f}: ${ids[i]} + ${ids[i + 1]}: ${
              JSON.stringify(after.graph.diagnostics.filter((x) => x.level === 'error'))
            }`,
          )
          grouped++
        } catch (e) {
          if (!(e instanceof OpError)) throw e
          refused++
        }
      }
    }
  }
  assert(grouped >= 10, `${grouped} groupings succeeded, ${refused} refused`)
})
