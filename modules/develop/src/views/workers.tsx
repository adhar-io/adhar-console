import { type ReactNode, useLayoutEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Button,
  type Column,
  DataTable,
  EmptyState,
  PAGE_ACTIONS_SLOT_ID,
  PageHeader,
  SearchInput,
  Select,
  StatusBadge,
  useActiveNamespace,
  useToast,
} from '@adhar/shell-ui'
import { useDevelopParams, useSetDevelopParams } from '../data/nav.ts'
import { cn } from '@adhar/utils'
import { AppLink } from './function-bits.tsx'
import { Chip, StatTile } from '../components/list-kit.tsx'
import { useApplications, useProjects } from '../data/functions.ts'
import { candidateNamespaces, scopeList } from '../data/tenant-scope.ts'
import { PLATFORM_ENVIRONMENTS } from '../data/functions-model.ts'
import { useWorkerList } from '../data/workers.ts'
import { useListPollers } from '../data/worker-detail.ts'
import { filterGroups, GROUP_STATE_LABEL, groupIssue, groupState, listCounts } from '../data/worker-insight-model.ts'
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
  'inline-flex h-9 items-center gap-1.5 rounded-lg bg-brand-600 px-3.5 text-[13px] font-semibold text-white transition-colors hover:bg-brand-700 hover:text-white visited:text-white'

/** The list's state filter (`?state=`): the tiles set it. */
const STATES = ['ready', 'pending', 'not-ready', 'undeployed'] as const

export function Workers({ framed = false }: { framed?: boolean } = {}) {
  const params = useDevelopParams()
  const setParams = useSetDevelopParams()
  const { namespace: shellNamespace } = useActiveNamespace()
  const projects = useProjects()
  const apps = useApplications()
  const candidates = useMemo(
    () => candidateNamespaces(projects.envNamespaces, PLATFORM_ENVIRONMENTS, shellNamespace, projects.filtering),
    [projects.envNamespaces, shellNamespace, projects.filtering],
  )
  const listQ = useWorkerList(candidates)
  // Cluster-wide, so every organisation's: only the selected organisation's and team's (tenant-scope.ts).
  const list = useMemo(() => scopeList(listQ.data, projects.scope), [listQ.data, projects.scope])
  const groups = useMemo(
    () => groupWorkers(list?.items ?? [], { envByNamespace: projects.envByNamespace, applications: apps.data }),
    [list?.items, projects.envByNamespace, apps.data],
  )
  const environments = useMemo(() => {
    const seen = new Set(groups.flatMap((g) => g.cells.map((c) => c.env)))
    const order: readonly string[] = projects.environments.length ? projects.environments : PLATFORM_ENVIRONMENTS
    return [...order.filter((e) => seen.has(e)), ...[...seen].filter((e) => !order.includes(e)).sort()]
  }, [groups, projects.environments])

  const cells = useMemo(() => groups.flatMap((g) => g.cells), [groups])
  const count = useMemo(() => listCounts(groups), [groups])
  const pollers = useListPollers(cells)
  const toast = useToast()
  const state = (STATES as readonly string[]).includes(params.state ?? '') ? params.state! : ''
  const projectNames = useMemo(() => [...new Set(groups.map((g) => g.project).filter((x): x is string => Boolean(x)))].sort(), [groups])
  const filtered = Boolean(params.q || state || params.project || params.env)
  const clearFilters = () => setParams({ q: '', state: '', project: '', env: '' })

  // The open worker: `?worker=<namespace>/<name>`. A notification links `?ns=`: the
  // workers of that namespace, and the one worker there opened when there is one.
  const inNs = params.ns ? groups.filter((g) => g.cells.some((c) => c.worker.namespace === params.ns)) : groups
  const shown = useMemo(
    () => filterGroups(inNs, { q: params.q, state, project: params.project, env: params.env }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [groups, params.ns, params.q, state, params.project, params.env],
  )
  const onlyInNs = params.ns && inNs.length === 1 ? inNs[0].cells.find((c) => c.worker.namespace === params.ns)?.worker.key : undefined
  const open = parseWorkerRef(params.worker ?? onlyInNs)
  const openGroup = open ? groups.find((g) => g.cells.some((c) => c.worker.namespace === open.namespace && c.worker.name === open.name)) : undefined
  const openCell = openGroup?.cells.find((c) => c.worker.namespace === open?.namespace && c.worker.name === open?.name)
  const openWorker = (g: WorkerGroup) => {
    // The environment that needs attention first, else the first in promotion order.
    const c = g.cells.find((x) => x.worker.health === 'not-ready') ?? g.cells[0]
    if (c) setParams({ worker: c.worker.key, tab: '', run: '', runTab: '' })
    else toast.info(`${g.application} is not deployed yet`, { description: 'It has no DurableWorker in any environment; it appears here once its overlay is deployed.' })
  }

  const columns = useMemo((): Column<WorkerGroup>[] => [
    {
      key: 'application',
      header: 'Worker',
      pinned: true,
      value: (g) => g.application,
      cell: (g) => {
        const issue = groupIssue(g)
        return (
          <div className='min-w-0 max-w-[26rem]'>
            <div className='flex items-center gap-1.5'>
              <span className='truncate font-medium text-content'>{g.application}</span>
              {g.cells[0]?.worker.mode === 'client' ? <span className='shrink-0 rounded bg-surface-sunken px-1.5 text-[10px] font-medium text-content-muted' title='Starts and signals workflows; polls no task queue'>client</span> : null}
            </div>
            <div className={cn('truncate text-[11px]', issue ? 'text-rose-700 dark:text-rose-300' : 'text-content-subtle')} title={issue}>
              {issue ?? [g.project ? `project ${g.project}` : null, g.pendingApp ? 'not deployed to an environment yet' : g.cells.map((c) => c.worker.namespace).join(', ')].filter(Boolean).join(' · ')}
            </div>
          </div>
        )
      },
    },
    {
      key: 'project',
      header: 'Project',
      defaultHidden: true,
      value: (g) => g.project ?? '',
      cell: (g) => <span className='text-[12px] text-content-muted'>{g.project ?? '—'}</span>,
    },
    {
      key: 'queue',
      header: 'Task queue',
      value: (g) => g.cells[0]?.worker.taskQueue ?? '',
      cell: (g) => <span className='font-mono text-[12px] text-content-muted'>{g.cells[0]?.worker.taskQueue ?? '—'}</span>,
    },
    {
      key: 'types',
      header: 'Workflow types',
      value: (g) => (g.cells[0]?.worker.types ?? []).map((t) => t.name).join(', '),
      cell: (g) => {
        const types = g.cells[0]?.worker.types ?? []
        if (!types.length) return <span className='text-[12px] text-content-subtle'>—</span>
        return (
          <span className='flex min-w-0 items-center gap-1' title={types.map((t) => t.name).join(', ')}>
            {types.slice(0, 2).map((t) => <span key={t.name} className='truncate rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[11px] text-content-muted'>{t.name}</span>)}
            {types.length > 2 ? <span className='shrink-0 text-[11px] text-content-subtle'>+{types.length - 2}</span> : null}
          </span>
        )
      },
    },
    {
      key: 'state',
      header: 'State',
      defaultHidden: true,
      value: (g) => GROUP_STATE_LABEL[groupState(g)],
      cell: (g) => <span className='text-[12px] text-content-muted'>{GROUP_STATE_LABEL[groupState(g)]}</span>,
    },
    ...environments.map((env): Column<WorkerGroup> => ({
      key: `env:${env}`,
      header: env,
      sortable: false,
      filter: false,
      value: (g) => {
        const c = g.cells.find((x) => x.env === env)
        return c ? HEALTH_LABEL[c.worker.health] : ''
      },
      cell: (g) => {
        const c = g.cells.find((x) => x.env === env)
        if (!c) return <span className='text-[12px] text-content-subtle' title={`No DurableWorker in ${env}`}>—</span>
        const live = pollers.get(c.worker.key)
        return (
          <button
            type='button'
            className='flex items-center gap-1.5 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40'
            onClick={(e) => (e.stopPropagation(), setParams({ worker: c.worker.key, tab: '', run: '', runTab: '' }))}
            title={c.worker.message ?? `${c.worker.key}${live ? ` · ${live.pollers} polling${live.backlog ? ` · ${live.backlog} waiting` : ''}` : ''}`}
            aria-label={`${g.application} in ${env}: ${HEALTH_LABEL[c.worker.health]}`}
          >
            <StatusBadge kind={HEALTH_BADGE[c.worker.health]}>{HEALTH_LABEL[c.worker.health]}</StatusBadge>
            {live
              ? (
                <span className={cn('whitespace-nowrap text-[11px] tabular-nums', live.pollers ? 'text-content-subtle' : 'font-medium text-amber-700 dark:text-amber-300')}>
                  {live.pollers ? `${live.pollers} polling` : 'no pollers'}
                </span>
              )
              : null}
          </button>
        )
      },
    })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [environments, pollers])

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
          onTab={(tab) => setParams({ tab, run: '', runTab: '', range: '' })}
          onSelectEnv={(ns) => {
            const c = openGroup.cells.find((x) => x.worker.namespace === ns)
            if (c) setParams({ worker: c.worker.key, run: '', runTab: '' })
          }}
          onBack={() => setParams({ worker: '', ns: '', tab: '', run: '', runTab: '', view: '', range: '' })}
          {...(params.view ? { status: params.view } : {})}
          {...(params.range ? { range: params.range } : {})}
          onFilter={(f) => setParams({ ...(f.status !== undefined ? { view: f.status } : {}), ...(f.range !== undefined ? { range: f.range } : {}) })}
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
            title='Durable workflow workers are not available on this cluster'
            description='The control plane does not serve durableworkers.platform.adhar.io yet. It arrives with the Temporal control plane (design 0029); enable the temporal package once the control plane has it.'
          />
        )
        : listQ.isError && !list
        ? (
          <EmptyState
            tone='error'
            title='Could not load workers'
            description={listQ.error instanceof Error ? listQ.error.message : String(listQ.error)}
            action={<Button loading={listQ.isFetching} onClick={() => listQ.refetch()}>Retry</Button>}
          />
        )
        : !loading && groups.length === 0
        ? (
          <EmptyState
            title='No durable workflow workers yet'
            description='A worker runs code-first durable workflows: a Temporal worker the platform gives its own identity, namespace and alerts. Its workflows appear in Catalog and Runs beside the canvas ones. Create one from the Temporal worker template; it declares a DurableWorker in each environment.'
            action={newWorker}
          />
        )
        : (
          <>
            <div className='grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5'>
              <StatTile
                label='Workers'
                value={loading ? '…' : count.workers}
                hint={loading ? undefined : `${count.environments} deployment${count.environments === 1 ? '' : 's'} in ${environments.length} environment${environments.length === 1 ? '' : 's'}`}
                on={!state}
                onClick={() => setParams({ state: '' })}
              />
              <StatTile label='Ready' value={loading ? '…' : count.ready} tone='emerald' hint='ready in an environment' on={state === 'ready'} onClick={() => setParams({ state: state === 'ready' ? '' : 'ready' })} />
              <StatTile label='Provisioning' value={loading ? '…' : count.pending} tone='info' hint='identity and policies being composed' on={state === 'pending'} onClick={() => setParams({ state: state === 'pending' ? '' : 'pending' })} />
              <StatTile label='Not ready' value={loading ? '…' : count.notReady} tone='amber' hint='the control plane reports a problem' on={state === 'not-ready'} onClick={() => setParams({ state: state === 'not-ready' ? '' : 'not-ready' })} />
              <StatTile label='Not deployed' value={loading ? '…' : count.undeployed} hint='an application with no worker yet' on={state === 'undeployed'} onClick={() => setParams({ state: state === 'undeployed' ? '' : 'undeployed' })} className='col-span-2 sm:col-span-1' />
            </div>
            <DataTable
              tableId='develop.workers'
              columns={columns}
              rows={shown}
              rowKey={(g) => g.key}
              onRowClick={(g) => openWorker(g)}
              loading={loading}
              dense
              features={{ columns: true, density: true, export: true }}
              emptyInline
              empty={
                <EmptyState
                  bare
                  compact
                  title='No worker matches'
                  description={params.ns && !filtered ? `No worker is declared in ${params.ns}.` : 'Nothing matches the search and filters.'}
                  action={<Button size='sm' onClick={() => (clearFilters(), setParams({ ns: '' }))}>Clear filters</Button>}
                />
              }
              toolbar={
                <div className='flex min-w-0 flex-1 flex-wrap items-center gap-2'>
                  <SearchInput
                    value={params.q ?? ''}
                    onChange={(q) => setParams({ q })}
                    placeholder='Search workers, queues, workflow types…'
                    label='Search workers'
                    block={false}
                    className='w-full sm:w-72'
                  />
                  {projectNames.length > 1
                    ? (
                      <Select controlSize='sm' aria-label='Project' value={params.project ?? ''} onChange={(e) => setParams({ project: e.currentTarget.value })} wrapperClassName='w-40'>
                        <option value=''>Every project</option>
                        {projectNames.map((n) => <option key={n} value={n}>{n}</option>)}
                      </Select>
                    )
                    : null}
                  {environments.length > 1
                    ? (
                      <Select controlSize='sm' aria-label='Environment' value={params.env ?? ''} onChange={(e) => setParams({ env: e.currentTarget.value })} wrapperClassName='w-44'>
                        <option value=''>Every environment</option>
                        {environments.map((n) => <option key={n} value={n}>{n}</option>)}
                      </Select>
                    )
                    : null}
                  {params.ns ? <Chip onClear={() => setParams({ ns: '', worker: '' })}>namespace <span className='font-mono'>{params.ns}</span></Chip> : null}
                  {filtered ? <Button size='sm' variant='ghost' onClick={clearFilters}>Clear</Button> : null}
                </div>
              }
            />
            {list?.scope === 'namespaces' && list.denied.length
              ? <p className='text-[11px] text-content-subtle'>You may not list workers in <span className='font-mono'>{list.denied.join(', ')}</span>.</p>
              : null}
          </>
        )}
    </div>
  )
}

/**
 * "New worker" in the page header: the frame's slot when framed (Platform →
 * Batch & Workflows → Workflows → Workers draws the title and tabs, so this portals
 * into it), its own title row otherwise.
 */
function HeaderActions({ framed, children }: { framed: boolean; children: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (framed) setSlot(document.getElementById(PAGE_ACTIONS_SLOT_ID))
  }, [framed])
  if (!framed) return <PageHeader title='Workers' actions={children ?? undefined} />
  return slot && children ? createPortal(children, slot) : null
}
