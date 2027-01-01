import type { ReactNode } from 'react'
import { Button, Modal } from '@adhar/shell-ui'

/**
 * The console's confirmation, in place of the browser's `confirm()`: a small
 * dialog whose action runs only on an explicit press. Esc, the scrim and
 * Cancel all close it without doing anything.
 */
export function ConfirmDialog({ title, description, confirmLabel = 'Confirm', danger, onConfirm, onCancel }: {
  title: ReactNode
  description?: ReactNode
  confirmLabel?: string
  /** A destructive action: the confirm button is the danger one. */
  danger?: boolean
  onConfirm(): void
  onCancel(): void
}) {
  return (
    <Modal
      open
      onClose={onCancel}
      width="sm"
      title={title}
      description={description}
      footer={
        <>
          <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button size="sm" variant={danger ? 'danger' : 'primary'} autoFocus onClick={onConfirm}>{confirmLabel}</Button>
        </>
      }
    />
  )
}
