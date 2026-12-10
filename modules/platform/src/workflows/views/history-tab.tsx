import { useMemo, useState } from 'react'
import { Badge, Button, EmptyState, StatusBadge, type StatusKind } from '@adhar/shell-ui'
import { cn, formatAbsolute } from '@adhar/utils'
import { decodedAttrs, type EventGroup, groupEvents, type HistoryEvent } from '../data/history.ts'
import type { HistoryState } from '../data/temporal-hooks.ts'

/**
 * The History tab of a Temporal run (design 0029 §8.7): the event history,
 * grouped by command (an activity's scheduled/started/closed events together),
 * coloured with the status hues, each event with the principal Temporal
 * recorded (F-6). Payloads are shown only when they decode as JSON — there is
 * no codec server. Long histories are windowed: the newest groups first, older
 * ones on demand.
 */

const PAGE = 200
const TONE: Record<EventGroup['tone'], StatusKind> = { ok: 'healthy', failed: 'failed', running: 'progressing', neutral: 'unknown' }

/** The actor a request-driven event carries in its decoded input (interpreter-made events). */
export function actorOfEvent(e: HistoryEvent): string | undefined {
  const a = decodedAttrs(e)
  const input = (a.input ?? (a.acceptedRequest as { input?: { args?: unknown } } | undefined)?.input?.args) as unknown
  const first = Array.isArray(input) ? input[0] : input
  const actor = (first as { actor?: { username?: unknown } } | undefined)?.actor?.username
  return typeof actor === 'string' ? actor : undefined
}

export function HistoryTab({ history, onResetTo, canReset }: { history: HistoryState; onResetTo?(eventId: number): void; canReset?: boolean }) {
  const groups = useMemo(() => groupEvents(history.events), [history.events])
  const [shown, setShown] = useState(PAGE)
  const [open, setOpen] = useState<number | null>(null)
  if (history.error) return <EmptyState compact tone="error" title="Could not read the history" description={history.error} />
  if (history.loading && !history.events.length) return <p className="py-6 text-center text-sm text-content-subtle">Reading the history…</p>
  if (!groups.length) return <EmptyState compact title="No events yet" />
  const visible = groups.slice(-shown).reverse()
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-xs text-content-subtle">
        <span>{history.events.length} events · {groups.length} groups</span>
        {history.live ? <StatusBadge kind="progressing" pulse>Live</StatusBadge> : null}
        {history.ended === 'forbidden' ? <Badge tone="amber">Stream stopped: your access changed</Badge> : null}
        {history.truncated ? <Badge tone="amber">Older events not shown (history is longer than the console reads)</Badge> : null}
      </div>
      <ul className="divide-y divide-edge-subtle rounded-xl border border-edge-default bg-surface-raised text-xs" aria-label="Event history">
        {visible.map((g) => (
          <li key={g.id}>
            <button type="button" className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-surface-sunken" aria-expanded={open === g.id} onClick={() => setOpen(open === g.id ? null : g.id)}>
              <StatusBadge kind={TONE[g.tone]}>{g.events[g.events.length - 1].type.replace(/^(ActivityTask|WorkflowExecution|WorkflowTask|Timer|ChildWorkflowExecution)/, '') || g.events[0].type}</StatusBadge>
              <span className="truncate font-mono text-content">{g.title}</span>
              <span className="ml-auto shrink-0 tabular-nums text-content-subtle">#{g.id}{g.events.length > 1 ? `–${g.events[g.events.length - 1].id}` : ''}</span>
            </button>
            {open === g.id ? (
              <div className="space-y-2 border-t border-edge-subtle bg-surface-sunken/40 px-3 py-2">
                {g.events.map((e) => {
                  const actor = actorOfEvent(e)
                  return (
                    <div key={e.id} className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono tabular-nums text-content-subtle">#{e.id}</span>
                        <span className="font-medium text-content">{e.type}</span>
                        {e.time ? <span className="text-content-subtle" title={formatAbsolute(e.time)}>{formatAbsolute(e.time)}</span> : null}
                        {e.principal ? <span title="The principal Temporal authenticated for this request"><Badge>{e.principal.type ? `${e.principal.type}: ` : ''}{e.principal.name}</Badge></span> : null}
                        {actor ? <span title="The person whose request object the interpreter carried"><Badge tone="brand">by {actor}</Badge></span> : null}
                        {canReset && onResetTo && e.type === 'WorkflowTaskCompleted' ? (
                          <Button size="xs" variant="ghost" className="ml-auto" onClick={() => onResetTo(e.id)}>Reset to here…</Button>
                        ) : null}
                      </div>
                      <pre className={cn('max-h-64 overflow-auto rounded bg-surface-raised p-2 font-mono text-[11px] text-content-muted')}>{JSON.stringify(decodedAttrs(e), null, 2)}</pre>
                    </div>
                  )
                })}
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      {groups.length > shown ? <Button size="sm" variant="ghost" onClick={() => setShown(shown + PAGE)}>Show {Math.min(PAGE, groups.length - shown)} earlier groups</Button> : null}
    </div>
  )
}
