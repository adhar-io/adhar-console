import type { WfDoc } from '../doc.ts'
import { getIn } from '../doc.ts'
import type { NodeKind } from '../kinds.ts'
import type { DesignerGraph, DesignerNode, ProjectOptions } from '../project.ts'
import { project as projectArgo } from '../project.ts'
import { obj, str } from '../shape.ts'
import type { Diagnostic } from '../validate.ts'
import { durableKindOf } from './palette.ts'
import { diagnosticsOf, validateRaw } from './validate.ts'

/**
 * A DurableWorkflow on the canvas (design 0029 §8.4). The document shapes
 * agree where the engines agree — `spec.templates[].dag.tasks[]`,
 * `depends`, `entrypoint`, `onExit` — so the drawing is the shared
 * projection (`project.ts`); what differs is:
 *
 * - level A: the durable validator (`validate.ts`, the Go validator's twin)
 *   in place of Argo's, its findings placed on the task or template they are
 *   about;
 * - the kinds Argo has no word for: a `signal` template, a `workflow:`
 *   (code-first) or `workflowRef:` task, a `templateRef` that is not the
 *   approval (a delegation to Argo), and a `suspend` that is always a
 *   durable timer;
 * - the compensate badge (a saga step).
 *
 * The document is never rewritten to be drawn: a field the canvas does not
 * understand stays in the YAML and the validator names it (INV-T9).
 */

/** The durable validator's findings on a document, in the designer's vocabulary. */
export function durableDiagnostics(d: WfDoc): Diagnostic[] {
  if (d.errors.length) return []
  const spec = getIn<unknown>(d, ['spec'])
  const entry = str(obj(spec)?.entrypoint) ?? ''
  if (spec === undefined) {
    return [{ level: 'error', code: 'durable/no-spec', message: 'A DurableWorkflow needs a spec.', path: [], source: 'client' }]
  }
  return diagnosticsOf(d, validateRaw(spec), entry)
}

function retag(d: WfDoc, n: DesignerNode): DesignerNode {
  const body = obj(getIn<unknown>(d, n.path))
  const tmpl = n.templatePath ? obj(getIn<unknown>(d, n.templatePath)) : undefined
  // A leaf entry (no task) is drawn from its template alone.
  const isTask = n.dag !== ''
  const kind: NodeKind = (isTask ? durableKindOf(body, tmpl) : durableKindOf({}, tmpl)) ?? n.kind
  const badges = { ...n.badges }
  const comp = str(obj(body?.compensate)?.template)
  if (isTask && comp) badges.compensate = comp
  const group = n.group ? { ...n.group, nodes: n.group.nodes.map((c) => retag(d, c)) } : undefined
  return { ...n, kind, badges, ...(group ? { group } : {}) }
}

/** Project a DurableWorkflow. */
export function projectDurable(d: WfDoc, opts: ProjectOptions = {}): DesignerGraph {
  const g = projectArgo(d, { ...opts, diagnostics: durableDiagnostics })
  const templates = g.templates.map((t) => {
    const body = obj(getIn<unknown>(d, t.path))
    const k = body?.signal !== undefined ? 'signal' : body?.suspend !== undefined ? 'timer' : t.kind
    return { ...t, kind: k as NodeKind }
  })
  return {
    ...g,
    nodes: g.nodes.map((n) => retag(d, n)),
    templates,
    ...(g.exitLane ? { exitLane: { ...g.exitLane, nodes: g.exitLane.nodes.map((n) => retag(d, n)) } } : {}),
  }
}
