import { useState } from 'react'
import { Button, Input, Modal, Select, Textarea, useToast } from '@adhar/shell-ui'
import { useWorkflowCluster } from '../data/hooks.ts'
import { describeRequest, type RequestObject, startDurableRun } from '../data/requests.ts'
import type { DurableCatalogEntry } from '../data/temporal-catalog.ts'
import { parseJsonObject } from './signal-dialog.tsx'

/**
 * Start a durable run (design 0029 §8.7–§8.8): a `DurableRun` created as the
 * user. A canvas definition is started at the spec hash the catalogue showed
 * (the start activity refuses another, DefinitionChanged), with its declared
 * parameters; a code-first type with a JSON input the worker's schema checks.
 */

export function DurableRunDialog({ entry, onClose, onStarted }: { entry: DurableCatalogEntry; onClose(): void; onStarted?(req: RequestObject): void }) {
  const { cluster } = useWorkflowCluster()
  const toast = useToast()
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(entry.parameters.map((p) => [p.name, p.value ?? ''])))
  const [json, setJson] = useState('{}')
  const [busy, setBusy] = useState(false)
  const input = entry.kind === 'code' ? parseJsonObject(json) : {}
  const error = typeof input === 'string' ? input : entry.kind === 'canvas' && !entry.specHash ? 'This definition carries no adhar.io/spec-hash: publish it again before running it.' : undefined
  const start = async () => {
    if (typeof input === 'string') return
    setBusy(true)
    try {
      const req = await startDurableRun(entry.namespace, entry.kind === 'canvas'
        ? { kind: 'canvas', definition: entry.name, specHash: entry.specHash ?? '', parameters: values }
        : { kind: 'code', type: entry.name, ...(entry.taskQueue ? { taskQueue: entry.taskQueue } : {}), input }, { cluster })
      const d = describeRequest(req.status)
      if (d.tone === 'refused') toast.error(`Could not start ${entry.name}`, { description: d.text })
      else {
        toast.success(`Started ${entry.name}`, { description: req.status?.workflowId ? `${req.status.workflowId} · recorded as you` : d.text })
        onStarted?.(req)
        onClose()
      }
    } catch (e) {
      toast.error(`Could not start ${entry.name}`, { description: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      open
      onClose={onClose}
      title={`Run ${entry.title ?? entry.name}`}
      description={`A DurableRun in ${entry.namespace}, created as you; the namespace's interpreter starts it.`}
      width="md"
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button loading={busy} disabled={Boolean(error)} onClick={start}>Run</Button>
        </div>
      }
    >
      <div className="space-y-3 text-sm">
        {entry.kind === 'canvas' ? (
          entry.parameters.length ? entry.parameters.map((p) => (
            <label key={p.name} className="block space-y-1">
              <span className="text-xs text-content-muted">{p.name}{p.description ? ` — ${p.description}` : ''}</span>
              {p.enum ? (
                <Select value={values[p.name] ?? ''} onChange={(e) => setValues({ ...values, [p.name]: e.currentTarget.value })} aria-label={p.name}>
                  {p.enum.map((o) => <option key={o} value={o}>{o}</option>)}
                </Select>
              ) : <Input value={values[p.name] ?? ''} onChange={(e) => setValues({ ...values, [p.name]: e.currentTarget.value })} aria-label={p.name} />}
            </label>
          )) : <p className="text-xs text-content-muted">This definition takes no parameters.</p>
        ) : (
          <label className="block space-y-1">
            <span className="text-xs text-content-muted">Input (JSON object)</span>
            <Textarea rows={6} className="font-mono text-xs" value={json} onChange={(e) => setJson(e.currentTarget.value)} aria-label="Input" />
          </label>
        )}
        {error ? <p className="text-xs text-rose-600 dark:text-rose-400">{error}</p> : null}
      </div>
    </Modal>
  )
}
