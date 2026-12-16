import { useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Button, Modal, usePlaneWorkspace, useToast } from '@adhar/shell-ui'
import type { plane } from '@adhar/api-clients'
import { memberDisplayName, planeClient, planeError } from '../data/plane.ts'
import { retryAfterSeconds } from '../data/work-bulk.ts'
import { workClient } from '../data/work-hooks.ts'
import { IMPORT_FIELD_LABEL, type ImportField, importRequests, MAX_IMPORT_ROWS, parseCsv, planImport } from '../data/work-import.ts'
import type { WorkScope } from '../data/work-scope.ts'

/**
 * Import work items from a CSV file into one project. The file is read in the
 * browser; the preview says what will be created, which columns were used and
 * which values matched nothing, before anything is sent to Plane.
 */
export function ImportIssuesModal({ projectId, scope, onClose }: { projectId: string; scope: WorkScope; onClose(): void }) {
  const toast = useToast()
  const slug = usePlaneWorkspace()
  const qc = useQueryClient()
  const file = useRef<HTMLInputElement>(null)
  const [text, setText] = useState('')
  const [name, setName] = useState('')
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const project = scope.projectById.get(projectId)

  const plan = useMemo(() => {
    if (!text.trim()) return null
    return planImport(parseCsv(text), {
      states: scope.states.filter((s) => s.project === projectId).map((s) => ({ id: s.id, name: s.name, group: s.group })),
      labels: scope.labels.filter((l) => l.project === projectId).map((l) => ({ id: l.id, name: l.name })),
      members: scope.members.map((m) => ({ id: m.member?.id ?? m.id, name: memberDisplayName(m), email: m.member?.email ?? m.email })),
      cycles: scope.cycles.filter((c) => c.project === projectId).map((c) => ({ id: c.id, name: c.name, status: c.status })),
      modules: scope.modules.filter((m) => m.project === projectId).map((m) => ({ id: m.id, name: m.name })),
    })
  }, [text, scope, projectId])

  const requests = plan ? importRequests(plan) : 0
  const used = plan ? (Object.keys(plan.columns) as ImportField[]).map((f) => IMPORT_FIELD_LABEL[f]) : []

  /** One Plane call, waiting out a rate limit once. */
  const call = async <T,>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn()
    } catch (e) {
      const wait = retryAfterSeconds(e)
      if (wait === undefined) throw e
      await new Promise((r) => setTimeout(r, Math.min(wait * 1000 + 250, 65_000)))
      return await fn()
    }
  }

  const run = async () => {
    if (!plan?.rows.length) return
    const total = requests
    let done = 0
    setProgress({ done, total })
    const created: Array<{ id: string; cycle?: string; module?: string }> = []
    const failed: Array<{ row: number; error: unknown }> = []
    for (const r of plan.rows) {
      try {
        const item = await call(() => planeClient.createIssue(slug, projectId, r.body as Partial<plane.Issue>))
        created.push({ id: item.id, cycle: r.cycle, module: r.module })
      } catch (e) {
        failed.push({ row: r.row, error: e })
        // Not signed in to Plane, or no access: every other row would fail the same way.
        if ([401, 403].includes((e as { status?: number })?.status ?? 0)) break
      }
      setProgress({ done: ++done, total })
    }
    // Sprint and epic membership: one request per sprint / epic for all its new items.
    const group = (key: 'cycle' | 'module') => {
      const m = new Map<string, string[]>()
      for (const c of created) if (c[key]) (m.get(c[key]!) ?? m.set(c[key]!, []).get(c[key]!)!).push(c.id)
      return m
    }
    let memberFailures = 0
    for (const [cycle, ids] of group('cycle')) {
      await call(() => workClient.addIssuesToCycle(slug, projectId, cycle, ids)).catch(() => memberFailures++)
      setProgress({ done: ++done, total })
    }
    for (const [module, ids] of group('module')) {
      await call(() => workClient.addIssuesToModule(slug, projectId, module, ids)).catch(() => memberFailures++)
      setProgress({ done: ++done, total })
    }
    for (const key of ['issues', 'issues-lite', 'cycles', 'modules']) qc.invalidateQueries({ queryKey: ['plane', key, slug, projectId] })
    setProgress(null)
    const n = created.length
    if (failed.length) {
      toast.error(`Imported ${n} of ${plan.rows.length} work items`, { description: `Row ${failed[0].row}: ${planeError(failed[0].error)}${failed.length > 1 ? ` (+${failed.length - 1} more)` : ''}` })
    } else {
      toast.success(`Imported ${n} work item${n === 1 ? '' : 's'} into ${project?.identifier ?? 'the project'}`, { description: memberFailures ? 'Some could not be added to their sprint or epic — set those on the items.' : undefined })
    }
    if (n) onClose()
  }

  return (
    <Modal
      open
      onClose={() => !progress && onClose()}
      width="lg"
      title={`Import work items${project ? ` into ${project.name}` : ''}`}
      description="A CSV file with a header row. Only a title column is required; names are matched to this project's statuses, people, labels, sprints and epics."
      footer={
        <>
          <Button size="sm" variant="ghost" onClick={onClose} disabled={!!progress}>Cancel</Button>
          <Button size="sm" variant="primary" disabled={!plan?.rows.length} loading={!!progress} onClick={() => void run()}>
            {progress ? `${progress.done} / ${progress.total} requests` : plan?.rows.length ? `Import ${plan.rows.length} item${plan.rows.length === 1 ? '' : 's'}` : 'Import'}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-[13px]">
        <div className="flex items-center gap-2">
          <Button size="sm" onClick={() => file.current?.click()} disabled={!!progress}>Choose CSV file</Button>
          <span className="min-w-0 truncate text-[12px] text-content-muted">{name || 'or paste the rows below'}</span>
          <input
            ref={file}
            type="file"
            accept=".csv,.tsv,.txt,text/csv"
            className="hidden"
            onChange={async (e) => {
              const f = e.target.files?.[0]
              e.target.value = ''
              if (!f) return
              if (f.size > 2_000_000) return toast.error('That file is over 2 MB', { description: `Import at most ${MAX_IMPORT_ROWS} rows at a time.` })
              setText(await f.text())
              setName(f.name)
            }}
          />
        </div>
        <textarea
          value={text}
          onChange={(e) => { setText(e.target.value); setName('') }}
          rows={7}
          spellCheck={false}
          disabled={!!progress}
          aria-label="CSV rows"
          placeholder={'Title,Status,Priority,Assignees,Labels,Estimate,Due,Sprint,Epic\nFix login redirect,Todo,high,ada@example.com,bug,3,2026-12-20,Sprint 7,Checkout'}
          className="block w-full resize-y rounded-lg border border-edge-default bg-surface-raised px-3 py-2 font-mono text-[12px] leading-5 text-content placeholder:text-content-subtle focus:border-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500/25"
        />
        {plan ? (
          plan.columns.title === undefined ? (
            <p role="status" className="rounded-lg bg-rose-50 p-2.5 text-[12.5px] text-rose-900 dark:bg-rose-500/10 dark:text-rose-200">No title column found. Name one column Title, Name or Summary.</p>
          ) : (
            <div role="status" className="space-y-1.5 rounded-lg bg-surface-sunken/70 p-2.5 text-[12px] text-content-muted">
              <p><strong className="text-content">{plan.rows.length} work item{plan.rows.length === 1 ? '' : 's'}</strong> will be created — {requests} Plane request{requests === 1 ? '' : 's'}, one at a time.</p>
              <p>Columns used: {used.join(', ')}.{plan.ignored.length ? ` Ignored: ${plan.ignored.slice(0, 8).join(', ')}${plan.ignored.length > 8 ? '…' : ''}.` : ''}</p>
              {plan.notes.length ? <p>Left empty because nothing here matches: {plan.notes.slice(0, 8).join('; ')}{plan.notes.length > 8 ? ` (+${plan.notes.length - 8} more)` : ''}.</p> : null}
              {plan.skipped.length ? <p>{plan.skipped.length} row{plan.skipped.length === 1 ? '' : 's'} skipped — {plan.skipped[0].reason}{plan.skipped.length > 1 ? `, …` : ''}.</p> : null}
              {plan.rows.length ? (
                <ul className="max-h-32 overflow-y-auto border-t border-edge-subtle pt-1.5">
                  {plan.rows.slice(0, 50).map((r) => <li key={r.row} className="truncate text-content">{r.body.name}</li>)}
                  {plan.rows.length > 50 ? <li>… and {plan.rows.length - 50} more</li> : null}
                </ul>
              ) : null}
              {requests > 40 ? <p className="text-amber-800 dark:text-amber-200">This uses most of the console's shared Plane budget (60 requests a minute for every user); it waits out the limit if it hits it, so it can take a few minutes.</p> : null}
            </div>
          )
        ) : null}
      </div>
    </Modal>
  )
}
