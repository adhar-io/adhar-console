import { parse as parseYaml } from 'yaml'
import { getIn } from '../doc.ts'
import type { WfDoc } from '../doc.ts'
import type { AddPlan, EngineAdapter, EngineOptions, QuickFix, Snapshot } from '../engine.ts'
import type { PaletteEntry } from '../kinds.ts'
import type { ApplyOptions, Op } from '../ops.ts'
import { applyOp, OpError } from '../ops.ts'
import type { DesignerNode } from '../project.ts'
import { allNodes, findNode } from '../project.ts'
import { DURABLE_KIND, obj, uidOf } from '../shape.ts'
import type { Diagnostic } from '../validate.ts'
import { copySteps, pastePlan, readClip, uniqueName } from '../argo/clipboard.ts'
import { DEFAULT_SIGNAL, DURABLE_RESOURCES, DURABLE_WORKFLOW_FIELDS, durableFieldsFor, durablePalette, FOR_EACH_ID, ITEM_ARGUMENT } from './palette.ts'
import { projectDurable } from './project.ts'
import { durableStarters } from './starters.ts'

/**
 * The Temporal adapter (design 0029 §8.4–§8.6): a `DurableWorkflow` drawn,
 * edited and checked on the same canvas as an Argo WorkflowTemplate. The
 * shared edits (`ops.ts`) do the work — the two engines agree on
 * `templates[].dag.tasks[]` and `depends` — with the durable palette resolved
 * in their place (`ApplyOptions.palette`); level A is the durable validator,
 * which agrees with the Go one on every shared vector (`validate_test.ts`).
 *
 * Remote checks (admission dry-run, argo-server lint) are Argo's and are off:
 * the interpreter's own validation runs when a run starts (§8.5).
 */

export const DURABLE_API = 'workflows.adhar.io/v1alpha1'
export { DURABLE_KIND }

function names(g: Snapshot['graph']): Set<string> {
  return new Set([...allNodes(g, true).map((n) => n.id), ...g.templates.map((t) => t.name)])
}

const tail = (uid: string) => uid.split('/').pop()!

/** The shared edits, with the durable palette in place of Argo's. */
export function durableApplyOptions(opts: EngineOptions): ApplyOptions {
  const entries = durablePalette(opts.catalogue ?? [])
  return { ...opts, palette: (id) => entries.find((e) => e.id === id) }
}

/** The operation that declares a signal in `spec.signals`, or null when it is declared already. */
export function declareSignal(doc: WfDoc, name: string): Op | null {
  const list = getIn<unknown>(doc, ['spec', 'signals'])
  if (Array.isArray(list)) {
    if (list.some((s) => obj(s)?.name === name)) return null
    return { op: 'insert', path: ['spec', 'signals'], value: { name } }
  }
  return { op: 'set', path: ['spec', 'signals'], value: [{ name }] }
}

function add(entry: PaletteEntry, place: { at?: { x: number; y: number }; lane?: 'exit'; dag?: string }, at: Snapshot): AddPlan {
  const drop = (name?: string) => () => ({ op: 'addNode' as const, palette: entry.id, name, at: place.at, lane: place.lane, dag: place.dag })
  if (entry.id === FOR_EACH_ID) {
    const name = uniqueName(entry.baseName, names(at.graph))
    // The step after the drop sees the drop's result; the one after that, only its own predecessor's.
    let uid: string | null = null
    return {
      steps: [
        drop(name),
        (s, prev) => {
          uid = prev?.created?.uid ?? null
          const n = uid ? findNode(s.graph, uid) : undefined
          return n ? { op: 'set', path: [...n.path, 'withItems'], value: ['one', 'two', 'three'] } : null
        },
        (s) => {
          const n = uid ? findNode(s.graph, uid) : undefined
          return n ? { op: 'set', path: [...n.path, 'arguments'], value: { parameters: [{ ...ITEM_ARGUMENT }] } } : null
        },
      ],
      label: () => `Added For each "${name}" (one Job per item)`,
    }
  }
  if (entry.id === 'signal') {
    return {
      steps: [drop(), (s) => declareSignal(s.doc, DEFAULT_SIGNAL)],
      label: (uid) => `Added Wait for a signal "${tail(uid)}" (signal "${DEFAULT_SIGNAL}")`,
    }
  }
  return { steps: [drop()], label: (uid) => `Added ${entry.title} "${tail(uid)}"` }
}

/* ─────────────────────────── quick fixes ─────────────────────────── */

const quoted = (m: string, re: RegExp): string | undefined => {
  const x = re.exec(m)
  return x ? JSON.parse(x[1]) as string : undefined
}

function candidateFixes(at: Snapshot, d: Diagnostic): QuickFix[] {
  const g = at.graph
  const last = d.path[d.path.length - 1]
  switch (d.code) {
    case 'durable/argo-only':
    case 'durable/unknown-field':
      if (!d.path.length || getIn(at.doc, d.path) === undefined) return []
      return [{ id: 'remove-field', label: `Remove ${String(last)} (this engine does not run it)`, ops: [{ op: 'unset', path: d.path }] }]
    case 'durable/depends': {
      const dep = quoted(d.message, /^task ("(?:[^"\\]|\\.)*") does not exist in this DAG$/)
      if (!dep || !d.task) return []
      return [{ id: 'drop-dependency', label: `Remove the dependency on "${dep}"`, ops: [{ op: 'disconnect', source: uidOf(g.entry, d.task.dag, dep), target: d.task.uid }] }]
    }
    default:
      break
  }
  if (d.message.startsWith('resources.requests are required') && last === 'requests') {
    return [{ id: 'default-requests', label: 'Request 100m CPU and 128Mi memory', ops: [{ op: 'set', path: d.path, value: structuredClone(DURABLE_RESOURCES.requests) }] }]
  }
  const signal = quoted(d.message, /^signal ("(?:[^"\\]|\\.)*") is not declared in spec\.signals$/)
  if (signal !== undefined) {
    const op = declareSignal(at.doc, signal)
    return op ? [{ id: 'declare-signal', label: `Declare the signal "${signal}"`, ops: [op] }] : []
  }
  return []
}

function quickFixes(at: Snapshot, d: Diagnostic, opts: EngineOptions): QuickFix[] {
  const o = durableApplyOptions(opts)
  return candidateFixes(at, d).filter((f) => {
    try {
      let doc: WfDoc = at.doc
      for (const op of f.ops) doc = applyOp(doc, op, o).doc
      return doc.source !== at.doc.source
    } catch (e) {
      if (e instanceof OpError) return false
      throw e
    }
  })
}

/* ─────────────────────────── the adapter ─────────────────────────── */

function nameScalar(v: string): string {
  try {
    if (typeof parseYaml(v, { version: '1.1' }) === 'string') return v
  } catch { /* quote it */ }
  return JSON.stringify(v)
}

export function emptyDurable(name: string, namespace?: string): string {
  return `apiVersion: ${DURABLE_API}
kind: ${DURABLE_KIND}
metadata:
  name: ${nameScalar(name)}${namespace ? `\n  namespace: ${nameScalar(namespace)}` : ''}
spec:
  contract: 1
  entrypoint: main
  templates:
    - name: main
      dag:
        tasks: []
`
}

export const temporalAdapter: EngineAdapter = {
  id: 'temporal',
  label: 'Temporal (durable workflows)',
  detect(doc) {
    // Two scalars, not the whole document: the registry asks on every edit.
    if (doc.errors.length) return false
    const api = getIn<unknown>(doc, ['apiVersion'])
    return getIn<unknown>(doc, ['kind']) === DURABLE_KIND && typeof api === 'string' && api.startsWith('workflows.adhar.io/')
  },
  project: (doc, opts) => projectDurable(doc, opts),
  applyOp: (doc, op, opts) => applyOp(doc, op, durableApplyOptions(opts)),
  palette: (catalogue) => durablePalette(catalogue),
  add: (entry, place, at) => add(entry, place, at),
  validateLocal: (at) => [...at.graph.diagnostics],
  quickFixes,
  edgeProblems: () => [],
  fields: (node: DesignerNode, catalogue) => durableFieldsFor(node.kind, catalogue, node.template.local !== undefined),
  workflowFields: () => [...DURABLE_WORKFLOW_FIELDS],
  clipboard: {
    copy: copySteps,
    paste: (g, dag, text, offset) => pastePlan(g, dag, readClip(text), offset),
  },
  // Level C is adhar-interpreter-lint through the BFF (views/designer.tsx checkLint, data/temporal.ts lintDurable).
  remote: { admission: false, lint: true },
  testRun: {
    blocker(at, diagnostics) {
      if (at.frozen) return 'The YAML does not parse.'
      const errors = diagnostics.filter((d) => d.level === 'error').length
      if (errors) return `Fix ${errors} error${errors === 1 ? '' : 's'} first.`
      return null
    },
  },
  starters: () => durableStarters(),
  empty: emptyDurable,
}
