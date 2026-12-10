# The workflow designer's engine adapter

The workflow designer (`modules/platform/src/workflows/`) is one canvas for more
than one workflow engine. Argo Workflows and Temporal durable workflows
(design 0029 §8.4–§8.6 in the adhar repo) are its two engines. Everything
that depends on what a document *means* sits behind one interface,
`EngineAdapter` (`model/engine.ts`). Everything else is shared: the canvas, the
selection, the alignment guides, motion, tidy, undo and the connection rules
that hold for any DAG.

```
views/designer.tsx ─┐
canvas/designer-state.ts ──► engine(state) ──► EngineAdapter
canvas/designer-canvas.tsx ┘        ▲             ├── model/argo/adapter.ts      (Argo: today's behaviour)
model/session.ts ── engineOf(doc) ──┘             └── model/temporal/adapter.ts  (Temporal: DurableWorkflow)
                        model/engines.ts — the registry: which adapter owns a document
```

## Choosing the engine

`engines.ts` `adapterFor(doc)` asks each specific engine's `detect` and falls back
to Argo. Detection reads only the document's `apiVersion` and `kind`, because it
runs on every edit:

| Document | Adapter |
|---|---|
| `argoproj.io/v1alpha1` `WorkflowTemplate`, `CronWorkflow`, `ClusterWorkflowTemplate`, `Workflow` | Argo |
| `workflows.adhar.io/*` `DurableWorkflow` | Temporal |
| Anything else (an empty file, a `ConfigMap`, YAML that does not parse) | Argo, whose projection says what is wrong |

A session can pin an engine with `SessionOptions.adapter`. Without one, the
engine follows the text, so pasting a different document into the YAML panel
re-detects it.

## The interface

| Member | What it does | Argo | Temporal |
|---|---|---|---|
| `id`, `label` | Names the engine in messages ("…not available for Toy documents yet") | `argo`, "Argo Workflows" | `temporal`, "Temporal (durable workflows)" |
| `detect(doc)` | Says whether this engine owns the document | by `apiVersion`/`kind` | `DurableWorkflow` |
| `project(doc, opts)` | Document → `DesignerGraph` (deterministic; the graph is never stored) | `model/project.ts` | `model/temporal/project.ts` |
| `applyOp(doc, op, opts)` | One edit. Throws `OpError`, and only `OpError`, when it cannot apply | `model/ops.ts` | `model/ops.ts` with `durableApplyOptions` (its palette decides what a drop may be) |
| `palette(catalogue, caps)` | What the palette offers on this cluster | kinds + the cluster's step libraries + fan-out | `model/temporal/palette.ts`: only what contract 1 accepts |
| `add(entry, place, at)` | The operations a palette drop makes: one undo step, plus the status line | `addNode` (fan-out adds `withItems`) | `addNode`; a signal drop also declares it in `spec.signals`, once |
| `validateLocal(at, opts, frozen)` | Level A, plus what only the designer can see | `validate.ts` + empty required arguments | `model/temporal/validate.ts`, the twin of Go `validate.go` (the 126 shared vectors) |
| `quickFixes(at, diagnostic)` | Mechanical repairs; each one is one undo step | 12 codes (below) | 4: remove an Argo-only or unknown field, drop an unknown dependency, default requests, declare a signal |
| `edgeProblems(at, diagnostics, visible)` | Problems drawn on connections, including needed ones that are missing | circles, reads without a dependency | none |
| `fields?(node, catalogue)` | The inspector fields of a node | absent: `kinds.ts` `fieldsFor` | `durableFieldsFor` |
| `workflowFields?()` | The workflow's own fields, shown with nothing selected | absent: the parameters list only | `DURABLE_WORKFLOW_FIELDS` |
| `connectionRule?(at, s, t)` | The engine's rule on top of the shared DAG rules | none | none |
| `clipboard?` | Copy and paste of several steps | `model/argo/clipboard.ts` | the same copy and paste plan |
| `remote` | Which remote checks the page may run (§8.5 levels B and C) | admission + lint (argo-server) | lint only: `POST /api/workflows/temporal/lint` → adhar-interpreter-lint (`data/temporal.ts` `lintDurable`; a cluster without it answers 503 `lint_unavailable`, which is no verdict) |
| `testRun.blocker(at, diagnostics)` | Why a test run is not offered (null: it is) | WorkflowTemplate, no errors | no errors (the run is a `DurableRun` for a draft, `views/test-run-dialog.tsx` `durableTestRun`) |
| `starters(caps)` | Starting points offered on "New" | `model/starters.ts` | `model/temporal/starters.ts` (3, each validating clean) |
| `empty(name, ns)` | An empty document of this engine | empty WorkflowTemplate | empty DurableWorkflow |

`ApplyOptions.palette` decides what `addNode` may drop: an engine that passes its
own palette replaces Argo's, so an Argo-only entry cannot be dropped on a
DurableWorkflow even through a stale palette.

The **operation vocabulary** (`Op` in `model/ops.ts`) is shared. Generic
operations — `addNode`, `connect`, `disconnect`, `removeNode`, `rename`, `set`,
`unset`, `insert`, `setPositions`, `autoLayout` — mean the same for every
engine. Engine-specific ones — `convertStepsToDag`, `wrapEntry`,
`migrateDependencies`, `groupNodes`, `setArgument`, `addRef`, `stampDraft` — are
refused, with a reason, by an engine that has no such thing.

**Shared, never per engine:** the session and its snapshot undo; selection,
keyboard and navigation (`canvas/selection.ts`, `canvas/keys.ts`); the DAG
connection rules (no self, no circle, same graph, no expression target;
`canvas/connect-rules.ts`); alignment, drag, motion and level of detail;
"Tidy (ELK layered)" (`model/tidy.ts`, `canvas/tidy.ts`); and the canvas mapping
(`canvas/flow-model.ts`).

## Quick fixes (Argo)

Each fix is offered only if it applies cleanly to the current document. It is
dry-run first, so a fix that would close a circle is never offered.

| Diagnostic | Fix |
|---|---|
| `graph/unknown-dependency` | Remove the dependency on the missing task |
| `graph/cycle` | Cut one connection of the circle (one fix per connection; also on the connection itself) |
| `graph/reference-without-dependency` | Make the reader wait for the task it reads (also drawn as a dashed proposed connection) |
| `graph/duplicate-name` | Rename the second one to a free name |
| `graph/invalid-name`, `cel/task-name-digit` | Rename it to a valid name, rewriting every reference |
| `platform/missing-resources` | Set the platform default requests and limits |
| `platform/no-deadline` | Set `activeDeadlineSeconds: 3600` |
| `cel/timeout-on-steps-or-dag`, `cel/active-deadline-leaf-only` | Remove the field Argo ignores or refuses there |
| `cel/depends-and-dependencies` | Fold `dependencies` into `depends` |
| `designer/empty-argument` | Fill a required argument that has a closed set of values with the first value |

Anything that needs a person's judgement offers no fix: `depends` syntax, a
missing template, `continueOn` together with `depends`.

## Adding an engine

1. Implement `EngineAdapter` in `model/<engine>/adapter.ts`. `project` must return
   a `DesignerGraph` whose node `uid`s are unique on the canvas and whose `path`s
   point into the YAML.
2. Register it in `model/engines.ts` ahead of Argo.
3. Prove it with the reducer, as `model/engine_test.ts` does with a toy engine:
   drop, connect (shared rules and the engine's rule), move, remove, undo, a
   quick fix, the test-run rule, and a reasoned refusal of what it does not
   support.

Converting between the engines is `views/convert-dialog.tsx` over
`model/temporal/convert.ts` (the twin of Go `convert.go`): the common subset
converts unchanged, an engine-only field is refused by path and never dropped,
and an Argo `when` is refused rather than translated.
