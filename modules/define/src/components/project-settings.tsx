import { useEffect, useId, useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Can, Checkbox, CONSOLE_PERMISSIONS, Field, Input, Select, Textarea, usePlaneWorkspace, useToast } from '@adhar/shell-ui'
import type { plane } from '@adhar/api-clients'
import { AiWrite } from './ai-assist.tsx'
import { fieldContext } from '../data/ai-text.ts'
import { cn } from '@adhar/utils'
import { emojiPatch, identifierProblem, projectEmoji } from '../data/project-cover.ts'
import { memberDisplayName, planeError, useMembers, useProjectMembers, useUpdateProject } from '../data/plane.ts'
import { useEstimatePoints, usePlanIssues } from '../data/planning-plane.ts'
import {
  ESTIMATE_PRESETS,
  type EstimateScale,
  type NotificationPrefs,
  storeError,
  usePatchProjectMeta,
  useProjectMeta,
} from '../data/planning-store.ts'
import { useAdharLink } from '../data/adhar-projects.ts'
import { type Health, toMs } from '../data/planning-model.ts'
import { HealthBadge, Notice } from './planning-ui.tsx'
import { SettingRows, SettingsCard, SettingsIcon, SwitchRow } from './settings-kit.tsx'

/**
 * Project settings that live partly in Plane (details, lead) and partly in
 * the console (tenancy link, health override, estimate scale, notification
 * preferences). Each section names where its data is kept.
 */

/* ─────────── details ─────────── */

const EMOJI = ['🚀', '🛰️', '🧭', '🎯', '⚙️', '🧩', '🛠️', '📦', '🔐', '🧪', '📊', '💡', '🌐', '📱', '🖥️', '☁️', '🗂️', '📝', '💳', '🛒', '🤖', '🧠', '🎨', '📣', '🔥', '🌱', '⭐', '🏗️', '🔭', '🧱']

/**
 * The project's emoji. Each pick saves straight away (no "Save details"), and
 * the saved project is written into the query cache so the drawer header and
 * the project lists change at once.
 */
function EmojiPicker({ project }: { project: plane.Project }) {
  const update = useUpdateProject()
  const qc = useQueryClient()
  const slug = usePlaneWorkspace()
  const toast = useToast()
  const saved = projectEmoji(project) ?? ''
  // The glyph being saved, shown as selected until Plane answers.
  const [pending, setPending] = useState<string | null>(null)
  const [other, setOther] = useState('')
  const value = pending ?? saved
  const custom = value && !EMOJI.includes(value) ? value : ''

  const pick = (glyph: string) => {
    if (glyph === value || update.isPending) return
    setPending(glyph)
    update.mutate({ id: project.id, patch: emojiPatch(glyph) as Partial<plane.Project> }, {
      onSuccess: (next) => {
        // Plane answers with the whole project; keep anything it left out.
        qc.setQueryData<plane.Project>(['plane', 'project', slug, project.id], (cur) => ({ ...(cur ?? project), ...(next ?? {}), emoji: next?.emoji ?? (glyph || null) }))
        qc.invalidateQueries({ queryKey: ['plane', 'project', slug, project.id] })
        setOther('')
        toast.success(glyph ? `Icon set to ${glyph}` : 'Icon removed')
      },
      onError: (err) => toast.error(planeError(err, "Couldn't save the icon.")),
      onSettled: () => setPending(null),
    })
  }
  const commitOther = () => {
    const g = [...other.trim()].slice(0, 4).join('')
    if (g && !/^[\x20-\x7e]+$/.test(g)) pick(g)
    else if (g) toast.error('Type or paste an emoji, not letters.')
  }

  const tile = 'flex h-9 w-9 items-center justify-center rounded-lg text-[18px] leading-none transition-colors disabled:cursor-wait'
  return (
    <SettingsCard
      icon={<SettingsIcon.smile />}
      title="Icon"
      description="Shown beside the project's name across the console. Saved as soon as you pick one."
      source="plane"
    >
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
        <span
          aria-hidden
          className={cn('flex h-16 w-16 shrink-0 items-center justify-center rounded-2xl bg-surface-sunken text-[34px] leading-none', update.isPending && 'animate-pulse')}
        >
          {value || <span className="font-mono text-[20px] font-semibold text-content-muted">{project.identifier.slice(0, 1)}</span>}
        </span>
        <div className="min-w-0 flex-1 space-y-3">
      <div className="flex flex-wrap items-center gap-1" role="radiogroup" aria-label="Project icon" aria-busy={update.isPending}>
        <button
          type="button"
          role="radio"
          aria-checked={!value}
          disabled={update.isPending}
          onClick={() => pick('')}
          className={cn('h-9 rounded-lg px-3 text-[12px] font-medium transition-colors disabled:cursor-wait', !value ? 'bg-brand-500/10 text-brand-700 ring-2 ring-brand-500 dark:bg-brand-500/15 dark:text-brand-200' : 'text-content-muted hover:bg-surface-sunken')}
        >
          None
        </button>
        {EMOJI.map((e) => (
          <button
            key={e}
            type="button"
            role="radio"
            aria-checked={value === e}
            aria-label={e}
            disabled={update.isPending}
            onClick={() => pick(e)}
            className={cn(tile, value === e ? 'bg-brand-500/10 ring-2 ring-brand-500 dark:bg-brand-500/15' : 'hover:bg-surface-sunken')}
          >
            {e}
          </button>
        ))}
        {custom ? <span role="radio" aria-checked aria-label={custom} className={cn(tile, 'bg-brand-500/10 ring-2 ring-brand-500 dark:bg-brand-500/15')}>{custom}</span> : null}
      </div>
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            commitOther()
          }}
        >
          <Input value={other} onChange={(e) => setOther(e.target.value)} placeholder="Other emoji" aria-label="Another emoji" className="h-9 w-36 text-[15px]" />
          <Button type="submit" size="sm" disabled={!other.trim() || update.isPending}>Use</Button>
        </form>
        </div>
      </div>
    </SettingsCard>
  )
}

export function ProjectDetailsForm({ project }: { project: plane.Project }) {
  const update = useUpdateProject()
  const members = useProjectMembers(project.id)
  const workspace = useMembers()
  const qc = useQueryClient()
  const slug = usePlaneWorkspace()
  const toast = useToast()
  const [name, setName] = useState(project.name)
  const [description, setDescription] = useState(project.description ?? '')
  const [lead, setLead] = useState(project.project_lead ?? '')
  const [assignee, setAssignee] = useState(project.default_assignee ?? '')
  const [identifier, setIdentifier] = useState(project.identifier)
  const [network, setNetwork] = useState(String(project.network ?? 2))
  const formId = useId()
  useEffect(() => {
    setName(project.name)
    setDescription(project.description ?? '')
    setLead(project.project_lead ?? '')
    setAssignee(project.default_assignee ?? '')
    setIdentifier(project.identifier)
    setNetwork(String(project.network ?? 2))
  }, [project.id, project.name, project.description, project.project_lead, project.default_assignee, project.identifier, project.network])

  const people = (members.data ?? []).map((m) => ({ value: m.id, label: m.display_name || m.email || m.id }))
  if (!people.length) {
    for (const m of workspace.data ?? []) people.push({ value: m.member?.id ?? m.id, label: memberDisplayName(m) })
  }
  const idProblem = identifierProblem(identifier)
  const idChanged = identifier !== project.identifier
  const dirty = name !== project.name || description !== (project.description ?? '') || lead !== (project.project_lead ?? '') || assignee !== (project.default_assignee ?? '') || idChanged || network !== String(project.network ?? 2)

  return (
    <>
      <EmojiPicker project={project} />
      <SettingsCard
        icon={<SettingsIcon.details />}
        title="Details"
        description="The project's name, key, visibility and who looks after it."
        source="plane"
        footer={<Button type="submit" form={formId} variant="primary" size="sm" disabled={!dirty || !name.trim() || !!idProblem} loading={update.isPending}>Save details</Button>}
      >
        <form
          id={formId}
          className="grid grid-cols-1 gap-x-4 gap-y-4 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault()
            const patch: Partial<plane.Project> & Record<string, unknown> = { name: name.trim(), description, project_lead: lead || null, default_assignee: assignee || null }
            if (idChanged) patch.identifier = identifier
            if (network !== String(project.network ?? 2)) patch.network = Number(network)
            update.mutate({ id: project.id, patch }, {
              onSuccess: () => {
                qc.invalidateQueries({ queryKey: ['plane', 'project', slug, project.id] })
                toast.success('Project details saved')
              },
              onError: (err) => toast.error(planeError(err, "Couldn't save the project.")),
            })
          }}
        >
          <Field label="Name" required>
            <Input value={name} onChange={(e) => setName(e.target.value)} required />
          </Field>
          <Field label="Identifier" hint={idChanged && !idProblem ? `Every key changes: ${project.identifier}-12 becomes ${identifier}-12. Links that quote old keys stop matching.` : 'Prefix of work item keys.'} error={idProblem ?? undefined}>
            <Input value={identifier} onChange={(e) => setIdentifier(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12))} className="font-mono" spellCheck={false} autoComplete="off" />
          </Field>
          <Field label="Who can find it" hint={network === '0' ? 'Only people added to the project see it.' : 'Anyone in the workspace can find and join it.'}>
            <Select value={network} onChange={(e) => setNetwork(e.target.value)} options={[{ value: '2', label: 'Public to the workspace' }, { value: '0', label: 'Private — members only' }]} />
          </Field>
          <Field label="Lead">
            <Select value={lead} onChange={(e) => setLead(e.target.value)} options={[{ value: '', label: 'No lead' }, ...people]} />
          </Field>
          <Field label="Default assignee" hint="New work items are assigned to this person.">
            <Select value={assignee} onChange={(e) => setAssignee(e.target.value)} options={[{ value: '', label: 'Nobody' }, ...people]} />
          </Field>
          <Field label="Description" className="sm:col-span-2" action={<AiWrite task="project-description" format="text" noun="project description" context={() => fieldContext('Project', { Name: name, Key: identifier })} current={description} onApply={setDescription} />}>
            <Textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
        </form>
      </SettingsCard>
    </>
  )
}

/* ─────────── tenancy ─────────── */

/**
 * Link a Plane project to an Adhar project (Organization → Team → Project). One the
 * platform created is linked to its own until somebody chooses another here.
 * The link lives in the console's store; the Projects page uses it to narrow
 * the list to the active team.
 */
export function TenancyLink({ project }: { project: plane.Project }) {
  const { meta, projects: ws, link } = useAdharLink(project.id)
  const save = usePatchProjectMeta()
  const toast = useToast()
  // Read the team list directly: shell-ui's useTeams also manages the active
  // team selection, which a settings form must not touch.
  const teamsQ = useQuery({
    queryKey: ['workspace', 'teams'],
    queryFn: async () => {
      const res = await fetch('/api/workspace/teams', { credentials: 'same-origin', headers: { accept: 'application/json' } })
      if (!res.ok) throw new Error(`Teams unavailable (${res.status})`)
      return ((await res.json()) as { items?: Array<{ slug: string; name: string }> }).items ?? []
    },
    staleTime: 60_000,
    retry: false,
  })
  const teams = { teams: teamsQ.data ?? [], loading: teamsQ.isLoading }
  const items = ws.data?.items ?? []
  const linked = link?.slug ?? ''
  const linkedProject = link?.project
  const options = linkedProject && !items.some((p) => p.slug === linked) ? [...items, linkedProject] : items
  const suggestion = useMemo(() => {
    if (linked) return undefined
    const id = project.identifier.toLowerCase()
    const nm = project.name.toLowerCase()
    return (ws.data?.items ?? []).find((p) => p.slug.toLowerCase() === id || p.name.toLowerCase() === nm || p.slug.toLowerCase() === nm.replace(/\s+/g, '-'))
  }, [ws.data, linked, project.identifier, project.name])
  const set = (patch: { adharProject?: string | null; teams?: string[] }, msg: string) =>
    save.mutate({ id: project.id, fn: (cur) => ({ ...(cur ?? {}), ...patch }) }, { onSuccess: () => toast.success(msg), onError: (e) => toast.error(storeError(e)) })
  const direct = meta.data?.teams ?? []

  return (
    <SettingsCard
      icon={<SettingsIcon.tree />}
      title="Organization, team and project"
      description="Which Adhar project — and so which teams — this Plane project belongs to. Define itself always lists every Plane project."
      source="console"
    >
      <div className="space-y-4">
      {meta.isError ? <Notice tone="warn">{storeError(meta.error)}</Notice> : null}
      <div className="grid grid-cols-1 gap-x-4 gap-y-4 sm:grid-cols-2">
        <Field label="Adhar project" hint={ws.isError ? 'The workspace project list is unavailable.' : linkedProject?.teams?.length ? `Teams: ${linkedProject.teams.join(', ')}` : undefined}>
          <Select
            value={linked}
            disabled={meta.isLoading || save.isPending || ws.isError}
            onChange={(e) => set({ adharProject: e.target.value || null }, e.target.value ? 'Linked to the Adhar project' : 'Unlinked')}
            options={[{ value: '', label: ws.isLoading ? 'Loading…' : 'Not linked' }, ...options.map((p) => ({ value: p.slug, label: p.name }))]}
          />
        </Field>
        <Field label="Teams" hint="Optional, without an Adhar project.">
          <div className="flex min-h-9 flex-wrap items-center gap-x-4 gap-y-2">
            {teams.teams.length
              ? teams.teams.map((t) => (
                <Checkbox
                  key={t.slug}
                  label={t.name}
                  checked={direct.includes(t.slug)}
                  disabled={save.isPending || meta.isError}
                  onChange={(e) => set({ teams: e.target.checked ? [...direct, t.slug] : direct.filter((x) => x !== t.slug) }, 'Teams updated')}
                />
              ))
              : <span className="text-[12px] text-content-subtle">{teams.loading ? 'Loading teams…' : 'No teams in this organization.'}</span>}
          </div>
        </Field>
      </div>
      {suggestion
        ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface-sunken px-3 py-2 text-[12.5px] text-content-muted">
            <span>Looks like the Adhar project <b className="font-semibold text-content">{suggestion.name}</b>.</span>
            <Button size="xs" onClick={() => set({ adharProject: suggestion.slug }, `Linked to ${suggestion.name}`)}>Link it</Button>
          </div>
        )
        : null}
      </div>
    </SettingsCard>
  )
}

/* ─────────── health override ─────────── */

export function HealthOverrideForm({ projectId, derived }: { projectId: string; derived?: { health: Health; reasons: string[] } }) {
  const meta = useProjectMeta(projectId)
  const save = usePatchProjectMeta()
  const toast = useToast()
  const cur = meta.data?.healthOverride
  const [health, setHealth] = useState<Health | ''>(cur?.health ?? '')
  const [note, setNote] = useState(cur?.note ?? '')
  const [until, setUntil] = useState(cur?.until ?? '')
  useEffect(() => {
    setHealth(cur?.health ?? '')
    setNote(cur?.note ?? '')
    setUntil(cur?.until ?? '')
  }, [cur?.health, cur?.note, cur?.until])
  const expired = cur?.until && (toMs(cur.until) ?? 0) + 86_400_000 <= Date.now()
  const formId = useId()
  const dirty = health !== (cur?.health ?? '') || note !== (cur?.note ?? '') || (until ?? '') !== (cur?.until ?? '')
  return (
    <SettingsCard
      icon={<SettingsIcon.pulse />}
      title="Health"
      description="Worked out from overdue work and the active sprint's pace. Set it by hand when you know more than the numbers."
      source="console"
      footer={<Button type="submit" form={formId} size="sm" variant="primary" loading={save.isPending} disabled={meta.isError || !dirty}>Save health</Button>}
    >
      <div className="space-y-4">
      {meta.isError ? <Notice tone="warn">{storeError(meta.error)}</Notice> : null}
      {derived
        ? (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-surface-sunken px-3 py-2.5 text-[12.5px] text-content-muted">
            <span className="font-medium text-content">Worked out now</span>
            <HealthBadge health={derived.health} />
            {derived.reasons.length ? <span className="min-w-0">{derived.reasons.join(' · ')}</span> : null}
          </div>
        )
        : null}
      <form
        id={formId}
        className="grid grid-cols-1 gap-x-4 gap-y-4 sm:grid-cols-[12rem_1fr_11rem] sm:items-start"
        onSubmit={(e) => {
          e.preventDefault()
          save.mutate({
            id: projectId,
            fn: (c) => ({ ...(c ?? {}), healthOverride: health ? { health, note: note.trim() || undefined, until: until || null, at: new Date().toISOString() } : null }),
          }, { onSuccess: () => toast.success(health ? 'Health set' : 'Health back to derived'), onError: (err) => toast.error(storeError(err)) })
        }}
      >
        <Field label="Status">
          <Select
            value={health}
            onChange={(e) => setHealth(e.target.value as Health | '')}
            options={[{ value: '', label: 'Automatic' }, { value: 'on-track', label: 'On track' }, { value: 'at-risk', label: 'At risk' }, { value: 'off-track', label: 'Off track' }]}
          />
        </Field>
        <Field label="Why">
          <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Vendor dependency slipped two weeks" disabled={!health} />
        </Field>
        <Field label="Until" hint={expired ? 'Expired — derived health shows.' : undefined}>
          <Input type="date" value={until ?? ''} onChange={(e) => setUntil(e.target.value)} disabled={!health} />
        </Field>
      </form>
      </div>
    </SettingsCard>
  )
}

/* ─────────── estimates ─────────── */

export function EstimatesTab({ projectId }: { projectId: string }) {
  const meta = useProjectMeta(projectId)
  const save = usePatchProjectMeta()
  const planeEst = useEstimatePoints(projectId)
  const issues = usePlanIssues(projectId)
  const toast = useToast()
  const scale: EstimateScale = meta.data?.estimate ?? ESTIMATE_PRESETS.fibonacci
  const [custom, setCustom] = useState(scale.kind === 'custom' ? scale.values.join(', ') : '')
  const [days, setDays] = useState(String(meta.data?.sprintDays ?? 14))
  useEffect(() => setDays(String(meta.data?.sprintDays ?? 14)), [meta.data?.sprintDays])
  const withPlaneEstimate = (issues.data ?? []).filter((i) => i.estimate_point !== null && i.estimate_point !== undefined).length
  const write = (estimate: EstimateScale) =>
    save.mutate({ id: projectId, fn: (c) => ({ ...(c ?? {}), estimate }) }, { onSuccess: () => toast.success('Estimate scale saved'), onError: (e) => toast.error(storeError(e)) })

  return (
    <div className="space-y-4">
      <SettingsCard
        icon={<SettingsIcon.ruler />}
        title="Story points"
        source="console"
        description={
          <>
          {planeEst.data === null
            ? 'This Plane does not expose estimates through its API (the estimates routes are not registered), so the console keeps story points itself, per work item, on the scale below. Sprint capacity, burndown and velocity in points use them.'
            : planeEst.data && planeEst.data.length
            ? `Plane has an estimate with points ${planeEst.data.map((p) => p.value).join(', ')}; numeric Plane estimates are used where set, console points elsewhere.`
            : 'The console keeps story points per work item on the scale below. Sprint capacity, burndown and velocity in points use them.'}
          {withPlaneEstimate && planeEst.data === null ? ` ${withPlaneEstimate} work items carry a Plane estimate the API cannot resolve to a value.` : ''}
          </>
        }
      >
        <div className="space-y-4">
        {meta.isError ? <Notice tone="warn">{storeError(meta.error)}</Notice> : null}
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Estimate scale">
          {(Object.keys(ESTIMATE_PRESETS) as Array<keyof typeof ESTIMATE_PRESETS>).map((k) => {
            const p = ESTIMATE_PRESETS[k]
            const on = scale.kind === k
            return (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => write(p)}
                disabled={save.isPending || meta.isError}
                className={cn(
                  'rounded-lg px-3 py-2.5 text-left text-[12.5px] transition-colors disabled:cursor-not-allowed',
                  on ? 'bg-brand-500/10 text-content dark:bg-brand-500/15' : 'bg-surface-sunken text-content-muted hover:bg-surface-hover hover:text-content',
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[13px] font-semibold capitalize text-content">{k === 'tshirt' ? 'T-shirt' : k}</span>
                  {on ? <span className="flex h-5 w-5 items-center justify-center rounded-full bg-brand-600 text-white dark:bg-brand-500"><SettingsIcon.check size={12} /></span> : null}
                </div>
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {p.values.map((v, i) => (
                    <span key={v} className={cn('rounded-md px-1.5 py-0.5 font-mono text-[11px] tabular-nums', on ? 'bg-surface-raised text-content' : 'bg-surface-raised text-content-muted')}>
                      {p.labels ? `${p.labels[i]} · ${v}` : v}
                    </span>
                  ))}
                </div>
              </button>
            )
          })}
        </div>
        <form
          className="flex flex-wrap items-start gap-2 [&>button]:mt-[26px]"
          onSubmit={(e) => {
            e.preventDefault()
            const values = [...new Set(custom.split(/[\s,]+/).map(Number).filter((n) => Number.isFinite(n) && n >= 0))].sort((a, b) => a - b)
            if (!values.length) return toast.error('Enter numbers separated by commas.')
            write({ kind: 'custom', values })
          }}
        >
          <Field label="Custom scale" hint={scale.kind === 'custom' ? `In use: ${scale.values.join(', ')}` : 'Numbers separated by commas.'} className="min-w-0 flex-1 sm:max-w-sm">
            <Input value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="0.5, 1, 2, 3, 5" />
          </Field>
          <Button type="submit" size="sm" disabled={!custom.trim() || meta.isError}>Use custom</Button>
        </form>
        </div>
      </SettingsCard>
      <SettingsCard icon={<SettingsIcon.calendar />} title="Sprint length" description="Default length when starting a sprint without an end date." source="console">
        <form
          className="flex items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            const n = Math.max(1, Math.min(60, Number(days) || 14))
            save.mutate({ id: projectId, fn: (c) => ({ ...(c ?? {}), sprintDays: n }) }, { onSuccess: () => toast.success(`Sprints default to ${n} days`), onError: (er) => toast.error(storeError(er)) })
          }}
        >
          <Field label="Days">
            <Input type="number" min={1} max={60} value={days} onChange={(e) => setDays(e.target.value)} className="w-24" />
          </Field>
          <Button type="submit" size="sm" disabled={meta.isError || Number(days) === (meta.data?.sprintDays ?? 14)}>Save</Button>
        </form>
      </SettingsCard>
    </div>
  )
}

/* ─────────── notifications ─────────── */

const PREFS: Array<{ key: keyof Omit<NotificationPrefs, 'broadcast'>; label: string; hint: string }> = [
  { key: 'sprintStarted', label: 'Sprint started', hint: 'When someone starts a sprint from the console.' },
  { key: 'sprintCompleted', label: 'Sprint completed', hint: 'With the completed / carried-over count.' },
  { key: 'intakeBreached', label: 'Intake SLA breached', hint: 'When the Intake page finds a request past its triage window.' },
  { key: 'releaseShipped', label: 'Release shipped', hint: 'When a release is marked released.' },
  { key: 'releaseDue', label: 'Release due', hint: 'When an unreleased release is due within a week with open work.' },
]

export function NotificationsTab({ projectId }: { projectId: string }) {
  const meta = useProjectMeta(projectId)
  const save = usePatchProjectMeta()
  const toast = useToast()
  const prefs = meta.data?.notifications ?? {}
  const set = (patch: NotificationPrefs) =>
    save.mutate({ id: projectId, fn: (c) => ({ ...(c ?? {}), notifications: { ...(c?.notifications ?? {}), ...patch } }) }, { onError: (e) => toast.error(storeError(e)) })
  return (
    <div className="space-y-4">
      {meta.isError ? <Notice tone="warn">{storeError(meta.error)}</Notice> : null}
      <SettingsCard
        icon={<SettingsIcon.bell />}
        title="Notifications"
        description="Console notifications for this project's planning events, raised when the event happens in the console. Plane's own email notifications are set up in Plane."
        source="console"
        actions={<span className="text-[12px] tabular-nums text-content-subtle">{PREFS.filter((p) => prefs[p.key]).length} of {PREFS.length} on</span>}
        flush
      >
        <SettingRows>
        {PREFS.map((p) => (
          <SwitchRow key={p.key} title={p.label} description={p.hint} checked={!!prefs[p.key]} disabled={meta.isLoading || meta.isError} onChange={(e) => set({ [p.key]: e.target.checked })} />
        ))}
        </SettingRows>
      </SettingsCard>
        {/* Organisation-wide delivery is a broadcast — `POST /api/notifications`
            refuses it without `create notifications-broadcast` (docs/rbac.md). */}
        <Can check={CONSOLE_PERMISSIONS.notificationsBroadcast}>
          <SettingsCard icon={<SettingsIcon.megaphone />} title="Who gets them" description="Who sees this project's notifications." source="console" flush>
            <SettingRows>
              <SwitchRow title="Send to everyone in the organization" description="Off: only the person who acted sees them." checked={!!prefs.broadcast} disabled={meta.isLoading || meta.isError} onChange={(e) => set({ broadcast: e.target.checked })} />
            </SettingRows>
          </SettingsCard>
        </Can>
    </div>
  )
}
