import { parse as parseYaml } from 'yaml'
import type { WfDoc } from '../doc.ts'
import { getIn } from '../doc.ts'
import { conjunctionTerms, dependsTerms } from '../depends.ts'
import type {
  AddPlan,
  EdgeProblem,
  EngineAdapter,
  EngineOptions,
  QuickFix,
  Snapshot,
} from '../engine.ts'
import type { PaletteEntry } from '../kinds.ts'
import { palette as modelPalette, RESOURCES } from '../kinds.ts'
import type { Op } from '../ops.ts'
import { applyOp, OpError } from '../ops.ts'
import type { DesignerNode } from '../project.ts'
import { allNodes, findNode, project } from '../project.ts'
import { TASK_NAME, uidOf } from '../shape.ts'
import { starters } from '../starters.ts'
import type { Diagnostic } from '../validate.ts'
import { copySteps, pastePlan, readClip, uniqueName } from './clipboard.ts'

/**
 * The Argo Workflows adapter (design 0029 §8.4): today's designer — the
 * projection (`project.ts`), the edits (`ops.ts`), level A (`validate.ts`),
 * the palette (`kinds.ts`) and the starters — behind `EngineAdapter`, with no
 * change in behaviour. What used to sit in `canvas/designer-state.ts` because
 * it is Argo's (the fan-out drop, the empty-argument check, the test-run rule,
 * the empty WorkflowTemplate) lives here now.
 */

const ARGO_KINDS = new Set([
  'WorkflowTemplate',
  'ClusterWorkflowTemplate',
  'CronWorkflow',
  'Workflow',
])

/* ─────────────────────────── the empty document ─────────────────────────── */

/**
 * An empty canvas: a WorkflowTemplate whose entry DAG has no tasks yet. The
 * starters (model/starters.ts) begin with a step; this is for building from
 * nothing by dragging.
 */
export const EMPTY_WORKFLOW = `apiVersion: argoproj.io/v1alpha1
kind: WorkflowTemplate
metadata:
  name: new-workflow
spec:
  entrypoint: main
  activeDeadlineSeconds: 3600
  templates:
    - name: main
      dag:
        tasks: []
`

/**
 * A name as a YAML scalar the API server reads as a string. `yes`, `on`,
 * `1234` and `1e3` are valid names and namespaces, and YAML 1.1 (the API
 * server, Argo CD) reads them plain as a boolean or a number.
 */
function nameScalar(v: string): string {
  try {
    if (typeof parseYaml(v, { version: '1.1' }) === 'string') return v
  } catch { /* not plain-safe: quote it */ }
  return JSON.stringify(v)
}

/** The empty canvas under the name and namespace the person chose. */
export function emptyWorkflow(name: string, namespace?: string): string {
  return EMPTY_WORKFLOW.replace(
    'name: new-workflow',
    `name: ${nameScalar(name)}${namespace ? `\n  namespace: ${nameScalar(namespace)}` : ''}`,
  )
}

/* ─────────────────────────── the palette ─────────────────────────── */

/**
 * Fan-out (§6.6 "×N"): a container step run once per item of a list. Argo
 * has no fan-out template — it is `withItems` on a task — so the entry is a
 * Container drop plus that field, made as ONE undo step.
 */
export const FAN_OUT_ID = 'fan-out'

export function designerPalette(
  catalogue: EngineOptions['catalogue'] = [],
  capabilities: { batch?: boolean; gamedays?: boolean } = {},
): PaletteEntry[] {
  const base = modelPalette(catalogue, capabilities)
  const container = base.find((e) => e.id === 'container')
  if (!container) return base
  const fanOut: PaletteEntry = {
    ...container,
    id: FAN_OUT_ID,
    section: 'Flow control',
    title: 'Fan-out',
    description: 'Run a container once for each item in a list, in parallel.',
    baseName: 'for-each',
    guardrails: [
      'Each item is a separate pod: keep the list short, or bound it with parallelism on the template.',
      ...container.guardrails,
    ],
  }
  const at = base.findIndex((e) => e.id === 'subflow')
  return [...base.slice(0, at + 1), fanOut, ...base.slice(at + 1)]
}

function names(g: Snapshot['graph']): Set<string> {
  return new Set([...allNodes(g, true).map((n) => n.id), ...g.templates.map((t) => t.name)])
}

const tail = (uid: string) => uid.split('/').pop()!

/* ─────────────────────────── level A, plus the designer's own ─────────────────────────── */

/**
 * Level A plus what only the designer can see: a catalogue step whose
 * REQUIRED input was left empty (a drop fills required arguments with "", and
 * Argo would run `http-check` against an empty URL). A warning, not an error:
 * an empty string is a value Argo accepts.
 */
function validateLocal(at: Snapshot, opts: EngineOptions, frozen: boolean): Diagnostic[] {
  const g = at.graph
  const out = [...g.diagnostics]
  const catalogue = opts.catalogue ?? []
  if (!catalogue.length || frozen) return out
  for (const n of allNodes(g, true)) {
    const ref = n.template.ref
    if (!ref) continue
    const step = catalogue.find((c) =>
      c.ref.name === ref.name && c.ref.template === ref.template &&
      Boolean(c.ref.clusterScope) === Boolean(ref.clusterScope)
    )
    if (!step) continue
    const params = getIn<unknown[]>(at.doc, [...n.path, 'arguments', 'parameters'])
    const given = new Map(
      (Array.isArray(params) ? params : []).map((
        p,
      ) => (p && typeof p === 'object'
        ? [(p as { name?: unknown }).name, (p as { value?: unknown }).value]
        : [undefined, undefined])
      ),
    )
    for (const input of step.inputs.filter((i) => i.required)) {
      const v = given.get(input.name)
      if (v !== undefined && v !== null && String(v).trim() !== '') continue
      out.push({
        level: 'warning',
        code: 'designer/empty-argument',
        message: `"${n.id}" passes no value for ${input.name}, which ${step.title} needs.`,
        path: [...n.path, 'arguments', 'parameters'],
        task: { dag: n.dag, name: n.id, uid: n.uid },
        param: input.name,
        source: 'client',
      })
    }
  }
  return out
}

/* ─────────────────────────── quick fixes (design 0029 §9 #11) ─────────────────────────── */

/** A task name Argo accepts, made from one it refuses. */
export function saneTaskName(name: string): string {
  let n = name.replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
  if (!n || !/^[A-Za-z]/.test(n)) n = `step-${n}`.replace(/-+$/, '')
  return TASK_NAME.test(n) ? n : 'step'
}

/** The quick fixes of one diagnostic, before they are checked against the document. */
function candidateFixes(at: Snapshot, d: Diagnostic, opts: EngineOptions): QuickFix[] {
  const g = at.graph
  const uid = d.task?.uid
  const dag = d.task?.dag
  const node = uid ? findNode(g, uid) : undefined
  const other = (name: string) => uidOf(g.entry, dag ?? g.entry, name)
  switch (d.code) {
    case 'graph/unknown-dependency': {
      const dep = d.subject?.dependency
      if (!uid || !dep) return []
      // `disconnect` removes the term (or the list entry) whether or not a task of that name exists.
      return [{
        id: 'drop-dependency',
        label: `Remove the dependency on "${dep}"`,
        ops: [{ op: 'disconnect', source: other(dep), target: uid }],
      }]
    }
    case 'graph/cycle': {
      const cycle = d.subject?.cycle
      if (!cycle || cycle.length < 2) return []
      const out: QuickFix[] = []
      for (let i = 0; i + 1 < cycle.length; i++) {
        const [a, b] = [cycle[i], cycle[i + 1]]
        out.push({
          id: `break:${a}->${b}`,
          label: `Stop "${b}" waiting for "${a}"`,
          ops: [{ op: 'disconnect', source: other(a), target: other(b) }],
        })
      }
      return out
    }
    case 'graph/reference-without-dependency': {
      const ref = d.subject?.reads
      if (!uid || !ref) return []
      return [{
        id: 'add-dependency',
        label: `Make "${d.task!.name}" wait for "${ref}"`,
        ops: [{ op: 'connect', source: other(ref), target: uid }],
      }]
    }
    case 'graph/duplicate-name': {
      const current = getIn<string>(at.doc, d.path)
      if (typeof current !== 'string') return []
      const fresh = uniqueName(current, names(g))
      return [{
        id: 'rename-duplicate',
        label: `Rename this one to "${fresh}"`,
        ops: [{ op: 'set', path: d.path, value: fresh }],
      }]
    }
    case 'graph/invalid-name':
    case 'cel/task-name-digit': {
      if (!uid || !node) return []
      const fresh = uniqueName(
        d.code === 'cel/task-name-digit' ? `step-${node.id}` : saneTaskName(node.id),
        names(g),
      )
      return [{
        id: 'rename',
        label: `Rename it "${fresh}" (and every reference to it)`,
        ops: [{ op: 'rename', node: uid, to: fresh }],
      }]
    }
    case 'platform/missing-resources':
      return [{
        id: 'default-resources',
        label: 'Use the platform default: 100m / 128Mi, limits 500m / 256Mi',
        ops: [{ op: 'set', path: [...d.path, 'resources'], value: structuredClone(RESOURCES) }],
      }]
    case 'platform/no-deadline':
      return [{
        id: 'one-hour-deadline',
        label: 'Stop the workflow after an hour (activeDeadlineSeconds: 3600)',
        ops: [{ op: 'set', path: [...d.path, 'activeDeadlineSeconds'], value: 3600 }],
      }]
    case 'cel/timeout-on-steps-or-dag':
    case 'cel/active-deadline-leaf-only':
      return [{
        id: 'remove-field',
        label: `Remove ${String(d.path[d.path.length - 1])} from this template`,
        ops: [{ op: 'unset', path: d.path }],
      }]
    case 'cel/depends-and-dependencies': {
      if (!node) return []
      const depends = getIn<string>(at.doc, [...node.path, 'depends'])
      const list = getIn<unknown[]>(at.doc, [...node.path, 'dependencies'])
      if (typeof depends !== 'string' || !Array.isArray(list)) return []
      const named = new Set(dependsTerms(depends).map((t) => t.task))
      const extra = list.filter((x): x is string => typeof x === 'string' && !named.has(x))
      // `a || b` gains the list only as a whole: (a || b) && c.
      const pure = conjunctionTerms(depends) !== null
      const merged = extra.length
        ? `${pure || !depends.trim() ? depends : `(${depends})`}${depends.trim() ? ' && ' : ''}${
          extra.join(' && ')
        }`
        : depends
      return [{
        id: 'merge-dependencies',
        label: 'Fold dependencies into depends',
        ops: [{ op: 'set', path: [...node.path, 'depends'], value: merged }, {
          op: 'unset',
          path: [...node.path, 'dependencies'],
        }],
      }]
    }
    case 'designer/empty-argument': {
      const step = node?.template.ref
        ? (opts.catalogue ?? []).find((c) =>
          c.ref.name === node.template.ref!.name && c.ref.template === node.template.ref!.template
        )
        : undefined
      const input = step?.inputs.find((i) => i.name === d.param)
      const value = input?.default ?? input?.enum?.[0]
      if (!uid || !d.param || value === undefined) return []
      return [{
        id: 'fill-argument',
        label: `Set ${d.param} to "${value}"`,
        ops: [{ op: 'setArgument', node: uid, name: d.param, value }],
      }]
    }
    default:
      return []
  }
}

/** Every fix that actually applies to the document now (a fix that would be refused is not offered). */
function quickFixes(at: Snapshot, d: Diagnostic, opts: EngineOptions): QuickFix[] {
  return candidateFixes(at, d, opts).filter((f) => {
    try {
      let doc: WfDoc = at.doc
      for (const op of f.ops) doc = applyOp(doc, op, opts).doc
      return doc.source !== at.doc.source
    } catch (e) {
      if (e instanceof OpError) return false
      throw e
    }
  })
}

/* ─────────────────────────── problems on connections ─────────────────────────── */

function edgeProblems(
  at: Snapshot,
  diagnostics: readonly Diagnostic[],
  visible: readonly DesignerNode[],
): EdgeProblem[] {
  const shown = new Set(visible.map((n) => n.uid))
  const out: EdgeProblem[] = []
  for (const d of diagnostics) {
    const dag = d.task?.dag ?? at.graph.entry
    const uid = (name: string) => uidOf(at.graph.entry, dag, name)
    if (d.code === 'graph/cycle' && d.subject?.cycle) {
      const c = d.subject.cycle
      for (let i = 0; i + 1 < c.length; i++) {
        const [s, t] = [uid(c[i]), uid(c[i + 1])]
        if (!shown.has(s) || !shown.has(t)) continue
        out.push({
          id: `${s}->${t}`,
          source: s,
          target: t,
          level: 'error',
          message: `Part of a circle: ${c.join(' → ')}. None of these can start.`,
          fixes: [{
            id: 'remove-connection',
            label: `Stop "${c[i + 1]}" waiting for "${c[i]}"`,
            ops: [{ op: 'disconnect', source: s, target: t }],
          }],
        })
      }
    } else if (d.code === 'graph/reference-without-dependency' && d.task && d.subject?.reads) {
      const s = uid(d.subject.reads)
      const t = d.task.uid
      if (!shown.has(s) || !shown.has(t) || out.some((p) => p.id === `${s}->${t}`)) continue
      out.push({
        id: `${s}->${t}`,
        source: s,
        target: t,
        level: 'warning',
        message: d.message,
        missing: true,
        fixes: quickFixes(at, d, {}).map((f) => ({
          ...f,
          label: `Connect them: ${f.label.charAt(0).toLowerCase()}${f.label.slice(1)}`,
        })),
      })
    }
  }
  return out
}

/* ─────────────────────────── the adapter ─────────────────────────── */

function add(
  entry: PaletteEntry,
  place: { at?: { x: number; y: number }; lane?: 'exit'; dag?: string },
  at: Snapshot,
): AddPlan {
  if (entry.id === FAN_OUT_ID) {
    const name = uniqueName(entry.baseName, names(at.graph))
    let uid: string | null = null
    return {
      steps: [
        () => ({
          op: 'addNode',
          palette: 'container',
          name,
          at: place.at,
          lane: place.lane,
          dag: place.dag,
        }),
        (s, prev) => {
          uid = prev?.created?.uid ?? null
          const n = uid ? findNode(s.graph, uid) : undefined
          return n
            ? { op: 'set', path: [...n.path, 'withItems'], value: ['one', 'two', 'three'] }
            : null
        },
        (s) => {
          const n = uid ? findNode(s.graph, uid) : undefined
          return n?.templatePath
            ? {
              op: 'set',
              path: [...n.templatePath, 'container', 'args'],
              value: ['echo "{{item}}"'],
            }
            : null
        },
      ],
      label: () => `Added Fan-out "${name}" (one pod per item)`,
    }
  }
  return {
    steps: [
      () => ({ op: 'addNode', palette: entry.id, at: place.at, lane: place.lane, dag: place.dag }),
    ],
    label: (uid) => `Added ${entry.title} "${tail(uid)}"`,
  }
}

export const argoAdapter: EngineAdapter = {
  id: 'argo',
  label: 'Argo Workflows',
  detect(doc) {
    // Two scalars, not the whole document: this runs on every edit.
    const kind = getIn<unknown>(doc, ['kind'])
    const api = getIn<unknown>(doc, ['apiVersion'])
    return typeof kind === 'string' && ARGO_KINDS.has(kind) &&
      (api === undefined || String(api).startsWith('argoproj.io/'))
  },
  project: (doc, opts) => project(doc, opts),
  applyOp: (doc, op: Op, opts) => applyOp(doc, op, opts),
  palette: (catalogue, caps) => designerPalette(catalogue, caps),
  add: (entry, place, at) => add(entry, place, at),
  validateLocal,
  quickFixes,
  edgeProblems,
  clipboard: {
    copy: copySteps,
    paste: (g, dag, text, offset) => pastePlan(g, dag, readClip(text), offset),
  },
  remote: { admission: true, lint: true },
  testRun: {
    blocker(at, diagnostics) {
      if (at.frozen) return 'The YAML does not parse.'
      if (at.graph.resource.kind !== 'WorkflowTemplate') {
        return 'Only a WorkflowTemplate can be test-run as a draft.'
      }
      const errors = diagnostics.filter((d) => d.level === 'error').length
      if (errors) return `Fix ${errors} error${errors === 1 ? '' : 's'} first.`
      return null
    },
  },
  starters: (caps) => starters(caps),
  empty: emptyWorkflow,
}
