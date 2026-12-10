/** Pure helpers of the run room (design 0026 §8.8). */
import type { RunModel } from './runs.ts'

export interface TimelineRow {
  at: string
  text: string
  by?: string
  tags?: string[]
  note?: boolean
}

/** The preflight step's output: `{checks:[{name,ok,message}]}`, an array of those, or `{name: bool}`. */
export function preflightChecks(result: unknown): Array<{ name: string; ok: boolean; message?: string }> {
  const r = result as { checks?: unknown } | unknown[] | Record<string, unknown> | undefined
  const list = Array.isArray(r) ? r : Array.isArray((r as { checks?: unknown })?.checks) ? (r as { checks: unknown[] }).checks : undefined
  if (list) {
    return list.flatMap((c) => {
      const o = c as { name?: unknown; ok?: unknown; passed?: unknown; message?: unknown }
      return typeof o?.name === 'string' ? [{ name: o.name, ok: o.ok === true || o.passed === true, ...(typeof o.message === 'string' ? { message: o.message } : {}) }] : []
    })
  }
  if (r && typeof r === 'object') return Object.entries(r).filter(([, v]) => typeof v === 'boolean').map(([k, v]) => ({ name: k, ok: v as boolean }))
  return []
}

/** The run's own events for the timeline; blind view names no fault. */
export function runEvents(m: RunModel, blind: boolean): TimelineRow[] {
  const out: TimelineRow[] = []
  if (m.startedAt) out.push({ at: m.startedAt, text: m.dryRun ? 'Rehearsal started' : 'Game day started' })
  for (const s of m.stages) {
    if (s.checkpoint?.finishedAt && s.checkpoint.decision) out.push({ at: s.checkpoint.finishedAt, text: `Checkpoint before stage ${s.index}: ${s.checkpoint.decision}${s.checkpoint.approver ? ` by ${s.checkpoint.approver}` : ''}${s.checkpoint.note ? ` — ${s.checkpoint.note}` : ''}` })
    for (const f of s.faults) {
      const what = blind ? `Stage ${s.index} fault ${f.index + 1}` : `${f.scenario ?? f.task} on ${f.app ?? '?'}`
      if (f.startedAt) out.push({ at: f.startedAt, text: `${what} injected` })
      if (f.endedAt && f.verdict) out.push({ at: f.endedAt, text: `${what}: ${f.verdict}` })
    }
  }
  if (m.finishedAt) out.push({ at: m.finishedAt, text: m.abortReason ? `Aborted: ${m.abortReason}` : `Finished: ${m.collect.verdict ?? m.phase}` })
  return out
}
