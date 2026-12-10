import type { WfDoc } from './doc.ts'
import type { CatalogueStep, InspectorField, PaletteEntry } from './kinds.ts'
import type { ApplyOptions, Op, OpResult } from './ops.ts'
import type { DesignerGraph, DesignerNode, ProjectOptions } from './project.ts'
import type { Starter } from './starters.ts'
import type { Diagnostic } from './validate.ts'

/**
 * The engine a designer document targets (design 0029 §8.4): ONE canvas, ONE
 * state machine (`canvas/designer-state.ts`), ONE session with snapshot undo
 * (`session.ts`) — and an `EngineAdapter` for everything that depends on what
 * the YAML means: how it is drawn (`project`), how a gesture changes it
 * (`applyOp`), what the palette offers and what a drop writes, what is wrong
 * with it, how a problem is fixed, how a selection is copied, whether it can be
 * test-run, and what an empty document looks like.
 *
 * The canvas, the selection, the connection rules that hold for any DAG
 * (`canvas/connect-rules.ts`), alignment, tidy and motion know nothing of an
 * engine: they work on the `DesignerGraph` every adapter projects to.
 *
 * Adapters: `argo/adapter.ts` (WorkflowTemplate, CronWorkflow,
 * ClusterWorkflowTemplate, Workflow — today's behaviour) and
 * `temporal/adapter.ts` (DurableWorkflow: its own palette, kinds, inspector
 * fields and level A — the Go validator's twin — over the same edits). The registry is
 * `engines.ts`. The contract is written up in `docs/architecture/workflow-engine-adapter.md`.
 *
 * Types only: no runtime import, so adapters and the session can both depend
 * on it without a cycle.
 */

/** 'argo' and 'temporal' ship; a test may register an engine of its own. */
export type EngineId = string

/** What the cluster can do, as far as the palette and the starters care. */
export interface EngineCaps {
  batch?: boolean
  gamedays?: boolean
}

/** Options every adapter call takes: the step libraries on the cluster and validation settings. */
export type EngineOptions = ProjectOptions & ApplyOptions

/** The document and its drawing at a moment of an edit (a `Session` is one). */
export interface Snapshot {
  readonly doc: WfDoc
  readonly graph: DesignerGraph
}

/** Where a palette drop lands (the designer has already worked out the DAG and lane). */
export interface AddPlace {
  at?: { x: number; y: number }
  lane?: 'exit'
  /** A DAG other than the entry (an opened or targeted sub-flow). */
  dag?: string
}

/**
 * What a palette drop writes: the operations, applied in order as ONE undo
 * step (each may read what the one before created, through `prev`), and how
 * the result is announced. The designer finds the new card's uid from the
 * first result that reports `created`.
 */
export interface AddPlan {
  steps: Array<(s: Snapshot, prev: OpResult | undefined) => Op | null>
  label(uid: string): string
}

/** A mechanical repair of one problem: its operations are applied as one undo step. */
export interface QuickFix {
  id: string
  /** Imperative and specific: "Remove the dependency on "ghost"". */
  label: string
  ops: Op[]
}

/** A problem drawn on a connection (or on a connection that is missing). */
export interface EdgeProblem {
  /** The drawn edge's id, or `<source>-><target>` of a connection that should exist and does not. */
  id: string
  source: string
  target: string
  level: Diagnostic['level']
  message: string
  /** The connection is not drawn yet: the canvas shows it as a dashed proposal. */
  missing?: boolean
  fixes: QuickFix[]
}

/** Copy / paste of several steps (an engine without one says so instead). */
export interface EngineClipboard {
  copy(doc: WfDoc, g: DesignerGraph, uids: readonly string[]): string | null
  paste(
    g: DesignerGraph,
    dag: string,
    text: string,
    offset: number,
  ): { ops: Op[]; uids: string[]; dropped: number }
}

export interface EngineAdapter {
  id: EngineId
  /** How the engine is named to a person ("Argo Workflows"). */
  label: string
  /** Whether this adapter owns the document (by apiVersion and kind). */
  detect(doc: WfDoc): boolean
  /** Document → canvas. Deterministic; the graph is never stored. */
  project(doc: WfDoc, opts: EngineOptions): DesignerGraph
  /** One edit. Throws `OpError` (only) when it cannot apply, leaving `doc` as it was. */
  applyOp(doc: WfDoc, op: Op, opts: EngineOptions): OpResult
  /** What the palette offers on this cluster. */
  palette(catalogue: readonly CatalogueStep[], caps: EngineCaps): PaletteEntry[]
  /** What dropping `entry` writes. */
  add(entry: PaletteEntry, place: AddPlace, at: Snapshot, opts: EngineOptions): AddPlan
  /** Level A, plus what only the designer can see (the projection's diagnostics included). */
  validateLocal(at: Snapshot, opts: EngineOptions, frozen: boolean): Diagnostic[]
  /** The mechanical repairs of one diagnostic (none, when the fix needs a person's judgement). */
  quickFixes(at: Snapshot, d: Diagnostic, opts: EngineOptions): QuickFix[]
  /** Problems to draw on connections: drawn ones that are wrong, and missing ones that are needed. */
  edgeProblems(
    at: Snapshot,
    diagnostics: readonly Diagnostic[],
    visible: readonly DesignerNode[],
  ): EdgeProblem[]
  /** The inspector fields of a node (absent: Argo's, `kinds.ts` `fieldsFor`). */
  fields?(node: DesignerNode, catalogue: readonly CatalogueStep[]): InspectorField[]
  /** The workflow's own fields, shown with nothing selected (absent: none, only the parameters list). */
  workflowFields?(): InspectorField[]
  /** An engine rule on top of the DAG rules every engine shares (null: no objection). */
  connectionRule?(at: Snapshot, source: DesignerNode, target: DesignerNode): string | null
  clipboard?: EngineClipboard
  /** Which remote checks the page may run for this engine (design 0029 §8.5, levels B and C). */
  remote: { admission: boolean; lint: boolean }
  /** Why a test run is not offered now (null: it is). */
  testRun: {
    blocker(at: Snapshot & { frozen: boolean }, diagnostics: readonly Diagnostic[]): string | null
  }
  starters(caps: EngineCaps): Starter[]
  /** An empty document of this engine under a name and namespace. */
  empty(name: string, namespace?: string): string
}
