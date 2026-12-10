import { useMemo, useState } from 'react'
import { Button, Input, Modal, Select, Textarea } from '@adhar/shell-ui'
import type { SignalDecl } from '../data/temporal-run-model.ts'

/**
 * Signal… (design 0029 §8.7): a form generated from the DECLARED schema of the
 * signal — the snapshot's `spec.signals` for a canvas run, the DurableWorker
 * catalogue for a code-first type. Top-level string/number/boolean properties
 * become fields; anything else is edited as a JSON object. The interpreter
 * checks the payload against the same schema and refuses what does not fit
 * (`InvalidRequest`), so this form is convenience, never the guard.
 */

export type { SignalDecl } from '../data/temporal-run-model.ts'

type Field = { name: string; type: 'string' | 'number' | 'integer' | 'boolean'; required: boolean; enum?: string[]; description?: string }

/** The fields a schema can be edited as, or null when only raw JSON will do. */
export function fieldsOf(schema: Record<string, unknown> | undefined): Field[] | null {
  if (!schema) return null
  const props = schema.properties as Record<string, Record<string, unknown>> | undefined
  if (schema.type !== 'object' || !props) return null
  const required = new Set(Array.isArray(schema.required) ? schema.required.map(String) : [])
  const out: Field[] = []
  for (const [name, p] of Object.entries(props)) {
    const t = p?.type
    if (t !== 'string' && t !== 'number' && t !== 'integer' && t !== 'boolean') return null
    out.push({ name, type: t, required: required.has(name), ...(Array.isArray(p.enum) ? { enum: p.enum.map(String) } : {}), ...(typeof p.description === 'string' ? { description: p.description } : {}) })
  }
  return out
}

/** Form values → the payload; an error string when a value does not parse. */
export function payloadOf(fields: Field[], values: Record<string, string>): Record<string, unknown> | string {
  const out: Record<string, unknown> = {}
  for (const f of fields) {
    const v = (values[f.name] ?? '').trim()
    if (!v) {
      if (f.required) return `${f.name} is required`
      continue
    }
    if (f.type === 'boolean') out[f.name] = v === 'true'
    else if (f.type === 'number' || f.type === 'integer') {
      const n = Number(v)
      if (!Number.isFinite(n) || (f.type === 'integer' && !Number.isInteger(n))) return `${f.name} must be ${f.type === 'integer' ? 'an integer' : 'a number'}`
      out[f.name] = n
    } else out[f.name] = v
  }
  return out
}

export function parseJsonObject(text: string): Record<string, unknown> | string {
  if (!text.trim()) return {}
  try {
    const v = JSON.parse(text)
    return v && typeof v === 'object' && !Array.isArray(v) ? v : 'The payload must be a JSON object'
  } catch (e) {
    return `Not JSON: ${e instanceof Error ? e.message : String(e)}`
  }
}

export function SignalDialog({ signals, waiting, onClose, onSend }: {
  signals: SignalDecl[]
  /** Signals the run is waiting for now (`adhar.state`), offered first. */
  waiting?: string[]
  onClose(): void
  onSend(name: string, payload: Record<string, unknown>): void
}) {
  const ordered = useMemo(() => {
    const w = new Set(waiting ?? [])
    return [...signals].sort((a, b) => Number(w.has(b.name)) - Number(w.has(a.name)))
  }, [signals, waiting])
  const [name, setName] = useState(ordered[0]?.name ?? '')
  const decl = ordered.find((s) => s.name === name)
  const fields = fieldsOf(decl?.schema)
  const [values, setValues] = useState<Record<string, string>>({})
  const [json, setJson] = useState('{}')
  const result = fields ? payloadOf(fields, values) : parseJsonObject(json)
  const error = typeof result === 'string' ? result : undefined
  return (
    <Modal
      open
      onClose={onClose}
      title="Send a signal"
      description="Recorded as you: a DurableRunAction the namespace's interpreter delivers to the run."
      width="md"
      footer={
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button disabled={!name || Boolean(error)} onClick={() => typeof result !== 'string' && onSend(name, result)}>Send</Button>
        </div>
      }
    >
      {!ordered.length ? (
        <p className="text-sm text-content-muted">This workflow declares no signals.</p>
      ) : (
        <div className="space-y-3 text-sm">
          <label className="block space-y-1">
            <span className="text-xs text-content-muted">Signal</span>
            <Select value={name} onChange={(e) => setName(e.currentTarget.value)} aria-label="Signal">
              {ordered.map((s) => <option key={s.name} value={s.name}>{s.name}{waiting?.includes(s.name) ? ' (waiting)' : ''}</option>)}
            </Select>
          </label>
          {fields ? fields.map((f) => (
            <label key={f.name} className="block space-y-1">
              <span className="text-xs text-content-muted">{f.name}{f.required ? ' *' : ''}{f.description ? ` — ${f.description}` : ''}</span>
              {f.type === 'boolean' || f.enum ? (
                <Select value={values[f.name] ?? ''} onChange={(e) => setValues({ ...values, [f.name]: e.currentTarget.value })} aria-label={f.name}>
                  <option value="">—</option>
                  {(f.enum ?? ['true', 'false']).map((o) => <option key={o} value={o}>{o}</option>)}
                </Select>
              ) : (
                <Input value={values[f.name] ?? ''} inputMode={f.type === 'string' ? undefined : 'decimal'} onChange={(e) => setValues({ ...values, [f.name]: e.currentTarget.value })} aria-label={f.name} />
              )}
            </label>
          )) : (
            <label className="block space-y-1">
              <span className="text-xs text-content-muted">Payload (JSON object)</span>
              <Textarea rows={6} className="font-mono text-xs" value={json} onChange={(e) => setJson(e.currentTarget.value)} aria-label="Payload" />
            </label>
          )}
          {error ? <p className="text-xs text-rose-600 dark:text-rose-400">{error}</p> : null}
        </div>
      )}
    </Modal>
  )
}
