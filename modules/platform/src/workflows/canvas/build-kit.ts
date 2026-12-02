import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { fieldsFor, type InspectorField } from '../model/kinds.ts'
import { allNodes, type DesignerGraph, findNode } from '../model/project.ts'
import { platformCatalogue } from '../model/testdata.ts'
import {
  designerPalette,
  type DesignerState,
  EMPTY_WORKFLOW,
  init,
  reduce,
} from './designer-state.ts'

/**
 * Test support (never imported by the app): a workflow built from EVERY
 * palette entry through the reducer the canvas drives — dropped, configured
 * through every inspector field, chained — for `every_entry_test.ts` and the
 * BFF's `server/workflows/builder_contract_test.ts`.
 */

export const catalogue = platformCatalogue()
export const opts = { catalogue }

/** A value a person could type into each kind of control. */
export function sample(f: InspectorField): unknown {
  if (f.options?.length) return f.options[f.options.length > 1 ? 1 : 0]
  switch (f.control) {
    case 'toggle':
      return true
    case 'number':
      return '2'
    case 'duration':
      return '10m'
    case 'string-list':
      return 'one\ntwo'
    case 'env':
      return 'LEVEL=debug'
    case 'secret-env':
      return 'TOKEN=api-credentials/token'
    case 'headers':
      return 'Accept: application/json'
    case 'resources':
      return 'requests: {cpu: 50m, memory: 64Mi}\nlimits: {cpu: 200m, memory: 128Mi}'
    case 'volumes':
      return 'scratch'
    case 'yaml':
      return 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  generateName: built-\ndata:\n  k: v\n'
    case 'code':
      return 'set -eu\necho built\n'
    case 'approvers':
      return 'ws-team-payments'
    case 'template-picker':
      return 'cluster:adhar-steps/http-check'
    case 'batchjob-picker':
      return 'nightly-report'
    case 'gameday-picker':
      return 'checkout-latency'
    default:
      break
  }
  if (f.id === 'image') return 'docker.io/library/alpine:3.20'
  if (f.id === 'url') return 'https://shop.shop-dev.svc/healthz'
  if (f.id === 'when') return '{{workflow.parameters.go}} == yes'
  if (f.id === 'workingDir') return '/work'
  if (f.id === 'successCondition' || f.id === 'failureCondition') {
    return f.target === 'template' && f.path[0] === 'http'
      ? 'response.statusCode == 200'
      : 'status.succeeded > 0'
  }
  return `value-of-${f.id.replace(/[^a-z0-9]+/gi, '-')}`
}

/** The fields an edit may be typed into for a node: all of them except the one drawn on the canvas. */
export function editable(g: DesignerGraph, uid: string): InspectorField[] {
  const n = findNode(g, uid)!
  return fieldsFor(n.kind, n.template.ref, catalogue, n.template.local !== undefined).filter((f) =>
    f.id !== 'depends' && !(f.target === 'template' && !n.templatePath)
  )
}

/** Every palette entry dropped, configured and chained; the uids in order. */
export function buildAll(): {
  s: DesignerState
  uids: string[]
  typed: Map<string, Map<string, unknown>>
} {
  const entries = designerPalette(catalogue, { batch: true, gamedays: true })
  let s = init(
    EMPTY_WORKFLOW.replace(
      '  templates:',
      '  arguments:\n    parameters:\n      - name: go\n        value: "yes"\n  templates:',
    ),
    opts,
  )
  const uids: string[] = []
  const typed = new Map<string, Map<string, unknown>>()
  entries.forEach((e, i) => {
    const before = new Set(allNodes(s.session.graph, true).map((n) => n.uid))
    s = reduce(s, { type: 'drop', entry: e.id, at: { x: 200 + i * 320, y: 120 } })
    if (s.picking) {
      s = reduce(s, {
        type: 'pick',
        ref: { name: 'adhar-steps', template: 'http-check', clusterScope: true },
      })
    }
    assertEquals(s.status?.tone, 'info', `${e.id}: ${s.status?.text}`)
    const uid = allNodes(s.session.graph, true).find((n) => !before.has(n.uid))!.uid
    // A sub-flow is built inside, too: drop a step onto it.
    if (e.id === 'subflow') s = reduce(s, { type: 'drop', entry: 'container', dag: 'group' })
    const mine = new Map<string, unknown>()
    for (const f of editable(s.session.graph, uid)) {
      const raw = sample(f)
      const next = reduce(s, { type: 'field', node: uid, field: f, raw })
      assertEquals(
        next.fieldError,
        undefined,
        `${e.id}.${f.id} = ${JSON.stringify(raw)}: ${next.fieldError?.text}`,
      )
      s = next
      mine.set(f.id, raw)
    }
    typed.set(uid, mine)
    const n = findNode(s.session.graph, uid)!
    if (n.lane === 'main' && uids.length) {
      s = reduce(s, { type: 'connect', source: uids[uids.length - 1], target: uid })
      assertEquals(s.status?.tone, 'info', `${e.id}: ${s.status?.text}`)
    }
    if (n.lane === 'main') uids.push(uid)
  })
  return { s, uids, typed }
}

/** What the canvas draws, as data. */
export const picture = (g: DesignerGraph) => ({
  nodes: allNodes(g, true).map((n) => ({
    uid: n.uid,
    kind: n.kind,
    lane: n.lane,
    title: n.title,
    template: n.template,
    badges: n.badges,
    position: n.position,
  })),
  edges: [...g.edges, ...(g.exitLane?.edges ?? [])].map((e) => ({
    id: e.id,
    condition: e.condition,
  })),
})
