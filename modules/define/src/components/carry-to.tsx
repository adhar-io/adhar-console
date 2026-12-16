import type { plane } from '@adhar/api-clients'
import { type NextSprint, nextSprint, nextSprintProblem } from '../data/planning-model.ts'
import { localDay } from '../data/work-time.ts'

/**
 * Where a finished sprint's unfinished work goes: another open sprint, a new
 * sprint created on the spot, or the backlog. Shared by both "Complete
 * sprint" dialogs.
 */
export interface CarryChoice {
  carryTo: string | 'backlog' | 'new'
  newSprint: NextSprint
}

export function initialCarry(cycle: plane.Cycle, targets: plane.Cycle[], allNames: string[]): CarryChoice {
  return {
    // With nothing planned next, a new sprint is the usual answer.
    carryTo: targets.find((c) => c.status === 'upcoming')?.id ?? targets[0]?.id ?? 'new',
    newSprint: nextSprint(cycle, allNames, localDay()),
  }
}

export const carryProblem = (v: CarryChoice, allNames: string[]): string | null => (v.carryTo === 'new' ? nextSprintProblem(v.newSprint, allNames, localDay()) : null)

const CONTROL = 'mt-1 block h-9 w-full rounded-lg border border-edge-default bg-surface-raised px-2 text-[13px] text-content'

export function CarryTo({ count, targets, allNames, value, onChange }: { count: number; targets: plane.Cycle[]; allNames: string[]; value: CarryChoice; onChange(v: CarryChoice): void }) {
  const problem = carryProblem(value, allNames)
  const setNew = (patch: Partial<NextSprint>) => onChange({ ...value, newSprint: { ...value.newSprint, ...patch } })
  return (
    <div className="space-y-2">
      <label className="block text-[12px] text-content-muted">
        Move {count} unfinished work item{count === 1 ? '' : 's'} to
        <select value={value.carryTo} onChange={(e) => onChange({ ...value, carryTo: e.target.value })} className={CONTROL}>
          {targets.map((t) => <option key={t.id} value={t.id}>{t.name}{t.status === 'upcoming' ? ' (next)' : t.status === 'draft' ? ' (draft)' : t.status === 'current' ? ' (active)' : ''}</option>)}
          <option value="new">A new sprint…</option>
          <option value="backlog">Backlog</option>
        </select>
      </label>
      {value.carryTo === 'new' ? (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-[minmax(0,1fr)_9.5rem_9.5rem]">
          <label className="col-span-2 block text-[12px] text-content-muted sm:col-span-1">
            Name
            <input value={value.newSprint.name} onChange={(e) => setNew({ name: e.target.value })} aria-label="New sprint name" className={CONTROL} />
          </label>
          <label className="block text-[12px] text-content-muted">
            Starts
            <input type="date" value={value.newSprint.start} onChange={(e) => setNew({ start: e.target.value })} aria-label="New sprint start" className={CONTROL} />
          </label>
          <label className="block text-[12px] text-content-muted">
            Ends
            <input type="date" value={value.newSprint.end} onChange={(e) => setNew({ end: e.target.value })} aria-label="New sprint end" className={CONTROL} />
          </label>
        </div>
      ) : null}
      <p className={problem ? 'text-[11.5px] text-rose-700 dark:text-rose-300' : 'text-[11.5px] text-content-subtle'}>
        {problem
          ?? (value.carryTo === 'new'
            ? 'The sprint is created in Plane, then the unfinished items are transferred into it in one request.'
            : value.carryTo === 'backlog'
            ? `Each item is removed from the sprint — ${count} Plane request${count === 1 ? '' : 's'}.`
            : 'Plane transfers them into that sprint in one request.')}
      </p>
    </div>
  )
}
