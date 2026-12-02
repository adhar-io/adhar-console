import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { getIn } from '../model/doc.ts'
import type { CatalogueStep } from '../model/kinds.ts'
import * as S from '../model/session.ts'
import { platformCatalogue } from '../model/testdata.ts'
import type { Diagnostic } from '../model/validate.ts'
import {
  cardProblems,
  connectionProblems,
  designerDiagnostics,
  type DesignerState,
  init,
  reduce,
} from './designer-state.ts'

/**
 * Problems on each card and connection, with one-click repairs (design 0029
 * §9 #11). Every quick fix is MECHANICAL — the repair is fully determined by
 * the problem — and is ONE undo step that makes its problem go away. A fix
 * that would be refused (it would make a circle, say) is not offered.
 */

const opts = { catalogue: platformCatalogue() }

function doc(tasks: string, extra = '', specExtra = '  activeDeadlineSeconds: 3600\n'): string {
  return `apiVersion: argoproj.io/v1alpha1
kind: WorkflowTemplate
metadata:
  name: q
spec:
${specExtra}  entrypoint: main
  templates:
    - name: main
      dag:
        tasks:
${tasks}
    - name: step
      container:
        image: docker.io/library/busybox:1.37
        resources: {requests: {cpu: 10m, memory: 16Mi}}
${extra}`
}

const task = (name: string, rest = '') =>
  `          - name: ${name}\n            template: step\n${rest}`

function only(s: DesignerState, code: string): Diagnostic {
  const d = designerDiagnostics(s).find((x) => x.code === code)
  assert(d, `${code} not reported: ${JSON.stringify(designerDiagnostics(s).map((x) => x.code))}`)
  return d
}

/** Apply the one fix offered for `code` on `uid` and check it is one undo step and the problem is gone. */
function fix(
  text: string,
  code: string,
  uid: string | null,
  id?: string,
  o: { catalogue?: CatalogueStep[] } = opts,
): DesignerState {
  const s = init(text, o)
  const d = only(s, code)
  const offered = uid ? cardProblems(s, uid).find((p) => p.diagnostic.code === code)!.fixes : []
  const f = id ?? offered[0]?.id
  assert(f, `no fix offered for ${code}`)
  const after = reduce(s, { type: 'quick-fix', diagnostic: d, fix: f! })
  assertEquals(after.status?.tone, 'info', after.status?.text)
  assertEquals(after.session.undo.length, 1, 'one undo step')
  assertEquals(
    S.text(reduce(after, { type: 'undo' }).session),
    text,
    'undo restores the exact text',
  )
  assert(
    !designerDiagnostics(after).some((x) =>
      x.code === code && (x.task?.uid ?? null) === (d.task?.uid ?? null)
    ),
    `${code} is still there`,
  )
  return after
}

Deno.test('a dependency on a task that does not exist: remove it', () => {
  const after = fix(
    doc(task('a') + task('b', '            depends: a && ghost\n')),
    'graph/unknown-dependency',
    'b',
  )
  assertEquals(
    getIn(after.session.doc, ['spec', 'templates', 0, 'dag', 'tasks', 1, 'depends']),
    'a',
  )
})

Deno.test('a legacy dependencies list naming a missing task: the entry is removed', () => {
  const after = fix(
    doc(task('a') + task('b', '            dependencies: [a, ghost]\n')),
    'graph/unknown-dependency',
    'b',
  )
  assertEquals(
    getIn(after.session.doc, ['spec', 'templates', 0, 'dag', 'tasks', 1, 'dependencies']),
    ['a'],
  )
})

Deno.test('a circle: each connection of it can be cut, and the cut one is gone', () => {
  const text = doc(
    task('a', '            depends: c\n') + task('b', '            depends: a\n') +
      task('c', '            depends: b\n'),
  )
  const s = init(text, opts)
  const fixes =
    cardProblems(s, only(s, 'graph/cycle').task!.uid).find((p) =>
      p.diagnostic.code === 'graph/cycle'
    )!.fixes
  assertEquals(fixes.length, 3)
  const after = fix(
    text,
    'graph/cycle',
    null,
    fixes.find((f) => f.label.includes('"a" waiting for "c"'))!.id,
  )
  assertEquals(
    getIn(after.session.doc, ['spec', 'templates', 0, 'dag', 'tasks', 0, 'depends']),
    undefined,
  )
})

Deno.test('a read from a task it does not wait for: make it wait (and never offered when that would close a circle)', () => {
  const text = doc(task('a') + task('b', '            when: "{{tasks.a.outputs.result}} == ok"\n'))
  const after = fix(text, 'graph/reference-without-dependency', 'b')
  assertEquals(
    getIn(after.session.doc, ['spec', 'templates', 0, 'dag', 'tasks', 1, 'depends']),
    'a',
  )
  // b already feeds a: making b wait for a would be a circle, so there is no fix to offer.
  const circular = init(
    doc(
      task('a', '            depends: b\n') +
        task('b', '            when: "{{tasks.a.outputs.result}} == ok"\n'),
    ),
    opts,
  )
  const p = cardProblems(circular, 'b').find((x) =>
    x.diagnostic.code === 'graph/reference-without-dependency'
  )
  assert(!p || p.fixes.length === 0)
})

Deno.test('two tasks with one name: the second is renamed to a free name', () => {
  const after = fix(doc(task('a') + task('a')), 'graph/duplicate-name', 'a')
  assertEquals(getIn(after.session.doc, ['spec', 'templates', 0, 'dag', 'tasks', 1, 'name']), 'a-2')
})

Deno.test('two templates with one name: the second is renamed (Argo used the first)', () => {
  const text = doc(
    task('a'),
    '    - name: step\n      container:\n        image: docker.io/library/alpine:3.20\n        resources: {requests: {cpu: 10m, memory: 16Mi}}\n',
  )
  const s = init(text, opts)
  const d = only(s, 'graph/duplicate-name')
  assertEquals(d.template, 'step')
  // A template problem is on every card that runs the template.
  const f = cardProblems(s, 'a').find((p) => p.diagnostic.code === 'graph/duplicate-name')!.fixes[0]
  const after = reduce(s, { type: 'quick-fix', diagnostic: d, fix: f.id })
  assertEquals(getIn(after.session.doc, ['spec', 'templates', 2, 'name']), 'step-2')
  assertEquals(after.session.undo.length, 1)
})

Deno.test('a task name Argo refuses, or one starting with a digit that has dependencies: renamed with every reference', () => {
  const digit = fix(
    doc(
      task('a') + task('9lives', '            depends: a\n') +
        task('c', '            depends: 9lives\n'),
    ),
    'cel/task-name-digit',
    '9lives',
  )
  assertEquals(
    getIn(digit.session.doc, ['spec', 'templates', 0, 'dag', 'tasks', 2, 'depends']),
    'step-9lives',
  )
  const bad = fix(doc(task('my_task')), 'graph/invalid-name', 'my_task')
  assertEquals(
    getIn(bad.session.doc, ['spec', 'templates', 0, 'dag', 'tasks', 0, 'name']),
    'my-task',
  )
})

Deno.test('no CPU or memory: the platform default is filled in', () => {
  const text = doc(task('a')).replace(
    '        resources: {requests: {cpu: 10m, memory: 16Mi}}\n',
    '',
  )
  const after = fix(text, 'platform/missing-resources', 'a')
  assertEquals(getIn(after.session.doc, ['spec', 'templates', 1, 'container', 'resources']), {
    requests: { cpu: '100m', memory: '128Mi' },
    limits: { cpu: '500m', memory: '256Mi' },
  })
})

Deno.test('no deadline: a one-hour one is set (a workflow-level problem, fixed from the problems list)', () => {
  const after = fix(doc(task('a'), '', ''), 'platform/no-deadline', null, 'one-hour-deadline')
  assertEquals(getIn(after.session.doc, ['spec', 'activeDeadlineSeconds']), 3600)
})

Deno.test('timeout or activeDeadlineSeconds on a DAG template: removed', () => {
  const t = doc(task('a')).replace(
    '    - name: main\n      dag:',
    '    - name: main\n      timeout: 5m\n      dag:',
  )
  // A problem of the DAG template itself: in the problems list (no card runs it), fixed from there.
  fix(t, 'cel/timeout-on-steps-or-dag', null, 'remove-field')
  const ad = doc(task('a')).replace(
    '    - name: main\n      dag:',
    '    - name: main\n      activeDeadlineSeconds: 60\n      dag:',
  )
  fix(ad, 'cel/active-deadline-leaf-only', null, 'remove-field')
})

Deno.test('depends and dependencies together: the list is folded into depends', () => {
  const after = fix(
    doc(
      task('a') + task('b') +
        task('c', '            depends: a\n            dependencies: [a, b]\n'),
    ),
    'cel/depends-and-dependencies',
    'c',
  )
  const c = ['spec', 'templates', 0, 'dag', 'tasks', 2]
  assertEquals(getIn(after.session.doc, [...c, 'depends']), 'a && b')
  assertEquals(getIn(after.session.doc, [...c, 'dependencies']), undefined)
})

Deno.test('an empty required argument with a closed set of values: set to the first value', () => {
  const step: CatalogueStep = {
    ref: { name: 'lib', template: 'pick', clusterScope: true },
    nodeKind: 'http-check',
    kind: 'platform-step',
    title: 'Pick',
    inputs: [{ name: 'mode', enum: ['fast', 'slow'], required: true }],
    outputs: [],
  }
  const text = doc(
    '          - name: p\n            templateRef: {name: lib, template: pick, clusterScope: true}\n            arguments:\n              parameters:\n                - {name: mode, value: ""}\n',
  )
  const after = fix(text, 'designer/empty-argument', 'p', undefined, {
    catalogue: [...platformCatalogue(), step],
  })
  assertEquals(
    getIn(after.session.doc, [
      'spec',
      'templates',
      0,
      'dag',
      'tasks',
      0,
      'arguments',
      'parameters',
      0,
      'value',
    ]),
    'fast',
  )
})

Deno.test("connections show their problems: a circle's edges can be cut there, a missing one is proposed and made in one step", () => {
  const circle = init(
    doc(task('a', '            depends: b\n') + task('b', '            depends: a\n')),
    opts,
  )
  const edges = connectionProblems(circle)
  assertEquals(edges.map((e) => [e.id, e.level, Boolean(e.missing)]).sort(), [[
    'a->b',
    'error',
    false,
  ], ['b->a', 'error', false]])
  const cut = reduce(circle, { type: 'edge-fix', edge: 'a->b', fix: edges[0].fixes[0].id })
  assertEquals(cut.session.undo.length, 1)
  assert(!designerDiagnostics(cut).some((d) => d.code === 'graph/cycle'))

  const reads = init(
    doc(task('a') + task('b', '            when: "{{tasks.a.outputs.result}} == ok"\n')),
    opts,
  )
  const missing = connectionProblems(reads)
  assertEquals(missing.map((e) => [e.id, e.missing]), [['a->b', true]])
  const made = reduce(reads, { type: 'edge-fix', edge: 'a->b', fix: missing[0].fixes[0].id })
  assertEquals(made.session.graph.edges.map((e) => e.id), ['a->b'])
  assertEquals(connectionProblems(made), [])
  // A stale fix (the document changed underneath) is refused with a reason, changing nothing.
  const stale = reduce(made, { type: 'edge-fix', edge: 'a->b', fix: missing[0].fixes[0].id })
  assertEquals([stale.session, stale.status?.tone], [made.session, 'error'])
})

Deno.test('a problem with no mechanical repair offers none (it needs a person)', () => {
  const s = init(doc(task('a', '            depends: a ||\n')), opts)
  const p = cardProblems(s, 'a').find((x) => x.diagnostic.code === 'depends/syntax')
  assert(p)
  assertEquals(p.fixes, [])
})
