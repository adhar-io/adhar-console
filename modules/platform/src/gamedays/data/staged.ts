import type { AlertExpectation, GameDayFault, GameDayParameters, GameDayStage, LoadSpec, OnHypothesisFailure } from './plan.ts'

/**
 * The plan as a STAGED graph (design 0026 §8.8 "Plan designer"): columns are
 * stages, time runs left to right, and the nodes stacked in one column run in
 * parallel. Edges are derived from order — there are no free-form edges — so
 * the compile back to a plan is deterministic, and `graphToPlan(planToGraph(p))`
 * equals `p` exactly (every key the plan had, nothing it did not; unknown keys
 * included). That round trip is the designer's contract; `staged_test.ts`
 * holds it.
 */

export interface StagedColumn {
  name: string
  checkpoint?: GameDayStage['checkpoint']
  onHypothesisFailure?: OnHypothesisFailure
  faults: GameDayFault[]
  /** The stage's `expect` minus `alerts` (kept verbatim). */
  expect?: Omit<NonNullable<GameDayStage['expect']>, 'alerts'>
  alerts?: AlertExpectation[]
  /** Keys this console does not know, carried untouched. */
  rest: Record<string, unknown>
}

export interface StagedGraph {
  /** Everything that is not on the canvas: the charter tabs edit these. */
  charter: Omit<GameDayParameters, 'stages' | 'load'>
  /** Load runs beside every stage (one lane). Absent ≠ empty. */
  load?: LoadSpec[]
  columns: StagedColumn[]
}

const STAGE_KEYS = new Set(['name', 'checkpoint', 'onHypothesisFailure', 'faults', 'expect'])

export function planToGraph(p: GameDayParameters): StagedGraph {
  const { stages, load, ...charter } = p
  return {
    charter: structuredClone(charter),
    ...(load !== undefined ? { load: structuredClone(load) } : {}),
    columns: (stages ?? []).map((s) => {
      const rest: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(s)) if (!STAGE_KEYS.has(k)) rest[k] = structuredClone(v)
      const col: StagedColumn = { name: s.name, faults: structuredClone(s.faults ?? []), rest }
      if ('checkpoint' in s) col.checkpoint = structuredClone(s.checkpoint)
      if ('onHypothesisFailure' in s) col.onHypothesisFailure = s.onHypothesisFailure
      if ('expect' in s) {
        const { alerts, ...other } = s.expect ?? {}
        col.expect = structuredClone(other)
        if (s.expect && 'alerts' in s.expect) col.alerts = structuredClone(alerts)
      }
      return col
    }),
  }
}

export function graphToPlan(g: StagedGraph): GameDayParameters {
  const stages: GameDayStage[] = g.columns.map((c) => {
    const s: GameDayStage = { ...structuredClone(c.rest), name: c.name, faults: structuredClone(c.faults) }
    if ('checkpoint' in c) s.checkpoint = structuredClone(c.checkpoint)
    if ('onHypothesisFailure' in c) s.onHypothesisFailure = c.onHypothesisFailure
    if ('expect' in c || 'alerts' in c) {
      s.expect = { ...structuredClone(c.expect ?? {}), ...('alerts' in c ? { alerts: structuredClone(c.alerts) } : {}) }
    }
    return s
  })
  return {
    ...structuredClone(g.charter),
    ...('load' in g ? { load: structuredClone(g.load) } : {}),
    stages,
  } as GameDayParameters
}

/* ─────────────────────────── layout ─────────────────────────── */

export type NodeKind = 'checkpoint' | 'fault' | 'expect' | 'load'

export interface LaidNode {
  id: string
  kind: NodeKind
  column: number
  row: number
  stage?: number
  index?: number
}

export interface Edge {
  from: string
  to: string
}

export const nodeId = {
  checkpoint: (stage: number) => `s${stage + 1}-cp`,
  fault: (stage: number, i: number) => `s${stage + 1}-f${i}`,
  expect: (stage: number, i: number) => `s${stage + 1}-x${i}`,
  load: (i: number) => `load-${i}`,
}

/**
 * Deterministic positions: per column the checkpoint (if any) on row 0, then
 * the faults, then the alert expectations. Load nodes sit in column -1 (the
 * lane that spans the run).
 */
export function layout(g: StagedGraph): { nodes: LaidNode[]; edges: Edge[] } {
  const nodes: LaidNode[] = []
  const edges: Edge[] = []
  ;(g.load ?? []).forEach((_, i) => nodes.push({ id: nodeId.load(i), kind: 'load', column: -1, row: i, index: i }))
  let prevTails: string[] = []
  g.columns.forEach((c, s) => {
    let row = 0
    const heads: string[] = []
    if (c.checkpoint !== undefined) {
      const id = nodeId.checkpoint(s)
      nodes.push({ id, kind: 'checkpoint', column: s, row: row++, stage: s })
      for (const t of prevTails) edges.push({ from: t, to: id })
      heads.push(id)
    }
    const faultIds = c.faults.map((_, i) => {
      const id = nodeId.fault(s, i)
      nodes.push({ id, kind: 'fault', column: s, row: row++, stage: s, index: i })
      return id
    })
    if (heads.length) for (const f of faultIds) edges.push({ from: heads[0], to: f })
    else for (const t of prevTails) for (const f of faultIds) edges.push({ from: t, to: f })
    ;(c.alerts ?? []).forEach((_, i) => {
      const id = nodeId.expect(s, i)
      nodes.push({ id, kind: 'expect', column: s, row: row++, stage: s, index: i })
      for (const f of faultIds) edges.push({ from: f, to: id })
    })
    prevTails = faultIds.length ? faultIds : heads
  })
  return { nodes, edges }
}

/* ─────────────────────────── operations (pure, immutable) ─────────────────────────── */

const clone = (g: StagedGraph): StagedGraph => structuredClone(g)

/** A stage name not yet used: `base`, `base-2`, … (the XRD's 30-character limit kept). */
export function freshStageName(g: StagedGraph, base = 'stage'): string {
  const clean = base.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 26) || 'stage'
  const taken = new Set(g.columns.map((c) => c.name))
  if (!taken.has(clean)) return clean
  for (let i = 2; ; i++) if (!taken.has(`${clean}-${i}`)) return `${clean}-${i}`
}

export function addStage(g: StagedGraph, at = g.columns.length, name?: string): StagedGraph {
  const n = clone(g)
  n.columns.splice(at, 0, { name: freshStageName(g, name ?? `stage-${g.columns.length + 1}`), faults: [], rest: {} })
  return n
}

export function removeStage(g: StagedGraph, stage: number): StagedGraph {
  const n = clone(g)
  n.columns.splice(stage, 1)
  return n
}

export function moveStage(g: StagedGraph, from: number, to: number): StagedGraph {
  const n = clone(g)
  const [c] = n.columns.splice(from, 1)
  n.columns.splice(Math.max(0, Math.min(to, n.columns.length)), 0, c)
  return n
}

export function updateStage(g: StagedGraph, stage: number, patch: Partial<Omit<StagedColumn, 'faults' | 'rest'>>): StagedGraph {
  const n = clone(g)
  const c = n.columns[stage]
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete (c as unknown as Record<string, unknown>)[k]
    else (c as unknown as Record<string, unknown>)[k] = v
  }
  return n
}

export function addFault(g: StagedGraph, stage: number, fault: GameDayFault): StagedGraph {
  const n = clone(g)
  n.columns[stage].faults.push(structuredClone(fault))
  return n
}

export function updateFault(g: StagedGraph, stage: number, index: number, fault: GameDayFault): StagedGraph {
  const n = clone(g)
  n.columns[stage].faults[index] = structuredClone(fault)
  return n
}

export function removeFault(g: StagedGraph, stage: number, index: number): StagedGraph {
  const n = clone(g)
  n.columns[stage].faults.splice(index, 1)
  return n
}

/** Move a fault to another stage (appended); moving within a stage reorders. */
export function moveFault(g: StagedGraph, from: { stage: number; index: number }, to: { stage: number; index?: number }): StagedGraph {
  const n = clone(g)
  const [f] = n.columns[from.stage].faults.splice(from.index, 1)
  const target = n.columns[to.stage].faults
  target.splice(to.index ?? target.length, 0, f)
  return n
}

export function setCheckpoint(g: StagedGraph, stage: number, checkpoint: StagedColumn['checkpoint'] | null): StagedGraph {
  const n = clone(g)
  if (checkpoint === null) delete n.columns[stage].checkpoint
  else n.columns[stage].checkpoint = structuredClone(checkpoint)
  return n
}

export function addExpectation(g: StagedGraph, stage: number, alert: AlertExpectation): StagedGraph {
  const n = clone(g)
  const c = n.columns[stage]
  c.alerts = [...(c.alerts ?? []), structuredClone(alert)]
  return n
}

export function removeExpectation(g: StagedGraph, stage: number, index: number): StagedGraph {
  const n = clone(g)
  n.columns[stage].alerts?.splice(index, 1)
  return n
}

export function setLoad(g: StagedGraph, load: LoadSpec[] | undefined): StagedGraph {
  const n = clone(g)
  if (load === undefined) delete n.load
  else n.load = structuredClone(load)
  return n
}

/**
 * The escalation ladder (palette building block): one scenario, three stages
 * of growing blast radius — one pod, then half, then a majority — with a
 * checkpoint before each step up.
 */
export function escalationLadder(g: StagedGraph, at: number, scenario: string, app: string, duration?: string): StagedGraph {
  const n = clone(g)
  const rungs: Array<[string, Partial<GameDayFault>, string | undefined]> = [
    ['one', { mode: 'one' }, undefined],
    ['half', { mode: 'percent', percent: 50 }, `One pod of ${app} held. Escalate to half of them?`],
    ['majority', { mode: 'percent', percent: 75 }, `Half of ${app} held. Escalate to a majority?`],
  ]
  const cols = rungs.map(([suffix, m, question]): StagedColumn => {
    const name = freshStageName({ ...n, columns: [...n.columns] }, `${scenario}-${suffix}`)
    const col: StagedColumn = { name, faults: [{ scenario, app, ...m, ...(duration ? { duration } : {}) }], rest: {} }
    if (question) col.checkpoint = { question }
    n.columns.splice(at, 0, col)
    at++
    return col
  })
  void cols
  return n
}

/** A compound group: several faults in ONE stage (they run together). */
export function compoundGroup(g: StagedGraph, at: number, faults: GameDayFault[], name = 'compound'): StagedGraph {
  const n = clone(g)
  n.columns.splice(at, 0, { name: freshStageName(g, name), faults: structuredClone(faults.slice(0, 5)), rest: {} })
  return n
}

/** Computed sentence per fault (Scope & blast radius tab): "1 of 2 payments pods in shop-test". */
export function blastSentence(f: GameDayFault, replicas: number | undefined, namespace: string | undefined): string {
  const where = namespace ? ` in ${namespace}` : ''
  const total = replicas !== undefined ? ` of ${replicas}` : ''
  switch (f.mode ?? 'one') {
    case 'all':
      return `all${total} ${f.app} pods${where}`
    case 'percent': {
      const pct = f.percent ?? 0
      if (replicas !== undefined) return `${Math.max(1, Math.ceil((replicas * pct) / 100))}${total} ${f.app} pods (${pct}%)${where}`
      return `${pct}% of ${f.app} pods${where}`
    }
    default:
      return `1${total} ${f.app} pods${where}`
  }
}
