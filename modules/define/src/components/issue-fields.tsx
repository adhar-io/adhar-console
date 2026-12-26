import { useRef, useState } from 'react'
import { useToast } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import type { plane } from '@adhar/api-clients'
import { memberDisplayName, planeError } from '../data/plane.ts'
import { useMoveWork, usePatchWork, useSetEstimate, type WorkItem } from '../data/work-hooks.ts'
import { isOverdue } from '../data/work-board.ts'
import { effectivePoints, type WorkRules, useWorkRulesCtx, viewOf } from '../data/work-rules.ts'
import { storeError } from '../data/work-store.ts'
import { Avatar, AvatarStack, LabelChip, PickButton, type PickItem, PRIORITIES, PRIORITY_LABEL, PriorityIcon, StateDot } from './work-ui.tsx'

/**
 * Inline editors for one work item's properties — used by the spreadsheet
 * cells, the board cards' quick menu and the drawer's properties panel.
 * Each saves straight to Plane (optimistic, rolled back with a toast on error).
 */

export interface FieldData {
  states: plane.State[]
  labels: plane.Label[]
  cycles: plane.Cycle[]
  modules: plane.Module[]
  members: plane.Member[]
  stateById: Map<string, plane.State>
  labelById: Map<string, plane.Label>
  memberById: Map<string, plane.Member>
  cycleById: Map<string, plane.Cycle>
  moduleById: Map<string, plane.Module>
}

/**
 * Saves straight to Plane, applying the project's console-side workflow rules
 * (blocked moves toast the reason) and running its automation once after a
 * successful write — both from Agent B's planning store, via WorkRulesProvider.
 */
export function useItemEditor(override?: WorkRules | null) {
  const patch = usePatchWork()
  const move = useMoveWork()
  const est = useSetEstimate()
  const toast = useToast()
  const ctx = useWorkRulesCtx()
  const rules = override ?? ctx
  return {
    rules,
    pending: patch.isPending || move.isPending || est.isPending,
    patch: (item: WorkItem, p: Record<string, unknown>, ok?: string) => {
      if (typeof p.state === 'string' && rules) {
        const c = rules.check({ ...item, assignees: (p.assignees as string[] | undefined) ?? item.assignees }, p.state)
        if (!c.ok) {
          toast.error(c.reason, { description: 'Workflow rule (enforced by the console)' })
          return
        }
      }
      patch.mutate({ projectId: item.project, id: item.id, patch: p }, {
        onSuccess: () => {
          if (ok) toast.success(ok)
          rules?.automate('updated', viewOf(item), viewOf({ ...item, ...(p as Partial<WorkItem>) }))
        },
        onError: (e) => toast.error(planeError(e, "Couldn't save the change.")),
      })
    },
    move: (item: WorkItem, to: { cycle?: string | null; module?: string | null }, ok?: string) =>
      move.mutate({ projectId: item.project, item, ...to }, {
        onSuccess: () => ok && toast.success(ok),
        onError: (e) => toast.error(planeError(e, "Couldn't move the item.")),
      }),
    /** Plane's estimate when the item has a readable one; otherwise console story points. */
    estimate: (item: WorkItem, value: number | null) => {
      if (typeof item.estimate_point === 'number' || !rules) {
        est.mutate({ projectId: item.project, item, value }, { onError: (e) => toast.error(planeError(e, "Couldn't set the estimate.")) })
        return
      }
      rules.setPoints(item, value).catch((e) => toast.error(storeError(e)))
    },
  }
}

const cell = 'flex h-7 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-[12.5px] hover:bg-surface-sunken focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-400'

export function StateField({ item, data, edit, openSignal, showName = true }: { item: WorkItem; data: FieldData; edit: ReturnType<typeof useItemEditor>; openSignal?: number; showName?: boolean }) {
  const st = data.stateById.get(item.state)
  const own = data.states.filter((s) => s.project === item.project)
  const items: PickItem[] = own.map((s) => ({ id: s.id, label: s.name, hint: s.group, icon: <StateDot state={s} /> }))
  return (
    <PickButton items={items} selected={[item.state]} onPick={(id) => id !== item.state && edit.patch(item, { state: id })} className={cell} title="Change state (s)" openSignal={openSignal} placeholder="Move to…">
      <StateDot state={st} />
      {showName ? <span className="truncate">{st?.name ?? '—'}</span> : null}
    </PickButton>
  )
}

export function PriorityField({ item, edit, showName = true, openSignal }: { item: WorkItem; edit: ReturnType<typeof useItemEditor>; showName?: boolean; openSignal?: number }) {
  const items: PickItem[] = PRIORITIES.map((p) => ({ id: p, label: PRIORITY_LABEL[p], icon: <PriorityIcon priority={p} /> }))
  return (
    <PickButton items={items} selected={[item.priority]} onPick={(p) => p !== item.priority && edit.patch(item, { priority: p })} className={cell} title="Priority" width={200} openSignal={openSignal}>
      <PriorityIcon priority={item.priority} />
      {showName ? <span className={cn('truncate', item.priority === 'none' ? 'text-content-subtle' : '')}>{PRIORITY_LABEL[item.priority]}</span> : null}
    </PickButton>
  )
}

export function memberItems(members: plane.Member[]): PickItem[] {
  return members.map((m) => ({ id: m.member?.id ?? m.id, label: memberDisplayName(m), keywords: m.member?.email ?? m.email, icon: <Avatar member={m} size={18} /> }))
}

export function AssigneesField({ item, data, edit, openSignal, compact }: { item: WorkItem; data: FieldData; edit: ReturnType<typeof useItemEditor>; openSignal?: number; compact?: boolean }) {
  const people = item.assignees.map((id) => data.memberById.get(id)).filter(Boolean) as plane.Member[]
  return (
    <PickButton
      items={memberItems(data.members)}
      selected={item.assignees}
      multi
      onPick={(id) => edit.patch(item, { assignees: item.assignees.includes(id) ? item.assignees.filter((x) => x !== id) : [...item.assignees, id] })}
      className={cell}
      title="Assignees (a)"
      openSignal={openSignal}
      placeholder="Assign…"
    >
      {people.length ? (
        <>
          <AvatarStack members={people} max={compact ? 2 : 3} size={20} />
          {!compact && people.length === 1 ? <span className="truncate">{memberDisplayName(people[0])}</span> : null}
        </>
      ) : <span className="text-content-subtle">Unassigned</span>}
    </PickButton>
  )
}

export function LabelsField({ item, data, edit }: { item: WorkItem; data: FieldData; edit: ReturnType<typeof useItemEditor> }) {
  const own = data.labels.filter((l) => l.project === item.project)
  const chosen = item.labels.map((id) => data.labelById.get(id)).filter(Boolean) as plane.Label[]
  return (
    <PickButton
      items={own.map((l) => ({ id: l.id, label: l.name, icon: <span className="h-2 w-2 rounded-full" style={{ backgroundColor: l.color }} /> }))}
      selected={item.labels}
      multi
      onPick={(id) => edit.patch(item, { labels: item.labels.includes(id) ? item.labels.filter((x) => x !== id) : [...item.labels, id] })}
      className={cn(cell, 'overflow-hidden')}
      title="Labels"
      placeholder="Label…"
    >
      {chosen.length ? (
        <span className="flex min-w-0 items-center gap-1 overflow-hidden">
          {chosen.slice(0, 2).map((l) => <LabelChip key={l.id} label={l} />)}
          {chosen.length > 2 ? <span className="text-[11px] text-content-subtle">+{chosen.length - 2}</span> : null}
        </span>
      ) : <span className="text-content-subtle">—</span>}
    </PickButton>
  )
}

export function SprintField({ item, data, edit, lite }: { item: WorkItem; data: FieldData; edit: ReturnType<typeof useItemEditor>; lite?: boolean }) {
  const own = data.cycles.filter((c) => c.project === item.project && c.status !== 'completed')
  const cur = item.cycle ? data.cycleById.get(item.cycle) : undefined
  const items: PickItem[] = [{ id: '_none', label: 'No sprint' }, ...own.map((c) => ({ id: c.id, label: c.name, hint: c.status }))]
  return (
    <PickButton items={items} selected={[item.cycle ?? '_none']} onPick={(id) => edit.move(item, { cycle: id === '_none' ? null : id })} className={cell} title={lite ? 'Sprint membership is not loaded for cross-project rows' : 'Sprint (Plane cycle)'} disabled={lite} placeholder="Sprint…">
      {cur ? <span className="truncate">{cur.name}</span> : <span className="text-content-subtle">{lite ? 'n/a' : '—'}</span>}
    </PickButton>
  )
}

export function EpicField({ item, data, edit, lite }: { item: WorkItem; data: FieldData; edit: ReturnType<typeof useItemEditor>; lite?: boolean }) {
  const own = data.modules.filter((m) => m.project === item.project)
  const cur = item.module ? data.moduleById.get(item.module) : undefined
  const items: PickItem[] = [{ id: '_none', label: 'No epic' }, ...own.map((m) => ({ id: m.id, label: m.name, hint: m.status }))]
  return (
    <PickButton items={items} selected={[item.module ?? '_none']} onPick={(id) => edit.move(item, { module: id === '_none' ? null : id })} className={cell} title={lite ? 'Epic membership is not loaded for cross-project rows' : 'Epic (Plane module)'} disabled={lite} placeholder="Epic…">
      {cur ? <span className="truncate">{cur.name}</span> : <span className="text-content-subtle">{lite ? 'n/a' : '—'}</span>}
    </PickButton>
  )
}

export function EstimateField({ item, edit }: { item: WorkItem; edit: ReturnType<typeof useItemEditor> }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const pts = effectivePoints(item, edit.rules)
  if (editing) {
    return (
      <input
        autoFocus
        inputMode="decimal"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => setEditing(false)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') setEditing(false)
          if (e.key === 'Enter') {
            const v = draft.trim() === '' ? null : Number(draft)
            if (v === null || Number.isFinite(v)) edit.estimate(item, v)
            setEditing(false)
          }
        }}
        aria-label="Estimate"
        className="h-7 w-full rounded-md border border-brand-400 bg-surface-raised px-1.5 text-right text-[12.5px] tabular-nums focus:outline-none"
      />
    )
  }
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation()
        setDraft(pts.value != null ? String(pts.value) : '')
        setEditing(true)
      }}
      title={pts.source === 'plane' ? 'Plane estimate' : "Story points (console-side — this Plane build's API doesn't expose estimate points)"}
      className={cn(cell, 'justify-end gap-1 tabular-nums')}
    >
      {pts.value != null ? pts.value : <span className="text-content-subtle">—</span>}
      {pts.source === 'console' ? <span className="text-[9px] font-semibold uppercase text-violet-600 dark:text-violet-300" aria-label="console-side">pts</span> : null}
    </button>
  )
}

/** A whole `yyyy-mm-dd` date — not the half-typed value a date input reports mid-entry. */
const FULL_DATE = /^(19|20|21)\d{2}-\d{2}-\d{2}$/

/**
 * Start / due date cell. A click opens the browser's date picker.
 *
 * This used to lay a transparent `<input type=date>` over the label. A click
 * on a date input's text only focuses its (invisible) month/day/year
 * segments — Chrome opens the calendar from the input's own icon alone — so
 * clicking the cell appeared to do nothing and the date could not be changed.
 * Now the cell is a button that calls `showPicker()`, the input is kept
 * hidden under it only to anchor the calendar, and a change is saved once it
 * is a whole date that keeps start ≤ due (Plane rejects the reverse).
 */
export function DateField({ item, field, edit, groupOf }: { item: WorkItem; field: 'start_date' | 'target_date'; edit: ReturnType<typeof useItemEditor>; groupOf?: string }) {
  const ref = useRef<HTMLInputElement>(null)
  const toast = useToast()
  const v = item[field]?.slice(0, 10) ?? ''
  const label = field === 'target_date' ? 'Due date' : 'Start date'
  const overdue = field === 'target_date' && isOverdue(v, groupOf)

  const open = () => {
    const el = ref.current
    if (!el) return
    try {
      el.showPicker()
    } catch {
      // Older browsers: focusing the input is the best they offer.
      el.focus()
      el.click()
    }
  }
  const save = (next: string) => {
    if (next === v) return
    if (next && !FULL_DATE.test(next)) return
    const start = field === 'start_date' ? next : item.start_date?.slice(0, 10)
    const due = field === 'target_date' ? next : item.target_date?.slice(0, 10)
    if (start && due && start > due) {
      toast.error(field === 'target_date' ? 'The due date is before the start date.' : 'The start date is after the due date.', {
        description: `Start ${fmtDay(start)} · due ${fmtDay(due)}. Change the other date first.`,
      })
      return
    }
    edit.patch(item, { [field]: next || null })
  }

  return (
    <span className="group/date relative flex w-full items-center" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        onClick={open}
        title={v ? `${label}: ${fmtDay(v)} — click to change` : `Set ${label.toLowerCase()}`}
        aria-label={v ? `${label}, ${fmtDay(v)}. Change` : `Set ${label.toLowerCase()}`}
        className={cn(cell, 'min-w-0')}
      >
        <IconCalendarSmall className={cn('shrink-0', v ? (overdue ? 'text-rose-500' : 'text-content-subtle') : 'text-content-subtle/70')} />
        <span className={cn('truncate tabular-nums', !v ? 'text-content-subtle' : overdue ? 'font-medium text-rose-600 dark:text-rose-400' : '')}>
          {v ? fmtDay(v) : '—'}
        </span>
      </button>
      {v
        ? (
          <button
            type="button"
            onClick={() => save('')}
            aria-label={`Clear ${label.toLowerCase()}`}
            title={`Clear ${label.toLowerCase()}`}
            className="absolute right-1 flex h-5 w-5 items-center justify-center rounded bg-surface-sunken text-content-subtle opacity-0 transition-opacity hover:bg-surface-hover hover:text-content focus-visible:opacity-100 group-hover/date:opacity-100"
          >
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden><path d="M18 6 6 18M6 6l12 12" /></svg>
          </button>
        )
        : null}
      {/* Anchors the picker under the cell; never clicked or tabbed to directly. */}
      <input
        ref={ref}
        type="date"
        tabIndex={-1}
        aria-hidden
        value={v}
        min={field === 'target_date' ? item.start_date?.slice(0, 10) || undefined : undefined}
        max={field === 'start_date' ? item.target_date?.slice(0, 10) || undefined : undefined}
        onChange={(e) => save(e.target.value)}
        className="pointer-events-none absolute bottom-0 left-0 h-0 w-full opacity-0"
      />
    </span>
  )
}

function fmtDay(iso: string): string {
  const d = new Date(`${iso.slice(0, 10)}T00:00:00`)
  if (Number.isNaN(d.getTime())) return iso
  // The year only when it is not obvious: more than ~6 months from today.
  const near = Math.abs(d.getTime() - Date.now()) < 183 * 86_400_000
  return d.toLocaleDateString(undefined, near ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' })
}

function IconCalendarSmall({ className }: { className?: string }) {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden className={className}>
      <rect x="3" y="5" width="18" height="16" rx="2" />
      <path d="M16 3v4M8 3v4M3 11h18" />
    </svg>
  )
}
