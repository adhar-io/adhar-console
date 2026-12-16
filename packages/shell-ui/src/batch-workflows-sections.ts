/**
 * Platform → Batch & Workflows: a sidebar group with four rows — Workflows,
 * Batch, Durable workers and Automation — each opening one page whose tabs
 * are that row's pages.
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

export type BatchWorkflowsOwner = 'workflows' | 'batch' | 'durable' | 'automation'

export interface BatchWorkflowsPage {
  id: string
  label: string
  description: string
  owner: BatchWorkflowsOwner
  /** For platform staff (and holders of the workflows-admin permission) only. */
  ops?: boolean
  /**
   * Shown only where this engine is installed, as the console's capability
   * probe answers for the person (`GET /api/workflows/temporal/capabilities`).
   * Approvals lists durable runs only; on a cluster without Temporal the tab
   * would open on an empty "no durable workflows" state.
   */
  capability?: 'temporal'
}

export const BATCH_WORKFLOWS_PAGES: readonly BatchWorkflowsPage[] = [
  { id: 'workflows', label: 'Overview', owner: 'workflows', description: 'What is running, what needs you, and what just happened.' },
  { id: 'workflow-catalog', label: 'Catalog', owner: 'workflows', description: 'Workflow templates you can run, with how they have been doing.' },
  { id: 'workflow-designer', label: 'Designer', owner: 'workflows', description: 'Build a workflow on a canvas, and test-run it in dev.' },
  { id: 'workflow-runs', label: 'Runs', owner: 'workflows', description: 'Every workflow run in your namespaces, live.' },
  { id: 'workflow-approvals', label: 'Approvals', owner: 'workflows', capability: 'temporal', description: 'Durable runs waiting for a decision.' },
  { id: 'workflow-schedules', label: 'Schedules', owner: 'workflows', description: 'CronWorkflows and durable schedules: when they run next.' },
  { id: 'workflow-triggers', label: 'Triggers', owner: 'workflows', description: 'Webhooks and platform-event subscriptions that start templates.' },
  { id: 'workflow-history', label: 'History', owner: 'workflows', description: 'Finished workflow runs from the archive (60 days).' },
  { id: 'workflow-engine', label: 'Engine', owner: 'workflows', ops: true, description: 'The workflow controller, archive and limits.' },
  { id: 'batch', label: 'Jobs', owner: 'batch', description: 'Every Spring Batch job across environments, with its schedule and last run.' },
  { id: 'batch-runs', label: 'Runs', owner: 'batch', description: 'Every run of a batch job, live.' },
  { id: 'batch-tonight', label: 'Tonight', owner: 'batch', description: 'The batch runs due in the next 24 hours, calendars applied.' },
  { id: 'batch-history', label: 'History', owner: 'batch', description: 'Batch runs past their retention, from the event history.' },
  { id: 'batch-queues', label: 'Queues', owner: 'batch', description: 'Volcano queues: capacity, what is running and what is waiting.' },
  // Durable workflows (Temporal, design 0029): the teams' workers, their runs and approvals.
  // The Develop module's view (its worker data layer stays there), like Batch.
  { id: 'temporal-workers', label: 'Workers', owner: 'durable', description: 'Temporal workers across environments: queue health and versions, runs with history and replay, schedules, failures and approvals.' },
  // Automation rules (moved here from Define, 2026-12-15): "when work moves or a pull
  // request merges, update it" — the Define module's view, like Batch is Develop's.
  { id: 'automation', label: 'Work item rules', owner: 'automation', description: 'Console-side rules: when work moves or a pull request merges, update it.' },
  // Platform automation (2026-12-16): "when a deploy, promotion, build, scorecard or alert
  // happens, start a template / open a work item / notify / roll back", fired by the
  // console server as the rule's owner — and every firing's history.
  { id: 'automation-platform', label: 'Platform rules', owner: 'automation', description: 'When a deploy, promotion, build, scorecard drop or alert happens: start a workflow, open a work item, notify, or roll back.' },
  { id: 'automation-runs', label: 'Run history', owner: 'automation', description: 'Every time a platform rule fired: what triggered it, what each action did, and why it failed.' },
]

/**
 * The group's rows, in sidebar order; each one's page shows its pages as tabs.
 *
 * `aliases` are sections the row's page also serves without a tab, so the
 * row holds the highlight there rather than the page's default row. None
 * since approvals, schedules and triggers became tabs (2026-12-10).
 */
export const BATCH_WORKFLOWS_GROUPS: ReadonlyArray<{ id: BatchWorkflowsOwner; label: string; pages: readonly BatchWorkflowsPage[]; aliases: readonly string[] }> = [
  { id: 'workflows', label: 'Workflows', pages: BATCH_WORKFLOWS_PAGES.filter((p) => p.owner === 'workflows'), aliases: [] },
  { id: 'batch', label: 'Batch', pages: BATCH_WORKFLOWS_PAGES.filter((p) => p.owner === 'batch'), aliases: [] },
  { id: 'durable', label: 'Durable workers', pages: BATCH_WORKFLOWS_PAGES.filter((p) => p.owner === 'durable'), aliases: [] },
  { id: 'automation', label: 'Automation', pages: BATCH_WORKFLOWS_PAGES.filter((p) => p.owner === 'automation'), aliases: [] },
]

/**
 * The tabs a page frame shows: `ops` tabs for platform staff only, a
 * capability tab only where the capability is known to be there (unknown —
 * still loading, or an older server — hides it). The active tab always shows,
 * so a link to it never lands on a page whose tab row lacks it.
 */
export function visibleBatchWorkflowsPages(
  pages: readonly BatchWorkflowsPage[],
  o: { active: string; staff: boolean; capabilities: Partial<Record<NonNullable<BatchWorkflowsPage['capability']>, boolean>> },
): BatchWorkflowsPage[] {
  return pages.filter((p) => p.id === o.active || ((!p.ops || o.staff) && (!p.capability || o.capabilities[p.capability] === true)))
}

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
