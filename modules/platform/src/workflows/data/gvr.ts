/**
 * Argo Workflows' kinds and the labels this module reads (design 0026 §6.2,
 * F-10, §4.7). Pure constants: imported by data, views and tests alike.
 */

export const ARGO_GROUP = 'argoproj.io'
export const ARGO_VERSION = 'v1alpha1'

const argo = (resource: string, namespaced = true) => ({ group: ARGO_GROUP, version: ARGO_VERSION, resource, namespaced }) as const

export const WORKFLOWS = argo('workflows')
export const WORKFLOW_TEMPLATES = argo('workflowtemplates')
export const CLUSTER_WORKFLOW_TEMPLATES = argo('clusterworkflowtemplates', false)
export const CRON_WORKFLOWS = argo('cronworkflows')
export const WORKFLOW_EVENT_BINDINGS = argo('workfloweventbindings')
export const GAMEDAYS = { group: 'platform.adhar.io', version: 'v1alpha1', resource: 'gamedays', namespaced: true } as const
export const PROJECTS = { group: 'platform.adhar.io', version: 'v1alpha1', resource: 'projects', namespaced: true } as const
export const PODS = { group: '', version: 'v1', resource: 'pods', namespaced: true } as const
export const EVENTS = { group: '', version: 'v1', resource: 'events', namespaced: true } as const

/** Where Project XRs (and platform workflows) live. */
export const CONTROL_PLANE_NS = 'adhar-system'

/** Argo's own labels (F-10) and the platform's (§4.7). */
export const LABEL = {
  phase: 'workflows.argoproj.io/phase',
  completed: 'workflows.argoproj.io/completed',
  template: 'workflows.argoproj.io/workflow-template',
  clusterTemplate: 'workflows.argoproj.io/cluster-workflow-template',
  cron: 'workflows.argoproj.io/cron-workflow',
  eventBinding: 'workflows.argoproj.io/workflow-event-binding',
  resubmittedFrom: 'workflows.argoproj.io/resubmitted-from-workflow',
  creatorUsername: 'workflows.argoproj.io/creator-preferred-username',
  creatorEmail: 'workflows.argoproj.io/creator-email',
  submitter: 'adhar.io/submitter',
  hasApprovals: 'adhar.io/has-approvals',
  templateSpecHash: 'adhar.io/template-spec-hash',
  catalog: 'adhar.io/catalog',
  catalogTags: 'adhar.io/catalog-tags',
  team: 'adhar.io/team',
  draft: 'adhar.io/workflow-draft',
  gameday: 'adhar.io/chaos-gameday',
} as const

export const ANNOTATION = {
  submittedBy: 'adhar.io/submitted-by',
  source: 'adhar.io/source',
  specHash: 'adhar.io/spec-hash',
  positions: 'adhar.io/designer-positions',
  title: 'workflows.argoproj.io/title',
  description: 'workflows.argoproj.io/description',
  nodeId: 'workflows.argoproj.io/node-id',
} as const

/** Active runs: Argo labels a finished workflow `completed=true`. */
export const ACTIVE_SELECTOR = `${LABEL.completed}!=true`
/** Runs inside the TTL window that have finished. */
export const FINISHED_SELECTOR = `${LABEL.completed}=true`

/** The console never lists more than this many live objects per request (§4.4). */
export const LIST_LIMIT = 200

/** Every Workflows section id (`?section=`), in nav order. */
export const SECTIONS = ['workflows', 'workflow-catalog', 'workflow-designer', 'workflow-runs', 'workflow-approvals', 'workflow-schedules', 'workflow-triggers', 'workflow-history', 'workflow-engine'] as const
/**
 * Sections the area serves that have no tab (the tab registry is the shell's,
 * packages/shell-ui/src/batch-workflows-sections.ts). None since approvals,
 * schedules and triggers became tabs; a new one moves into SECTIONS together
 * with its shell tab.
 */
export const UNTABBED_SECTIONS = [] as const
export type WorkflowSection = typeof SECTIONS[number] | typeof UNTABBED_SECTIONS[number]

/** Sections designed but not built yet (none since W4-C2 built triggers; the area still honours entries). */
export const LATER_SECTIONS: Record<string, string> = {}

/* Temporal request objects (design 0029 §4.4, §5.10): every action on a durable run is one of these, created as the user. */
const durable = (resource: string) => ({ group: 'workflows.adhar.io', version: 'v1alpha1', resource, namespaced: true }) as const
export const DURABLE_WORKFLOWS = durable('durableworkflows')
export const DURABLE_RUNS = durable('durableruns')
export const DURABLE_APPROVALS = durable('durableapprovals')
export const DURABLE_RUN_ACTIONS = durable('durablerunactions')
export const DURABLE_WORKERS = { group: 'platform.adhar.io', version: 'v1alpha1', resource: 'durableworkers', namespaced: true } as const
export const SELF_SUBJECT_REVIEWS = { group: 'authentication.k8s.io', version: 'v1', resource: 'selfsubjectreviews', namespaced: false } as const
