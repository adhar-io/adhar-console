import { type ReactNode, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button, Checkbox, EmptyState, Field, Input, Modal, PageActions, Select, giteaRepoListQuery, useGiteaOrgs, useToast, IconPlus } from '@adhar/shell-ui'
import { formatRelative } from '@adhar/utils'
import { gitea } from '@adhar/api-clients'
import { planeError, useLabels, useProject, useProjectMembers, useProjects, useStates } from '../data/plane.ts'
import { toItemView, useGitSync, usePlanIssues } from '../data/planning-plane.ts'
import { type AutomationDoc, newId, storeError, useAutomationDoc, useAutomationDocs, usePatchAutomation } from '../data/planning-store.ts'
import { type Action, type AutomationRule, describeAction, describeTrigger, moveRule, type Priority, remapRules, ruleScope, ruleStats, type Trigger } from '../data/planning-workflow.ts'
import type { StateGroup } from '../data/planning-model.ts'
import { Loading, Notice, SectionTitle } from './planning-ui.tsx'
import { confirmAction } from './confirm.tsx'

/**
 * Console-side automation for one project: rules ("when … then …") kept in
 * the console's store (`define.automation`) and run BY THE CONSOLE when
 * someone acts in it — moving a card, assigning, creating, completing a
 * sprint — or when "Sync now" reads the watched Gitea repositories' pull
 * requests. Changes made directly in Plane do not trigger them.
 *
 * Shown in two places: as the Automation page (Platform → Batch & Workflows),
 * where `page` sends its actions to the page header, and as a tab of a
 * project's details, where they stay beside the section they belong to.
 */

const giteaClient = gitea.GiteaClient.auto({ tool: 'gitea' })

type ActionKind = Action['kind']

export function AutomationEditor({ projectId, page = false }: { projectId: string; page?: boolean }) {
  const doc = useAutomationDoc(projectId)
  const save = usePatchAutomation()
  const states = useStates(projectId)
  const labels = useLabels(projectId)
  const members = useProjectMembers(projectId)
  const project = useProject(projectId)
  const sync = useGitSync(projectId, project.data?.identifier)
  const toast = useToast()
  const [editing, setEditing] = useState<AutomationRule | null>(null)
  const [copying, setCopying] = useState(false)
  const [logRule, setLogRule] = useState('')
  const [logAll, setLogAll] = useState(false)

  const names = useMemo(() => ({
    state: (id: string) => states.data?.find((s) => s.id === id)?.name ?? 'a removed state',
    label: (id: string) => labels.data?.find((l) => l.id === id)?.name ?? 'a removed label',
    member: (id: string) => {
      const m = members.data?.find((x) => x.id === id)
      return m?.display_name || m?.email || 'a former member'
    },
  }), [states.data, labels.data, members.data])

  const rules = doc.data?.rules ?? []
  const log = doc.data?.log ?? []
  const repos = doc.data?.repos ?? []
  const stats = useMemo(() => ruleStats(rules, log), [rules, log])
  const write = (next: AutomationRule[], msg: string) =>
    save.mutate({ id: projectId, fn: (cur) => ({ ...(cur ?? { rules: [] }), rules: next }) }, { onSuccess: () => toast.success(msg), onError: (e) => toast.error(storeError(e)) })

  const firstOf = (group: string) => states.data?.filter((s) => s.group === group).sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))[0]
  const rule = (name: string, trigger: Trigger, actions: Action[], when?: AutomationRule['when']): AutomationRule => ({ id: newId('rule'), name, enabled: true, trigger, when, actions })
  const presets: Array<{ label: string; rule: () => AutomationRule | null }> = [
    {
      label: 'PR merged → Done',
      rule: () => {
        const done = firstOf('completed')
        return done ? rule(`PR merged → ${done.name}`, { kind: 'pr-merged' }, [{ kind: 'set-state', state: done.id }]) : null
      },
    },
    {
      label: 'PR opened → In progress',
      rule: () => {
        const started = states.data?.find((s) => s.group === 'started' && /review/i.test(s.name)) ?? firstOf('started')
        return started ? rule(`PR opened → ${started.name}`, { kind: 'pr-opened' }, [{ kind: 'set-state', state: started.id }]) : null
      },
    },
    {
      label: 'PR closed unmerged → back to To do',
      rule: () => {
        const todo = firstOf('unstarted')
        return todo ? rule(`PR closed → ${todo.name}`, { kind: 'pr-closed' }, [{ kind: 'set-state', state: todo.id }]) : null
      },
    },
    {
      label: 'Assigned → Started',
      rule: () => {
        const started = firstOf('started')
        return started ? rule(`Assigned → ${started.name}`, { kind: 'assigned' }, [{ kind: 'set-state', state: started.id }]) : null
      },
    },
    {
      label: 'Unassigned → back to To do',
      rule: () => {
        const todo = firstOf('unstarted')
        return todo ? rule(`Unassigned → ${todo.name}`, { kind: 'unassigned' }, [{ kind: 'set-state', state: todo.id }]) : null
      },
    },
    { label: 'Urgent → due tomorrow', rule: () => rule('Urgent → due tomorrow', { kind: 'priority-changed', to: 'urgent' }, [{ kind: 'set-target-in-days', days: 1 }]) },
    { label: 'Done → clear the due date', rule: () => rule('Done → clear the due date', { kind: 'entered-group', group: 'completed' }, [{ kind: 'clear-target' }]) },
  ]

  if (doc.isLoading || states.isLoading) return <Loading variant="list" rows={5} label="Loading automation…" />
  if (doc.isError) return <Notice tone="warn">{storeError(doc.error)}</Notice>

  const runSync = () =>
    sync.mutate(undefined, {
      onSuccess: (r) => toast.success(r.applied ? `Applied automation to ${r.applied} work item${r.applied === 1 ? '' : 's'}` : 'No new pull requests matched a rule'),
      onError: (e) => toast.error(e instanceof Error && !(e as { status?: number }).status ? e.message : planeError(e, "Couldn't sync pull requests.")),
    })
  const size = page ? 'md' : 'sm'
  const ruleActions = (
    <>
      <Button size={size} variant="secondary" onClick={() => setCopying(true)}>Copy rules…</Button>
      {/* A fixed, compact width: a select stretches to fill its row otherwise. */}
      <div className="w-40 shrink-0">
      <Select
        controlSize={size}
        aria-label="Add a preset rule"
        value=""
        onChange={(e) => {
          const p = presets[Number(e.target.value)]
          const r = p?.rule()
          if (!r) return toast.error('This project has no state for that preset.')
          write([...rules, r], `Added “${r.name}”`)
        }}
        options={[{ value: '', label: 'Add preset…' }, ...presets.map((p, k) => ({ value: String(k), label: p.label }))]}
      />
      </div>
      <Button leading={<IconPlus />} size={size} variant="primary" onClick={() => setEditing({ id: newId('rule'), name: '', enabled: true, trigger: { kind: 'entered-group', group: 'completed' }, actions: [] })}>New rule</Button>
    </>
  )
  const syncButton = <Button size={size} variant="secondary" onClick={runSync} loading={sync.isPending} disabled={!repos.length} title={repos.length ? undefined : 'Watch a Gitea repository first'}>Sync now</Button>

  const weekAgo = Date.now() - 7 * 86_400_000
  const active = rules.filter((r) => r.enabled).length
  const shownLog = log.filter((l) => !logRule || (l.ruleId ? l.ruleId === logRule : l.rule === rules.find((r) => r.id === logRule)?.name))

  return (
    <div className="space-y-6">
      {page ? <PageActions>{syncButton}{ruleActions}</PageActions> : null}

      <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile label="Active rules" value={active} hint={rules.length - active ? `${rules.length - active} paused` : rules.length ? 'none paused' : 'no rules yet'} />
        <Tile label="Runs · last 7 days" value={log.filter((l) => Date.parse(l.at) >= weekAgo).length} hint={log[0] ? `last ran ${formatRelative(log[0].at)}` : 'nothing has run yet'} />
        <Tile label="Watched repositories" value={repos.length} hint={repos.length ? 'pull requests read on Sync' : 'none — PR rules cannot fire'} />
        <Tile label="Pull requests handled" value={doc.data?.processed?.length ?? 0} hint="each acts once" />
      </dl>

      <Notice>
        Automation runs in the console: rules fire when someone acts here — on the board, in a drawer, in a sprint or in intake — or when "Sync now" reads pull requests. Changes made directly in Plane do not trigger them.
      </Notice>

      <section>
        <SectionTitle actions={page ? undefined : ruleActions}>Rules · {rules.length}</SectionTitle>
        {rules.length === 0
          ? <EmptyState compact title="No automation rules" description="Start from a preset, copy another project's rules, or write one: when something happens to a work item, change its state, priority, labels, assignees or due date." />
          : (
            <>
              <ul className="divide-y divide-edge-subtle overflow-hidden rounded-xl border border-edge-default bg-surface-raised">
                {rules.map((r, k) => {
                  const st = stats.get(r.id)
                  return (
                    <li key={r.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5">
                      <input
                        type="checkbox"
                        aria-label={`Enable ${r.name}`}
                        checked={r.enabled}
                        onChange={(e) => write(rules.map((x) => (x.id === r.id ? { ...x, enabled: e.target.checked } : x)), e.target.checked ? `Enabled “${r.name}”` : `Paused “${r.name}”`)}
                      />
                      <div className={r.enabled ? 'min-w-0 flex-1' : 'min-w-0 flex-1 opacity-60'}>
                        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                          <span className="truncate text-[13px] font-medium text-content">{r.name || 'Untitled rule'}</span>
                          <span className="text-[11px] text-content-subtle">
                            {!r.enabled ? 'paused · ' : ''}
                            {st?.runs ? `ran ${st.runs}× · last ${formatRelative(st.last!)}` : 'has not run yet'}
                          </span>
                        </div>
                        <div className="text-[12px] text-content-muted">
                          When {describeTrigger(r.trigger, names.state, names.label)}
                          {r.when?.priority?.length ? ` with priority ${r.when.priority.join('/')}` : ''}
                          {r.when?.label ? ` labelled ${names.label(r.when.label)}` : ''}
                          {r.when?.assignee === 'none' ? ' with nobody assigned' : r.when?.assignee === 'any' ? ' with someone assigned' : ''}
                          {' → '}
                          {r.actions.length ? r.actions.map((a) => describeAction(a, names)).join(', ') : 'nothing'}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <Button size="xs" variant="ghost" aria-label={`Move ${r.name} up`} title="Move up" disabled={k === 0} onClick={() => write(moveRule(rules, k, -1), 'Rule order saved')}>↑</Button>
                        <Button size="xs" variant="ghost" aria-label={`Move ${r.name} down`} title="Move down" disabled={k === rules.length - 1} onClick={() => write(moveRule(rules, k, 1), 'Rule order saved')}>↓</Button>
                        <Button size="xs" variant="ghost" onClick={() => setEditing({ ...r, id: newId('rule'), name: `${r.name} (copy)` })}>Duplicate</Button>
                        <Button size="xs" variant="ghost" onClick={() => setEditing(r)}>Edit</Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={async () => {
                            if (await confirmAction({ title: `Delete “${r.name}”?`, description: 'The rule stops running. Work items it already changed stay as they are.' })) write(rules.filter((x) => x.id !== r.id), 'Rule deleted')
                          }}
                        >
                          Delete
                        </Button>
                      </div>
                    </li>
                  )
                })}
              </ul>
              {rules.length > 1 ? <p className="mt-1.5 text-[11px] text-content-subtle">Rules run top to bottom. When two of them change the same field, the lower one wins.</p> : null}
            </>
          )}
      </section>

      <RepoWatch projectId={projectId} repos={repos} action={page ? undefined : syncButton} identifier={project.data?.identifier} />

      <section>
        <SectionTitle
          actions={log.length && rules.length > 1
            ? (
              <Select
                controlSize="sm"
                aria-label="Show runs of"
                value={logRule}
                onChange={(e) => setLogRule(e.target.value)}
                options={[{ value: '', label: 'All rules' }, ...rules.map((r) => ({ value: r.id, label: r.name || 'Untitled rule' }))]}
              />
            )
            : undefined}
        >
          Recent runs
        </SectionTitle>
        {shownLog.length
          ? (
            <>
              <ul className="divide-y divide-edge-subtle overflow-hidden rounded-xl border border-edge-default bg-surface-raised text-[12px]">
                {shownLog.slice(0, logAll ? undefined : 15).map((l, k) => (
                  <li key={k} className="flex flex-wrap items-center gap-x-3 px-4 py-2">
                    <span className="font-medium text-content">{l.rule}</span>
                    <span className="min-w-0 flex-1 truncate text-content-muted">{l.summary}</span>
                    <span className="text-content-subtle">{formatRelative(l.at)}</span>
                  </li>
                ))}
              </ul>
              {shownLog.length > 15 && !logAll ? <Button size="xs" variant="ghost" className="mt-1" onClick={() => setLogAll(true)}>Show all {shownLog.length}</Button> : null}
            </>
          )
          : <p className="text-[12px] text-content-subtle">{log.length ? 'That rule has not run yet.' : 'Nothing has run yet.'}</p>}
      </section>

      {editing
        ? (
          <RuleModal
            projectId={projectId}
            rule={editing}
            isNew={!rules.some((x) => x.id === editing.id)}
            states={states.data ?? []}
            labels={labels.data ?? []}
            members={(members.data ?? []).map((m) => ({ id: m.id, name: m.display_name || m.email || m.id }))}
            saving={save.isPending}
            onClose={() => setEditing(null)}
            onSave={(r) => {
              const exists = rules.some((x) => x.id === r.id)
              write(exists ? rules.map((x) => (x.id === r.id ? r : x)) : [...rules, r], exists ? 'Rule saved' : 'Rule added')
              setEditing(null)
            }}
          />
        )
        : null}
      {copying
        ? (
          <CopyRulesModal
            projectId={projectId}
            states={states.data ?? []}
            labels={labels.data ?? []}
            onClose={() => setCopying(false)}
            onCopy={(added) => {
              write([...rules, ...added], `Copied ${added.length} rule${added.length === 1 ? '' : 's'}`)
              setCopying(false)
            }}
          />
        )
        : null}
    </div>
  )
}

function Tile({ label, value, hint }: { label: string; value: number; hint: string }) {
  return (
    <div className="min-w-0 rounded-xl border border-edge-default bg-surface-raised px-4 py-3">
      <dt className="truncate text-[11px] font-semibold uppercase tracking-[0.06em] text-content-subtle">{label}</dt>
      <dd className="mt-1 text-xl font-semibold tabular-nums text-content">{value}</dd>
      <div className="truncate text-[11px] text-content-subtle">{hint}</div>
    </div>
  )
}

/**
 * Copy another project's rules into this one. States and labels are carried
 * over by name; a rule that needs one this project lacks is listed, not copied.
 */
function CopyRulesModal({ projectId, states, labels, onClose, onCopy }: {
  projectId: string
  states: Array<{ id: string; name: string }>
  labels: Array<{ id: string; name: string }>
  onClose(): void
  onCopy(rules: AutomationRule[]): void
}) {
  const docs = useAutomationDocs()
  const projects = useProjects()
  const sources = (docs.data ?? [])
    .filter((d) => d.id !== projectId && (d.data as AutomationDoc | undefined)?.rules?.length)
    .map((d) => ({ id: d.id, rules: (d.data as AutomationDoc).rules, name: projects.data?.find((p) => p.id === d.id)?.name }))
    // A stored document whose Plane project is gone has nothing to map from.
    .filter((s): s is { id: string; rules: AutomationRule[]; name: string } => !!s.name)
  const [source, setSource] = useState('')
  const picked = sources.find((s) => s.id === source)
  const fromStates = useStates(picked?.id)
  const fromLabels = useLabels(picked?.id)
  const ready = !!picked && !!fromStates.data && !!fromLabels.data
  const result = useMemo(
    () => (ready ? remapRules(picked!.rules, { states: fromStates.data!, labels: fromLabels.data! }, { states, labels }, () => newId('rule')) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ready, picked?.id, states, labels],
  )
  return (
    <Modal
      open
      onClose={onClose}
      title="Copy rules from a project"
      width="lg"
      footer={
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!result?.rules.length} onClick={() => result && onCopy(result.rules)}>
            {result?.rules.length ? `Copy ${result.rules.length} rule${result.rules.length === 1 ? '' : 's'}` : 'Copy'}
          </Button>
        </div>
      }
    >
      {docs.isLoading || projects.isLoading
        ? <Loading label="Looking for projects with rules…" />
        : docs.isError
        ? <Notice tone="warn">{storeError(docs.error)}</Notice>
        : !sources.length
        ? <EmptyState compact title="No other project has rules yet" description="Once a project has automation rules, they can be copied here." />
        : (
          <div className="space-y-4">
            <Field label="Project" hint="States and labels are matched to this project's by name.">
              <Select
                value={source}
                onChange={(e) => setSource(e.target.value)}
                options={[{ value: '', label: 'Choose a project…' }, ...sources.map((s) => ({ value: s.id, label: `${s.name} · ${s.rules.length} rule${s.rules.length === 1 ? '' : 's'}` }))]}
              />
            </Field>
            {picked && !ready ? (fromStates.isError || fromLabels.isError ? <Notice tone="warn">{planeError(fromStates.error ?? fromLabels.error, "Couldn't read that project's states and labels.")}</Notice> : <Loading label="Reading that project…" />) : null}
            {result
              ? (
                <>
                  {result.rules.length
                    ? (
                      <div>
                        <div className="mb-1 text-[12px] font-medium text-content">Will be copied · {result.rules.length}</div>
                        <ul className="divide-y divide-edge-subtle overflow-hidden rounded-lg border border-edge-subtle text-[12px]">
                          {result.rules.map((r) => <li key={r.id} className="px-3 py-1.5 text-content">{r.name || 'Untitled rule'}</li>)}
                        </ul>
                      </div>
                    )
                    : null}
                  {result.skipped.length
                    ? (
                      <div>
                        <div className="mb-1 text-[12px] font-medium text-content">Cannot be copied · {result.skipped.length}</div>
                        <ul className="divide-y divide-edge-subtle overflow-hidden rounded-lg border border-edge-subtle text-[12px]">
                          {result.skipped.map((r, k) => (
                            <li key={k} className="px-3 py-1.5">
                              <span className="text-content">{r.name || 'Untitled rule'}</span>
                              <span className="text-content-muted"> — this project has no {r.missing.join(' or ')}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )
                    : null}
                </>
              )
              : null}
          </div>
        )}
    </Modal>
  )
}

function RepoWatch({ projectId, repos, action, identifier }: { projectId: string; repos: string[]; action?: ReactNode; identifier?: string }) {
  const orgs = useGiteaOrgs()
  const org = orgs.home
  const save = usePatchAutomation()
  const toast = useToast()
  const [pick, setPick] = useState('')
  const repoList = giteaRepoListQuery(giteaClient, orgs)
  const list = useQuery({
    ...repoList,
    enabled: !!org && repoList.enabled,
    staleTime: 5 * 60_000,
    retry: false,
  })
  const write = (next: string[]) =>
    save.mutate({ id: projectId, fn: (cur) => ({ ...(cur ?? { rules: [] }), rules: cur?.rules ?? [], repos: next }) }, { onError: (e) => toast.error(storeError(e)) })
  const options = (list.data ?? []).map((r) => gitea.repoFullName(r.name, org)).filter((r) => !repos.includes(r))
  return (
    <section>
      <SectionTitle actions={action}>Pull requests · Gitea</SectionTitle>
      <p className="mb-2 text-[12px] text-content-muted">
        Pull requests whose title, branch or description mention a key like <code className="font-mono">{identifier ?? 'KEY'}-42</code> trigger the “pull request opened / merged / closed” rules once each.
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Watch repository" hint={list.isError ? 'Gitea repositories could not be listed — type org/repo.' : undefined}>
          {list.isError || !options.length
            ? <Input controlSize="sm" value={pick} onChange={(e) => setPick(e.target.value)} placeholder="org/repo" />
            : <Select controlSize="sm" value={pick} onChange={(e) => setPick(e.target.value)} options={[{ value: '', label: 'Choose a repository…' }, ...options.map((r) => ({ value: r, label: r }))]} />}
        </Field>
        <Button
          size="sm"
          disabled={!/^[^/\s]+\/[^/\s]+$/.test(pick)}
          onClick={() => {
            write([...repos, pick])
            setPick('')
          }}
        >
          Watch
        </Button>
      </div>
      {repos.length
        ? (
          <div className="mt-2 flex flex-wrap gap-2">
            {repos.map((r) => (
              <span key={r} className="inline-flex items-center gap-1.5 rounded-full border border-edge-default bg-surface-raised px-2.5 py-1 text-[12px] text-content">
                {r}
                <button type="button" aria-label={`Stop watching ${r}`} onClick={() => write(repos.filter((x) => x !== r))} className="text-content-subtle hover:text-content">×</button>
              </span>
            ))}
          </div>
        )
        : null}
    </section>
  )
}

const TRIGGERS: Array<{ value: string; label: string }> = [
  { value: 'group:completed', label: 'Moves into Done (completed group)' },
  { value: 'group:started', label: 'Moves into a started state' },
  { value: 'group:cancelled', label: 'Is cancelled' },
  { value: 'state', label: 'Moves to a specific state' },
  { value: 'created', label: 'Is created from the console' },
  { value: 'assigned', label: 'Someone is assigned' },
  { value: 'unassigned', label: 'The last assignee is removed' },
  { value: 'priority-changed', label: 'Its priority changes' },
  { value: 'label-added', label: 'A label is added' },
  { value: 'pr-opened', label: 'A linked pull request is opened' },
  { value: 'pr-merged', label: 'A linked pull request is merged' },
  { value: 'pr-closed', label: 'A linked pull request is closed without merging' },
]

const PRIORITIES: Priority[] = ['urgent', 'high', 'medium', 'low', 'none']

function triggerValue(t: Trigger): string {
  return t.kind === 'entered-group' ? `group:${t.group}` : t.kind === 'entered-state' ? 'state' : t.kind
}

function RuleModal({ projectId, rule, isNew, states, labels, members, saving, onClose, onSave }: {
  projectId: string
  rule: AutomationRule
  isNew: boolean
  states: Array<{ id: string; name: string; group: string }>
  labels: Array<{ id: string; name: string }>
  members: Array<{ id: string; name: string }>
  saving: boolean
  onClose(): void
  onSave(r: AutomationRule): void
}) {
  const [draft, setDraft] = useState<AutomationRule>(rule)
  const [addKind, setAddKind] = useState<ActionKind>('set-state')
  const issues = usePlanIssues(projectId)
  const tv = triggerValue(draft.trigger)
  const setTrigger = (v: string) => {
    let t: Trigger
    if (v.startsWith('group:')) t = { kind: 'entered-group', group: v.slice(6) as StateGroup }
    else if (v === 'state') t = { kind: 'entered-state', state: states[0]?.id ?? '' }
    else if (v === 'label-added') t = { kind: 'label-added', label: labels[0]?.id ?? '' }
    else if (v === 'priority-changed') t = { kind: 'priority-changed' }
    else t = { kind: v as 'created' | 'assigned' | 'unassigned' | 'pr-merged' | 'pr-opened' | 'pr-closed' }
    setDraft({ ...draft, trigger: t })
  }
  const newAction = (k: ActionKind): Action => {
    switch (k) {
      case 'set-state':
        return { kind: k, state: states[0]?.id ?? '' }
      case 'set-priority':
        return { kind: k, priority: 'high' }
      case 'add-label':
      case 'remove-label':
        return { kind: k, label: labels[0]?.id ?? '' }
      case 'assign':
        return { kind: k, member: members[0]?.id ?? '' }
      case 'set-target-in-days':
        return { kind: k, days: 3 }
      default:
        return { kind: k } as Action
    }
  }
  const setAction = (k: number, a: Action) => setDraft({ ...draft, actions: draft.actions.map((x, j) => (j === k ? a : x)) })
  // A rule pointing at nothing would save and then never run (or do nothing).
  const complete =
    (draft.trigger.kind !== 'entered-state' || !!draft.trigger.state) &&
    (draft.trigger.kind !== 'label-added' || !!draft.trigger.label) &&
    draft.actions.every((a) =>
      a.kind === 'set-state' ? !!a.state : a.kind === 'add-label' || a.kind === 'remove-label' ? !!a.label : a.kind === 'assign' ? !!a.member : a.kind === 'set-target-in-days' ? Number.isInteger(a.days) && a.days >= 0 && a.days <= 365 : true
    )
  const valid = !!draft.name.trim() && draft.actions.length > 0 && complete

  // What the conditions cover today, from the project's real work items.
  const scope = useMemo(() => {
    if (!issues.data) return null
    const groupOf = (id: string) => states.find((s) => s.id === id)?.group as StateGroup | undefined
    const open = issues.data.map(toItemView).filter((i) => {
      const g = groupOf(i.state)
      return g !== 'completed' && g !== 'cancelled'
    })
    return { covered: ruleScope(draft, open, groupOf).length, open: open.length }
  }, [issues.data, draft, states])

  return (
    <Modal
      open
      onClose={onClose}
      title={isNew ? 'New automation rule' : `Edit “${rule.name}”`}
      width="lg"
      footer={
        <div className="flex items-center justify-between gap-3">
          <span className="min-w-0 truncate text-[12px] text-content-muted">
            {scope ? `Covers ${scope.covered} of ${scope.open} open work item${scope.open === 1 ? '' : 's'} right now` : issues.isError ? 'Work items could not be read, so there is no preview' : ''}
          </span>
          <div className="flex shrink-0 justify-end gap-2">
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={!valid} loading={saving} onClick={() => onSave({ ...draft, name: draft.name.trim() })}>Save rule</Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        <Field label="Name" required>
          <Input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="Merged PRs close the work item" autoFocus />
        </Field>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field label="When a work item…">
            <Select value={tv} onChange={(e) => setTrigger(e.target.value)} options={TRIGGERS} />
          </Field>
          {draft.trigger.kind === 'entered-state'
            ? (
              <Field label="State">
                <Select value={draft.trigger.state} onChange={(e) => setDraft({ ...draft, trigger: { kind: 'entered-state', state: e.target.value } })} options={states.map((s) => ({ value: s.id, label: s.name }))} />
              </Field>
            )
            : null}
          {draft.trigger.kind === 'priority-changed'
            ? (
              <Field label="To">
                <Select
                  value={draft.trigger.to ?? ''}
                  onChange={(e) => setDraft({ ...draft, trigger: { kind: 'priority-changed', to: (e.target.value || undefined) as Priority | undefined } })}
                  options={[{ value: '', label: 'Any priority' }, ...PRIORITIES.map((p) => ({ value: p, label: p }))]}
                />
              </Field>
            )
            : null}
          {draft.trigger.kind === 'label-added'
            ? (
              <Field label="Label" hint={labels.length ? undefined : 'This project has no labels yet.'}>
                <Select value={draft.trigger.label} onChange={(e) => setDraft({ ...draft, trigger: { kind: 'label-added', label: e.target.value } })} options={labels.map((l) => ({ value: l.id, label: l.name }))} />
              </Field>
            )
            : null}
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field label="Only with priority">
            <Select
              value={draft.when?.priority?.[0] ?? ''}
              onChange={(e) => setDraft({ ...draft, when: { ...draft.when, priority: e.target.value ? [e.target.value] : undefined } })}
              options={[{ value: '', label: 'Any priority' }, ...PRIORITIES.map((p) => ({ value: p, label: p }))]}
            />
          </Field>
          <Field label="Only with label">
            <Select
              value={draft.when?.label ?? ''}
              onChange={(e) => setDraft({ ...draft, when: { ...draft.when, label: e.target.value || undefined } })}
              options={[{ value: '', label: 'Any label' }, ...labels.map((l) => ({ value: l.id, label: l.name }))]}
            />
          </Field>
          <Field label="Only when">
            <Select
              value={draft.when?.assignee ?? ''}
              onChange={(e) => setDraft({ ...draft, when: { ...draft.when, assignee: (e.target.value || undefined) as 'any' | 'none' | undefined } })}
              options={[{ value: '', label: 'Assigned or not' }, { value: 'any', label: 'Someone is assigned' }, { value: 'none', label: 'Nobody is assigned' }]}
            />
          </Field>
        </div>
        <div>
          <div className="mb-1 text-[12px] font-medium text-content">Then</div>
          <ul className="space-y-2">
            {draft.actions.map((a, k) => (
              <li key={k} className="flex flex-wrap items-center gap-2 rounded-lg border border-edge-subtle px-3 py-2">
                <span className="text-[12px] font-medium text-content">{ACTION_LABEL[a.kind]}</span>
                {a.kind === 'set-state' ? <Select aria-label="State" value={a.state} onChange={(e) => setAction(k, { ...a, state: e.target.value })} options={states.map((s) => ({ value: s.id, label: s.name }))} /> : null}
                {a.kind === 'set-priority'
                  ? <Select aria-label="Priority" value={a.priority} onChange={(e) => setAction(k, { ...a, priority: e.target.value as Priority })} options={PRIORITIES.map((p) => ({ value: p, label: p }))} />
                  : null}
                {a.kind === 'add-label' || a.kind === 'remove-label' ? <Select aria-label="Label" value={a.label} onChange={(e) => setAction(k, { ...a, label: e.target.value })} options={labels.map((l) => ({ value: l.id, label: l.name }))} /> : null}
                {a.kind === 'assign' ? <Select aria-label="Person" value={a.member} onChange={(e) => setAction(k, { ...a, member: e.target.value })} options={members.map((m) => ({ value: m.id, label: m.name }))} /> : null}
                {a.kind === 'set-target-in-days'
                  ? (
                    <>
                      <Input aria-label="Days from the day it runs" type="number" min={0} max={365} className="w-20" value={Number.isFinite(a.days) ? a.days : ''} onChange={(e) => setAction(k, { ...a, days: e.target.value === '' ? Number.NaN : Number(e.target.value) })} />
                      <span className="text-[12px] text-content-muted">day{a.days === 1 ? '' : 's'} after it runs</span>
                    </>
                  )
                  : null}
                <button type="button" className="ml-auto text-[12px] text-content-subtle hover:text-content" onClick={() => setDraft({ ...draft, actions: draft.actions.filter((_, j) => j !== k) })}>Remove</button>
              </li>
            ))}
          </ul>
          <div className="mt-2 flex items-center gap-2">
            <Select aria-label="Action" value={addKind} onChange={(e) => setAddKind(e.target.value as ActionKind)} options={Object.entries(ACTION_LABEL).map(([value, label]) => ({ value, label }))} />
            <Button leading={<IconPlus />} size="sm" onClick={() => setDraft({ ...draft, actions: [...draft.actions, newAction(addKind)] })}>Add action</Button>
          </div>
        </div>
        <Checkbox label="Enabled" checked={draft.enabled} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} />
      </div>
    </Modal>
  )
}

const ACTION_LABEL: Record<ActionKind, string> = {
  'set-state': 'Move to state',
  'set-priority': 'Set priority',
  'add-label': 'Add label',
  'remove-label': 'Remove label',
  assign: 'Assign',
  'unassign-all': 'Clear assignees',
  'set-target-today': 'Set due date to today',
  'set-target-in-days': 'Set due date in',
  'clear-target': 'Clear the due date',
}
