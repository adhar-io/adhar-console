import { useState } from 'react'
import { Button, Checkbox, Input, Modal, Select } from '@adhar/shell-ui'
import type { RunAction } from '../data/requests.ts'

/**
 * Reset (design 0029 §8.7): to the first workflow task, the last completed
 * one, or an event chosen in History; optionally without re-applying the
 * signals received after it. Under "More", typed confirmation, `workflowsAdmin`
 * in the console and P5 in prod.
 */

export type ResetChoice = Extract<RunAction, { action: 'reset' }>

export function resetChoiceOf(to: ResetChoice['to'], eventText: string, excludeSignals: boolean): ResetChoice | string {
  if (to !== 'event') return { action: 'reset', to, ...(excludeSignals ? { excludeSignals: true } : {}) }
  const id = Number(eventText)
  if (!Number.isInteger(id) || id < 1) return 'Name the event id to reset to (from the History tab).'
  return { action: 'reset', to, eventId: id, ...(excludeSignals ? { excludeSignals: true } : {}) }
}

export function ResetDialog({ workflowId, initialEventId, onClose, onConfirm }: {
  workflowId: string
  initialEventId?: number
  onClose(): void
  onConfirm(choice: ResetChoice, reason: string): void
}) {
  const [to, setTo] = useState<ResetChoice['to']>(initialEventId ? 'event' : 'last-completed')
  const [eventId, setEventId] = useState(initialEventId ? String(initialEventId) : '')
  const [exclude, setExclude] = useState(false)
  const [reason, setReason] = useState('')
  const [typed, setTyped] = useState('')
  const choice = resetChoiceOf(to, eventId, exclude)
  const error = typeof choice === 'string' ? choice : undefined
  return (
    <Modal
      open
      onClose={onClose}
      title={`Reset ${workflowId}?`}
      description="Temporal starts a new run from the chosen point; everything after it in the current run is discarded and re-executed."
      width="sm"
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="danger" disabled={Boolean(error) || typed !== workflowId} onClick={() => typeof choice !== 'string' && onConfirm(choice, reason)}>Reset</Button>
        </div>
      }
    >
      <div className="space-y-3 text-sm">
        <label className="block space-y-1">
          <span className="text-xs text-content-muted">Reset to</span>
          <Select value={to} onChange={(e) => setTo(e.currentTarget.value as ResetChoice['to'])} aria-label="Reset to">
            <option value="first">The first workflow task</option>
            <option value="last-completed">The last completed workflow task</option>
            <option value="event">An event (by id)</option>
          </Select>
        </label>
        {to === 'event' ? (
          <label className="block space-y-1">
            <span className="text-xs text-content-muted">Event id</span>
            <Input value={eventId} inputMode="numeric" onChange={(e) => setEventId(e.currentTarget.value)} aria-label="Event id" />
          </label>
        ) : null}
        <Checkbox checked={exclude} onChange={(e) => setExclude(e.currentTarget.checked)} label="Exclude signals" description="Do not re-apply signals received after the reset point." />
        <label className="block space-y-1">
          <span className="text-xs text-content-muted">Reason (recorded)</span>
          <Input value={reason} onChange={(e) => setReason(e.currentTarget.value)} aria-label="Reason" />
        </label>
        <label className="block space-y-1">
          <span className="text-xs text-content-muted">Type <span className="font-mono text-content">{workflowId}</span> to confirm</span>
          <Input value={typed} onChange={(e) => setTyped(e.currentTarget.value)} aria-label="Workflow id" />
        </label>
        {error ? <p className="text-xs text-rose-600 dark:text-rose-400">{error}</p> : null}
      </div>
    </Modal>
  )
}
