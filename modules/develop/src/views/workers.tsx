import { type ReactNode, useLayoutEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  canResource,
  type Column,
  DataTable,
  EmptyState,
  PAGE_ACTIONS_SLOT_ID,
  PageHeader,
  StatusBadge,
  useAccessReview,
  useActiveNamespace,
  useToast,
  useToolPublicUrl,
} from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import { useDevelopParams, useSetDevelopParams } from '../data/nav.ts'
import { CloseButton, Drawer, StatTile } from '../components/list-kit.tsx'
import { useApplications, useProjects } from '../data/functions.ts'
import { PLATFORM_ENVIRONMENTS } from '../data/functions-model.ts'
import { useDecide, useWorkerList, useWorkerRequests } from '../data/workers.ts'
import {
  approvalBadge,
  approvalsOfWorker,
  type ApprovalView,
  COMMENT_MAX,
  decisionStepsFor,
  DURABLE_APPROVALS_GVR,
  groupWorkers,
  HEALTH_BADGE,
  HEALTH_LABEL,
  NEW_WORKER_HREF,
  parseWorkerRef,
  runBadge,
  runsOfWorker,
  type RunView,
  workerDashboardUrl,
  type WorkerGroup,
  type WorkerView,
} from '../data/workers-model.ts'

/**
 * Develop → Durable workers (design 0029 §6.5, §8.7, §10.4).
 *
 * Every Temporal worker the signed-in user can see: one row per application
 * (`adhar.io/workload: durable-worker`), a column per environment with its
 * DurableWorker's state. A row opens the worker: its identity on the platform's
 * Temporal (namespace, task queue, credential Secret, declared workflow types),
 * its runs (DurableRun objects) and the decisions taken on them
 * (DurableApproval objects), with Approve / Reject on a running run whose type
 * declares a decision step.
 *
 * Nothing here talks to Temporal. A decision is a DurableApproval created AS
 * the user, naming them as the actor; the admission policy refuses any other
 * actor and the namespace's interpreter carries it to the run, so this page
 * can offer a button without being trusted to decide who may press it.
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
  const openWorker = (g: WorkerGroup, ns?: string) => {
    const c = (ns ? g.cells.find((x) => x.worker.namespace === ns) : undefined) ?? g.cells[0]
    if (c) setParams({ worker: c.worker.key })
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
          <button type='button' onClick={(e) => (e.stopPropagation(), setParams({ worker: c.worker.key }))} title={c.worker.message ?? c.worker.key}>
            <StatusBadge kind={HEALTH_BADGE[c.worker.health]}>{HEALTH_LABEL[c.worker.health]}</StatusBadge>
          </button>
        )
      },
    })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [environments])

  const loading = listQ.isLoading && !list
  const newWorker = <a href={NEW_WORKER_HREF} className={BUTTON_PRIMARY}>New worker</a>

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
      {openGroup && openCell
        ? (
          <WorkerDrawer
            key={openCell.worker.key}
            group={openGroup}
            worker={openCell.worker}
            onSelect={(ns) => openWorker(openGroup, ns)}
            onClose={() => setParams({ worker: '', ns: '' })}
          />
        )
        : null}
    </div>
  )
}

function WorkerDrawer({ group, worker, onSelect, onClose }: { group: WorkerGroup; worker: WorkerView; onSelect(ns: string): void; onClose(): void }) {
  const grafana = useToolPublicUrl('grafana')
  const req = useWorkerRequests(worker.namespace)
  const runs = useMemo(() => runsOfWorker(worker, req.data?.runs.items ?? []), [worker, req.data?.runs.items])
  const approvals = useMemo(() => approvalsOfWorker(worker, req.data?.approvals.items ?? [], runs), [worker, req.data?.approvals.items, runs])
  const canDecide = useAccessReview(canResource(DURABLE_APPROVALS_GVR, 'create', { namespace: worker.namespace }))
  const dashboard = workerDashboardUrl(grafana, { application: worker.application, namespace: worker.namespace })
  const temporalMissing = req.data && !req.data.runs.installed

  return (
    <Drawer
      onClose={onClose}
      width='max-w-5xl'
      widthId='develop.worker'
      header={
        <div className='space-y-3'>
          <div className='flex items-start justify-between gap-3'>
            <div className='min-w-0'>
              <div className='flex flex-wrap items-center gap-2'>
                <h2 className='truncate text-lg font-semibold tracking-tight text-content'>{worker.name}</h2>
                <StatusBadge kind={HEALTH_BADGE[worker.health]}>{HEALTH_LABEL[worker.health]}</StatusBadge>
                <StatusBadge kind='info'>{worker.mode === 'client' ? 'client' : 'worker'}</StatusBadge>
              </div>
              <div className='mt-0.5 truncate text-[12px] text-content-subtle'>
                {[`app ${worker.application}`, group.project ? `project ${group.project}` : null, worker.namespace].filter(Boolean).join(' · ')}
              </div>
            </div>
            <CloseButton onClick={onClose} />
          </div>
          {group.cells.length > 1
            ? (
              <div className='flex flex-wrap items-center gap-1.5' role='tablist' aria-label='Environment'>
                {group.cells.map((c) => (
                  <button
                    key={c.worker.key}
                    type='button'
                    role='tab'
                    aria-selected={c.worker.key === worker.key}
                    onClick={() => onSelect(c.worker.namespace)}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[12px] font-medium',
                      c.worker.key === worker.key ? 'border-content bg-surface-sunken text-content' : 'border-edge-default text-content-muted hover:border-edge-strong',
                    )}
                  >
                    {c.env}
                  </button>
                ))}
              </div>
            )
            : null}
        </div>
      }
    >
      <div className='space-y-6'>
        {worker.health !== 'ready' && worker.message
          ? <p className='rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-[12px] text-content'>{worker.message}</p>
          : null}
        <section>
          <h3 className='mb-2 text-[13px] font-semibold text-content'>Identity on Temporal</h3>
          <dl className='grid grid-cols-1 gap-x-6 gap-y-2 text-[12px] sm:grid-cols-2'>
            <Fact label='Temporal namespace' value={worker.temporalNamespace} mono />
            <Fact label='Task queue' value={worker.taskQueue} mono />
            <Fact
              label='Credential'
              value={worker.credential.secret}
              mono
              hint={worker.credential.derived ? 'the Secret the composition will mint (not published yet)' : 'Keycloak client secret, minted once (rotation: T6)'}
            />
            <Fact label='Versioning' value='autoUpgrade' />
          </dl>
          <div className='mt-3 flex flex-wrap gap-2'>
            {dashboard ? <a className={BUTTON_SECONDARY} href={dashboard} target='_blank' rel='noreferrer'>Dashboard (temporal-jvm)</a> : null}
            <a className={BUTTON_SECONDARY} href='/platform?section=durable-workers'>Platform resource</a>
          </div>
        </section>

        <section>
          <h3 className='mb-2 text-[13px] font-semibold text-content'>Workflow types</h3>
          {worker.types.length
            ? (
              <ul className='space-y-1.5 text-[12px]'>
                {worker.types.map((t) => (
                  <li key={t.name} className='rounded-md border border-edge-default px-3 py-2'>
                    <div className='font-mono text-content'>{t.name}</div>
                    {t.description ? <div className='text-content-muted'>{t.description}</div> : null}
                    <div className='text-[11px] text-content-subtle'>
                      {[
                        t.signals?.length ? `signals: ${t.signals.map((s) => s.name).join(', ')}` : null,
                        t.updates?.length ? `updates: ${t.updates.map((u) => u.name).join(', ')}` : null,
                      ].filter(Boolean).join(' · ') || 'no signals or updates declared'}
                    </div>
                  </li>
                ))}
              </ul>
            )
            : <p className='text-[12px] text-content-subtle'>None declared: the platform starts only the types a DurableWorker declares.</p>}
        </section>

        <section>
          <h3 className='mb-2 text-[13px] font-semibold text-content'>Runs</h3>
          {temporalMissing
            ? <p className='text-[12px] text-content-subtle'>The Temporal package is not installed on this cluster: there are no DurableRun objects to read.</p>
            : req.data?.runs.denied
            ? <p className='text-[12px] text-content-subtle'>You may not list DurableRuns in {worker.namespace}.</p>
            : runs.length === 0
            ? <p className='text-[12px] text-content-subtle'>{req.isLoading ? 'Loading…' : 'No runs started through the platform yet.'}</p>
            : (
              <ul className='divide-y divide-edge-default rounded-md border border-edge-default'>
                {runs.map((r) => <RunRow key={r.name} run={r} worker={worker} canDecide={canDecide.allowed} />)}
              </ul>
            )}
        </section>

        <section>
          <h3 className='mb-2 text-[13px] font-semibold text-content'>Approvals</h3>
          {req.data?.approvals.denied
            ? <p className='text-[12px] text-content-subtle'>You may not list DurableApprovals in {worker.namespace}.</p>
            : approvals.length === 0
            ? <p className='text-[12px] text-content-subtle'>No decisions taken on this worker’s runs.</p>
            : (
              <ul className='divide-y divide-edge-default rounded-md border border-edge-default'>
                {approvals.map((a) => <ApprovalRow key={a.name} a={a} />)}
              </ul>
            )}
        </section>
      </div>
    </Drawer>
  )
}

function Fact({ label, value, mono, hint }: { label: string; value: string; mono?: boolean; hint?: string }) {
  return (
    <div className='min-w-0'>
      <dt className='text-[11px] uppercase tracking-wide text-content-subtle'>{label}</dt>
      <dd className={cn('truncate text-content', mono && 'font-mono')} title={hint ?? value}>{value}</dd>
      {hint ? <dd className='text-[11px] text-content-subtle'>{hint}</dd> : null}
    </div>
  )
}

function RunRow({ run, worker, canDecide }: { run: RunView; worker: WorkerView; canDecide: boolean }) {
  const badge = runBadge(run)
  const steps = run.active ? decisionStepsFor(worker, run) : []
  const [deciding, setDeciding] = useState<'approve' | 'reject' | null>(null)
  return (
    <li className='px-3 py-2 text-[12px]'>
      <div className='flex flex-wrap items-center gap-2'>
        <span className='font-mono text-content'>{run.type}</span>
        <StatusBadge kind={badge.kind}>{badge.label}</StatusBadge>
        <span className='text-content-subtle'>
          {[run.actor ? `by ${run.actor.replace(/^oidc:/, '')}` : null, run.created ? formatRelative(run.created) : null].filter(Boolean).join(' · ')}
        </span>
        {steps.length
          ? (
            <span className='ml-auto flex gap-1.5'>
              <button type='button' className={BUTTON_SECONDARY} disabled={!canDecide} title={canDecide ? undefined : `Deciding needs create durableapprovals in ${worker.namespace}`} onClick={() => setDeciding('approve')}>Approve…</button>
              <button type='button' className={BUTTON_SECONDARY} disabled={!canDecide} title={canDecide ? undefined : `Deciding needs create durableapprovals in ${worker.namespace}`} onClick={() => setDeciding('reject')}>Reject…</button>
            </span>
          )
          : null}
      </div>
      {run.workflowId ? <div className='mt-0.5 truncate font-mono text-[11px] text-content-subtle'>{run.workflowId}{run.runId ? ` · ${run.runId}` : ''}</div> : null}
      {run.message && run.phase !== 'Accepted' ? <div className='mt-0.5 text-[11px] text-content-muted'>{run.message}</div> : null}
      {deciding ? <DecisionForm run={run} steps={steps} decision={deciding} namespace={worker.namespace} onDone={() => setDeciding(null)} /> : null}
    </li>
  )
}

function DecisionForm({ run, steps, decision, namespace, onDone }: { run: RunView; steps: string[]; decision: 'approve' | 'reject'; namespace: string; onDone(): void }) {
  const toast = useToast()
  const mutate = useDecide(namespace)
  const [step, setStep] = useState(steps[0])
  const [comment, setComment] = useState('')
  const submit = () => {
    if (!run.workflowId) return
    mutate.mutate({ namespace, run: { workflowId: run.workflowId, runId: run.runId }, node: step, decision, comment }, {
      onSuccess: () => {
        toast.success(`${decision === 'approve' ? 'Approval' : 'Rejection'} requested`, { description: 'The interpreter carries it to the run; it shows here as Recorded or Refused.' })
        onDone()
      },
      onError: (e) => toast.error('The decision was not accepted', { description: e instanceof Error ? e.message : String(e) }),
    })
  }
  return (
    <div className='mt-2 space-y-2 rounded-md border border-edge-default bg-surface-sunken p-3'>
      {steps.length > 1
        ? (
          <label className='block'>
            <span className='text-[11px] text-content-subtle'>Decision step</span>
            <select className='mt-0.5 block w-full rounded-md border border-edge-default bg-surface-raised px-2 py-1' value={step} onChange={(e) => setStep(e.target.value)}>
              {steps.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </label>
        )
        : <div className='text-[11px] text-content-subtle'>Step <span className='font-mono text-content'>{step}</span></div>}
      <label className='block'>
        <span className='text-[11px] text-content-subtle'>Comment (optional)</span>
        <textarea className='mt-0.5 block w-full rounded-md border border-edge-default bg-surface-raised px-2 py-1' rows={2} maxLength={COMMENT_MAX} value={comment} onChange={(e) => setComment(e.target.value)} />
      </label>
      <div className='flex gap-2'>
        <button type='button' className={BUTTON_PRIMARY} disabled={mutate.isPending} onClick={submit}>
          {mutate.isPending ? 'Sending…' : decision === 'approve' ? 'Approve' : 'Reject'}
        </button>
        <button type='button' className={BUTTON_SECONDARY} onClick={onDone}>Cancel</button>
      </div>
      <p className='text-[11px] text-content-subtle'>
        Recorded as you. The platform refuses a decision on your own submission when the workflow forbids it, and tells you why.
      </p>
    </div>
  )
}

function ApprovalRow({ a }: { a: ApprovalView }) {
  const badge = approvalBadge(a)
  return (
    <li className='px-3 py-2 text-[12px]'>
      <div className='flex flex-wrap items-center gap-2'>
        <span className={cn('font-medium', a.decision === 'reject' ? 'text-rose-600 dark:text-rose-300' : 'text-content')}>{a.decision === 'reject' ? 'Reject' : 'Approve'}</span>
        <span className='font-mono text-content'>{a.node}</span>
        <StatusBadge kind={badge.kind}>{badge.label}</StatusBadge>
        <span className='text-content-subtle'>
          {[a.actor ? `by ${a.actor.replace(/^oidc:/, '')}` : null, a.created ? formatRelative(a.created) : null].filter(Boolean).join(' · ')}
        </span>
      </div>
      {a.workflowId ? <div className='mt-0.5 truncate font-mono text-[11px] text-content-subtle'>{a.workflowId}</div> : null}
      {a.comment ? <div className='mt-0.5 text-content-muted'>“{a.comment}”</div> : null}
      {a.phase === 'Refused' && a.message ? <div className='mt-0.5 text-[11px] text-rose-700 dark:text-rose-300'>{a.message}</div> : null}
    </li>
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
