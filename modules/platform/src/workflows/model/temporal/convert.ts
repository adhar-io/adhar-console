import type { Document } from 'yaml'
import { isMap, Pair, Scalar } from 'yaml'
import { deleteNode, edit, getIn, setNode, toJS, type WfDoc } from '../doc.ts'
import { DURABLE_API, DURABLE_KIND } from './adapter.ts'
import { jsonData } from './spec.ts'
import { CATALOGUE_TEMPLATE, type GoDiagnostic, validateRaw } from './validate.ts'

/**
 * Convert between an Argo WorkflowTemplate and a DurableWorkflow (design 0029
 * §7.2): adhar `platform/workflows/durable/convert.go`, the rules the CLI's
 * `durable convert` runs, ported so the Convert dialog shows the SAME three
 * lists before anything is written. Pinned against `convert_test.go`'s cases
 * in `convert_test.ts`.
 *
 * The two documents share their vocabulary on purpose, so the common subset
 * converts WITHOUT CHANGE. Everything outside it follows one rule — nothing is
 * dropped silently:
 *
 *   - a field the target cannot honour is REFUSED, by path, with the reason,
 *     and the conversion is blocked ("Argo only" one way, "Temporal only" the
 *     other);
 *   - a field borrowed with a stated difference converts and is listed as a
 *     NOTE (outputs.result, outputs from valueFrom.path, an expression
 *     retryStrategy.limit, a templateRef that becomes a delegation);
 *   - `when` is different on purpose (CEL here, govaluate in Argo) and is not
 *     translated either way.
 */

export interface ConvertReport {
  /** Fields that block the conversion: path → why. */
  refused: GoDiagnostic[]
  /** The stated differences the converted document carries. */
  notes: GoDiagnostic[]
  /** The durable interpreter's own errors on the result (it converted; it would be refused as it is). */
  invalid: GoDiagnostic[]
}

export const reportOk = (r: ConvertReport): boolean => r.refused.length === 0 && r.invalid.length === 0

export const CONVERT_CONTRACT = 1

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const copy = (v: Record<string, unknown>): Record<string, unknown> => jsonData(structuredClone(v)) as Record<string, unknown>

/** `durable.ArgoToDurable`: the spec is returned even when refused, so it can be shown. */
export function argoToDurable(argo: Record<string, unknown>): { spec: Record<string, unknown>; report: ConvertReport } {
  const report: ConvertReport = { refused: [], notes: [], invalid: [] }
  const spec = copy(argo)
  if (!('contract' in spec)) spec.contract = CONVERT_CONTRACT
  const verdict = validateRaw(spec)
  for (const d of verdict.errors) {
    if (d.path === '' && d.message.startsWith('spec ')) {
      // A shape the durable structs cannot hold: no field-level verdict is possible.
      report.refused.push({ path: 'spec', message: d.message })
    } else if (d.message.startsWith('Argo only:')) report.refused.push(d)
    else if (d.message.startsWith('unknown field')) {
      report.refused.push({ path: d.path, message: `Argo only: ${d.message.replace(/^unknown /, '')} has no meaning on the durable engine; remove it` })
    } else if (d.path.endsWith('.when')) {
      report.refused.push({
        path: d.path,
        message:
          `when is CEL on the durable engine (§7.2, different on purpose) and Argo expressions are not translated: rewrite it, e.g. tasks.a.outputs.result == 'ok' — ${d.message}`,
      })
    } else report.invalid.push(d)
  }
  report.notes = statedDifferences(spec)
  return { spec, report }
}

/** `durable.DurableToArgo`: `contract` goes, every interpreter-only field is refused. */
export function durableToArgo(dw: Record<string, unknown>): { spec: Record<string, unknown>; report: ConvertReport } {
  const report: ConvertReport = { refused: [], notes: [], invalid: [] }
  const spec = copy(dw)
  delete spec.contract
  const only = (path: string, what: string) =>
    report.refused.push({ path, message: `Temporal only: ${what} has no Argo equivalent; remove it or keep the durable engine` })
  for (const k of ['defaults', 'signals', 'schedules']) if (k in spec) only(`spec.${k}`, k)
  const tmpls = Array.isArray(spec.templates) ? spec.templates : []
  tmpls.forEach((ti, i) => {
    const t = isObj(ti) ? ti : {}
    const p = `spec.templates[${i}]`
    if ('signal' in t) only(`${p}.signal`, 'a signal wait')
    if ('subflow' in t) only(`${p}.subflow`, 'subflow isolation')
    if (isObj(t.http) && 'outputs' in t.http) only(`${p}.http.outputs`, 'http outputs')
    if (!isObj(t.dag)) return
    if ('maxParallel' in t.dag) only(`${p}.dag.maxParallel`, "dag.maxParallel (Argo's is template.parallelism)")
    const tasks = Array.isArray(t.dag.tasks) ? t.dag.tasks : []
    tasks.forEach((tk, j) => {
      const tm = isObj(tk) ? tk : {}
      const tp = `${p}.dag.tasks[${j}]`
      for (const k of ['compensate', 'workflow', 'workflowRef']) if (k in tm) only(`${tp}.${k}`, k)
      if (typeof tm.when === 'string' && tm.when.trim() !== '') {
        only(`${tp}.when`, "a CEL when (Argo's when is a govaluate expression over {{…}} tokens; §7.2, different on purpose)")
      }
    })
  })
  report.notes = statedDifferences(spec)
  return { spec, report }
}

const RESULT_REF = /\{\{\s*(tasks\.[^}]*\.outputs\.result|steps\.[^}]*\.outputs\.result)\s*\}\}|\btasks\.[A-Za-z0-9_-]+\.outputs\.result\b/

export const NOTE = {
  limit: 'an expression limit is resolved ONCE, at start, against the run\'s parameters (Argo: per retry)',
  outputs:
    'output parameters are read by the platform wrapper from valueFrom.path, within the 4096-byte termination message (Argo: by the executor, larger)',
  delegation:
    'a templateRef runs as its own Argo Workflow in the run\'s namespace (workflowTemplateRef + entrypoint), with the WorkflowTemplate\'s workflow-level settings and retries, once; its outputs are the Workflow\'s (Argo: the template is inlined into the calling workflow)',
  result: 'outputs.result is the LAST 3 KiB of the step\'s stdout (Argo: all of a script\'s stdout)',
} as const

/** §7.2's "borrowed, with a stated difference" fields a spec uses. */
export function statedDifferences(spec: Record<string, unknown>): GoDiagnostic[] {
  const out: GoDiagnostic[] = []
  const seen = new Set<string>()
  const note = (path: string, message: string) => {
    if (seen.has(path + message)) return
    seen.add(path + message)
    out.push({ path, message })
  }
  const tmpls = Array.isArray(spec.templates) ? spec.templates : []
  tmpls.forEach((ti, i) => {
    const t = isObj(ti) ? ti : {}
    const p = `spec.templates[${i}]`
    if (isObj(t.retryStrategy) && typeof t.retryStrategy.limit === 'string') note(`${p}.retryStrategy.limit`, NOTE.limit)
    if (isObj(t.outputs) && Array.isArray(t.outputs.parameters) && t.outputs.parameters.length > 0) note(`${p}.outputs.parameters`, NOTE.outputs)
    if (isObj(t.dag)) {
      const tasks = Array.isArray(t.dag.tasks) ? t.dag.tasks : []
      tasks.forEach((ki, j) => {
        const ref = isObj(ki) && isObj(ki.templateRef) ? ki.templateRef : undefined
        if (!ref || (ref.name === CATALOGUE_TEMPLATE && ref.template === 'approval')) return
        note(`${p}.dag.tasks[${j}].templateRef`, NOTE.delegation)
      })
    }
    walkStrings(t, p, (path, s) => {
      if (RESULT_REF.test(s)) note(path, NOTE.result)
    })
  })
  // Go's sort.Slice is not stable; paths are unique per message here, so a stable sort by path agrees.
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

function walkStrings(v: unknown, path: string, fn: (path: string, s: string) => void) {
  if (typeof v === 'string') fn(path, v)
  else if (Array.isArray(v)) v.forEach((e, i) => walkStrings(e, `${path}[${i}]`, fn))
  else if (isObj(v)) {
    for (const k of Object.keys(v).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) walkStrings(v[k], `${path}.${k}`, fn)
  }
}

/* ─────────────────────────── the whole document ─────────────────────────── */

export const ARGO_API = 'argoproj.io/v1alpha1'

export type ConvertTarget = 'temporal' | 'argo'

export interface DocumentConversion {
  /** The converted YAML: comments, order and quoting kept; only apiVersion, kind and spec.contract change. */
  text?: string
  report: ConvertReport
  /** Why the document cannot be converted at all (its kind), when it cannot. */
  blocked?: string
}

/**
 * Convert a designer document. The YAML is EDITED, not regenerated: the
 * common subset is the same text afterwards, comments included, so the
 * dialog's diff shows exactly the three lines that change. A refused field is
 * kept in the text shown (never dropped), and `report.refused` blocks it.
 */
export function convertDocument(d: WfDoc, to: ConvertTarget): DocumentConversion {
  const empty: ConvertReport = { refused: [], notes: [], invalid: [] }
  if (d.errors.length) return { report: empty, blocked: 'The YAML has errors; fix them in the YAML panel first.' }
  const root = toJS(d)
  const kind = isObj(root) ? root.kind : undefined
  const spec = isObj(root) && isObj(root.spec) ? root.spec : {}
  if (to === 'temporal') {
    if (kind !== 'WorkflowTemplate') {
      return {
        report: empty,
        blocked: kind === 'CronWorkflow'
          ? 'A CronWorkflow is not converted: convert the WorkflowTemplate it runs and declare the schedule in spec.schedules.'
          : `Only a WorkflowTemplate converts to a DurableWorkflow (this is a ${String(kind ?? 'document without a kind')}).`,
      }
    }
    const { report } = argoToDurable(spec)
    const next = edit(d, (doc) => {
      setNode(doc, ['apiVersion'], DURABLE_API)
      setNode(doc, ['kind'], DURABLE_KIND)
      if (getIn(d, ['spec', 'contract']) === undefined) prependKey(doc, ['spec'], 'contract', CONVERT_CONTRACT)
    })
    return { text: next.source, report }
  }
  if (kind !== DURABLE_KIND) return { report: empty, blocked: `Only a DurableWorkflow converts to an Argo WorkflowTemplate (this is a ${String(kind ?? 'document without a kind')}).` }
  const { report } = durableToArgo(spec)
  const next = edit(d, (doc) => {
    setNode(doc, ['apiVersion'], ARGO_API)
    setNode(doc, ['kind'], 'WorkflowTemplate')
    deleteNode(doc, ['spec', 'contract'])
  })
  return { text: next.source, report }
}

/** Put a key FIRST in a map (`contract` leads a DurableWorkflow's spec, as every example writes it). */
function prependKey(doc: Document, path: readonly (string | number)[], key: string, value: unknown) {
  const map = doc.getIn(path as unknown[], true)
  if (!isMap(map)) {
    setNode(doc, [...path, key], value)
    return
  }
  map.items.unshift(new Pair(new Scalar(key), new Scalar(value)))
}
