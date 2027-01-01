import { type ReactNode, useMemo, useState } from 'react'
import { Button, EmptyState, Field, Modal, Select, Skeleton, StatusBadge, Textarea } from '@adhar/shell-ui'
import { cn, formatRelative } from '@adhar/utils'
import { Facts, Note, Section } from './function-bits.tsx'
import { COMMENT_MAX, type WorkerView, type WorkflowTypeDecl } from '../data/workers-model.ts'
import { useNamespaceEvents, useWorkerDeployment } from '../data/worker-detail.ts'
import { validatePayload, workerDeployment } from '../data/worker-detail-model.ts'
import { containerConfig, type DeploymentDetail, inputSkeleton, parseRunInput, rolloutOf, workerEvents } from '../data/worker-insight-model.ts'

/**
 * Develop → Durable workers → one worker, the pieces around the core tabs: the
 * flat surfaces they share, the Deployment tab (rollout, configuration by
 * reference, conditions, events), and the two dialogs that turn a person's
 * choice into a request object — none of which talks to anything itself.
 */

/* ─────────────────────────── surfaces ─────────────────────────── */

/** The one surface a section's content sits on: white on the canvas, no shadow, never nested. */
export const CARD = 'rounded-xl border border-edge-default bg-surface-raised'
/** A list of rows on a CARD. */
export const ROWS = cn(CARD, 'divide-y divide-edge-subtle overflow-hidden')
export const TABLE_HEAD = 'text-left text-[11px] font-semibold uppercase tracking-wide text-content-subtle'

/** A header link that looks like a quiet button. */
export const LINK_BUTTON =
  'inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-md border border-edge-default bg-surface-raised px-2.5 text-[12px] font-medium text-content-muted transition-colors hover:border-edge-strong hover:text-content'

export function Icon({ children, size = 14 }: { children: ReactNode; size?: number }) {
  return (
    <svg width={size} height={size} viewBox='0 0 24 24' fill='none' stroke='currentColor' strokeWidth='1.8' strokeLinecap='round' strokeLinejoin='round' aria-hidden className='shrink-0'>
      {children}
    </svg>
  )
}

/** A number with its label, with no frame of its own: for inside a CARD. */
export function MiniStat({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: string; tone?: 'warn' }) {
  return (
    <div className='min-w-0'>
      <div className='truncate text-[10px] font-semibold uppercase tracking-wider text-content-subtle'>{label}</div>
      <div className={cn('mt-0.5 truncate text-base font-semibold leading-tight tabular-nums', tone === 'warn' ? 'text-amber-700 dark:text-amber-300' : 'text-content')}>{value}</div>
      {hint ? <div className='truncate text-[10px] text-content-subtle'>{hint}</div> : null}
    </div>
  )
}

/** Skeleton rows standing in for a list that is being read. */
export function RowsSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div className={cn(CARD, 'space-y-3 p-4')} aria-busy='true' aria-label='Loading'>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className='flex items-center gap-3'>
          <Skeleton width={i % 2 ? '34%' : '26%'} height={12} />
          <Skeleton width={72} height={12} />
          <span className='flex-1' />
          <Skeleton width={90} height={12} />
        </div>
      ))}
    </div>
  )
}

/* ─────────────────────────── Deployment ─────────────────────────── */

const ROLLOUT: Record<ReturnType<typeof rolloutOf>['state'], { kind: 'healthy' | 'progressing' | 'failed' | 'paused'; label: string }> = {
  complete: { kind: 'healthy', label: 'Rolled out' },
  progressing: { kind: 'progressing', label: 'Rolling out' },
  degraded: { kind: 'failed', label: 'Degraded' },
  'scaled-to-zero': { kind: 'paused', label: 'Scaled to zero' },
}

const SOURCE_LABEL = { secret: 'Secret', configmap: 'ConfigMap', field: 'Pod field', resource: 'Resource', literal: 'Set in the spec' } as const

export function DeploymentTab({ worker, env }: { worker: WorkerView; env: string }) {
  const dep = useWorkerDeployment(worker, true)
  const events = useNamespaceEvents(worker.namespace, true)
  const d = useMemo(() => workerDeployment(dep.data?.items ?? [], worker.application) as DeploymentDetail | undefined, [dep.data, worker.application])
  const rollout = d ? rolloutOf(d) : null
  const containers = useMemo(() => (d?.spec?.template?.spec?.containers ?? []).map(containerConfig), [d])
  const rows = useMemo(() => workerEvents(events.data?.items ?? [], { application: worker.application, name: worker.name }), [events.data, worker.application, worker.name])

  return (
    <div className='space-y-6'>
      <Section title={`Deployment in ${env}`}>
        {dep.isLoading
          ? <RowsSkeleton rows={3} />
          : dep.data?.denied
          ? <Note tone='warn'>You may not read Deployments in {worker.namespace}.</Note>
          : dep.error
          ? <Note tone='warn'>{dep.error instanceof Error ? dep.error.message : String(dep.error)}</Note>
          : !d || !rollout
          ? (
            <EmptyState
              compact
              title={worker.mode === 'client' ? 'No worker Deployment' : `Nothing is deployed for ${worker.application} in ${env}`}
              description={worker.mode === 'client'
                ? 'This is a client identity: it starts and signals workflows from another workload, and runs no worker of its own.'
                : `No Deployment labelled adhar.io/application=${worker.application} is in ${worker.namespace}. The application’s overlay for ${env} creates it.`}
            />
          )
          : (
            <>
              <Facts
                rows={[
                  ['Deployment', <span key='n' className='font-mono'>{d.metadata.name}</span>],
                  ['Rollout', <StatusBadge key='r' kind={ROLLOUT[rollout.state].kind}>{ROLLOUT[rollout.state].label}</StatusBadge>],
                  ['Replicas', `${rollout.ready} ready · ${rollout.updated} up to date · ${rollout.available} available of ${rollout.desired}`],
                  ['Strategy', d.spec?.strategy?.type],
                  ['Service account', d.spec?.template?.spec?.serviceAccountName ? <span key='sa' className='font-mono'>{d.spec.template.spec.serviceAccountName}</span> : undefined],
                  ['Created', d.metadata.creationTimestamp ? formatRelative(d.metadata.creationTimestamp) : undefined],
                ]}
              />
              {rollout.message ? <Note tone='warn'>{rollout.message}</Note> : null}
            </>
          )}
      </Section>

      {containers.map((c) => (
        <Section key={c.name} title={`Container ${c.name}`}>
          <Facts
            rows={[
              ['Image', c.image ? <span key='i' className='break-all font-mono text-[12px]'>{c.image}</span> : undefined],
              ['Requests', c.requests],
              ['Limits', c.limits],
              [
                'Environment from',
                c.envFrom.length
                  ? c.envFrom.map((s) => `${s.kind === 'secret' ? 'Secret' : 'ConfigMap'} ${s.name}${s.prefix ? ` (prefix ${s.prefix})` : ''}`).join(' · ')
                  : undefined,
              ],
            ]}
          />
          {c.env.length
            ? (
              <div className={cn(CARD, 'overflow-x-auto')}>
                <table className='w-full text-[12px]' data-config={c.name}>
                  <thead className={TABLE_HEAD}>
                    <tr>
                      <th className='px-4 py-2'>Variable</th>
                      <th className='px-4 py-2'>Comes from</th>
                      <th className='px-4 py-2'>Reference</th>
                    </tr>
                  </thead>
                  <tbody className='divide-y divide-edge-subtle'>
                    {c.env.map((e) => (
                      <tr key={e.name}>
                        <td className='px-4 py-1.5 font-mono text-content'>{e.name}</td>
                        <td className='px-4 py-1.5 text-content-muted'>{SOURCE_LABEL[e.source]}</td>
                        <td className='px-4 py-1.5 font-mono text-content-muted'>{e.ref ?? <span className='font-sans text-content-subtle'>value not shown</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
            : null}
        </Section>
      ))}
      {containers.some((c) => c.env.length)
        ? <p className='text-[11px] text-content-subtle'>Configuration is shown by name and reference only. No Secret is read, and a value set in the spec is not displayed.</p>
        : null}

      <Section title='Conditions'>
        {worker.conditions?.length
          ? (
            <ul className={ROWS}>
              {worker.conditions.map((c) => (
                <li key={c.type} className='flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-4 py-2 text-[12px]' data-condition={c.type}>
                  <span className='w-20 shrink-0 font-medium text-content'>{c.type}</span>
                  <StatusBadge kind={c.status === 'True' ? 'healthy' : c.status === 'False' ? 'failed' : 'progressing'}>{c.status}</StatusBadge>
                  <span className='text-content-muted'>{c.reason}</span>
                  <span className='ml-auto text-content-subtle' title={c.since}>{c.since ? formatRelative(c.since) : ''}</span>
                  {c.message ? <span className='w-full text-content-muted [overflow-wrap:anywhere]'>{c.message}</span> : null}
                </li>
              ))}
            </ul>
          )
          : <Note>The control plane has reported no condition on this DurableWorker yet.</Note>}
      </Section>

      <Section title='Events'>
        {events.isLoading
          ? <RowsSkeleton rows={3} />
          : events.data?.denied
          ? <Note tone='warn'>You may not read events in {worker.namespace}.</Note>
          : events.error
          ? <Note tone='warn'>{events.error instanceof Error ? events.error.message : String(events.error)}</Note>
          : !rows.length
          ? <Note>No recent Kubernetes event is about this worker. Events are kept for about an hour.</Note>
          : (
            <ul className={ROWS}>
              {rows.slice(0, 50).map((e) => (
                <li key={e.key} className='flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-4 py-2 text-[12px]' data-event={e.warning ? 'warning' : 'normal'}>
                  <StatusBadge kind={e.warning ? 'degraded' : 'info'}>{e.reason || (e.warning ? 'Warning' : 'Normal')}</StatusBadge>
                  <span className='font-mono text-content-muted'>{e.object}</span>
                  {e.count > 1 ? <span className='text-content-subtle'>×{e.count}</span> : null}
                  <span className='ml-auto text-content-subtle' title={e.at}>{e.at ? formatRelative(e.at) : ''}</span>
                  <span className='w-full text-content [overflow-wrap:anywhere]'>{e.message}</span>
                </li>
              ))}
            </ul>
          )}
      </Section>
    </div>
  )
}

/* ─────────────────────────── start a run ─────────────────────────── */

/**
 * Start one run of a workflow type the worker declares. It hands back the type
 * and the input; the page turns them into a DurableRun created as the person.
 */
export function StartRunDialog({ worker, env, initialType, serving, busy, onClose, onStart }: {
  worker: WorkerView
  env: string
  initialType?: string
  /** Live workflow pollers on the queue; `undefined` while unknown. */
  serving?: number
  busy?: boolean
  onClose(): void
  onStart(type: string, input?: Record<string, unknown>): void
}) {
  const [type, setType] = useState(initialType && worker.types.some((t) => t.name === initialType) ? initialType : worker.types[0]?.name ?? '')
  const decl: WorkflowTypeDecl | undefined = worker.types.find((t) => t.name === type)
  const [text, setText] = useState(() => inputSkeleton(decl?.input))
  const check = useMemo(() => {
    const parsed = parseRunInput(text)
    if (!parsed.ok) return { errors: [parsed.error] }
    const errors = decl?.input ? validatePayload(parsed.input, decl.input, worker.schemas) : []
    return { input: parsed.input, errors }
  }, [text, decl, worker.schemas])
  const pick = (next: string) => {
    setType(next)
    setText(inputSkeleton(worker.types.find((t) => t.name === next)?.input))
  }
  return (
    <Modal
      open
      onClose={onClose}
      title='Start a run'
      width='md'
      footer={
        <div className='flex justify-end gap-2'>
          <Button variant='ghost' onClick={onClose}>Back</Button>
          <Button variant='primary' data-action='start-run' loading={busy} disabled={!type || check.errors.length > 0} onClick={() => onStart(type, check.input)}>Start run</Button>
        </div>
      }
    >
      <div className='space-y-3 text-sm'>
        <p className='text-content-muted'>
          One run on <span className='font-mono text-content'>{worker.taskQueue}</span> in <span className='font-medium text-content'>{env}</span>{' '}
          (<span className='font-mono'>{worker.namespace}</span>). It is a DurableRun in your name; the namespace’s interpreter starts it or refuses it and says why.
        </p>
        {env === 'prod' ? <Note tone='warn'>This is the production environment: the run does real work.</Note> : null}
        {serving === 0 ? <Note tone='warn'>Nothing is polling {worker.taskQueue} right now. The run will wait on the queue until a worker picks it up.</Note> : null}
        <Field label='Workflow type' hint={decl?.description}>
          <Select value={type} onChange={(e) => pick(e.currentTarget.value)} options={worker.types.map((t) => ({ value: t.name, label: t.name }))} aria-label='Workflow type' />
        </Field>
        <Field
          label='Input (JSON object)'
          error={check.errors[0]}
          hint={decl?.input ? 'Checked against the declared schema here, and again by the interpreter.' : 'This type declares no input schema. Leave empty for no input.'}
        >
          <Textarea rows={8} className='font-mono text-[12px]' value={text} onChange={(e) => setText(e.currentTarget.value)} placeholder='{}' aria-label='Input' spellCheck={false} />
        </Field>
        {check.errors.length > 1
          ? <ul className='list-disc pl-5 text-[12px] text-rose-700 dark:text-rose-300'>{check.errors.slice(1).map((e) => <li key={e}>{e}</li>)}</ul>
          : null}
      </div>
    </Modal>
  )
}

/* ─────────────────────────── approve or reject ─────────────────────────── */

/** The decision a person takes on a run's step: which step, and why. It sends nothing itself. */
export function DecisionDialog({ workflowId, type, steps, decision, busy, onClose, onDecide }: {
  workflowId: string
  type: string
  steps: string[]
  decision: 'approve' | 'reject'
  busy?: boolean
  onClose(): void
  onDecide(step: string, comment: string): void
}) {
  const [step, setStep] = useState(steps[0] ?? '')
  const [comment, setComment] = useState('')
  const verb = decision === 'approve' ? 'Approve' : 'Reject'
  return (
    <Modal
      open
      onClose={onClose}
      title={`${verb} ${type}?`}
      width='sm'
      footer={
        <div className='flex justify-end gap-2'>
          <Button variant='ghost' onClick={onClose}>Back</Button>
          <Button variant={decision === 'reject' ? 'danger' : 'primary'} data-action={decision} loading={busy} disabled={!step} onClick={() => onDecide(step, comment)}>{verb}</Button>
        </div>
      }
    >
      <div className='space-y-3 text-sm text-content-muted'>
        <p>
          Your decision on <span className='font-mono text-content'>{workflowId}</span>. It is recorded as you; the platform refuses a decision on your own
          submission when the workflow forbids it, and tells you why.
        </p>
        {steps.length > 1
          ? (
            <Field label='Decision step'>
              <Select value={step} onChange={(e) => setStep(e.currentTarget.value)} options={steps.map((s) => ({ value: s, label: s }))} aria-label='Decision step' />
            </Field>
          )
          : <p>Step <span className='font-mono text-content'>{step}</span></p>}
        <Field label='Comment (optional)'>
          <Textarea rows={3} maxLength={COMMENT_MAX} value={comment} onChange={(e) => setComment(e.currentTarget.value)} aria-label='Comment' />
        </Field>
      </div>
    </Modal>
  )
}
