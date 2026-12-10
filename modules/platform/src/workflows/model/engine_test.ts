import { assert, assertEquals, assertStrictEquals, assertThrows } from 'jsr:@std/assert@^1.0.0'
import { parse as parseYaml, stringify } from 'yaml'
import {
  connectionProblems,
  designerDiagnostics,
  init,
  reduce,
  statePalette,
  testRunBlocker,
} from '../canvas/designer-state.ts'
import { FlowCache, toFlow } from '../canvas/flow-model.ts'
import { parse } from './doc.ts'
import type { EngineAdapter } from './engine.ts'
import { adapterFor, argoAdapter, ENGINES, temporalAdapter } from './engines.ts'
import { EMPTY_WORKFLOW } from './argo/adapter.ts'
import { OpError } from './ops.ts'
import type { DesignerGraph } from './project.ts'
import * as S from './session.ts'
import { corpusText, platformCatalogue } from './testdata.ts'

/**
 * The designer is engine-neutral (design 0029 §8.4): its state machine, its
 * session and its canvas mapping work through `EngineAdapter` alone.
 *
 * Proven three ways: (1) the registry picks the engine by apiVersion and
 * kind, and every document the designer opened before engines existed is
 * still Argo's; (2) the Temporal adapter draws a DurableWorkflow editable,
 * with its own palette and level A over the shared edits; (3) a TOY
 * engine written here — a document format the Argo code has never heard of —
 * is built with the same reducer, gestures, connection rules and undo, and
 * none of it reaches for Argo.
 */

const opts = { catalogue: platformCatalogue() }

const DURABLE = `apiVersion: workflows.adhar.io/v1alpha1
kind: DurableWorkflow
metadata:
  name: release-check
  namespace: shop-dev
spec:
  contract: 1   # keep me
  entrypoint: main
  templates:
    - name: main
      dag:
        tasks:
          - { name: smoke, template: http-smoke }
`

Deno.test("the registry: a DurableWorkflow is Temporal's, every Argo kind and anything unrecognised is Argo's", () => {
  assertEquals(adapterFor(parse(DURABLE)).id, 'temporal')
  for (const kind of ['WorkflowTemplate', 'CronWorkflow', 'ClusterWorkflowTemplate', 'Workflow']) {
    assertEquals(
      adapterFor(parse(EMPTY_WORKFLOW.replace('WorkflowTemplate', kind))).id,
      'argo',
      kind,
    )
  }
  // Argo stays the fallback: the projection explains what is wrong with a document no engine owns.
  for (
    const odd of [
      '',
      'kind: ConfigMap\n',
      ': : :',
      DURABLE.replace('workflows.adhar.io', 'example.com'),
    ]
  ) assertEquals(adapterFor(parse(odd)).id, 'argo')
  assertEquals(ENGINES.map((e) => e.id).sort(), ['argo', 'temporal'])
})

Deno.test('every document of the corpus opens through the Argo adapter, as it did before engines', () => {
  const s = S.open(corpusText('handwritten/release-check.yaml'), opts)
  assertStrictEquals(S.engineOf(s.doc, opts), argoAdapter)
  assertEquals(s.graph.nodes.length, 6)
})

Deno.test('the Temporal adapter: a DurableWorkflow is drawn editable with its own palette, level A and test-run rule, through the same reducer', () => {
  let s = init(DURABLE, opts)
  assertEquals(s.session.graph.readOnly, undefined)
  assert(s.session.graph.editable)
  assertEquals(s.session.graph.resource.name, 'release-check')
  assertEquals(s.session.graph.nodes.map((n) => n.id), ['smoke'])
  const ids = statePalette(s, { batch: true, gamedays: true }).map((e) => e.id)
  // Durable nodes are offered; what contract 1 refuses (scripts for new documents, resources, batch) is not.
  for (const id of ['container', 'http', 'approval', 'signal', 'timer', 'workflow-ref', 'code-workflow', 'fan-out', 'argo-workflow']) assert(ids.includes(id), id)
  for (const id of ['script', 'resource']) assert(!ids.includes(id), id)
  // Level A is the durable validator's: the missing template is named on the task.
  const missing = designerDiagnostics(s).find((d) => d.message === 'template "http-smoke" does not exist')
  assertEquals(missing?.task?.uid, 'smoke')
  assertEquals(testRunBlocker(s), 'Fix 1 error first.')
  s = reduce(s, { type: 'drop', entry: 'container' })
  assertEquals(s.status?.tone, 'info')
  const text = S.text(s.session)
  // The shared edits keep what they do not touch: the comment, the contract.
  assert(/contract: 1 +# keep me/.test(text), text)
  // A durable step carries requests and no securityContext (the validator refuses one).
  assert(!text.includes('securityContext'), text)
  assert(designerDiagnostics(s).every((d) => d.code !== 'durable/argo-only'))
  // The canvas mapping draws it without an Argo assumption.
  assertEquals(toFlow(s.session.graph, s.session.doc, null, new FlowCache()).nodes.length, 2)
  // An id only Argo offers is not added from Argo's palette.
  assertThrows(() => temporalAdapter.applyOp(s.session.doc, { op: 'addNode', palette: 'resource' }, opts), OpError)
  // Its empty document is a DurableWorkflow the registry gives back to it.
  assertEquals(adapterFor(parse(temporalAdapter.empty('nightly', 'shop-dev'))).id, 'temporal')
})

/* ─────────────────────────── a toy engine ─────────────────────────── */

interface ToyDoc {
  kind: 'Toy'
  name: string
  steps: Array<{ name: string; after?: string[] }>
  at?: Record<string, [number, number]>
}

const read = (text: string) => parseYaml(text) as ToyDoc
const write = (t: ToyDoc) => parse(stringify(t))
const noop = (doc: ReturnType<typeof parse>) => ({ doc, changes: [] })

/** A minimal engine: steps with "after" lists. Nothing of Argo in it. */
const toy: EngineAdapter = {
  id: 'toy',
  label: 'Toy',
  detect: (doc) => (doc.doc.toJS() as { kind?: string } | null)?.kind === 'Toy',
  project(doc): DesignerGraph {
    const t = read(doc.source)
    const names = new Set(t.steps.map((s) => s.name))
    return {
      resource: { name: t.name },
      entry: 'main',
      editable: true,
      params: [],
      nodes: t.steps.map((s, i) => ({
        uid: s.name,
        id: s.name,
        dag: 'main',
        lane: 'main' as const,
        kind: 'container' as const,
        template: {},
        sharedBy: 0,
        badges: {},
        position: t.at?.[s.name]
          ? { x: t.at[s.name][0], y: t.at[s.name][1], fromAnnotation: true }
          : { x: i * 312, y: 0, fromAnnotation: false },
        path: ['steps', i],
      })),
      edges: t.steps.flatMap((s) =>
        (s.after ?? []).filter((a) => names.has(a)).map((a) => ({
          id: `${a}->${s.name}`,
          source: a,
          target: s.name,
          condition: 'Succeeded' as const,
        }))
      ),
      templates: [],
      diagnostics: t.steps.length > 3
        ? [{
          level: 'error' as const,
          code: 'toy/too-many',
          message: 'A toy holds three steps.',
          path: ['steps'],
          source: 'client' as const,
        }]
        : [],
    }
  },
  applyOp(doc, op) {
    const t = read(doc.source)
    switch (op.op) {
      case 'addNode': {
        const name = op.name ?? `s${t.steps.length + 1}`
        t.steps.push({ name })
        if (op.at) t.at = { ...t.at, [name]: [op.at.x, op.at.y] }
        return {
          doc: write(t),
          changes: [`Added "${name}"`],
          created: { uid: name, task: name, dag: 'main' },
        }
      }
      case 'connect': {
        const s = t.steps.find((x) => x.name === op.target)
        if (!s) throw new OpError('not-found', 'no such step')
        if ((s.after ?? []).includes(op.source)) return noop(doc)
        s.after = [...(s.after ?? []), op.source]
        return { doc: write(t), changes: [] }
      }
      case 'disconnect': {
        const s = t.steps.find((x) => x.name === op.target)!
        s.after = (s.after ?? []).filter((x) => x !== op.source)
        return { doc: write(t), changes: [] }
      }
      case 'removeNode':
        t.steps = t.steps.filter((x) => x.name !== op.node).map((x) => ({
          ...x,
          after: x.after?.filter((a) => a !== op.node),
        }))
        return { doc: write(t), changes: [`Removed "${op.node}"`] }
      case 'setPositions':
        for (const [k, p] of Object.entries(op.positions)) t.at = { ...t.at, [k]: [p.x, p.y] }
        return { doc: write(t), changes: [] }
      default:
        throw new OpError('not-editable', `A toy cannot ${op.op}.`)
    }
  },
  palette: () => [{
    id: 'step',
    kind: 'container',
    section: 'Run something',
    title: 'Step',
    description: 'A toy step.',
    baseName: 's',
    action: 'local',
    guardrails: [],
    fields: [],
  }],
  add: (_e, place) => ({
    steps: [() => ({ op: 'addNode', palette: 'step', at: place.at })],
    label: (uid) => `Added toy "${uid}"`,
  }),
  validateLocal: (at) => [...at.graph.diagnostics],
  quickFixes: (
    _at,
    d,
  ) => (d.code === 'toy/too-many'
    ? [{ id: 'drop-last', label: 'Remove the last step', ops: [{ op: 'removeNode', node: 's4' }] }]
    : []),
  edgeProblems: () => [],
  // An engine's own rule on top of the DAG rules: in a toy, s1 never waits.
  connectionRule: (_at, _s, t) => (t.id === 's1' ? 'In a toy, s1 starts first.' : null),
  remote: { admission: false, lint: false },
  testRun: { blocker: (_at, d) => (d.length ? 'Toy has problems.' : null) },
  starters: () => [],
  empty: (name) => stringify({ kind: 'Toy', name, steps: [] }),
}

Deno.test('a toy engine is built with the same reducer: drop, connect, refuse a circle, move, undo, quick fix, test-run rule', () => {
  const o = { adapter: toy }
  let s = init(toy.empty('t'), o)
  assertEquals(statePalette(s).map((e) => e.id), ['step'])
  s = [{ type: 'drop', entry: 'step', at: { x: 300, y: 100 } }, { type: 'drop', entry: 'step' }, {
    type: 'drop',
    entry: 'step',
  }]
    .reduce((acc, a) => reduce(acc, a as Parameters<typeof reduce>[1]), s)
  assertEquals(s.session.graph.nodes.map((n) => n.uid), ['s1', 's2', 's3'])
  assertEquals(s.selected, 's3')
  assert(/Added toy "s3"/.test(s.status!.text))
  const three = s
  s = reduce(reduce(s, { type: 'connect', source: 's1', target: 's2' }), {
    type: 'connect',
    source: 's2',
    target: 's3',
  })
  assertEquals(s.session.graph.edges.map((e) => e.id), ['s1->s2', 's2->s3'])
  // The DAG rules every engine shares, worded by the designer...
  const circle = reduce(s, { type: 'connect', source: 's3', target: 's2' })
  assertEquals([circle.session, circle.status?.tone], [s.session, 'error'])
  assert(/circle/.test(circle.status!.text))
  // ...and the engine's own rule.
  const own = reduce(three, { type: 'connect', source: 's2', target: 's1' })
  assertEquals(own.status?.text, 'In a toy, s1 starts first.')
  // Moving, removing and undo are the session's, whatever the engine.
  s = reduce(s, { type: 'moved', positions: { s1: { x: 8, y: 8 } } })
  assertEquals(read(S.text(s.session)).at?.s1, [8, 8])
  const removed = reduce(reduce(s, { type: 'select', node: 's2' }), { type: 'remove' })
  assertEquals(removed.session.graph.nodes.map((n) => n.uid), ['s1', 's3'])
  assertEquals(reduce(removed, { type: 'undo' }).session.graph.nodes.length, 3)
  // Problems, fixes and the test-run rule come from the engine.
  const four = reduce(s, { type: 'drop', entry: 'step' })
  assertEquals(testRunBlocker(four), 'Toy has problems.')
  const d = designerDiagnostics(four).find((x) => x.code === 'toy/too-many')!
  const fixed = reduce(four, { type: 'quick-fix', diagnostic: d, fix: 'drop-last' })
  assertEquals(
    [fixed.session.graph.nodes.length, testRunBlocker(fixed), fixed.session.undo.length],
    [3, null, four.session.undo.length + 1],
  )
  // What the toy does not have is refused with its reason, never an Argo error.
  assert(/not available for Toy/.test(reduce(s, { type: 'paste', text: 'steps: []' }).status!.text))
  assertEquals(
    reduce(reduce(s, { type: 'select', node: 's1' }), { type: 'group' }).status?.text,
    'A toy cannot groupNodes.',
  )
  assertEquals(connectionProblems(s), [])
})
