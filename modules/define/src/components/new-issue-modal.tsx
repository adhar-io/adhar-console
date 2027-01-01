import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button, useOptionalUser, useOverlayDismiss, useToast } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import type { plane } from '@adhar/api-clients'
import { planeError, useCreateIssue, useMembers, useProjects } from '../data/plane.ts'
import { useScopeMeta } from '../data/work-hooks.ts'
import { useEstimatePoints } from '../data/planning-plane.ts'
import { useWorkRules, viewOf } from '../data/work-rules.ts'
import { BUILTIN_TEMPLATES, KINDS, type RequiredField, storeError, type TemplateDoc, useCreateDoc, useDocs, usePutDoc, useRemoveDoc } from '../data/work-store.ts'
import { type DraftDoc, myDrafts } from '../data/item-extras.ts'
import { formatRelative } from '@adhar/utils'
import { markdownToHtml, withAttribution } from '../data/work-text.ts'
import { useAiConfigured } from '../data/ai.ts'
import { type DraftTask, draftTaskFor, newItemContext, parseDraftItem } from '../data/ai-text.ts'
import { AiNotConfigured, Grounding, SparkIcon, useAiRun } from './ai-assist.tsx'
import { IssueSearch } from './issue-search.tsx'
import { RichView } from './rich-editor.tsx'
import { memberItems } from './issue-fields.tsx'
import { ConsoleSide, IconClose, LabelChip, PickButton, Popover, PRIORITIES, PRIORITY_LABEL, PriorityIcon, StateDot } from './work-ui.tsx'

/**
 * Create a work item: templates (Bug / Story / Task / Spike + saved ones),
 * project, type, parent, every Plane property, required-field validation per
 * template, Markdown description with preview, "create another", ⌘↵.
 *
 * "Write with AI" turns a sentence or two of notes into the title and a
 * description in the shape of the chosen type — a user story with acceptance
 * criteria, a bug report with steps / expected / actual. It only fills the
 * form; nothing reaches Plane until Create, and Undo puts back what was there.
 *
 * Plane CE has no work-item types; the type is applied as the project's
 * matching label when one exists ("bug", "story"…) and said so.
 */

/** What to type for each kind of draft. */
const AI_NOTES_HINT: Record<DraftTask, string> = {
  'draft-story': 'Who needs what, and why? e.g. “finance leads want to export a month of invoices as CSV for the auditors”',
  'draft-bug': 'What went wrong, and where? e.g. “checkout button does nothing on Safari 18 after applying a coupon; console shows TypeError”',
  'draft-task': 'What needs doing? e.g. “rotate the staging database password and update the runbook”',
  'draft-spike': 'What do we need to find out? e.g. “can we move search to Postgres full-text instead of Elasticsearch?”',
}

type Defaults = Partial<Pick<plane.Issue, 'state' | 'priority' | 'assignees' | 'labels' | 'cycle' | 'module' | 'parent' | 'target_date'>>

export function NewIssueModal({
  projectId,
  defaultState,
  defaults,
  onClose,
  onCreated,
}: {
  projectId: string
  defaultState?: string
  defaults?: Defaults
  onClose(): void
  onCreated?(issue: plane.Issue): void
}) {
  const [project, setProject] = useState(projectId)
  const projects = useProjects()
  const meta = useScopeMeta([project])
  const members = useMembers()
  const create = useCreateIssue(project)
  // Plane estimates when the project exposes points; otherwise console story points (define.points).
  const planePoints = useEstimatePoints(project)
  const planeEstimates = !!planePoints.data?.length
  const rules = useWorkRules([project], meta.states)
  const user = useOptionalUser()
  const toast = useToast()
  const saved = useDocs<TemplateDoc>(KINDS.template)
  const saveTemplate = useCreateDoc<TemplateDoc>(KINDS.template)

  const templates = useMemo(
    () => [...BUILTIN_TEMPLATES, ...(saved.data ?? []).filter((t) => !t.data.projectId || t.data.projectId === project).map((t) => ({ ...t.data, id: t.id }))],
    [saved.data, project],
  )
  const [templateId, setTemplateId] = useState<string>('builtin-task')
  const template = templates.find((t) => t.id === templateId) ?? BUILTIN_TEMPLATES[2]

  const [name, setName] = useState('')
  const [desc, setDesc] = useState('')
  const [preview, setPreview] = useState(false)
  const [state, setState] = useState(defaultState ?? defaults?.state ?? '')
  const [priority, setPriority] = useState<plane.Priority>(defaults?.priority ?? 'none')
  const [assignees, setAssignees] = useState<string[]>(defaults?.assignees ?? [])
  const [labels, setLabels] = useState<string[]>(defaults?.labels ?? [])
  const [estimate, setEstimate] = useState('')
  const [start, setStart] = useState('')
  const [due, setDue] = useState(defaults?.target_date ?? '')
  const [cycle, setCycle] = useState(defaults?.cycle ?? '')
  const [module, setModule] = useState(defaults?.module ?? '')
  const [parent, setParent] = useState<{ id: string; key: string } | null>(defaults?.parent ? { id: defaults.parent, key: 'parent' } : null)
  const [another, setAnother] = useState(false)
  const [touched, setTouched] = useState(false)
  const titleRef = useRef<HTMLInputElement>(null)

  // Adhar AI drafting. `aiBefore` is the form as the person left it before the
  // first draft: it is what the AI is told, and what Undo restores.
  const aiConfigured = useAiConfigured()
  const [aiOpen, setAiOpen] = useState(false)
  const [aiNotes, setAiNotes] = useState('')
  const [aiApplied, setAiApplied] = useState(false)
  const aiBefore = useRef<{ name: string; desc: string; priority: plane.Priority } | null>(null)
  const ai = useAiRun('new-item')

  // Drafts: Plane's public API has none, so an unfinished item is kept console-side, per person.
  const draftDocs = useDocs<DraftDoc>(KINDS.draft, !!user?.email)
  const createDraft = useCreateDoc<DraftDoc>(KINDS.draft)
  const putDraft = usePutDoc<DraftDoc>(KINDS.draft)
  const removeDraft = useRemoveDoc(KINDS.draft)
  const drafts = myDrafts(draftDocs.data ?? [], user?.email)
  const [draftId, setDraftId] = useState<string | null>(null)
  const [draftsOpen, setDraftsOpen] = useState(false)
  const draftsBtn = useRef<HTMLButtonElement>(null)
  const saveDraft = () => {
    if (!user?.email || !name.trim()) return
    const data: DraftDoc = { projectId: project, owner: user.email.toLowerCase(), name: name.trim(), description_md: desc, priority, state, assignees, labels, estimate, start_date: start, target_date: due, cycle, module, templateId, updatedAt: new Date().toISOString() }
    const done = { onSuccess: () => { toast.success('Draft saved'); onClose() }, onError: (e: unknown) => toast.error(storeError(e)) }
    if (draftId) putDraft.mutate({ id: draftId, data }, done)
    else createDraft.mutate(data, done)
  }
  const loadDraft = (id: string, d: DraftDoc) => {
    setDraftId(id)
    setProject(d.projectId)
    if (d.templateId) setTemplateId(d.templateId)
    setName(d.name)
    setDesc(d.description_md ?? '')
    setPriority((d.priority as plane.Priority) ?? 'none')
    setState(d.state ?? '')
    setAssignees(d.assignees ?? [])
    setLabels(d.labels ?? [])
    setEstimate(d.estimate ?? '')
    setStart(d.start_date ?? '')
    setDue(d.target_date ?? '')
    setCycle(d.cycle ?? '')
    setModule(d.module ?? '')
    setParent(null)
    setDraftsOpen(false)
  }

  useOverlayDismiss(true, onClose)

  const states = meta.states.filter((s) => s.project === project)
  const projLabels = meta.labels.filter((l) => l.project === project)
  const cycles = meta.cycles.filter((c) => c.project === project && c.status !== 'completed')
  const modules = meta.modules.filter((m) => m.project === project)

  // Default state once the project's states arrive (or the project changes).
  useEffect(() => {
    if (state && states.some((s) => s.id === state)) return
    const d = states.find((s) => s.default)?.id ?? states[0]?.id
    if (d) setState(d)
  }, [states, state])

  // Apply a template: body, priority, matching labels.
  const applyTemplate = (id: string) => {
    setTemplateId(id)
    const t = templates.find((x) => x.id === id)
    if (!t) return
    if (t.description_md !== undefined && (!desc.trim() || templates.some((x) => x.description_md === desc))) setDesc(t.description_md ?? '')
    if (t.priority) setPriority(t.priority as plane.Priority)
    if (t.title && !name) setName(t.title)
    const names = (t.labelNames ?? []).map((n) => n.toLowerCase())
    const match = projLabels.filter((l) => names.includes(l.name.toLowerCase())).map((l) => l.id)
    if (match.length) setLabels((cur) => [...new Set([...cur, ...match])])
  }
  const typeLabel = projLabels.find((l) => (template.labelNames ?? []).map((n) => n.toLowerCase()).includes(l.name.toLowerCase()))

  const missing: RequiredField[] = (template.required ?? []).filter((f) =>
    f === 'description' ? !desc.trim() || desc.trim() === (template.description_md ?? '').trim()
      : f === 'priority' ? priority === 'none'
      : f === 'assignee' ? !assignees.length
      : f === 'estimate' ? estimate.trim() === ''
      : f === 'due' ? !due
      : f === 'labels' ? !labels.length
      : false
  )
  const canSubmit = !!name.trim() && !!state && !missing.length && !create.isPending && !ai.busy

  const aiTask = draftTaskFor(template.type)
  const skeleton = (template.description_md ?? '').trim()
  // A description that is still the untouched template is not notes.
  const ownNotes = (d: string) => (d.trim() && !templates.some((t) => (t.description_md ?? '').trim() === d.trim()) ? d : '')
  const aiContext = (from: { name: string; desc: string }) =>
    newItemContext({
      type: template.name,
      project: (() => { const p = projects.data?.find((x) => x.id === project); return p ? `${p.identifier} · ${p.name}` : undefined })(),
      template: skeleton,
      title: from.name,
      notes: ownNotes(from.desc),
      parent: parent && parent.key !== 'parent' ? parent.key : undefined,
      epic: modules.find((m) => m.id === module)?.name,
      sprint: cycles.find((c) => c.id === cycle)?.name,
      labels: labels.map((id) => projLabels.find((l) => l.id === id)?.name ?? '').filter(Boolean),
    })
  const aiFrom = aiBefore.current ?? { name, desc }
  const aiCan = !ai.busy && (!!aiNotes.trim() || !!aiFrom.name.trim() || !!ownNotes(aiFrom.desc))
  const startAi = () => {
    if (!aiCan) return
    aiBefore.current ??= { name, desc, priority }
    setPreview(false)
    void ai.run(aiTask, aiNotes, aiContext(aiBefore.current))
  }
  const undoAi = () => {
    const b = aiBefore.current
    if (!b) return
    setName(b.name)
    setDesc(b.desc)
    setPriority(b.priority)
    aiBefore.current = null
    setAiApplied(false)
  }
  // The draft fills the form as it streams. A title the person typed is kept;
  // a priority they chose (anything but none or the template's own) is too.
  useEffect(() => {
    const b = aiBefore.current
    if (!b || !ai.reply) return
    const d = parseDraftItem(ai.reply)
    if (d.title && !b.name.trim()) setName(d.title)
    if (d.body) {
      setDesc(d.body)
      setAiApplied(true)
    }
    if (d.priority && !ai.busy && (b.priority === 'none' || b.priority === template.priority)) setPriority(d.priority)
  }, [ai.reply, ai.busy])
  useEffect(() => {
    if (ai.error) toast.error('Adhar AI could not write the draft', { description: ai.error })
  }, [ai.error])

  const reset = () => {
    setName('')
    setDesc(template.description_md ?? '')
    setEstimate('')
    setTouched(false)
    setAiNotes('')
    setAiApplied(false)
    aiBefore.current = null
    titleRef.current?.focus()
  }

  const submit = () => {
    setTouched(true)
    if (!canSubmit) return
    const html = desc.trim() ? markdownToHtml(desc) : ''
    const body: Partial<plane.Issue> = {
      name: name.trim(),
      state,
      priority,
      assignees,
      labels,
      description_html: withAttribution(html, user, 'created via Adhar console'),
      estimate_point: planeEstimates && estimate.trim() !== '' ? Number(estimate) : null,
      start_date: start || null,
      target_date: due || null,
      cycle: cycle || null,
      module: module || null,
      parent: parent?.id ?? null,
    }
    create.mutate(body, {
      onSuccess: (issue) => {
        const pts = estimate.trim() === '' ? null : Number(estimate)
        if (!planeEstimates && pts !== null && Number.isFinite(pts)) rules.setPoints({ id: issue.id, project }, pts).catch((e) => toast.error(storeError(e)))
        rules.automate('created', undefined, viewOf({ ...issue, project }))
        const p = projects.data?.find((x) => x.id === project)
        toast.success(`Created ${p ? `${p.identifier}-${issue.sequence_id}` : issue.name}`)
        if (draftId) {
          removeDraft.mutate(draftId)
          setDraftId(null)
        }
        onCreated?.(issue)
        if (another) reset()
        else onClose()
      },
      onError: (e) => toast.error(planeError(e, "Couldn't create the work item.")),
    })
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault()
        // In the AI notes box ⌘↵ asks for the draft; it must not also create the item.
        if ((e.target as HTMLElement | null)?.dataset?.aiNotes) return
        submit()
      }
    }
    globalThis.addEventListener('keydown', onKey)
    return () => globalThis.removeEventListener('keydown', onKey)
  })

  const field = 'h-9 w-full rounded-md border border-edge-default bg-surface-raised px-2 text-[13px] text-content focus:border-brand-400 focus:outline-none'
  const req = (f: RequiredField) => (template.required ?? []).includes(f)
  const bad = (f: RequiredField) => touched && missing.includes(f)

  if (typeof document === 'undefined') return null
  return createPortal(
    <div className="fixed inset-0 z-60 flex items-end justify-center sm:items-start sm:px-4 sm:py-8" role="dialog" aria-modal="true" aria-label="New work item">
      <button type="button" aria-label="Close" onClick={onClose} className="absolute inset-0 bg-scrim/40 backdrop-blur-[2px]" />
      <form onSubmit={(e) => { e.preventDefault(); submit() }} className="relative flex max-h-[95dvh] w-full max-w-3xl flex-col overflow-hidden rounded-t-2xl border border-edge-default bg-surface-raised shadow-2xl sm:rounded-2xl">
        <header className="flex flex-wrap items-center gap-2 border-b border-edge-subtle px-5 py-3">
          <select value={project} onChange={(e) => { setProject(e.target.value); setState(''); setLabels([]); setCycle(''); setModule(''); setParent(null) }} aria-label="Project" className="h-8 max-w-[12rem] rounded-md border border-edge-default bg-surface-raised px-2 text-[12.5px] font-medium">
            {(projects.data ?? []).map((p) => <option key={p.id} value={p.id}>{p.identifier} · {p.name}</option>)}
          </select>
          <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="Template">
            {templates.map((t) => (
              <button key={t.id} type="button" role="radio" aria-checked={templateId === t.id} onClick={() => applyTemplate(t.id)} className={cn('rounded-full border px-2.5 py-0.5 text-[12px] font-medium', templateId === t.id ? 'border-transparent bg-brand-500/10 text-brand-800 dark:bg-brand-500/15 dark:text-brand-200' : 'border-edge-default text-content-muted hover:text-content')}>
                {t.name}
              </button>
            ))}
          </div>
          {drafts.length ? (
            <>
              <button ref={draftsBtn} type="button" aria-haspopup="menu" aria-expanded={draftsOpen} onClick={() => setDraftsOpen((o) => !o)} className="ml-auto h-8 rounded-md px-2 text-[12px] font-medium text-content-muted hover:bg-surface-sunken hover:text-content">
                Drafts · {drafts.length}
              </button>
              <Popover anchor={draftsBtn} open={draftsOpen} onClose={() => setDraftsOpen(false)} width={320} align="end">
                <ul className="max-h-72 overflow-y-auto py-1">
                  {drafts.map((d) => (
                    <li key={d.id} className="group flex items-center gap-1 px-1">
                      <button type="button" onClick={() => loadDraft(d.id, d.data)} className={cn('min-w-0 flex-1 rounded-md px-2 py-1.5 text-left hover:bg-surface-sunken', draftId === d.id && 'bg-surface-sunken')}>
                        <span className="block truncate text-[13px] text-content">{d.data.name}</span>
                        <span className="block truncate text-[11px] text-content-subtle">{(projects.data ?? []).find((p) => p.id === d.data.projectId)?.identifier ?? 'Project'} · saved {formatRelative(d.data.updatedAt)}</span>
                      </button>
                      <button type="button" aria-label={`Discard draft ${d.data.name}`} onClick={() => removeDraft.mutate(d.id, { onSuccess: () => { if (draftId === d.id) setDraftId(null) }, onError: (e) => toast.error(storeError(e)) })} className="flex h-7 w-7 items-center justify-center rounded-md text-content-subtle hover:bg-surface-sunken hover:text-rose-600">×</button>
                    </li>
                  ))}
                </ul>
              </Popover>
            </>
          ) : null}
          <button type="button" onClick={onClose} aria-label="Close" className={cn(drafts.length ? '' : 'ml-auto', 'flex h-8 w-8 items-center justify-center rounded-md text-content-subtle hover:bg-surface-sunken hover:text-content')}><IconClose /></button>
        </header>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <input ref={titleRef} autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Title" aria-label="Title" aria-invalid={touched && !name.trim()} className={cn('block w-full border-0 bg-transparent px-0 text-lg font-semibold text-content placeholder:text-content-subtle focus:outline-none', touched && !name.trim() ? 'placeholder:text-rose-500' : '')} />
          <div className={cn('rounded-lg border', bad('description') ? 'border-rose-400' : 'border-edge-default')}>
            <div className="flex items-center gap-1 border-b border-edge-subtle px-2 pt-1">
              <button type="button" onClick={() => setPreview(false)} className={cn('px-2 pb-1 text-[11.5px] font-medium', !preview ? 'text-content' : 'text-content-subtle')}>Write</button>
              <button type="button" onClick={() => setPreview(true)} className={cn('px-2 pb-1 text-[11.5px] font-medium', preview ? 'text-content' : 'text-content-subtle')}>Preview</button>
              <button type="button" onClick={() => setAiOpen((o) => !o)} aria-expanded={aiOpen} className={cn('mb-1 ml-auto inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11.5px] font-medium text-brand-700 hover:bg-brand-500/10 dark:text-brand-300 dark:hover:bg-brand-500/10', aiOpen && 'bg-brand-500/10 dark:bg-brand-500/10')}>
                <SparkIcon size={12} /> Write with AI
              </button>
              <span className="pb-1 pl-1 text-[11px] text-content-subtle">Markdown{req('description') ? ' · required' : ''}</span>
            </div>
            {aiOpen ? (
              <div className="space-y-2 border-b border-edge-subtle bg-surface-sunken/40 px-3 py-2.5">
                {aiConfigured === false ? <AiNotConfigured /> : (
                  <>
                    <textarea
                      autoFocus
                      data-ai-notes="1"
                      rows={2}
                      value={aiNotes}
                      onChange={(e) => setAiNotes(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                          e.preventDefault()
                          startAi()
                        }
                      }}
                      placeholder={AI_NOTES_HINT[aiTask]}
                      aria-label="Notes for Adhar AI"
                      className="block w-full resize-y rounded-md border border-edge-default bg-surface-raised px-2.5 py-1.5 text-[13px] text-content placeholder:text-content-subtle focus:border-brand-400 focus:outline-none"
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="min-w-0 flex-1 text-[11.5px] text-content-muted">
                        Writes the title and description as a <strong className="font-semibold text-content">{template.name}</strong>. Nothing is saved until you press Create.
                      </p>
                      {aiApplied && !ai.busy ? <Button size="sm" variant="ghost" type="button" onClick={undoAi}>Undo</Button> : null}
                      <Button size="sm" type="button" loading={ai.busy} disabled={!aiCan || aiConfigured !== true} leading={ai.busy ? undefined : <SparkIcon />} onClick={startAi}>
                        {ai.busy ? 'Writing…' : aiApplied ? 'Regenerate' : 'Generate'}
                      </Button>
                    </div>
                    <Grounding context={aiContext(aiFrom)} />
                  </>
                )}
              </div>
            ) : null}
            {preview ? <RichView html={markdownToHtml(desc) || '<p>Nothing to preview.</p>'} className="min-h-32 px-3 py-2" /> : (
              <textarea value={desc} onChange={(e) => setDesc(e.target.value)} readOnly={ai.busy} aria-busy={ai.busy} rows={aiApplied ? 12 : 7} placeholder="Description…" aria-label="Description" className="block w-full resize-y bg-transparent px-3 py-2 font-mono text-[12.5px] text-content placeholder:font-sans placeholder:text-content-subtle focus:outline-none" />
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field label="Status">
              <select value={state} onChange={(e) => setState(e.target.value)} className={field} aria-label="Status">
                {states.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </Field>
            <Field label="Priority" required={req('priority')} invalid={bad('priority')}>
              <PickButton items={PRIORITIES.map((p) => ({ id: p, label: PRIORITY_LABEL[p], icon: <PriorityIcon priority={p} /> }))} selected={[priority]} onPick={(p) => setPriority(p as plane.Priority)} className={cn(field, 'flex items-center gap-2 text-left')} width={200}>
                <PriorityIcon priority={priority} /> {PRIORITY_LABEL[priority]}
              </PickButton>
            </Field>
            <Field label="Assignees" required={req('assignee')} invalid={bad('assignee')}>
              <PickButton items={memberItems(members.data ?? [])} selected={assignees} multi onPick={(id) => setAssignees((a) => (a.includes(id) ? a.filter((x) => x !== id) : [...a, id]))} className={cn(field, 'truncate text-left')}>
                {assignees.length ? `${assignees.length} assignee${assignees.length === 1 ? '' : 's'}` : <span className="text-content-subtle">Unassigned</span>}
              </PickButton>
            </Field>
            <Field label="Labels" required={req('labels')} invalid={bad('labels')}>
              <PickButton items={projLabels.map((l) => ({ id: l.id, label: l.name, icon: <span className="h-2 w-2 rounded-full" style={{ backgroundColor: l.color }} /> }))} selected={labels} multi onPick={(id) => setLabels((a) => (a.includes(id) ? a.filter((x) => x !== id) : [...a, id]))} className={cn(field, 'flex items-center gap-1 overflow-hidden text-left')}>
                {labels.length ? labels.slice(0, 2).map((id) => { const l = projLabels.find((x) => x.id === id); return l ? <LabelChip key={id} label={l} /> : null }) : <span className="text-content-subtle">None</span>}
                {labels.length > 2 ? <span className="text-[11px] text-content-subtle">+{labels.length - 2}</span> : null}
              </PickButton>
            </Field>
            <Field label="Estimate" required={req('estimate')} invalid={bad('estimate')}>
              <input inputMode="decimal" value={estimate} onChange={(e) => setEstimate(e.target.value)} placeholder={planeEstimates ? 'Plane points' : 'Story points (console)'} className={field} aria-label="Estimate" />
            </Field>
            <Field label="Start">
              <input type="date" value={start} onChange={(e) => setStart(e.target.value)} className={field} aria-label="Start date" />
            </Field>
            <Field label="Due" required={req('due')} invalid={bad('due')}>
              <input type="date" value={due} onChange={(e) => setDue(e.target.value)} className={field} aria-label="Due date" />
            </Field>
            <Field label="Sprint">
              <select value={cycle} onChange={(e) => setCycle(e.target.value)} className={field} aria-label="Sprint">
                <option value="">Backlog (no sprint)</option>
                {cycles.map((c) => <option key={c.id} value={c.id}>{c.name} · {c.status}</option>)}
              </select>
            </Field>
            <Field label="Epic">
              <select value={module} onChange={(e) => setModule(e.target.value)} className={field} aria-label="Epic">
                <option value="">None</option>
                {modules.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
              </select>
            </Field>
          </div>
          <Field label="Parent">
            {parent ? (
              <div className="flex items-center gap-2 text-[13px]">
                <span className="font-mono text-[12px] text-content">{parent.key}</span>
                <button type="button" onClick={() => setParent(null)} className="text-[12px] text-content-subtle hover:text-rose-600">Remove</button>
              </div>
            ) : (
              <IssueSearch project={project} placeholder="Make this a sub-task of… (title or KEY-123)" onPick={(h) => setParent({ id: h.id, key: `${h.project__identifier}-${h.sequence_id} ${h.name}` })} />
            )}
          </Field>
          <p className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-content-subtle">
            <StateDot state={states.find((s) => s.id === state)} />
            Type <strong className="text-content-muted">{template.name}</strong>
            {template.type !== 'custom' ? (typeLabel ? <> — tagged with the project's “{typeLabel.name}” label (Plane CE has no work-item types).</> : <> — no matching label in this project, so the type isn't recorded in Plane.</>) : null}
          </p>
        </div>

        <footer className="flex flex-wrap items-center gap-2 border-t border-edge-subtle bg-surface-sunken/60 px-5 py-3">
          {touched && missing.length ? <span className="text-[12px] text-rose-700 dark:text-rose-300">Required by {template.name}: {missing.join(', ')}</span> : (
            <label className="flex items-center gap-1.5 text-[12px] text-content-muted">
              <input type="checkbox" checked={another} onChange={(e) => setAnother(e.target.checked)} className="accent-brand-600" /> Create another
            </label>
          )}
          <button
            type="button"
            className="text-[12px] text-content-subtle hover:text-content"
            title="Save the current body, priority and labels as a template for this project (console-side)"
            onClick={() => {
              const tname = globalThis.prompt?.('Template name')
              if (!tname?.trim()) return
              saveTemplate.mutate({
                name: tname.trim(),
                type: 'custom',
                projectId: project,
                description_md: desc,
                priority,
                labelNames: labels.map((id) => projLabels.find((l) => l.id === id)?.name ?? '').filter(Boolean),
                required: [],
              }, { onSuccess: () => toast.success(`Saved template “${tname.trim()}”`), onError: (e) => toast.error(storeError(e)) })
            }}
          >
            Save as template <ConsoleSide />
          </button>
          <div className="ml-auto flex items-center gap-2">
            <Button size="sm" variant="ghost" type="button" onClick={onClose}>Cancel</Button>
            {user?.email ? <Button size="sm" type="button" onClick={saveDraft} disabled={!name.trim()} loading={createDraft.isPending || putDraft.isPending} title="Keep this for later. Drafts are yours and stay in the console until you create the item.">{draftId ? 'Update draft' : 'Save draft'}</Button> : null}
            <Button size="sm" variant="primary" type="submit" loading={create.isPending} disabled={!name.trim() || !state}>Create <span className="ml-1 hidden text-[10px] opacity-75 sm:inline">⌘↵</span></Button>
          </div>
        </footer>
      </form>
    </div>,
    document.body,
  )
}

function Field({ label, children, required, invalid }: { label: string; children: React.ReactNode; required?: boolean; invalid?: boolean }) {
  return (
    <div>
      <span className={cn('mb-1 block text-[11px] font-semibold uppercase tracking-wider', invalid ? 'text-rose-600' : 'text-content-subtle')}>
        {label}{required ? ' *' : ''}
      </span>
      {children}
    </div>
  )
}
