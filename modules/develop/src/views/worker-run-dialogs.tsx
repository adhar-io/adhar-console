import { type ComponentProps, type ComponentType, useMemo, useState } from 'react'
import { Button, Checkbox, Field, Input, Modal, Select, Textarea } from '@adhar/shell-ui'
import type { Handler } from '../data/workers-model.ts'
import { REASON_MAX, type RunAction, validatePayload } from '../data/worker-detail-model.ts'

/**
 * The dialogs behind a durable run's actions (design 0029 §8.7). None of them
 * talks to anything: each hands back what the person chose, and the drawer
 * turns it into a request object created as them. Terminate and Reset ask for
 * the workflow id typed out and a reason (written into the run's history);
 * Cancel and "Start again" ask once more.
 */

/** `Modal` renders through a portal, which the server renderer cannot do; tests pass a plain frame. */
export type DialogFrame = ComponentType<ComponentProps<typeof Modal>>

export function ConfirmDialog({
  title,
  body,
  action,
  danger,
  typedName,
  needsReason,
  reasonOptional,
  onClose,
  onConfirm,
  Frame = Modal,
}: {
  title: string
  body: string
  action: string
  danger?: boolean
  /** Type this to confirm (terminate, reset). */
  typedName?: string
  /** A reason is required. */
  needsReason?: boolean
  /** Offer a reason field without requiring it (cancel). */
  reasonOptional?: boolean
  onClose(): void
  onConfirm(reason: string): void
  Frame?: DialogFrame
}) {
  const [typed, setTyped] = useState('')
  const [reason, setReason] = useState('')
  const ok = (!typedName || typed === typedName) && (!needsReason || reason.trim().length > 0)
  return (
    <Frame
      open
      onClose={onClose}
      title={title}
      width='sm'
      footer={
        <div className='flex justify-end gap-2'>
          <Button variant='ghost' onClick={onClose}>Back</Button>
          <Button variant={danger ? 'danger' : 'primary'} disabled={!ok} onClick={() => onConfirm(reason.trim())}>{action}</Button>
        </div>
      }
    >
      <div className='space-y-3 text-sm text-content-muted'>
        <p>{body}</p>
        {needsReason || reasonOptional
          ? (
            <Field
              label={needsReason ? 'Reason' : 'Reason (optional)'}
              hint='Recorded on the request and in the run’s history, with your name.'
              required={needsReason}
            >
              <Textarea rows={2} maxLength={REASON_MAX} value={reason} onChange={(e) => setReason(e.currentTarget.value)} aria-label='Reason' />
            </Field>
          )
          : null}
        {typedName
          ? (
            <label className='block space-y-1'>
              <span className='text-xs'>
                Type <span className='font-mono text-content'>{typedName}</span> to confirm
              </span>
              <Input value={typed} onChange={(e) => setTyped(e.currentTarget.value)} aria-label='Workflow id' />
            </label>
          )
          : null}
        <p className='text-[11px] text-content-subtle'>
          Sent as a request in your name; the namespace’s interpreter carries it out or refuses it and says why.
        </p>
      </div>
    </Frame>
  )
}

/** The signal's payload checked against its declared schema before it becomes a request. */
export function signalErrors(
  text: string,
  handler: Handler | undefined,
  schemas?: Record<string, unknown>,
): { payload?: Record<string, unknown>; errors: string[] } {
  if (!text.trim()) return handler?.schema ? { errors: validatePayload(undefined, handler.schema, schemas) } : { errors: [] }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (e) {
    return { errors: [`Not JSON: ${e instanceof Error ? e.message : String(e)}`] }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { errors: ['The payload is a JSON object.'] }
  const errors = handler?.schema ? validatePayload(value, handler.schema, schemas) : []
  return { payload: value as Record<string, unknown>, errors }
}

export function SignalDialog({ signals, schemas, onClose, onSend, Frame = Modal }: {
  signals: Handler[]
  schemas?: Record<string, unknown>
  onClose(): void
  onSend(name: string, payload?: Record<string, unknown>): void
  Frame?: DialogFrame
}) {
  const [name, setName] = useState(signals[0]?.name ?? '')
  const [text, setText] = useState('')
  const handler = signals.find((s) => s.name === name)
  const check = useMemo(() => signalErrors(text, handler, schemas), [text, handler, schemas])
  return (
    <Frame
      open
      onClose={onClose}
      title='Send a signal'
      width='md'
      footer={
        <div className='flex justify-end gap-2'>
          <Button variant='ghost' onClick={onClose}>Back</Button>
          <Button variant='primary' disabled={!name || check.errors.length > 0} onClick={() => onSend(name, check.payload)}>Send signal</Button>
        </div>
      }
    >
      <div className='space-y-3 text-sm'>
        <Field label='Signal' hint='Only the signals the workflow type declares; the interpreter refuses any other.'>
          <Select
            value={name}
            onChange={(e) => setName(e.currentTarget.value)}
            options={signals.map((s) => ({ value: s.name, label: s.name }))}
            aria-label='Signal'
          />
        </Field>
        <Field
          label='Payload (JSON object)'
          error={check.errors[0]}
          hint={handler?.schema ? 'Checked against the declared schema here, and again by the interpreter.' : 'This signal declares no schema.'}
        >
          <Textarea
            rows={6}
            className='font-mono text-[12px]'
            value={text}
            onChange={(e) => setText(e.currentTarget.value)}
            placeholder='{}'
            aria-label='Payload'
          />
        </Field>
        {check.errors.length > 1
          ? <ul className='list-disc pl-5 text-[12px] text-rose-700 dark:text-rose-300'>{check.errors.slice(1).map((e) => <li key={e}>{e}</li>)}</ul>
          : null}
      </div>
    </Frame>
  )
}

export function ResetDialog({ workflowId, initialEventId, onClose, onConfirm, Frame = Modal }: {
  workflowId: string
  /** A WorkflowTaskCompleted chosen in History or Replay. */
  initialEventId?: number
  onClose(): void
  onConfirm(choice: Extract<RunAction, { action: 'reset' }>, reason: string): void
  Frame?: DialogFrame
}) {
  const [to, setTo] = useState<'first' | 'last-completed' | 'event'>(initialEventId ? 'event' : 'last-completed')
  const [eventId, setEventId] = useState(initialEventId ? String(initialEventId) : '')
  const [excludeSignals, setExcludeSignals] = useState(false)
  const [reason, setReason] = useState('')
  const [typed, setTyped] = useState('')
  const id = Number(eventId)
  const eventOk = to !== 'event' || (Number.isInteger(id) && id > 0)
  const ok = eventOk && reason.trim().length > 0 && typed === workflowId
  return (
    <Frame
      open
      onClose={onClose}
      title={`Reset ${workflowId}?`}
      width='md'
      footer={
        <div className='flex justify-end gap-2'>
          <Button variant='ghost' onClick={onClose}>Back</Button>
          <Button
            variant='danger'
            disabled={!ok}
            onClick={() =>
              onConfirm(
                { action: 'reset', to, ...(to === 'event' ? { eventId: id } : {}), ...(excludeSignals ? { excludeSignals: true } : {}) },
                reason.trim(),
              )}
          >
            Reset
          </Button>
        </div>
      }
    >
      <div className='space-y-3 text-sm text-content-muted'>
        <p>
          Reset ends this run and starts a new one that replays its history up to the chosen point, then carries on with today’s code. Activities after it run
          again.
        </p>
        <Field label='Reset to'>
          <Select
            value={to}
            onChange={(e) => setTo(e.currentTarget.value as typeof to)}
            options={[
              { value: 'last-completed', label: 'The last completed workflow task' },
              { value: 'first', label: 'The first workflow task (start over)' },
              { value: 'event', label: 'A chosen workflow task (event id)' },
            ]}
            aria-label='Reset to'
          />
        </Field>
        {to === 'event'
          ? (
            <Field label='WorkflowTaskCompleted event id' error={eventOk ? undefined : 'An event id: a WorkflowTaskCompleted from History or Replay.'}>
              <Input inputMode='numeric' value={eventId} onChange={(e) => setEventId(e.currentTarget.value)} aria-label='Event id' />
            </Field>
          )
          : null}
        <Checkbox
          label='Do not re-apply signals received after that point'
          checked={excludeSignals}
          onChange={(e) => setExcludeSignals(e.currentTarget.checked)}
        />
        <Field label='Reason' required hint='Written into the run’s history, with your name.'>
          <Textarea rows={2} maxLength={REASON_MAX} value={reason} onChange={(e) => setReason(e.currentTarget.value)} aria-label='Reason' />
        </Field>
        <label className='block space-y-1'>
          <span className='text-xs'>
            Type <span className='font-mono text-content'>{workflowId}</span> to confirm
          </span>
          <Input value={typed} onChange={(e) => setTyped(e.currentTarget.value)} aria-label='Workflow id' />
        </label>
      </div>
    </Frame>
  )
}
