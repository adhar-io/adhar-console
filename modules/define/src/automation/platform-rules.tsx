import { useMemo, useState } from 'react'
import {
  Badge,
  Button,
  Card,
  Checkbox,
  type Column,
  DataTable,
  EmptyState,
  Field,
  Input,
  Modal,
  PageActions,
  Select,
  StatusBadge,
  Textarea,
  useToast,
  IconPlus,
} from '@adhar/shell-ui'
import { formatRelative } from '@adhar/utils'
import { confirmAction, ConfirmHost } from '../components/confirm.tsx'
import { useProjects } from '../data/plane.ts'
import {
  dryRun,
  type DryRunTarget,
  errorText,
  useAutomationStatus,
  useDeleteRule,
  useNamespaceTemplates,
  useRecentEvents,
  useRules,
  useRunNow,
  useSaveRule,
  useSetEnabled,
} from './platform-rules-api.ts'
import {
  ACTION_STATUS_LABEL,
  type ActionForm,
  type ActionKind,
  type ActionResult,
  ACTIONS,
  actionStatusTone,
  bodyFromForm,
  describeAction,
  describeScope,
  describeTrigger,
  type DryRunResult,
  emptyAction,
  emptyForm,
  formErrors,
  formFromRule,
  historyHref,
  type RuleForm,
  type RuleRow,
  TEMPLATE_VARS,
  triggerInfo,
  TRIGGERS,
  type TriggerType,
} from './platform-rules-model.ts'

/**
 * Platform → Batch & Workflows → Automation → Platform rules
 * (`/platform?section=automation-platform`).
 *
 * "When <a deploy / promotion / failed build / scorecard drop / alert /
 * rollout> happens, do <actions>." The console server fires the rules with
 * nobody present, as the person who last saved each one, and records every
 * firing (Run history). Saving binds the rule to you: you must be able to do
 * what its actions do.
 */
export function PlatformRules() {
  const status = useAutomationStatus()
  const rules = useRules()
  const [editing, setEditing] = useState<{ row?: RuleRow } | null>(null)
  const [trying, setTrying] = useState<{ row?: RuleRow; draft?: RuleForm } | null>(null)
  const s = status.data
  const canCreate = Boolean(s && (s.admin || s.teams.length))

  return (
    <div className='space-y-3'>
      <ConfirmHost />
      <PageActions>
        <Button variant='secondary' onClick={() => (location.href = historyHref({}))}>Run history</Button>
        <Button leading={<IconPlus />}
          variant='primary'
          disabled={!canCreate}
          title={canCreate ? undefined : 'Only organisation admins and team members can create rules.'}
          onClick={() => setEditing({})}
        >
          New rule
        </Button>
      </PageActions>
      <p className='text-xs text-content-muted'>
        A rule acts as the person who last saved it, with their access as it is when the rule fires. If they lose that access, the rule stops and says why.
      </p>
      {s && !s.unattended
        ? (
          <Card className='p-3 text-sm text-amber-700 dark:text-amber-300'>
            Rules will not fire on their own here: {s.unattendedDetail} Dry runs and Run now still work.
          </Card>
        )
        : null}
      {s && s.running === false && s.unattended
        ? <Card className='p-3 text-sm text-content-muted'>The automation engine is not running on this console (no database, or turned off).</Card>
        : null}
      {rules.isLoading
        ? <p className='text-sm text-content-muted'>Reading rules…</p>
        : rules.error
        ? <EmptyState tone='error' title='Could not read the rules' description={errorText(rules.error)} />
        : (
          <RuleTable
            rows={rules.data?.items ?? []}
            canCreate={canCreate}
            onNew={() => setEditing({})}
            onEdit={(row) => setEditing({ row })}
            onTry={(row) => setTrying({ row })}
          />
        )}
      {editing
        ? (
          <RuleEditor
            row={editing.row}
            admin={Boolean(s?.admin)}
            teams={s?.teams ?? []}
            onClose={() => setEditing(null)}
            onTry={(draft) => setTrying({ row: editing.row, draft })}
          />
        )
        : null}
      {trying ? <DryRunDialog row={trying.row} draft={trying.draft} onClose={() => setTrying(null)} /> : null}
    </div>
  )
}

function RuleTable(
  { rows, canCreate, onNew, onEdit, onTry }: { rows: RuleRow[]; canCreate: boolean; onNew(): void; onEdit(r: RuleRow): void; onTry(r: RuleRow): void },
) {
  if (!rows.length) {
    return (
      <EmptyState
        title='No platform rules yet'
        description='A rule starts a workflow, opens a work item, notifies people or rolls back when a deploy, promotion, build, scorecard or alert needs it — with nobody watching.'
        action={canCreate ? <Button leading={<IconPlus />} size='sm' variant='primary' onClick={onNew}>New rule</Button> : undefined}
      />
    )
  }
  const columns: Column<RuleRow>[] = [
    {
      key: 'name',
      header: 'Rule',
      pinned: true,
      cell: (r) => (
        <span className='flex flex-col'>
          <span className='text-sm font-medium text-content'>{r.rule.name}</span>
          {r.rule.description ? <span className='text-xs text-content-muted'>{r.rule.description}</span> : null}
        </span>
      ),
      value: (r) => r.rule.name,
    },
    {
      key: 'trigger',
      header: 'When',
      cell: (r) => <span className='text-xs text-content'>{describeTrigger(r.rule.trigger)}</span>,
      value: (r) => describeTrigger(r.rule.trigger),
    },
    {
      key: 'actions',
      header: 'Then',
      cell: (r) => <span className='text-xs text-content-muted'>{r.rule.actions.map(describeAction).join(' · ')}</span>,
      value: (r) => r.rule.actions.map(describeAction).join(' '),
    },
    {
      key: 'scope',
      header: 'Scope',
      cell: (r) => <Badge tone={r.rule.scope.kind === 'team' ? 'indigo' : 'slate'}>{describeScope(r.rule.scope)}</Badge>,
      value: (r) => describeScope(r.rule.scope),
    },
    { key: 'owner', header: 'Acts as', cell: (r) => <span className='text-xs text-content-muted'>{r.rule.owner.name}</span>, value: (r) => r.rule.owner.name },
    {
      key: 'state',
      header: 'State',
      cell: (r) => <StatusBadge kind={r.rule.enabled ? 'healthy' : 'paused'}>{r.rule.enabled ? 'On' : 'Paused'}</StatusBadge>,
      value: (r) => (r.rule.enabled ? 'on' : 'paused'),
    },
    {
      key: 'saved',
      header: 'Saved',
      cell: (r) => <span className='text-xs text-content-muted'>{formatRelative(r.rule.savedAt)}</span>,
      value: (r) => r.rule.savedAt,
      defaultHidden: true,
    },
    {
      key: 'row-actions',
      header: '',
      sortable: false,
      filter: false,
      cell: (r) => <RowActions row={r} onEdit={() => onEdit(r)} onTry={() => onTry(r)} />,
      value: () => '',
    },
  ]
  return <DataTable rows={rows} columns={columns} rowKey={(r) => r.id} tableId='automation-platform-rules' dense defaultSort={{ key: 'name', dir: 'asc' }} />
}

function RowActions({ row, onEdit, onTry }: { row: RuleRow; onEdit(): void; onTry(): void }) {
  const toast = useToast()
  const setEnabled = useSetEnabled()
  const del = useDeleteRule()
  const busy = setEnabled.isPending || del.isPending
  return (
    <span className='flex justify-end gap-1' onClick={(e) => e.stopPropagation()}>
      <Button size='xs' variant='secondary' onClick={() => (location.href = historyHref({ rule: row.id }))}>History</Button>
      <Button size='xs' variant='secondary' disabled={!row.canManage} onClick={onTry}>Dry run</Button>
      <Button size='xs' variant='secondary' disabled={!row.canManage} onClick={onEdit}>Edit</Button>
      <Button
        size='xs'
        variant='secondary'
        disabled={!row.canManage || busy}
        title={row.rule.enabled ? 'Stop the rule firing' : 'Turn the rule on: it will act as you from now on'}
        onClick={async () => {
          if (!row.rule.enabled) {
            const ok = await confirmAction({
              title: `Turn on “${row.rule.name}”?`,
              description: 'From now on the rule acts as you when it fires.',
              confirmLabel: 'Turn on',
              danger: false,
            })
            if (!ok) return
          }
          setEnabled.mutate({ id: row.id, enabled: !row.rule.enabled }, { onError: (e) => toast.error(errorText(e)) })
        }}
      >
        {row.rule.enabled ? 'Pause' : 'Turn on'}
      </Button>
      <Button
        size='xs'
        variant='secondary'
        disabled={!row.canManage || busy}
        onClick={async () => {
          if (!(await confirmAction({ title: `Delete “${row.rule.name}”?`, description: 'Its run history stays.' }))) return
          del.mutate(row.id, { onError: (e) => toast.error(errorText(e)), onSuccess: () => toast.success('Rule deleted.') })
        }}
      >
        Delete
      </Button>
    </span>
  )
}

/* ─────────────────────────── editor ─────────────────────────── */

function RuleEditor({ row, admin, teams, onClose, onTry }: { row?: RuleRow; admin: boolean; teams: string[]; onClose(): void; onTry(f: RuleForm): void }) {
  const toast = useToast()
  const save = useSaveRule()
  const [form, setForm] = useState<RuleForm>(() => (row ? formFromRule(row.rule) : emptyForm(teams, admin)))
  const [showErrors, setShowErrors] = useState(false)
  const errors = formErrors(form)
  const err = (k: string) => (showErrors ? errors[k] : undefined)
  const set = (patch: Partial<RuleForm>) => setForm((f) => ({ ...f, ...patch }))
  const setAction = (i: number, patch: Partial<ActionForm>) => setForm((f) => ({ ...f, actions: f.actions.map((a, j) => (j === i ? { ...a, ...patch } : a)) }))
  const info = triggerInfo(form.trigger)
  const teamOptions = [...new Set([...teams, ...(form.team ? [form.team] : [])])]

  const submit = () => {
    if (Object.keys(errors).length) {
      setShowErrors(true)
      return
    }
    save.mutate({ id: row?.id, body: bodyFromForm(form) }, {
      onSuccess: () => {
        toast.success(row ? 'Rule saved. It acts as you from now on.' : 'Rule created. It acts as you.')
        onClose()
      },
      onError: (e) => toast.error(errorText(e)),
    })
  }

  return (
    <Modal
      open
      onClose={onClose}
      width='xl'
      title={row ? `Edit “${row.rule.name}”` : 'New platform rule'}
      description='Saving makes you the person this rule acts as: you must be able to do what its actions do.'
      footer={
        <div className='flex w-full items-center justify-between gap-2'>
          <Button variant='secondary' onClick={() => (Object.keys(errors).length ? setShowErrors(true) : onTry(form))}>Dry run…</Button>
          <span className='flex gap-2'>
            <Button variant='secondary' onClick={onClose}>Cancel</Button>
            <Button variant='primary' disabled={save.isPending} onClick={submit}>{save.isPending ? 'Saving…' : 'Save'}</Button>
          </span>
        </div>
      }
    >
      <div className='space-y-4'>
        <div className='grid gap-3 sm:grid-cols-2'>
          <Field label='Name' required error={err('name')}>
            <Input value={form.name} onChange={(e) => set({ name: e.target.value })} placeholder='Roll back failed prod deploys' />
          </Field>
          <Field label='Scope' hint='Who manages the rule, and which events it sees.' error={err('team')}>
            <Select
              value={form.scope === 'team' ? `team:${form.team}` : 'organisation'}
              onChange={(e) => {
                const v = e.target.value
                set(v === 'organisation' ? { scope: 'organisation', team: '' } : { scope: 'team', team: v.slice(5) })
              }}
              options={[
                ...(admin || form.scope === 'organisation' ? [{ value: 'organisation', label: 'Whole organisation' }] : []),
                ...teamOptions.map((t) => ({ value: `team:${t}`, label: `Team ${t}` })),
              ]}
            />
          </Field>
        </div>
        <Field label='Description' error={err('description')}>
          <Input value={form.description} onChange={(e) => set({ description: e.target.value })} placeholder='Optional' />
        </Field>

        <fieldset className='space-y-3 rounded-lg border border-edge-default p-3'>
          <legend className='px-1 text-xs font-semibold uppercase tracking-wide text-content-muted'>When</legend>
          <Field label='Event' hint={info.description}>
            <Select
              value={form.trigger}
              onChange={(e) => {
                const t = e.target.value as TriggerType
                set({ trigger: t, outcomes: triggerInfo(t).outcomes.length === 1 ? [] : [triggerInfo(t).outcomes[triggerInfo(t).outcomes.length > 1 ? 1 : 0]] })
              }}
              options={TRIGGERS.map((t) => ({ value: t.type, label: t.label }))}
            />
          </Field>
          {info.outcomes.length > 1
            ? (
              <div className='flex flex-wrap gap-4'>
                {info.outcomes.map((o) => (
                  <Checkbox
                    key={o}
                    label={o}
                    checked={form.outcomes.includes(o)}
                    onChange={(e) => set({ outcomes: e.target.checked ? [...form.outcomes, o] : form.outcomes.filter((x) => x !== o) })}
                  />
                ))}
                <span className='text-xs text-content-subtle'>None ticked = any outcome.</span>
              </div>
            )
            : null}
          <div className='grid gap-3 sm:grid-cols-2'>
            <Field label='Applications' hint='Names or * patterns, comma-separated. Empty = any.'>
              <Input value={form.applications} onChange={(e) => set({ applications: e.target.value })} placeholder='checkout, payments-*' />
            </Field>
            <Field label='Environments' hint='Empty = any.'>
              <Input value={form.environments} onChange={(e) => set({ environments: e.target.value })} placeholder='prod' />
            </Field>
            {form.trigger === 'alert'
              ? (
                <>
                  <Field label='Alert names' hint='Empty = any alert.'>
                    <Input value={form.alertNames} onChange={(e) => set({ alertNames: e.target.value })} placeholder='HighErrorRate, KubePod*' />
                  </Field>
                  <Field label='Severities' hint='Empty = any.'>
                    <Input value={form.severities} onChange={(e) => set({ severities: e.target.value })} placeholder='critical' />
                  </Field>
                </>
              )
              : null}
            {form.trigger === 'scorecard-drop'
              ? (
                <Field label='Only when the new grade is below' hint='Empty = any drop.'>
                  <Select
                    value={form.belowGrade}
                    onChange={(e) => set({ belowGrade: e.target.value as RuleForm['belowGrade'] })}
                    options={[{ value: '', label: 'Any drop' }, ...['A', 'B', 'C', 'D'].map((g) => ({ value: g, label: g }))]}
                  />
                </Field>
              )
              : null}
          </div>
        </fieldset>

        <fieldset className='space-y-3 rounded-lg border border-edge-default p-3'>
          <legend className='px-1 text-xs font-semibold uppercase tracking-wide text-content-muted'>Then</legend>
          {err('actions') ? <p className='text-xs text-rose-600'>{err('actions')}</p> : null}
          {form.actions.map((a, i) => (
            <ActionEditor
              key={i}
              index={i}
              action={a}
              scope={form.scope}
              trigger={form.trigger}
              err={(k) => err(`actions.${i}.${k}`)}
              onChange={(patch) => setAction(i, patch)}
              onRemove={form.actions.length > 1 ? () => set({ actions: form.actions.filter((_, j) => j !== i) }) : undefined}
            />
          ))}
          <div className='flex flex-wrap items-center gap-2'>
            <Select
              controlSize='sm'
              wrapperClassName='w-64'
              value=''
              onChange={(e) => e.target.value && set({ actions: [...form.actions, emptyAction(e.target.value as ActionKind)] })}
              options={[{ value: '', label: 'Add an action…' }, ...ACTIONS.map((x) => ({ value: x.kind, label: x.label }))]}
              disabled={form.actions.length >= 10}
            />
            <span className='text-xs text-content-subtle'>Actions run in order; one failing does not stop the next.</span>
          </div>
          <p className='text-xs text-content-subtle'>
            Titles and parameters can use {TEMPLATE_VARS.map((v) => `{{${v}}}`).join(' ')}.
          </p>
        </fieldset>

        <div className='grid gap-3 sm:grid-cols-2'>
          <Field label='At most this many firings an hour' error={err('maxPerHour')} hint='Further events are recorded as skipped.'>
            <Input type='number' min={1} max={120} value={form.maxPerHour} onChange={(e) => set({ maxPerHour: e.target.value })} />
          </Field>
          <div className='flex items-end pb-2'>
            <Checkbox
              label='On'
              description='A paused rule records nothing and acts on nothing.'
              checked={form.enabled}
              onChange={(e) => set({ enabled: e.target.checked })}
            />
          </div>
        </div>
      </div>
    </Modal>
  )
}

function ActionEditor({ index, action: a, scope, trigger, err, onChange, onRemove }: {
  index: number
  action: ActionForm
  scope: RuleForm['scope']
  trigger: TriggerType
  err(k: string): string | undefined
  onChange(p: Partial<ActionForm>): void
  onRemove?: () => void
}) {
  const label = ACTIONS.find((x) => x.kind === a.kind)!
  return (
    <div className='space-y-2 rounded-md bg-surface-sunken p-3'>
      <div className='flex items-start justify-between gap-2'>
        <div>
          <p className='text-sm font-medium text-content'>{index + 1}. {label.label}</p>
          <p className='text-xs text-content-muted'>{label.description}</p>
        </div>
        {onRemove ? <Button size='xs' variant='secondary' onClick={onRemove}>Remove</Button> : null}
      </div>
      {a.kind === 'start-workflow' ? <WorkflowFields a={a} err={err} onChange={onChange} /> : null}
      {a.kind === 'open-issue' ? <IssueFields a={a} err={err} onChange={onChange} /> : null}
      {a.kind === 'notify'
        ? (
          <div className='grid gap-3 sm:grid-cols-3'>
            <Field label='Who' error={err('audience')}>
              <Select
                value={a.audience}
                onChange={(e) => onChange({ audience: e.target.value as ActionForm['audience'] })}
                options={[
                  { value: 'owner', label: 'The rule’s owner' },
                  ...(scope === 'team' ? [{ value: 'team', label: 'The team' }] : []),
                  { value: 'organisation', label: 'The whole organisation' },
                ]}
              />
            </Field>
            <Field label='Title' hint='Default: the event’s title.' error={err('title')}>
              <Input value={a.title} onChange={(e) => onChange({ title: e.target.value })} placeholder='{{title}}' />
            </Field>
            <Field label='Severity'>
              <Select
                value={a.severity}
                onChange={(e) => onChange({ severity: e.target.value as ActionForm['severity'] })}
                options={[{ value: '', label: 'From the event' }, ...['low', 'medium', 'high', 'critical'].map((v) => ({ value: v, label: v }))]}
              />
            </Field>
          </div>
        )
        : null}
      {a.kind === 'rollback'
        ? (
          <div className='grid gap-3 sm:grid-cols-2'>
            <Field label='How'>
              <Select
                value={a.mode}
                onChange={(e) => onChange({ mode: e.target.value as ActionForm['mode'] })}
                options={[
                  { value: 'abort-rollout', label: 'Abort the Argo Rollout (traffic back to stable)' },
                  { value: 'repromote-previous', label: 'Re-promote the stage’s previous freight (Kargo)' },
                ]}
              />
            </Field>
            <Field
              label={a.mode === 'abort-rollout' ? 'Rollout (namespace/name)' : 'Stage (project/stage)'}
              hint={a.mode === 'abort-rollout'
                ? trigger === 'rollout' || trigger === 'deploy' ? 'Empty = the event’s own rollout.' : 'Required for this event.'
                : trigger === 'promotion'
                ? 'Empty = the promotion’s stage.'
                : 'Required for this event.'}
              error={err('target')}
            >
              <Input
                value={a.target}
                onChange={(e) => onChange({ target: e.target.value })}
                placeholder={a.mode === 'abort-rollout' ? 'prod/checkout' : 'adhar/prod'}
              />
            </Field>
          </div>
        )
        : null}
    </div>
  )
}

const PARAMETERS_PLACEHOLDER = 'app={{application}}\nrevision={{revision}}'

function WorkflowFields({ a, err, onChange }: { a: ActionForm; err(k: string): string | undefined; onChange(p: Partial<ActionForm>): void }) {
  const templates = useNamespaceTemplates(a.clusterTemplate ? '' : a.namespace)
  const listId = useMemo(() => `automation-templates-${Math.random().toString(36).slice(2)}`, [])
  return (
    <div className='grid gap-3 sm:grid-cols-2'>
      <Field label='Run in namespace' error={err('namespace')}>
        <Input value={a.namespace} onChange={(e) => onChange({ namespace: e.target.value })} placeholder='dev' />
      </Field>
      <Field label='Template' error={err('template')} hint={templates.data?.length ? `${templates.data.length} template(s) in ${a.namespace}` : undefined}>
        <Input value={a.template} list={listId} onChange={(e) => onChange({ template: e.target.value })} placeholder='incident-triage' />
        <datalist id={listId}>{(templates.data ?? []).map((t) => <option key={t} value={t} />)}</datalist>
      </Field>
      <Checkbox
        label='A cluster template (ClusterWorkflowTemplate)'
        checked={a.clusterTemplate}
        onChange={(e) => onChange({ clusterTemplate: e.target.checked })}
      />
      <Field label='Parameters' hint='name=value, one per line.' error={err('parameters')}>
        <Textarea
          rows={3}
          value={a.parameters}
          onChange={(e) => onChange({ parameters: e.target.value })}
          placeholder={PARAMETERS_PLACEHOLDER}
        />
      </Field>
    </div>
  )
}

function IssueFields({ a, err, onChange }: { a: ActionForm; err(k: string): string | undefined; onChange(p: Partial<ActionForm>): void }) {
  const projects = useProjects()
  const options = (projects.data ?? []).map((p) => ({ value: p.id, label: p.name }))
  return (
    <div className='grid gap-3 sm:grid-cols-3'>
      <Field label='Plane project' error={err('project')}>
        {options.length
          ? <Select value={a.project} onChange={(e) => onChange({ project: e.target.value })} options={[{ value: '', label: 'Choose…' }, ...options]} />
          : <Input value={a.project} onChange={(e) => onChange({ project: e.target.value })} placeholder='project id' />}
      </Field>
      <Field label='Title' hint='Default: the event’s title.' error={err('title')}>
        <Input value={a.title} onChange={(e) => onChange({ title: e.target.value })} placeholder='[{{environment}}] {{title}}' />
      </Field>
      <Field label='Priority'>
        <Select
          value={a.priority}
          onChange={(e) => onChange({ priority: e.target.value as ActionForm['priority'] })}
          options={[{ value: '', label: 'Medium (default)' }, ...['urgent', 'high', 'medium', 'low', 'none'].map((v) => ({ value: v, label: v }))]}
        />
      </Field>
    </div>
  )
}

/* ─────────────────────────── dry run + run now ─────────────────────────── */

function DryRunDialog({ row, draft, onClose }: { row?: RuleRow; draft?: RuleForm; onClose(): void }) {
  const toast = useToast()
  const type: TriggerType = draft?.trigger ?? row!.rule.trigger.type
  const events = useRecentEvents(type)
  const runNow = useRunNow()
  const saved = Boolean(row && !draft)
  const [source, setSource] = useState<string>('sample')
  const [as, setAs] = useState<'owner' | 'caller'>('owner')
  const [result, setResult] = useState<DryRunResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const target = (): DryRunTarget => (source === 'sample' ? { type } : { eventId: source })
  const go = async () => {
    setBusy(true)
    setError(null)
    try {
      setResult(await dryRun(saved ? { id: row!.id, target: target(), as } : { draft: bodyFromForm(draft!), target: target() }))
    } catch (e) {
      setResult(null)
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      width='xl'
      title={`Dry run${row ? ` of “${row.rule.name}”` : ''}`}
      description='Plans each action and asks every access question it would ask — and does nothing.'
      footer={
        <div className='flex w-full items-center justify-between gap-2'>
          {saved && row!.canManage && source !== 'sample'
            ? (
              <Button
                variant='secondary'
                disabled={runNow.isPending || (result !== null && !result.matches)}
                title='Act on this event now, as you. Recorded in the run history.'
                onClick={async () => {
                  const ok = await confirmAction({
                    title: `Run “${row!.rule.name}” now?`,
                    description: 'Its actions run for real against this event, as you, and the run is recorded.',
                    confirmLabel: 'Run now',
                  })
                  if (!ok) return
                  runNow.mutate({ id: row!.id, eventId: source }, {
                    onSuccess: (r) => {
                      toast.success(`Ran: ${r.status}.`, {
                        description: <a className='underline' href={historyHref({ rule: row!.id, run: r.id })}>Open the run</a>,
                      })
                      onClose()
                    },
                    onError: (e) => toast.error(errorText(e)),
                  })
                }}
              >
                {runNow.isPending ? 'Running…' : 'Run now'}
              </Button>
            )
            : <span />}
          <span className='flex gap-2'>
            <Button variant='secondary' onClick={onClose}>Close</Button>
            <Button variant='primary' disabled={busy} onClick={() => void go()}>{busy ? 'Planning…' : 'Dry run'}</Button>
          </span>
        </div>
      }
    >
      <div className='space-y-4'>
        <div className='grid gap-3 sm:grid-cols-2'>
          <Field label='Against' hint={`A sample ${triggerInfo(type).label.toLowerCase()}, or one the platform recorded.`}>
            <Select
              value={source}
              onChange={(e) => {
                setSource(e.target.value)
                setResult(null)
              }}
              options={[
                { value: 'sample', label: 'A sample event' },
                ...(events.data?.items ?? []).map((e) => ({
                  value: e.docId,
                  label: `${formatRelative(e.event.at)} · ${e.event.outcome} · ${e.event.title}`.slice(0, 120),
                })),
              ]}
            />
          </Field>
          {saved
            ? (
              <Field label='Ask as' hint='The owner is who the rule acts as when it fires on its own.'>
                <Select
                  value={as}
                  onChange={(e) => setAs(e.target.value as 'owner' | 'caller')}
                  options={[{ value: 'owner', label: `The owner (${row!.rule.owner.name})` }, { value: 'caller', label: 'Me' }]}
                />
              </Field>
            )
            : null}
        </div>
        {events.data && !events.data.items.length
          ? <p className='text-xs text-content-subtle'>No {triggerInfo(type).label.toLowerCase()} has been recorded recently.</p>
          : null}
        {error ? <EmptyState tone='error' title='The dry run could not be made' description={error} /> : null}
        {result ? <DryRunReport result={result} /> : null}
      </div>
    </Modal>
  )
}

export function DryRunReport({ result }: { result: DryRunResult }) {
  return (
    <div className='space-y-3'>
      <Card className='space-y-1 p-3'>
        <p className='text-sm font-medium text-content'>{result.event.title}</p>
        <p className='text-xs text-content-muted'>
          {result.event.type} · {result.event.outcome}
          {result.event.application ? ` · ${result.event.application}` : ''}
          {result.event.environment ? ` · ${result.event.environment}` : ''}
          {result.event.team ? ` · team ${result.event.team}` : ''}
        </p>
        <p className='pt-1 text-sm'>
          {result.matches ? <StatusBadge kind='healthy'>The rule would fire</StatusBadge> : <StatusBadge kind='paused'>The rule would not fire</StatusBadge>}
          {result.mismatch ? <span className='ml-2 text-xs text-content-muted'>{result.mismatch}</span> : null}
        </p>
        <p className='text-xs text-content-subtle'>Asked as {result.actor}{result.as === 'owner' ? ' (the owner)' : ' (you)'}.</p>
      </Card>
      {result.refused ? <EmptyState tone='error' title='The rule cannot act as its owner' description={result.refused} /> : null}
      {result.actions.map((a) => <ActionOutcome key={a.index} a={a} />)}
    </div>
  )
}

export function ActionOutcome({ a }: { a: ActionResult }) {
  return (
    <div className='space-y-1 rounded-md border border-edge-default p-3'>
      <div className='flex items-start justify-between gap-2'>
        <p className='text-sm text-content'>{a.index + 1}. {a.summary}</p>
        <StatusBadge kind={actionStatusTone(a.status)}>{ACTION_STATUS_LABEL[a.status]}</StatusBadge>
      </div>
      {a.detail ? <p className='text-xs text-content-muted'>{a.detail}</p> : null}
      {a.ref ? <p className='text-xs'>{a.ref.href ? <a className='text-brand-600 underline' href={a.ref.href}>{a.ref.label}</a> : a.ref.label}</p> : null}
      {a.checks?.length
        ? (
          <ul className='space-y-0.5 text-xs'>
            {a.checks.map((c, i) => (
              <li key={i} className={c.allowed ? 'text-content-muted' : 'text-rose-600 dark:text-rose-400'}>{c.allowed ? 'allowed' : 'denied'}: {c.check}</li>
            ))}
          </ul>
        )
        : null}
      {a.request
        ? (
          <details className='text-xs'>
            <summary className='cursor-pointer text-content-subtle'>{a.request.method} {a.request.path}</summary>
            {a.request.body !== undefined
              ? <pre className='mt-1 max-h-60 overflow-auto rounded bg-surface-sunken p-2 font-mono text-[11px]'>{JSON.stringify(a.request.body, null, 2)}</pre>
              : null}
          </details>
        )
        : null}
    </div>
  )
}
