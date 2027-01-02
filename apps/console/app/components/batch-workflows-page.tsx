import { useNavigate } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { RemoteModule } from '@adhar/mf-utils'
import {
  BATCH_WORKFLOWS_GROUPS,
  batchWorkflowsModuleOf,
  batchWorkflowsPageOf,
  CONSOLE_PERMISSIONS,
  consoleCheck,
  PAGE_ACTIONS_SLOT_ID,
  PageHeader,
  Spinner,
  Tabs,
  useCan,
  useOptionalConsoleRole,
  visibleBatchWorkflowsPages,
} from '@adhar/shell-ui'

/**
 * Platform → Batch & Workflows → Workflows / Batch / Automation: the frame.
 *
 * Each row of the group is one page with its pages as tabs. The workflow tabs
 * are the Platform module's, the batch tabs the Develop module's and the
 * automation rules the Define module's, so the
 * header and the tab row are drawn here, by the host, from the registry the
 * sidebar reads, and only the body under the active tab is a remote. A tab
 * change swaps that body and nothing else.
 *
 * A tab's own header actions ("New batch job") are portalled by the remote
 * into the slot left in the header (PAGE_ACTIONS_SLOT_ID).
 */

const PLATFORM_STAFF = new Set(['super-admin', 'platform-admin', 'platform-engineer'])

export function BatchWorkflowsPage({ section }: { section: string }) {
  const navigate = useNavigate()
  const role = useOptionalConsoleRole()
  const admin = useCan(consoleCheck(CONSOLE_PERMISSIONS.workflowsAdmin))
  const staff = admin || (role !== null && PLATFORM_STAFF.has(role))
  const page = batchWorkflowsPageOf(section)
  // A workflow section without a tab of its own (one not built yet) sits under the Overview.
  const group = BATCH_WORKFLOWS_GROUPS.find((g) => g.id === (page?.owner ?? 'workflows'))!
  const active = page?.id ?? group.pages[0].id
  const temporal = useTemporalInstalled(group.pages.some((p) => p.capability === 'temporal'))
  const tabs = visibleBatchWorkflowsPages(group.pages, { active, staff, capabilities: { temporal } })
    .map((p) => ({ id: p.id, label: p.label, description: p.description }))

  // The row a tab sits in and the module drawing its body differ for one tab:
  // Workflows → Workers is the Develop module's worker view.
  const module = batchWorkflowsModuleOf(page)
  const body = (
    module === 'batch'
      ? <RemoteModule key='batch' loader={loadBatch} label='Batch' fallback={<BodyLoading />} componentProps={{ section }} />
      : module === 'automation'
      ? <RemoteModule key='automation' loader={loadAutomation} label='Automation' fallback={<BodyLoading />} componentProps={{ section }} />
      : module === 'durable'
      ? <RemoteModule key='durable' loader={loadDurableWorkers} label='Workers' fallback={<BodyLoading />} componentProps={{ section }} />
      : <RemoteModule key='workflows' loader={loadWorkflows} label='Workflows' fallback={<BodyLoading />} componentProps={{ section }} />
  )

  return (
    <div className='space-y-6'>
      <PageHeader title={group.label} actions={<div id={PAGE_ACTIONS_SLOT_ID} className='flex items-center gap-2' />} />
      {/* One page in the group: a tab row with a single tab says nothing, so the body sits under the title. */}
      {tabs.length > 1
        ? (
          <Tabs
            tabs={tabs}
            value={active}
            onChange={(id) => void navigate({ to: '/platform', search: { section: id } as never })}
            ariaLabel={group.label}
          >
            {() => <div className='pt-4'>{body}</div>}
          </Tabs>
        )
        : body}
    </div>
  )
}

/**
 * Is Temporal installed, as the Workflows BFF's capability probe answers for
 * this person (cached 60 s there; the Workflows module asks the same route)?
 * Undefined while unknown, and false on any failure: the tab it gates stays
 * hidden rather than opening on "no durable workflows here".
 */
function useTemporalInstalled(needed: boolean): boolean | undefined {
  const q = useQuery({
    queryKey: ['workflows', 'temporal', 'capabilities', 'frame'],
    enabled: needed,
    staleTime: 60_000,
    retry: false,
    queryFn: async (): Promise<boolean> => {
      const res = await fetch('/api/workflows/temporal/capabilities', { credentials: 'include', headers: { accept: 'application/json' } })
      if (!res.ok) return false
      const body = await res.json().catch(() => null) as { installed?: unknown } | null
      return body?.installed === true
    },
  })
  return q.data
}

function BodyLoading() {
  return (
    <div className='flex justify-center py-16 text-content-subtle' aria-busy='true'>
      <Spinner size={16} />
    </div>
  )
}

// Stable loader references: RemoteModule memoises its lazy component on them.
function loadBatch(): Promise<{ default: React.ComponentType }> {
  return import('develop/Batch') as Promise<{ default: React.ComponentType }>
}

function loadDurableWorkers(): Promise<{ default: React.ComponentType }> {
  return import('develop/DurableWorkers') as Promise<{ default: React.ComponentType }>
}

function loadAutomation(): Promise<{ default: React.ComponentType }> {
  return import('define/Automation') as Promise<{ default: React.ComponentType }>
}

function loadWorkflows(): Promise<{ default: React.ComponentType }> {
  return import('platform/Home') as Promise<{ default: React.ComponentType }>
}
