import { useMemo, useState } from 'react'
import { Button, Checkbox, Modal, Select, useToast } from '@adhar/shell-ui'
import { carriedObjective, carriedParent, carryCandidates, type LinkResolver, type Objective, type ObjectiveData, shiftQuarter, uid } from '../data/okrs.ts'
import { classifyError } from '../data/insights-data.ts'

/**
 * Carry unfinished objectives into a later quarter. Each becomes a new
 * objective there (the old one stays, with its grade and history): finished
 * key results stay behind, the rest restart from where they got to.
 */
export function CarryOverModal({ quarter, scope, all, resolve, progressOf, create, onClose, onDone }: {
  quarter: string
  /** The objectives on the page (this quarter, this project filter). */
  scope: Objective[]
  all: Objective[]
  resolve: LinkResolver
  progressOf(o: Objective): number
  create(data: ObjectiveData): Promise<Objective>
  onClose(): void
  onDone(toQuarter: string): void
}) {
  const toast = useToast()
  const [to, setTo] = useState(shiftQuarter(quarter, 1))
  const rows = useMemo(() => carryCandidates(all, scope, to, progressOf), [all, scope, to, progressOf])
  const [off, setOff] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const picked = rows.filter((r) => !r.carried && !off.has(r.objective.id))

  const run = async () => {
    setBusy(true)
    const made = new Map<string, string>()
    let n = 0
    try {
      // Parents come first in `rows`, so a child can align to its parent's copy.
      for (const r of picked) {
        const o = r.objective
        const created = await create({ ...carriedObjective(o, to, uid, resolve), parentId: carriedParent(o, all, to, made) })
        made.set(o.id, created.id)
        n++
      }
      toast.success(`${n} objective${n === 1 ? '' : 's'} carried to ${to}`)
      onDone(to)
    } catch (e) {
      toast.error(n ? `Carried ${n} of ${picked.length}, then stopped` : "Couldn't carry the objectives over", { description: classifyError(e).message })
      if (n) onDone(to)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      onClose={busy ? () => {} : onClose}
      width="lg"
      title={`Carry over from ${quarter}`}
      description="Unfinished objectives continue as new objectives in the quarter you pick. Finished key results stay behind; the rest restart from their current value with a clean check-in history."
      footer={
        <div className="flex justify-end gap-2">
          <Button onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={!picked.length} onClick={run}>Carry {picked.length || ''} over</Button>
        </div>
      }
    >
      <div className="space-y-3">
        <Select
          aria-label="Carry to"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          options={[1, 2, 3, 4].map((n) => ({ value: shiftQuarter(quarter, n), label: `To ${shiftQuarter(quarter, n)}` }))}
          className="w-44"
        />
        {rows.length
          ? (
            <ul className="divide-y divide-edge-subtle">
              {rows.map((r) => {
                const o = r.objective
                const open = o.key_results.length
                return (
                  <li key={o.id} className="flex items-center gap-3 py-2">
                    <Checkbox
                      aria-label={`Carry ${o.title}`}
                      checked={!r.carried && !off.has(o.id)}
                      disabled={r.carried || busy}
                      onChange={(e) => {
                        const next = new Set(off)
                        if (e.target.checked) next.delete(o.id)
                        else next.add(o.id)
                        setOff(next)
                      }}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-medium text-content">{o.title}</div>
                      <div className="text-[11px] text-content-muted">
                        {r.progress}% done · {open} key result{open === 1 ? '' : 's'}{r.carried ? ` · already carried to ${to}` : ''}
                      </div>
                    </div>
                  </li>
                )
              })}
            </ul>
          )
          : <p className="py-6 text-center text-[13px] text-content-muted">Every objective of {quarter} is complete — nothing to carry over.</p>}
      </div>
    </Modal>
  )
}
