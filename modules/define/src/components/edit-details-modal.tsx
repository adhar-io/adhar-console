import { useState } from 'react'
import { Button, Field, Input, Modal, Textarea } from '@adhar/shell-ui'
import { AiWrite } from './ai-assist.tsx'
import { fieldContext } from '../data/ai-text.ts'

/**
 * Rename a sprint or an epic and edit its description — and, for a sprint, its
 * dates. The caller validates and saves: `onSave` returns a message to show
 * under the form, or nothing when the save has started.
 */
export interface DetailsForm {
  name: string
  description: string
  start: string
  end: string
}

export function EditDetailsModal({ noun, initial, dates, busy, onClose, onSave }: {
  noun: 'sprint' | 'epic'
  initial: DetailsForm
  /** Show the date pair, with this note under it. */
  dates?: { note?: string }
  busy?: boolean
  onClose(): void
  onSave(v: DetailsForm): string | void
}) {
  const [form, setForm] = useState(initial)
  const [error, setError] = useState('')
  const set = (patch: Partial<DetailsForm>) => {
    setForm((f) => ({ ...f, ...patch }))
    setError('')
  }
  const submit = () => setError(onSave(form) ?? '')
  return (
    <Modal
      open
      onClose={onClose}
      title={`Edit ${noun}`}
      footer={
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} onClick={submit}>Save</Button>
        </div>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        <Field label="Name">
          <Input autoFocus value={form.name} onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field
          label="Description"
          action={
            <AiWrite
              task={noun === 'sprint' ? 'sprint-description' : 'epic-description'}
              format="text"
              noun={`${noun} description`}
              context={() => fieldContext(noun === 'sprint' ? 'Sprint' : 'Epic', { Name: form.name, Starts: form.start, Ends: form.end })}
              current={form.description}
              onApply={(t) => set({ description: t })}
            />
          }
        >
          <Textarea rows={3} value={form.description} onChange={(e) => set({ description: e.target.value })} />
        </Field>
        {dates
          ? (
            <>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Start">
                  <Input type="date" value={form.start} onChange={(e) => set({ start: e.target.value })} />
                </Field>
                <Field label="End">
                  <Input type="date" value={form.end} min={form.start || undefined} onChange={(e) => set({ end: e.target.value })} />
                </Field>
              </div>
              {dates.note ? <p className="text-xs text-content-subtle">{dates.note}</p> : null}
            </>
          )
          : null}
        {error ? <p role="alert" className="text-xs font-medium text-rose-700 dark:text-rose-300">{error}</p> : null}
      </form>
    </Modal>
  )
}
