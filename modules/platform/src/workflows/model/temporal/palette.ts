import type { CatalogueStep, InspectorField, NodeKind, PaletteEntry, TemplateRef } from '../kinds.ts'
import { APPROVAL_REF, palette as argoPalette } from '../kinds.ts'
import type { Obj } from '../shape.ts'

/**
 * The durable engine's palette and inspector schema (design 0029 §8.6):
 * what a DurableWorkflow can hold, in the words the interpreter uses, and
 * nothing it would refuse. The same `PaletteEntry` / `InspectorField` shapes
 * as Argo's (`kinds.ts`), so the canvas, the palette and the inspector draw
 * both engines with one set of components.
 *
 * What differs from Argo, and why (each is a rule of `validate.ts`, the Go
 * validator's twin):
 * - a step has no `securityContext` (the platform sets it; the field is
 *   refused) and `resources.requests` is REQUIRED (no defaults are applied to
 *   step pods);
 * - `when` is CEL over `inputs`, `workflow`, `tasks` and `item`, not Argo's
 *   `{{…}}` text;
 * - the only catalogue step contract 1 knows is the approval; the catalogue's
 *   other steps, Kubernetes resources and batch jobs are refused until T5, so
 *   they are not offered (a palette entry the validator refuses would be a
 *   trap). No Script node for a new document (§8.6): an existing `script`
 *   template is drawn and edited, it is just not offered;
 * - Durable nodes of its own: wait for a signal, a child DurableWorkflow
 *   (`workflowRef`), a code-first workflow (`workflow:`), and a delegation to
 *   an Argo WorkflowTemplate (`templateRef`).
 *
 * Pure: `palette_test.ts`.
 */

/** Requests are required; the limits keep a step from starving its node. */
export const DURABLE_RESOURCES: Obj = { requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '500m', memory: '256Mi' } }

/** The signal a new "Wait for a signal" waits for; declared in `spec.signals` by the same drop. */
export const DEFAULT_SIGNAL = 'continue'

/** The `when` placeholder: CEL, reading an earlier task's result. */
export const WHEN_PLACEHOLDER = `tasks['check'].outputs.result == 'ok'`

const tpl = (path: (string | number)[]) => ({ target: 'template' as const, path })
const task = (path: (string | number)[]) => ({ target: 'task' as const, path })
const spec = (path: (string | number)[]) => ({ target: 'spec' as const, path })

const CONTAINER_FIELDS: readonly InspectorField[] = [
  { id: 'image', label: 'Image', ...tpl(['container', 'image']), control: 'text', required: true, placeholder: 'ghcr.io/acme/tool:1.2.3', help: 'Pinned by tag; it runs as a Job under adhar-durable-step.' },
  { id: 'command', label: 'Command', ...tpl(['container', 'command']), control: 'string-list' },
  { id: 'args', label: 'Arguments', ...tpl(['container', 'args']), control: 'string-list' },
  { id: 'env', label: 'Environment', ...tpl(['container', 'env']), control: 'env' },
  { id: 'secret-env', label: 'Secrets as environment', ...tpl(['container', 'env']), control: 'secret-env', help: 'Picks a Secret in the namespace by name; its value never reaches the console or the workflow history.' },
  { id: 'resources', label: 'Resources', ...tpl(['container', 'resources']), control: 'resources', required: true, help: 'requests are required: no defaults are applied to step pods.' },
  { id: 'workingDir', label: 'Working directory', ...tpl(['container', 'workingDir']), control: 'text' },
]

const SCRIPT_FIELDS: readonly InspectorField[] = [
  { id: 'image', label: 'Image', ...tpl(['script', 'image']), control: 'text', required: true },
  { id: 'command', label: 'Interpreter', ...tpl(['script', 'command']), control: 'string-list' },
  { id: 'source', label: 'Source', ...tpl(['script', 'source']), control: 'code', required: true, language: 'shell', help: 'At most 64 KiB. Inputs arrive as PARAM_<NAME>; nothing is spliced into the source.' },
  { id: 'env', label: 'Environment', ...tpl(['script', 'env']), control: 'env' },
  { id: 'resources', label: 'Resources', ...tpl(['script', 'resources']), control: 'resources', required: true },
]

const HTTP_FIELDS: readonly InspectorField[] = [
  { id: 'url', label: 'URL', ...tpl(['http', 'url']), control: 'text', required: true },
  { id: 'method', label: 'Method', ...tpl(['http', 'method']), control: 'select', options: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] },
  { id: 'headers', label: 'Headers', ...tpl(['http', 'headers']), control: 'headers', help: 'A header value can come from a Secret (edit it in the YAML).' },
  { id: 'body', label: 'Body', ...tpl(['http', 'body']), control: 'textarea' },
  { id: 'successCondition', label: 'Succeeds when', ...tpl(['http', 'successCondition']), control: 'text', placeholder: 'response.statusCode == 200', help: 'CEL over response.statusCode, response.headers and response.body.' },
  { id: 'timeoutSeconds', label: 'Timeout (seconds)', ...tpl(['http', 'timeoutSeconds']), control: 'number' },
]

const TIMER_FIELDS: readonly InspectorField[] = [
  { id: 'duration', label: 'Wait for', ...tpl(['suspend', 'duration']), control: 'duration', required: true, placeholder: '1h', help: 'A durable timer: minutes to months, kept across restarts.' },
]

const SIGNAL_FIELDS: readonly InspectorField[] = [
  { id: 'signal', label: 'Signal', ...tpl(['signal', 'name']), control: 'text', required: true, help: 'Must be declared under the workflow\'s signals (select nothing to edit them).' },
  { id: 'signalTimeout', label: 'Give up after', ...tpl(['signal', 'timeout']), control: 'duration', placeholder: '24h', help: 'Empty: waits for ever.' },
]

const CODE_WORKFLOW_FIELDS: readonly InspectorField[] = [
  { id: 'workflowType', label: 'Workflow type', ...task(['workflow', 'type']), control: 'text', required: true, help: 'A type a DurableWorker in this namespace registers.' },
  { id: 'taskQueue', label: 'Task queue', ...task(['workflow', 'taskQueue']), control: 'text', help: 'Empty: the namespace\'s default queue.' },
  { id: 'workflowTimeout', label: 'Time limit', ...task(['workflow', 'timeout']), control: 'duration', placeholder: '1h' },
  { id: 'workflowInput', label: 'Input', ...task(['workflow', 'input']), control: 'yaml-value', help: 'A YAML map; {{…}} tokens in its strings are resolved before the child starts.' },
]

const WORKFLOW_REF_FIELDS: readonly InspectorField[] = [
  { id: 'workflowRef', label: 'Durable workflow', ...task(['workflowRef', 'name']), control: 'text', required: true, help: 'Another DurableWorkflow in this namespace, run as a child.' },
]

const ARGO_FIELDS: readonly InspectorField[] = [
  { id: 'ref', label: 'Argo WorkflowTemplate', ...task(['templateRef']), control: 'template-picker', required: true, help: 'The WorkflowTemplate (name/entry template) a run of which this step starts and waits for. Arguments need values.' },
]

/** Fields every durable task has. */
export const DURABLE_TASK_FIELDS: readonly InspectorField[] = [
  { id: 'when', label: 'Run only when', ...task(['when']), control: 'text', placeholder: WHEN_PLACEHOLDER, help: 'CEL over inputs, workflow, tasks and item; the task is skipped when it is false. Argo\'s {{…}} form is refused here.' },
  { id: 'depends', label: 'Depends on', ...task(['depends']), control: 'text', help: 'Edited on the canvas; type here for || and ! expressions.' },
  { id: 'withItems', label: 'For each item', ...task(['withItems']), control: 'yaml-value', help: 'A YAML list (at most 100); each item runs the step once, read as {{item}}.' },
]

/** On a task that runs a template or delegates to Argo: the saga step that undoes it. */
export const COMPENSATE_FIELD: InspectorField = {
  id: 'compensate',
  label: 'Undo with (compensation)',
  ...task(['compensate', 'template']),
  control: 'text',
  help: 'A container, script or HTTP template run, in reverse order, if a later step fails.',
}

/** Retries and time limit of a local leaf template. */
export const DURABLE_LEAF_FIELDS: readonly InspectorField[] = [
  { id: 'retries', label: 'Retries', ...tpl(['retryStrategy', 'limit']), control: 'number', help: 'How many times a failed attempt is tried again (an expression is not accepted here).' },
  { id: 'deadline', label: 'Time limit (seconds)', ...tpl(['activeDeadlineSeconds']), control: 'number' },
]

/** The workflow's own fields, shown with nothing selected. */
export const DURABLE_WORKFLOW_FIELDS: readonly InspectorField[] = [
  { id: 'defaultTimeout', label: 'Run time limit', ...spec(['defaults', 'timeout']), control: 'duration', placeholder: '24h' },
  { id: 'defaultRetries', label: 'Default retries', ...spec(['defaults', 'retryStrategy', 'limit']), control: 'number', help: 'For every step that does not set its own.' },
  { id: 'parameters', label: 'Parameters', ...spec(['arguments', 'parameters']), control: 'yaml-value', placeholder: '- name: env\n  value: dev' },
  { id: 'signals', label: 'Signals', ...spec(['signals']), control: 'yaml-value', placeholder: '- name: continue', help: 'What a run may be sent; a "Wait for a signal" step names one of these.' },
  { id: 'schedules', label: 'Schedules', ...spec(['schedules']), control: 'yaml-value', placeholder: '- name: nightly\n  cron: "0 2 * * *"\n  timezone: Etc/UTC', help: 'Started by Temporal, not by a CronWorkflow.' },
]

/** A step template reads only its inputs (the validator refuses `{{item}}` in it): the item comes in as the `item` argument. */
export const ITEM_ARGUMENT = { name: 'item', value: '{{item}}' }
const ITEM_ENV = { name: 'ITEM', value: '{{inputs.parameters.item}}' }

/** The "For each" entry: a container plus `withItems` (one undo step, `adapter.ts`). Argo's id, so the inspector finds its guardrails the same way. */
export const FOR_EACH_ID = 'fan-out'

function approvalEntry(catalogue: readonly CatalogueStep[]): PaletteEntry {
  const argo = argoPalette(catalogue).find((e) => e.id === 'approval')!
  return {
    ...argo,
    section: 'Durable',
    description: 'Wait for a named person or group to approve or reject (rejected on timeout).',
    // Contract 1 requires the approvers; an empty value is named by validation until it is filled.
    arguments: [{ name: 'question', value: 'Approve this run?' }, { name: 'approvers', value: '' }],
    guardrails: [
      'A rejection is an output, not a failure: guard the next step with `when: tasks[\'<name>\'].outputs.parameters.decision == \'approve\'`.',
      'With no decision before the timeout the answer is reject.',
    ],
  }
}

/** The durable palette. The catalogue contributes the approval's inputs and nothing else (contract 1). */
export function durablePalette(catalogue: readonly CatalogueStep[] = []): PaletteEntry[] {
  const container = (): Obj => ({
    container: {
      image: 'docker.io/library/busybox:1.37',
      command: ['sh', '-c'],
      args: ['echo hello'],
      resources: structuredClone(DURABLE_RESOURCES),
    },
  })
  return [
    {
      id: 'container',
      kind: 'container',
      section: 'Run something',
      title: 'Container job',
      description: 'Run an image with a command, as a Job.',
      baseName: 'run',
      action: 'local',
      template: container,
      guardrails: ['A step may run more than once (a retry, a worker restart): make it idempotent.', 'Pass parameters as environment variables rather than splicing them into args.'],
      fields: CONTAINER_FIELDS,
    },
    {
      id: 'http',
      kind: 'http',
      section: 'Run something',
      title: 'HTTP call',
      description: 'Call a URL and judge the response.',
      baseName: 'call',
      action: 'local',
      template: () => ({ http: { url: 'https://example.com/', method: 'GET', timeoutSeconds: 30, successCondition: 'response.statusCode >= 200 && response.statusCode < 300' } }),
      guardrails: ['Sent with an idempotency key and may be retried: the call must be safe to repeat.'],
      fields: HTTP_FIELDS,
    },
    approvalEntry(catalogue),
    {
      id: 'signal',
      kind: 'signal',
      section: 'Durable',
      title: 'Wait for a signal',
      description: 'Pause until the run is sent a declared signal.',
      baseName: 'wait-for',
      action: 'local',
      template: () => ({ signal: { name: DEFAULT_SIGNAL, timeout: '24h' } }),
      guardrails: ['The signal must be declared under spec.signals; the drop declares it when it is not.'],
      fields: SIGNAL_FIELDS,
    },
    {
      id: 'timer',
      kind: 'timer',
      section: 'Durable',
      title: 'Durable timer',
      description: 'Wait for a fixed time: minutes to months.',
      baseName: 'wait',
      action: 'local',
      template: () => ({ suspend: { duration: '1h' } }),
      guardrails: [],
      fields: TIMER_FIELDS,
    },
    {
      id: 'workflow-ref',
      kind: 'workflow-ref',
      section: 'Durable',
      title: 'Child workflow',
      description: 'Run another DurableWorkflow and wait for it.',
      baseName: 'child',
      action: 'task',
      task: () => ({ workflowRef: { name: 'child-workflow' } }),
      guardrails: ['The child runs in this namespace and counts against the same budget.'],
      fields: WORKFLOW_REF_FIELDS,
    },
    {
      id: 'code-workflow',
      kind: 'code-workflow',
      section: 'Durable',
      title: 'Code workflow',
      description: 'Run a workflow a DurableWorker in this namespace registers.',
      baseName: 'code',
      action: 'task',
      task: () => ({ workflow: { type: 'MyWorkflow', timeout: '1h' } }),
      guardrails: ['Its input is recorded in the history: pass references, never secrets.'],
      fields: CODE_WORKFLOW_FIELDS,
    },
    {
      id: FOR_EACH_ID,
      kind: 'container',
      section: 'Flow control',
      title: 'For each',
      description: 'Run a container once for each item in a list.',
      baseName: 'for-each',
      action: 'local',
      template: () => {
        const t = container()
        const c = t.container as Obj
        c.args = ['echo "$ITEM"']
        c.env = [{ ...ITEM_ENV }]
        return { inputs: { parameters: [{ name: 'item' }] }, ...t }
      },
      guardrails: ['At most 100 items in one workflow; each is a separate Job.', 'The item reaches the step as the ITEM environment variable.'],
      fields: CONTAINER_FIELDS,
    },
    {
      id: 'subflow',
      kind: 'subflow',
      section: 'Flow control',
      title: 'Sub-flow',
      description: 'A group of steps with its own graph.',
      baseName: 'group',
      action: 'local',
      template: () => ({ dag: { tasks: [] } }),
      guardrails: ['At most 200 tasks per DAG and 5 levels deep.'],
      fields: [],
    },
    {
      id: 'exit-handler',
      kind: 'subflow',
      section: 'Flow control',
      title: 'Exit handler',
      description: 'Steps that run when the workflow ends, whatever the outcome.',
      baseName: 'on-exit',
      action: 'exit',
      guardrails: ['Runs after success and after failure.'],
      fields: [],
    },
    {
      id: 'argo-workflow',
      kind: 'argo-workflow',
      section: 'Argo',
      title: 'Argo workflow',
      description: 'Start a run of an Argo WorkflowTemplate and wait for it.',
      baseName: 'argo',
      action: 'task',
      task: () => ({ templateRef: { name: 'my-workflow-template', template: 'main' } }),
      guardrails: ['Runs under Argo, in this namespace; its pods follow Argo\'s rules, not this workflow\'s.'],
      fields: ARGO_FIELDS,
    },
  ]
}

/** The kind a durable task is, from the task and its document's templates. */
export function durableKindOf(taskBody: Obj | undefined, template: Obj | undefined): NodeKind | undefined {
  if (!taskBody) return undefined
  if (taskBody.workflow !== undefined) return 'code-workflow'
  if (taskBody.workflowRef !== undefined) return 'workflow-ref'
  const ref = taskBody.templateRef as Partial<TemplateRef> | undefined
  if (ref && typeof ref === 'object') {
    return ref.name === APPROVAL_REF.name && ref.template === APPROVAL_REF.template && ref.clusterScope === true ? 'approval' : 'argo-workflow'
  }
  if (template?.signal !== undefined) return 'signal'
  if (template?.suspend !== undefined) return 'timer'
  return undefined
}

const KIND_FIELDS: Partial<Record<NodeKind, readonly InspectorField[]>> = {
  container: CONTAINER_FIELDS,
  script: SCRIPT_FIELDS,
  http: HTTP_FIELDS,
  timer: TIMER_FIELDS,
  signal: SIGNAL_FIELDS,
  'code-workflow': CODE_WORKFLOW_FIELDS,
  'workflow-ref': WORKFLOW_REF_FIELDS,
  'argo-workflow': ARGO_FIELDS,
}

/** The inspector fields of a durable node: the kind's own, then every task's, then compensate and retries where they mean something. */
export function durableFieldsFor(kind: NodeKind, catalogue: readonly CatalogueStep[] = [], local = false): InspectorField[] {
  const own = kind === 'approval' ? approvalEntry(catalogue).fields : KIND_FIELDS[kind] ?? []
  const leaf = local && ['container', 'script', 'http'].includes(kind)
  // Only a task that runs a template or delegates to Argo has something to compensate (validate.ts).
  const compensable = local || kind === 'argo-workflow'
  return [...own, ...DURABLE_TASK_FIELDS, ...(compensable ? [COMPENSATE_FIELD] : []), ...(leaf ? DURABLE_LEAF_FIELDS : [])]
}

