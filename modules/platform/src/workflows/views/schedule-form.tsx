import { useMemo, useState } from 'react'
import { Button, Field, Input, Modal, Select, Textarea } from '@adhar/shell-ui'
import { argoCronError, CRON_PRESETS, describeArgoCron, formatFire, nextFires } from '../data/cron.ts'
import { CONCURRENCY, type Concurrency, cronWorkflowManifest, cronWorkflowYaml, type ScheduleForm, scheduleFormErrors } from '../data/schedules.ts'
import type { ScopeNamespace } from '../data/scope.ts'
import { PublishForm } from './publish-dialog.tsx'

/**
 * The designer's schedule tab (design 0026 §6.9, §7.1; W4-C1): a CronWorkflow
 * that wraps a saved template, built from a form with the schedule in words
 * and its next five fire times in the chosen zone. It is then PUBLISHED like a
 * template (§4.5) — the console creates no schedule on the cluster itself.
 *
 * Opened from the designer (for the template on the canvas), from a catalogue
 * entry, and from the Schedules page (new, or edit an existing one).
 */

const toLocalInput = (ms: number | undefined) => (ms === undefined ? '' : new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, 16))

export function ScheduleFormFields({ form, onChange, namespaces, now = Date.now() }: { form: ScheduleForm; onChange(f: ScheduleForm): void; namespaces: readonly ScopeNamespace[]; now?: number }) {
  const errors = scheduleFormErrors(form)
  const set = <K extends keyof ScheduleForm>(k: K, v: ScheduleForm[K]) => onChange({ ...form, [k]: v })
  const exprs = form.mode === 'repeat' ? form.schedules : ((cronWorkflowManifest(form).spec as { schedules: string[] }).schedules)
  const preview = useMemo(() => (form.mode === 'repeat' && Object.keys(errors).some((k) => k === 'schedules' || k === 'timezone') ? [] : nextFires(exprs, now, 5, form.timezone)), [exprs.join('|'), form.timezone, form.mode, now])
  const num = (k: 'startingDeadlineSeconds' | 'successfulJobsHistoryLimit' | 'failedJobsHistoryLimit' | 'stopAfterFailures', label: string, hint?: string) => (
    <Field label={label} hint={hint} error={errors[k]}>
      <Input aria-label={label} type="number" min={0} value={String(form[k])} onChange={(e) => set(k, Number(e.currentTarget.value))} />
    </Field>
  )
  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Schedule name" error={errors.name}>
          <Input aria-label="Schedule name" value={form.name} onChange={(e) => set('name', e.currentTarget.value.trim())} />
        </Field>
        <Field label="Namespace" error={errors.namespace}>
          <Select aria-label="Namespace" value={form.namespace} onChange={(e) => set('namespace', e.currentTarget.value)} options={[...new Set([form.namespace, ...namespaces.map((n) => n.namespace)])].filter(Boolean).map((n) => ({ value: n, label: n }))} />
        </Field>
      </div>
      <Field label="Template" hint={form.clusterScope ? 'a cluster template' : 'a WorkflowTemplate in the namespace'} error={errors.template}>
        <Input aria-label="Template" value={form.template} onChange={(e) => set('template', e.currentTarget.value.trim())} />
      </Field>
      <Field label="When">
        <Select aria-label="When" value={form.mode} onChange={(e) => set('mode', e.currentTarget.value as ScheduleForm['mode'])} options={[{ value: 'repeat', label: 'On a schedule' }, { value: 'once', label: 'Once, at a set time' }]} />
      </Field>
      {form.mode === 'repeat' ? (
        <Field label="Cron expressions" hint="one per line; five fields, a macro like @daily, or @every 1h" error={errors.schedules}>
          <Textarea aria-label="Cron expressions" rows={2} className="font-mono" value={form.schedules.join('\n')} onChange={(e) => set('schedules', e.currentTarget.value.split('\n').map((s) => s.trim()).filter(Boolean))} />
          <div className="mt-1 flex flex-wrap gap-1">
            {CRON_PRESETS.map((p) => <button key={p.cron} type="button" className="rounded border border-edge-default px-1.5 text-[11px] text-content-muted hover:bg-surface-sunken" onClick={() => set('schedules', [p.cron])}>{p.label}</button>)}
          </div>
        </Field>
      ) : (
        <Field label="Run at" hint="your browser's local time; written as a cron for that minute in the time zone below" error={errors.onceAt}>
          <Input aria-label="Run at" type="datetime-local" value={toLocalInput(form.onceAt)} onChange={(e) => set('onceAt', e.currentTarget.value ? Date.parse(e.currentTarget.value) : undefined)} />
        </Field>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Time zone" hint="IANA name" error={errors.timezone}>
          <Input aria-label="Time zone" value={form.timezone} onChange={(e) => set('timezone', e.currentTarget.value.trim())} />
        </Field>
        <Field label="If the last run is still going" error={errors.concurrencyPolicy}>
          <Select aria-label="Concurrency policy" value={form.concurrencyPolicy} onChange={(e) => set('concurrencyPolicy', e.currentTarget.value as Concurrency)} options={CONCURRENCY.map((c) => ({ value: c, label: c === 'Forbid' ? 'Forbid: skip this firing' : c === 'Allow' ? 'Allow: run both' : 'Replace: stop the old run' }))} />
        </Field>
        {num('startingDeadlineSeconds', 'Starting deadline (s)', 'a firing missed by more is skipped')}
        {num('stopAfterFailures', 'Stop after failures', '0: never stop')}
        {num('successfulJobsHistoryLimit', 'Keep succeeded runs')}
        {num('failedJobsHistoryLimit', 'Keep failed runs')}
      </div>
      <Field label="Parameters" hint="name=value, one per line; the template's defaults apply to the rest">
        <Textarea
          aria-label="Parameters"
          rows={2}
          className="font-mono"
          value={Object.entries(form.parameters).map(([k, v]) => `${k}=${v}`).join('\n')}
          onChange={(e) => set('parameters', Object.fromEntries(e.currentTarget.value.split('\n').flatMap((l) => (l.includes('=') ? [[l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]] : []))))}
        />
      </Field>
      <div role="status" className="rounded-md bg-surface-sunken px-3 py-2 text-xs">
        {exprs.map((x) => <div key={x} className="text-content">{argoCronError(x) ? <span className="text-rose-600">{x}: {argoCronError(x)}</span> : describeArgoCron(x)}</div>)}
        {preview.length ? (
          <div className="mt-1 text-content-muted">Next: {preview.map((t) => formatFire(t, form.timezone)).join(' · ')}</div>
        ) : null}
      </div>
    </div>
  )
}

/** The form, then the publish step with the CronWorkflow it made. */
export function ScheduleDialog({ initial, namespaces, title, onClose }: { initial: ScheduleForm; namespaces: readonly ScopeNamespace[]; title?: string; onClose(): void }) {
  const [form, setForm] = useState(initial)
  const [step, setStep] = useState<'form' | 'publish'>('form')
  const valid = Object.keys(scheduleFormErrors(form)).length === 0
  return (
    <Modal open onClose={onClose} width="lg" title={title ?? `Schedule ${initial.template}`} description="A CronWorkflow that runs the saved template. It reaches the cluster through Git, like the template.">
      {step === 'form' ? (
        <div className="space-y-4">
          <ScheduleFormFields form={form} onChange={setForm} namespaces={namespaces} />
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button onClick={() => setStep('publish')} disabled={!valid}>Continue to publish</Button>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <button type="button" className="text-xs text-content-muted hover:underline" onClick={() => setStep('form')}>← Back to the schedule</button>
          <PublishForm text={cronWorkflowYaml(form)} namespaces={namespaces} onCancel={onClose} />
        </div>
      )}
    </Modal>
  )
}
