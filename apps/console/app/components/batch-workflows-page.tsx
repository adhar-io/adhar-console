import { useNavigate } from '@tanstack/react-router'
import { RemoteModule } from '@adhar/mf-utils'
import {
  BATCH_WORKFLOWS_PAGES,
  batchWorkflowsPageOf,
  CONSOLE_PERMISSIONS,
  consoleCheck,
  PAGE_ACTIONS_SLOT_ID,
  PageHeader,
  Spinner,
  Tabs,
  useCan,
  useOptionalConsoleRole,
} from '@adhar/shell-ui'

/**
 * Platform → Batch & Workflows: the frame.
 *
 * The page's tabs come from two modules — the workflow tabs from Platform, the
 * batch tabs from Develop — so the header and the one tab row are drawn here,
 * by the host, and only the body under the active tab is a remote. Switching
 * between a workflow tab and a batch tab swaps that body and nothing else: the
 * title and the row stay where they are instead of blinking out while the
 * other module mounts.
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
  const active = page?.id ?? BATCH_WORKFLOWS_PAGES[0].id
  const tabs = BATCH_WORKFLOWS_PAGES
    .filter((p) => !p.ops || staff || p.id === active)
    .map((p) => ({ id: p.id, label: p.label, description: p.description }))

  return (
    <div className='space-y-6'>
      <PageHeader title='Batch & Workflows' actions={<div id={PAGE_ACTIONS_SLOT_ID} className='flex items-center gap-2' />} />
      <Tabs
        tabs={tabs}
        value={active}
        onChange={(id) => void navigate({ to: '/platform', search: { section: id } as never })}
        ariaLabel='Batch & Workflows'
      >
        {() => (
          <div className='pt-4'>
            {page?.owner === 'batch'
              ? <RemoteModule key='batch' loader={loadBatch} label='Batch' fallback={<BodyLoading />} componentProps={{ section }} />
              : <RemoteModule key='workflows' loader={loadWorkflows} label='Workflows' fallback={<BodyLoading />} componentProps={{ section }} />}
          </div>
        )}
      </Tabs>
    </div>
  )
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

function loadWorkflows(): Promise<{ default: React.ComponentType }> {
  return import('platform/Home') as Promise<{ default: React.ComponentType }>
}
