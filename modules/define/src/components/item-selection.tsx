import { createContext, useCallback, useContext, useMemo, useState } from 'react'
import { useToast } from '@adhar/shell-ui'
import { memberDisplayName } from '../data/plane.ts'
import type { WorkItem } from '../data/work-hooks.ts'
import type { WorkScope } from '../data/work-scope.ts'
import { toCsv } from '../data/work-text.ts'
import { localDay } from '../data/work-time.ts'
import { PRIORITY_LABEL } from './work-ui.tsx'

/**
 * A selection of work items shared by a view's rows or cards and its bulk
 * bar — the Backlog and Board use it; the Issues table keeps its own (it has
 * range selection over a virtual list).
 */
interface Selection {
  ids: Set<string>
  toggle(id: string): void
  clear(): void
}

const Ctx = createContext<Selection | null>(null)
export const SelectionProvider = Ctx.Provider
export const useSelection = () => useContext(Ctx)

export function useSelectionState(): Selection {
  const [ids, setIds] = useState<Set<string>>(() => new Set())
  const toggle = useCallback((id: string) => setIds((cur) => {
    const next = new Set(cur)
    if (!next.delete(id)) next.add(id)
    return next
  }), [])
  const clear = useCallback(() => setIds((cur) => (cur.size ? new Set() : cur)), [])
  return useMemo(() => ({ ids, toggle, clear }), [ids, toggle, clear])
}

/** The checkbox a row or card shows. Clicks never reach the row (no open, no drag). */
export function SelectBox({ id, label, className }: { id: string; label: string; className?: string }) {
  const sel = useSelection()
  if (!sel) return null
  return (
    <input
      type="checkbox"
      aria-label={`Select ${label}`}
      checked={sel.ids.has(id)}
      onChange={() => sel.toggle(id)}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      draggable={false}
      className={className ?? 'h-3.5 w-3.5 shrink-0 accent-brand-600'}
    />
  )
}

/** Download work items as CSV with the standard columns. */
export function useExportItems(scope: WorkScope, fileBase: string) {
  const toast = useToast()
  return useCallback((rows: WorkItem[]) => {
    const head = ['Key', 'Title', 'Status', 'Priority', 'Assignees', 'Labels', 'Estimate', 'Start', 'Due', 'Sprint', 'Epic', 'Parent']
    const body = rows.map((i) => {
      const parent = i.parent ? scope.itemById.get(i.parent) : undefined
      return [
        scope.keyOf(i),
        i.name,
        scope.stateById.get(i.state)?.name ?? '',
        PRIORITY_LABEL[i.priority],
        i.assignees.map((a) => memberDisplayName(scope.memberById.get(a))).join('; '),
        i.labels.map((l) => scope.labelById.get(l)?.name ?? '').join('; '),
        i.estimate_point ?? '',
        i.start_date?.slice(0, 10) ?? '',
        i.target_date?.slice(0, 10) ?? '',
        i.cycle ? scope.cycleById.get(i.cycle)?.name ?? '' : '',
        i.module ? scope.moduleById.get(i.module)?.name ?? '' : '',
        parent ? scope.keyOf(parent) : '',
      ]
    })
    const blob = new Blob([`﻿${toCsv([head, ...body])}`], { type: 'text/csv;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${fileBase}-${localDay()}.csv`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
    toast.success(`Exported ${rows.length} item${rows.length === 1 ? '' : 's'} to CSV`)
  }, [scope, fileBase, toast])
}
