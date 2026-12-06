/**
 * Platform → Batch & Workflows: a sidebar group with three rows — Workflows,
 * Batch and Durable workers — each opening one page whose tabs are that row's
 * pages.
 *
 * Argo Workflows and Spring Batch are both "run this, on a schedule or on
 * demand, and show me how it went", so they share a group. Their pages come
 * from two modules — the workflow tabs are the Platform module's, the batch
 * tabs the Develop module's (its BatchJob data layer and drawers stay there)
 * — and this registry is what both the sidebar and the page frame read, so a
 * tab and the row that owns it can never disagree.
 *
 * A page's `id` is its `?section=` value. The workflow ids are the ones the
 * Workflows area has always served; the batch ids replace the old
 * `/develop?section=batch&view=…` (legacy-redirects.ts maps those over).
 */

export type BatchWorkflowsOwner = 'workflows' | 'batch' | 'durable'

export interface BatchWorkflowsPage {
  id: string
  label: string
  description: string
  owner: BatchWorkflowsOwner
  /** For platform staff (and holders of the workflows-admin permission) only. */
  ops?: boolean
}

export const BATCH_WORKFLOWS_PAGES: readonly BatchWorkflowsPage[] = [
  { id: 'workflows', label: 'Overview', owner: 'workflows', description: 'What is running, what needs you, and what just happened.' },
  { id: 'workflow-catalog', label: 'Catalog', owner: 'workflows', description: 'Workflow templates you can run, with how they have been doing.' },
  { id: 'workflow-designer', label: 'Designer', owner: 'workflows', description: 'Build a workflow on a canvas, and test-run it in dev.' },
  { id: 'workflow-runs', label: 'Runs', owner: 'workflows', description: 'Every workflow run in your namespaces, live.' },
  { id: 'workflow-history', label: 'History', owner: 'workflows', description: 'Finished workflow runs from the archive (60 days).' },
  { id: 'workflow-engine', label: 'Engine', owner: 'workflows', ops: true, description: 'The workflow controller, archive and limits.' },
  { id: 'batch', label: 'Jobs', owner: 'batch', description: 'Every Spring Batch job across environments, with its schedule and last run.' },
  { id: 'batch-runs', label: 'Runs', owner: 'batch', description: 'Every run of a batch job, live.' },
  { id: 'batch-tonight', label: 'Tonight', owner: 'batch', description: 'The batch runs due in the next 24 hours, calendars applied.' },
  { id: 'batch-history', label: 'History', owner: 'batch', description: 'Batch runs past their retention, from the event history.' },
  { id: 'batch-queues', label: 'Queues', owner: 'batch', description: 'Volcano queues: capacity, what is running and what is waiting.' },
  // Durable workflows (Temporal, design 0029): the teams' workers, their runs and approvals.
  // The Develop module's view (its worker data layer stays there), like Batch.
  { id: 'temporal-workers', label: 'Workers', owner: 'durable', description: 'Temporal workers across environments: their identity on the platform’s Temporal, runs, and the approvals taken on them.' },
]

/**
 * The group's two rows, in sidebar order; each one's page shows its pages as tabs.
 *
 * `aliases` are sections the row's page also serves without a tab: the
 * Workflows area answers the designed-but-unbuilt `workflow-schedules` and
 * `workflow-triggers` (its LATER_SECTIONS) under the Overview, so the Workflows
 * row holds the highlight there rather than the page's default row.
 */
export const BATCH_WORKFLOWS_GROUPS: ReadonlyArray<{ id: BatchWorkflowsOwner; label: string; pages: readonly BatchWorkflowsPage[]; aliases: readonly string[] }> = [
  { id: 'workflows', label: 'Workflows', pages: BATCH_WORKFLOWS_PAGES.filter((p) => p.owner === 'workflows'), aliases: ['workflow-schedules', 'workflow-triggers'] },
  { id: 'batch', label: 'Batch', pages: BATCH_WORKFLOWS_PAGES.filter((p) => p.owner === 'batch'), aliases: [] },
  { id: 'durable', label: 'Durable workers', pages: BATCH_WORKFLOWS_PAGES.filter((p) => p.owner === 'durable'), aliases: [] },
]

const BY_ID = new Map(BATCH_WORKFLOWS_PAGES.map((p) => [p.id, p]))

/** The page a `?section=` value opens, or undefined when it is not one of these. */
export function batchWorkflowsPageOf(section: string | undefined): BatchWorkflowsPage | undefined {
  return section ? BY_ID.get(section) : undefined
}

/**
 * Every `workflow-*` section belongs to the page, including ones not built yet
 * (the Workflows area answers those with a "not in this release" state).
 */
export function isBatchWorkflowsSection(section: string | undefined): boolean {
  return Boolean(section && (BY_ID.has(section) || section.startsWith('workflow-')))
}

/** The batch view a batch section shows (`batch` → `jobs`). */
export function batchViewOf(section: string | undefined): 'jobs' | 'runs' | 'tonight' | 'history' | 'queues' {
  switch (section) {
    case 'batch-runs':
      return 'runs'
    case 'batch-tonight':
      return 'tonight'
    case 'batch-history':
      return 'history'
    case 'batch-queues':
      return 'queues'
    default:
      return 'jobs'
  }
}

/** The section an old `/develop?section=batch&view=…` link now opens. */
export function batchSectionOfView(view: unknown): string {
  return view === 'runs' || view === 'tonight' || view === 'history' || view === 'queues' ? `batch-${view}` : 'batch'
}

/**
 * The element the page frame leaves in its header for a tab's own actions
 * ("New batch job"). The frame is the host's and the tab is a remote's, with
 * no shared React context between them, so the tab portals into this id.
 */
export const PAGE_ACTIONS_SLOT_ID = 'adhar-page-actions'
