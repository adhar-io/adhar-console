import { useMemo, useState } from 'react'
import { Button } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import type { plane } from '@adhar/api-clients'
import { byDueDay, monthGrid, monthOf, moveToDay, shiftMonth } from '../data/planning-calendar.ts'

/**
 * Month calendar of work items by due date. Drag an item to another day to
 * reschedule it (its start moves with it); click to open it. Keyboard: focus
 * an item and use ← / → to move it a day.
 */

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const MAX_PER_DAY = 4

export function RoadmapCalendar({ issues, today, keyOf, onOpen, onMove }: {
  issues: plane.PlanIssue[]
  today: string
  keyOf(i: plane.PlanIssue): string
  onOpen(i: plane.PlanIssue): void
  onMove(i: plane.PlanIssue, dates: { start_date: string | null; target_date: string | null }): void
}) {
  const [month, setMonth] = useState(monthOf(today))
  const [dragId, setDragId] = useState<string | null>(null)
  const [over, setOver] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  const grid = useMemo(() => monthGrid(month), [month])
  const { days, undated } = useMemo(() => byDueDay(issues.filter((i) => i.state_group !== 'cancelled')), [issues])
  const byId = useMemo(() => new Map(issues.map((i) => [i.id, i])), [issues])
  const drop = (day: string) => {
    const it = dragId ? byId.get(dragId) : undefined
    setDragId(null)
    setOver(null)
    const next = it ? moveToDay(it, day) : null
    if (it && next) onMove(it, next)
  }
  const nudge = (i: plane.PlanIssue, by: number) => {
    const cur = (i.target_date ?? i.start_date ?? '').slice(0, 10)
    if (!cur) return
    const day = new Date(Date.parse(`${cur}T00:00:00Z`) + by * 86_400_000).toISOString().slice(0, 10)
    const next = moveToDay(i, day)
    if (next) onMove(i, next)
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="inline-flex items-center rounded-lg border border-edge-default bg-surface-raised">
          <button type="button" aria-label="Previous month" className="px-2.5 py-1.5 text-content-muted hover:text-content" onClick={() => setMonth(shiftMonth(month, -1))}>‹</button>
          <span className="min-w-36 px-1 text-center text-[13px] font-semibold text-content" aria-live="polite">{grid.label}</span>
          <button type="button" aria-label="Next month" className="px-2.5 py-1.5 text-content-muted hover:text-content" onClick={() => setMonth(shiftMonth(month, 1))}>›</button>
        </div>
        {month !== monthOf(today) ? <Button size="sm" variant="ghost" onClick={() => setMonth(monthOf(today))}>This month</Button> : null}
        {undated ? <span className="ml-auto text-[12px] text-content-muted">{undated} work item{undated === 1 ? ' has' : 's have'} no date — schedule {undated === 1 ? 'it' : 'them'} on the timeline.</span> : null}
      </div>
      <div className="overflow-x-auto rounded-xl border border-edge-default bg-surface-raised">
        <div className="min-w-[720px]" role="grid" aria-label={grid.label}>
          <div className="grid grid-cols-7 border-b border-edge-default" role="row">
            {WEEKDAYS.map((d) => <div key={d} role="columnheader" className="px-2 py-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-content-subtle">{d}</div>)}
          </div>
          {grid.weeks.map((week) => (
            <div key={week[0]} className="grid grid-cols-7 border-b border-edge-subtle last:border-b-0" role="row">
              {week.map((day) => {
                const list = days.get(day) ?? []
                const inMonth = monthOf(day) === month
                const open = expanded === day
                const shown = open ? list : list.slice(0, MAX_PER_DAY)
                return (
                  <div
                    key={day}
                    role="gridcell"
                    onDragOver={(e) => {
                      if (!dragId) return
                      e.preventDefault()
                      if (over !== day) setOver(day)
                    }}
                    onDragLeave={() => over === day && setOver(null)}
                    onDrop={(e) => {
                      e.preventDefault()
                      drop(day)
                    }}
                    className={cn('min-h-28 space-y-1 border-r border-edge-subtle p-1.5 last:border-r-0', !inMonth && 'bg-surface-sunken/50', over === day && 'bg-brand-500/10')}
                  >
                    <div className="flex justify-end">
                      <span className={cn('flex h-6 min-w-6 items-center justify-center rounded-full px-1 text-[11px] tabular-nums', day === today ? 'bg-brand-600 font-semibold text-white' : inMonth ? 'text-content-muted' : 'text-content-subtle')}>{Number(day.slice(8))}</span>
                    </div>
                    {shown.map((i) => {
                      const done = i.state_group === 'completed'
                      const late = !done && !!i.target_date && i.target_date.slice(0, 10) < today
                      return (
                        <button
                          key={i.id}
                          type="button"
                          draggable
                          onDragStart={(e) => {
                            e.dataTransfer.effectAllowed = 'move'
                            e.dataTransfer.setData('text/plain', i.id)
                            setDragId(i.id)
                          }}
                          onDragEnd={() => {
                            setDragId(null)
                            setOver(null)
                          }}
                          onClick={() => onOpen(i)}
                          onKeyDown={(e) => {
                            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                              e.preventDefault()
                              nudge(i, e.key === 'ArrowRight' ? 1 : -1)
                            }
                          }}
                          title={`${keyOf(i)} ${i.name}${i.state_name ? ` · ${i.state_name}` : ''}${late ? ' · overdue' : ''}`}
                          className={cn('flex w-full cursor-grab items-center gap-1.5 rounded-md bg-surface-sunken px-1.5 py-1 text-left text-[11px] text-content hover:bg-surface-sunken/70 active:cursor-grabbing', done && 'opacity-55', dragId === i.id && 'opacity-40')}
                        >
                          <span aria-hidden className="h-3 w-1 shrink-0 rounded-full" style={{ background: late ? 'var(--color-rose-500, #f43f5e)' : i.state_color ?? 'var(--color-edge-strong)' }} />
                          <span className={cn('min-w-0 flex-1 truncate', done && 'line-through')}>{i.name}</span>
                          <span className="shrink-0 font-mono text-[9.5px] text-content-subtle">{keyOf(i)}</span>
                        </button>
                      )
                    })}
                    {list.length > MAX_PER_DAY
                      ? <button type="button" className="px-1.5 text-[11px] text-content-muted hover:text-content hover:underline" onClick={() => setExpanded(open ? null : day)}>{open ? 'Show fewer' : `${list.length - MAX_PER_DAY} more`}</button>
                      : null}
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      </div>
      <p className="text-[11px] text-content-subtle">Items sit on their due date. Drag one to another day to reschedule it — its start date moves with it. Red marks overdue work.</p>
    </div>
  )
}
