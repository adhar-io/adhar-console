import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { parse as parseYaml } from 'yaml'
import { parse } from '../doc.ts'
import type { Snapshot } from '../engine.ts'
import { adapterFor } from '../engines.ts'
import { instantiate } from '../starters.ts'
import type { Op, OpResult } from '../ops.ts'
import { allNodes, findNode } from '../project.ts'
import { platformCatalogue } from '../testdata.ts'
import { declareSignal, temporalAdapter } from './adapter.ts'
import { DEFAULT_SIGNAL, durablePalette } from './palette.ts'
import { DURABLE_STARTERS } from './starters.ts'
import { validateRaw } from './validate.ts'

/**
 * The durable designer's model (design 0029 §8.4–§8.6): every palette drop
 * writes a DurableWorkflow the durable validator accepts (or names exactly
 * what the person still has to fill), every starter is clean, the kinds Argo
 * has no word for are drawn as themselves, and each quick fix repairs what it
 * says it repairs.
 */

const opts = { catalogue: platformCatalogue() }

function snap(text: string): Snapshot {
  const doc = parse(text)
  return { doc, graph: temporalAdapter.project(doc, opts) }
}

/** Run an AddPlan as the designer does: each step reads the result before it. */
function drop(text: string, id: string, place: { lane?: 'exit' } = {}): { s: Snapshot; uid: string | null } {
  const entry = temporalAdapter.palette(opts.catalogue, { batch: true, gamedays: true }).find((e) => e.id === id)!
  let s = snap(text)
  const plan = temporalAdapter.add(entry, place, s, opts)
  let prev: OpResult | undefined
  let uid: string | null = null
  for (const step of plan.steps) {
    const op = step(s, prev)
    if (!op) continue
    prev = temporalAdapter.applyOp(s.doc, op, opts)
    uid ??= prev.created?.uid ?? null
    s = { doc: prev.doc, graph: temporalAdapter.project(prev.doc, opts) }
  }
  return { s, uid }
}

const specOf = (s: Snapshot) => (parseYaml(s.doc.source) as { spec: unknown }).spec
const errorsOf = (s: Snapshot) => validateRaw(specOf(s)).errors.map((e) => e.message)

Deno.test('every palette entry drops onto a durable workflow as a node of its own kind, and the validator accepts it', () => {
  const entries = durablePalette(opts.catalogue)
  // What still has to be filled in, by entry, in the validator's words; anything else is a defect of the drop.
  const expected: Record<string, string[]> = {
    approval: ['an approval names its approvers (comma-separated groups)'],
    // A new sub-flow is empty until something is dropped into it.
    subflow: ['a DAG has at least one task'],
  }
  for (const e of entries) {
    // Onto the blank starter: an empty main DAG is itself an error (a DAG has at least one task).
    const { s, uid } = drop(instantiate(DURABLE_STARTERS[0], { name: 'd', namespace: 'shop-dev' }), e.id, e.action === 'exit' ? { lane: 'exit' } : {})
    assert(uid, `${e.id}: nothing was created`)
    assertEquals(errorsOf(s), expected[e.id] ?? [], `${e.id}: ${s.doc.source}`)
    assertEquals(validateRaw(specOf(s)).warnings, [], e.id)
    const n = findNode(s.graph, uid!)!
    // The exit handler's drop is its first step, a container in the exit lane.
    assertEquals(n.kind, e.action === 'exit' ? 'container' : e.kind, `${e.id} is drawn as ${n.kind}`)
    // The drop is drawn editable, in the lane it was asked for.
    assertEquals(n.lane, e.action === 'exit' ? 'exit' : 'main', e.id)
    assert(!s.doc.source.includes('securityContext'), e.id)
  }
})

Deno.test('For each is one drop: a container with withItems, its item passed in as an argument and reaching the step as ITEM', () => {
  const { s, uid } = drop(instantiate(DURABLE_STARTERS[0], { name: 'd' }), 'fan-out')
  const n = findNode(s.graph, uid!)!
  assertEquals(n.badges.fanOut, 'items')
  assertEquals(errorsOf(s), [])
  // A step template reads only its inputs: the item is an argument of the task, an input of the template.
  const spec = specOf(s) as { templates: Array<{ name: string; dag?: { tasks: Array<Record<string, unknown>> }; inputs?: unknown; container?: { env?: unknown } }> }
  assertEquals(spec.templates[0].dag!.tasks[1].arguments, { parameters: [{ name: 'item', value: '{{item}}' }] })
  const t = spec.templates.find((x) => x.name === 'for-each')!
  assertEquals(t.inputs, { parameters: [{ name: 'item' }] })
  assertEquals(t.container!.env, [{ name: 'ITEM', value: '{{inputs.parameters.item}}' }])
})

Deno.test('a signal wait declares its signal, once', () => {
  const one = drop(instantiate(DURABLE_STARTERS[0], { name: 'd' }), 'signal').s
  const two = drop(one.doc.source, 'signal').s
  const signals = (specOf(two) as { signals: Array<{ name: string }> }).signals
  assertEquals(signals, [{ name: DEFAULT_SIGNAL }])
  assertEquals(errorsOf(two), [])
  assertEquals(declareSignal(two.doc, DEFAULT_SIGNAL), null)
})

Deno.test('every durable starter is drawn editable and clean, and is the durable engine\'s', () => {
  for (const st of DURABLE_STARTERS) {
    const text = instantiate(st, { name: 'x', namespace: 'shop-dev' })
    const s = snap(text)
    assertEquals(adapterFor(s.doc).id, 'temporal', st.id)
    assert(s.graph.editable, st.id)
    assertEquals(s.graph.diagnostics, [], `${st.id}: ${JSON.stringify(s.graph.diagnostics)}`)
    assert(allNodes(s.graph).length > 0, st.id)
  }
  assertEquals(temporalAdapter.starters({}).map((s) => s.id), DURABLE_STARTERS.map((s) => s.id))
})

const KINDS = `apiVersion: workflows.adhar.io/v1alpha1
kind: DurableWorkflow
metadata: {name: kinds}
spec:
  contract: 1
  entrypoint: main
  signals: [{name: go}]
  templates:
    - name: main
      dag:
        tasks:
          - {name: ok, templateRef: {name: adhar-steps, template: approval, clusterScope: true}, arguments: {parameters: [{name: approvers, value: ops}]}}
          - {name: code, workflow: {type: Reconcile}}
          - {name: child, workflowRef: {name: other}}
          - {name: argo, templateRef: {name: build, template: main}, compensate: {template: undo}}
          - {name: wait, template: wait}
          - {name: nap, template: nap}
          - {name: run, template: undo}
    - {name: wait, signal: {name: go}}
    - {name: nap, suspend: {duration: 1h}}
    - name: undo
      container: {image: docker.io/library/busybox:1.37, resources: {requests: {cpu: 10m}}}
`

Deno.test('the kinds Argo has no word for are drawn as themselves, and compensation is a badge', () => {
  const s = snap(KINDS)
  const kind = Object.fromEntries(s.graph.nodes.map((n) => [n.id, n.kind]))
  assertEquals(kind, { ok: 'approval', code: 'code-workflow', child: 'workflow-ref', argo: 'argo-workflow', wait: 'signal', nap: 'timer', run: 'container' })
  assertEquals(findNode(s.graph, 'argo')!.badges.compensate, 'undo')
  assertEquals(s.graph.templates.find((t) => t.name === 'wait')!.kind, 'signal')
  assertEquals(s.graph.diagnostics, [])
  // The inspector schema follows the kind: compensation only where something can be undone.
  const ids = (uid: string) => temporalAdapter.fields!(findNode(s.graph, uid)!, opts.catalogue).map((f) => f.id)
  assert(ids('argo').includes('compensate'))
  assert(ids('run').includes('compensate') && ids('run').includes('retries'))
  assert(!ids('ok').includes('compensate') && !ids('code').includes('compensate') && !ids('child').includes('compensate'))
  assert(ids('code').includes('workflowType') && ids('child').includes('workflowRef') && ids('wait').includes('signal'))
  assertEquals(temporalAdapter.fields!(findNode(s.graph, 'run')!, []).find((f) => f.id === 'when')!.placeholder, `tasks['check'].outputs.result == 'ok'`)
})

const BROKEN = `apiVersion: workflows.adhar.io/v1alpha1
kind: DurableWorkflow
metadata: {name: broken}
spec:
  contract: 1
  entrypoint: main
  templates:
    - name: main
      dag:
        tasks:
          - {name: a, template: step, depends: ghost, continueOn: {failed: true}}
          - {name: b, template: wait, colour: blue}
    - name: step
      container: {image: docker.io/library/busybox:1.37, resources: {limits: {cpu: '1'}}}
    - {name: wait, signal: {name: later}}
`

Deno.test('quick fixes: each repairs exactly the problem it names', () => {
  const s = snap(BROKEN)
  const fixes = s.graph.diagnostics.flatMap((d) => temporalAdapter.quickFixes(s, d, opts).map((f) => ({ d, f })))
  const byId = new Map(fixes.map((x) => [x.f.id, x]))
  for (const id of ['remove-field', 'drop-dependency', 'default-requests', 'declare-signal']) assert(byId.has(id), `${id}: ${JSON.stringify(fixes.map((x) => x.f.label))}`)
  for (const { d, f } of fixes) {
    let doc = s.doc
    for (const op of f.ops as Op[]) doc = temporalAdapter.applyOp(doc, op, opts).doc
    const after = temporalAdapter.project(doc, opts).diagnostics
    assert(!after.some((x) => x.message === d.message && JSON.stringify(x.path) === JSON.stringify(d.path)), `${f.id} left "${d.message}"`)
    assertEquals(after.length, s.graph.diagnostics.length - 1, `${f.id}: ${JSON.stringify(after.map((x) => x.message))}`)
  }
})

Deno.test('renaming a task follows it into the CEL `when` that reads it, so the durable validator stays quiet', () => {
  const text = DURABLE_STARTERS.find((s) => s.id === 'durable-approved-change')!.yaml
  const s = snap(text)
  const r = temporalAdapter.applyOp(s.doc, { op: 'rename', node: 'approve', to: 'sign-off' }, opts)
  assert(r.doc.source.includes(`tasks['sign-off'].outputs.parameters.decision`), r.doc.source)
  assertEquals(temporalAdapter.project(r.doc, opts).diagnostics, [])
})
