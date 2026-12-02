import { getIn } from '../doc.ts'
import type { EngineAdapter } from '../engine.ts'
import { OpError } from '../ops.ts'
import type { DesignerGraph } from '../project.ts'
import type { Diagnostic } from '../validate.ts'

/**
 * The Temporal adapter — a STUB (design 0029 §8.4–§8.6, T3-B). It exists so
 * the designer is shown to be engine-neutral: a `DurableWorkflow` is
 * recognised by its apiVersion and kind, opens read-only with a note that says
 * why, refuses every edit with a reason (never with an Argo error), offers no
 * palette, no starters and no test run, and keeps its YAML exactly as written.
 *
 * Its palette (§8.6), projection, ops, validation, BFF reads and run views are
 * T3-C, after the interpreter (T1). Nothing here may grow into that work
 * without the T3-C design: this file is the interface's second implementation,
 * not the start of the Temporal designer.
 */

export const DURABLE_API = 'workflows.adhar.io/v1alpha1'
export const DURABLE_KIND = 'DurableWorkflow'

const PENDING =
  'Durable workflows are drawn and edited on the canvas from T3-C; until then edit the YAML, which is kept exactly as written.'

function readRoot(doc: Parameters<EngineAdapter['detect']>[0]): Record<string, unknown> | null {
  if (doc.errors.length) return null
  const root = doc.doc.toJS() as unknown
  return root && typeof root === 'object' && !Array.isArray(root)
    ? (root as Record<string, unknown>)
    : null
}

function nameOf(root: Record<string, unknown> | null): { name: string; namespace?: string } {
  const meta = root?.metadata && typeof root.metadata === 'object'
    ? (root.metadata as Record<string, unknown>)
    : {}
  return {
    name: typeof meta.name === 'string' ? meta.name : '',
    namespace: typeof meta.namespace === 'string' ? meta.namespace : undefined,
  }
}

const note: Diagnostic = {
  level: 'info',
  code: 'engine/temporal-pending',
  message: PENDING,
  path: [],
  source: 'client',
}

export const temporalAdapter: EngineAdapter = {
  id: 'temporal',
  label: 'Temporal (durable workflows)',
  detect(doc) {
    // Two scalars, not the whole document: the registry asks on every edit.
    if (doc.errors.length) return false
    const api = getIn<unknown>(doc, ['apiVersion'])
    return getIn<unknown>(doc, ['kind']) === DURABLE_KIND && typeof api === 'string' &&
      api.startsWith('workflows.adhar.io/')
  },
  project(doc): DesignerGraph {
    const root = readRoot(doc)
    return {
      resource: nameOf(root),
      entry: typeof (root?.spec as { entrypoint?: unknown } | undefined)?.entrypoint === 'string'
        ? String((root!.spec as { entrypoint: string }).entrypoint)
        : '',
      editable: false,
      readOnly: 'engine-pending',
      params: [],
      nodes: [],
      edges: [],
      templates: [],
      diagnostics: [note],
    }
  },
  applyOp() {
    throw new OpError('not-editable', PENDING)
  },
  palette: () => [],
  add() {
    throw new OpError('not-editable', PENDING)
  },
  validateLocal: (at) => [...at.graph.diagnostics],
  quickFixes: () => [],
  edgeProblems: () => [],
  remote: { admission: false, lint: false },
  testRun: { blocker: () => 'Test runs of durable workflows arrive with T3-C.' },
  starters: () => [],
  empty(name, namespace) {
    return `apiVersion: ${DURABLE_API}
kind: ${DURABLE_KIND}
metadata:
  name: ${JSON.stringify(name)}${namespace ? `\n  namespace: ${JSON.stringify(namespace)}` : ''}
spec:
  contract: 1
  entrypoint: main
  templates:
    - name: main
      dag:
        tasks: []
`
  },
}
