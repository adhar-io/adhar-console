import { type ReactNode, useLayoutEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  type Column,
  DataTable,
  EmptyState,
  PAGE_ACTIONS_SLOT_ID,
  PageHeader,
  StatusBadge,
  useActiveNamespace,
} from '@adhar/shell-ui'
import { useDevelopParams, useSetDevelopParams } from '../data/nav.ts'
import { AppLink } from './function-bits.tsx'
import { StatTile } from '../components/list-kit.tsx'
import { useApplications, useProjects } from '../data/functions.ts'
import { PLATFORM_ENVIRONMENTS } from '../data/functions-model.ts'
import { useWorkerList } from '../data/workers.ts'
import { groupWorkers, HEALTH_BADGE, HEALTH_LABEL, NEW_WORKER_HREF, parseWorkerRef, type WorkerGroup } from '../data/workers-model.ts'
import { WorkerDetail } from './worker-detail.tsx'

/**
 * Develop → Durable workers (design 0029 §6.5, §8.7, §10.4).
 *
 * Every Temporal worker the signed-in user can see: one row per application
 * (`adhar.io/workload: durable-worker`), a column per environment with its
 * DurableWorker's state. A row opens the worker's page (`worker-detail.tsx`,
 * `?worker=<namespace>/<name>`): its task queue and pollers, versions per
 * environment, runs with history and replay, schedules, failures and approvals.
 *
 * Nothing here writes to Temporal. Every action is a request object created AS
 * the user, naming them as the actor; the admission policy refuses any other
 * actor and the namespace's interpreter carries it out, so a page can offer a
 * button without being trusted to decide who may press it.
 */

const BUTTON_PRIMARY =
  'inline-flex h-9 items-center gap-1.5 rounded-lg bg-brand-600 px-3.5 text-[13px] font-semibold text-white shadow-sm transition-colors hover:bg-brand-700 hover:text-white visited:text-white'
const BUTTON_SECONDARY =
  'inline-flex h-8 items-center rounded-md border border-edge-default bg-surface-raised px-3 text-[12px] font-medium text-content shadow-sm hover:border-edge-strong disabled:cursor-not-allowed disabled:opacity-50'

export function Workers({ framed = false }: { framed?: boolean } = {}) {
  const params = useDevelopParams()
  const setParams = useSetDevelopParams()
  const { namespace: shellNamespace } = useActiveNamespace()
  const projects = useProjects()
  const apps = useApplications()
  const candidates = useMemo(
    () => [...projects.envNamespaces, ...PLATFORM_ENVIRONMENTS, ...(shellNamespace ? [shellNamespace] : [])],
    [projects.envNamespaces, shellNamespace],
  )
  const listQ = useWorkerList(candidates)
  const list = listQ.data
  const groups = useMemo(
    () => groupWorkers(list?.items ?? [], { envByNamespace: projects.envByNamespace, applications: apps.data }),
    [list?.items, projects.envByNamespace, apps.data],
  )
  const environments = useMemo(() => {
    const seen = new Set(groups.flatMap((g) => g.cells.map((c) => c.env)))
    const order: readonly string[] = projects.environments.length ? projects.environments : PLATFORM_ENVIRONMENTS
    return [...order.filter((e) => seen.has(e)), ...[...seen].filter((e) => !order.includes(e)).sort()]
  }, [groups, projects.environments])

  const cells = groups.flatMap((g) => g.cells)
  const count = {
    ready: cells.filter((c) => c.worker.health === 'ready').length,
    notReady: cells.filter((c) => c.worker.health === 'not-ready').length,
    pending: cells.filter((c) => c.worker.health === 'pending').length,
  }

  // The open worker: `?worker=<namespace>/<name>`. A notification links `?ns=`: the
  // workers of that namespace, and the one worker there opened when there is one.
  const inNs = params.ns ? groups.filter((g) => g.cells.some((c) => c.worker.namespace === params.ns)) : groups
  const onlyInNs = params.ns && inNs.length === 1 ? inNs[0].cells.find((c) => c.worker.namespace === params.ns)?.worker.key : undefined
  const open = parseWorkerRef(params.worker ?? onlyInNs)
  const openGroup = open ? groups.find((g) => g.cells.some((c) => c.worker.namespace === open.namespace && c.worker.name === open.name)) : undefined
  const openCell = openGroup?.cells.find((c) => c.worker.namespace === open?.namespace && c.worker.name === open?.name)
  const openWorker = (g: WorkerGroup) => {
    const c = g.cells[0]
    if (c) setParams({ worker: c.worker.key, tab: '', run: '', runTab: '' })
  }

  const columns = useMemo((): Column<WorkerGroup>[] => [
    {
      key: 'application',
      header: 'Worker',
      pinned: true,
      value: (g) => g.application,
      cell: (g) => (
        <div className='min-w-0'>
          <div className='truncate font-medium text-content'>{g.application}</div>
          <div className='truncate text-[11px] text-content-subtle'>
            {[g.project ? `project ${g.project}` : null, g.cells[0] ? `queue ${g.cells[0].worker.taskQueue}` : null, g.pendingApp ? 'not deployed yet' : null]
              .filter(Boolean).join(' · ')}
          </div>
        </div>
      ),
    },
    {
      key: 'types',
      header: 'Workflow types',
      value: (g) => (g.cells[0]?.worker.types ?? []).map((t) => t.name).join(', '),
      cell: (g) => <span className='text-[12px] text-content-muted'>{(g.cells[0]?.worker.types ?? []).map((t) => t.name).join(', ') || '—'}</span>,
    },
    ...environments.map((env): Column<WorkerGroup> => ({
      key: `env:${env}`,
      header: env,
      sortable: false,
      filter: false,
      cell: (g) => {
        const c = g.cells.find((x) => x.env === env)
        if (!c) return <span className='text-[12px] text-content-subtle' title={`No DurableWorker in ${env}`}>—</span>
        return (
          <button type='button' onClick={(e) => (e.stopPropagation(), setParams({ worker: c.worker.key, tab: '', run: '', runTab: '' }))} title={c.worker.message ?? c.worker.key}>
            <StatusBadge kind={HEALTH_BADGE[c.worker.health]}>{HEALTH_LABEL[c.worker.health]}</StatusBadge>
          </button>
        )
      },
    })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [environments])

  const loading = listQ.isLoading && !list
  const newWorker = <AppLink href={NEW_WORKER_HREF} className={BUTTON_PRIMARY}>New worker</AppLink>

  if (openGroup && openCell) {
    return (
      <div className='space-y-4'>
        <HeaderActions framed={framed}>{newWorker}</HeaderActions>
        <WorkerDetail
          key={openCell.worker.key}
          group={openGroup}
          worker={openCell.worker}
          env={openCell.env}
          {...(params.tab ? { tab: params.tab } : {})}
          onTab={(tab) => setParams({ tab, run: '', runTab: '' })}
          onSelectEnv={(ns) => {
            const c = openGroup.cells.find((x) => x.worker.namespace === ns)
            if (c) setParams({ worker: c.worker.key, run: '', runTab: '' })
          }}
          onBack={() => setParams({ worker: '', ns: '', tab: '', run: '', runTab: '' })}
          {...(params.run ? { run: params.run } : {})}
          {...(params.runTab ? { runTab: params.runTab } : {})}
          onRun={(run, runTab) => setParams({ run, runTab: runTab ?? '' })}
        />
      </div>
    )
  }

  return (
    <div className='space-y-4'>
      <HeaderActions framed={framed}>{newWorker}</HeaderActions>
      {list && !list.installed
        ? (
          <EmptyState
            title='Durable workers are not available on this cluster'
            description='The control plane does not serve durableworkers.platform.adhar.io yet. It arrives with the Temporal control plane (design 0029); enable the temporal package once the control plane has it.'
          />
        )
        : listQ.isError && !list
        ? (
          <EmptyState
            tone='error'
            title='Could not load durable workers'
            description={listQ.error instanceof Error ? listQ.error.message : String(listQ.error)}
            action={<button type='button' className={BUTTON_SECONDARY} onClick={() => listQ.refetch()}>Retry</button>}
          />
        )
        : !loading && groups.length === 0
        ? (
          <EmptyState
            title='No durable workers yet'
            description='A durable worker is a Temporal worker the platform gives its own identity, namespace and alerts. Create one from the Temporal worker template; it declares a DurableWorker in each environment.'
            action={newWorker}
          />
        )
        : (
          <>
            <div className='grid grid-cols-2 gap-2 sm:grid-cols-4'>
              <StatTile label='Workers' value={loading ? '…' : groups.length} hint={loading ? undefined : `${cells.length} across ${environments.length} environments`} />
              <StatTile label='Ready' value={loading ? '…' : count.ready} tone='emerald' />
              <StatTile label='Provisioning' value={loading ? '…' : count.pending} tone='info' hint='identity, credential and policies being composed' />
              <StatTile label='Not ready' value={loading ? '…' : count.notReady} tone='amber' />
            </div>
            {params.ns
              ? (
                <p className='text-[12px] text-content-muted'>
                  Workers in <span className='font-mono'>{params.ns}</span>.{' '}
                  <button type='button' className='underline' onClick={() => setParams({ ns: '', worker: '' })}>Show all</button>
                </p>
              )
              : null}
            {list?.scope === 'namespaces' && list.denied.length
              ? <p className='text-[11px] text-content-subtle'>Not visible to you: <span className='font-mono'>{list.denied.join(', ')}</span>.</p>
              : null}
            <DataTable columns={columns} rows={inNs} rowKey={(g) => g.key} onRowClick={(g) => openWorker(g)} loading={loading} dense />
          </>
        )}
    </div>
  )
}

/**
 * "New worker" in the page header: the frame's slot when framed (Platform →
 * Batch & Workflows → Durable workers draws the title and tabs, so this portals
 * into it), its own title row otherwise.
 */
function HeaderActions({ framed, children }: { framed: boolean; children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (framed) setSlot(document.getElementById(PAGE_ACTIONS_SLOT_ID))
  }, [framed])
  if (!framed) return <PageHeader title='Durable workers' actions={children ?? undefined} />
  return slot && children ? createPortal(children, slot) : null
}
