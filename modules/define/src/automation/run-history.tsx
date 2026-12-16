import { useEffect, useState } from 'react'
import { Button, Card, type Column, DataTable, EmptyState, Field, Modal, PageActions, Select, StatusBadge } from '@adhar/shell-ui'
import { formatRelative } from '@adhar/utils'
import { errorText, useRules, useRun, useRuns } from './platform-rules-api.ts'
import { ActionOutcome } from './platform-rules.tsx'
import { durationOf, historyHref, readHistorySearch, RUN_STATUS_LABEL, type RunRecord, type RunStatus, runStatusTone } from './platform-rules-model.ts'

/**
 * Platform → Batch & Workflows → Automation → Run history
 * (`/platform?section=automation-runs&rule=&run=&status=`).
 *
 * Every time a platform rule fired — on its own or by someone's Run now —
 * what triggered it, as whom it acted, what each action did, and why anything
 * failed or was refused. Skipped firings (its own echo, the hourly limit) are
 * here too, so a quiet rule can be explained.
 */
export function RunHistory() {
  const [q, setQ] = useState(() => readHistorySearch(typeof location === 'undefined' ? '' : location.search))
  const [page, setPage] = useState(0)
  const rules = useRules()
  const runs = useRuns({ rule: q.rule, status: q.status, limit: 50, offset: page * 50 })

  // Keep the filter in the address so a run can be linked to (the failure notifications do).
  useEffect(() => {
    if (typeof history === 'undefined') return
    const url = new URL(location.href)
    for (const k of ['rule', 'run', 'status'] as const) {
      const v = q[k]
      if (v) url.searchParams.set(k, v)
      else url.searchParams.delete(k)
    }
    if (url.href !== location.href) history.replaceState(history.state, '', url)
  }, [q])

  const ruleName = (id: string) => rules.data?.items.find((r) => r.id === id)?.rule.name
  const columns: Column<RunRecord>[] = [
    {
      key: 'when',
      header: 'When',
      pinned: true,
      cell: (r) => <span className='text-xs text-content'>{formatRelative(r.startedAt)}</span>,
      value: (r) => r.startedAt,
    },
    { key: 'rule', header: 'Rule', cell: (r) => <span className='text-sm text-content'>{ruleName(r.ruleId) ?? r.ruleName}</span>, value: (r) => r.ruleName },
    {
      key: 'event',
      header: 'Triggered by',
      cell: (r) => (
        <span className='flex flex-col'>
          <span className='text-xs text-content'>{r.trigger === 'manual' ? 'Run now: ' : ''}{r.event.title}</span>
          <span className='text-[11px] text-content-subtle'>{r.event.type} · {r.event.outcome}{r.event.environment ? ` · ${r.event.environment}` : ''}</span>
        </span>
      ),
      value: (r) => r.event.title,
    },
    {
      key: 'actor',
      header: 'Acted as',
      cell: (r) => <span className='text-xs text-content-muted'>{r.actor.name}{r.actor.as === 'caller' ? ' (by hand)' : ''}</span>,
      value: (r) => r.actor.name,
    },
    {
      key: 'status',
      header: 'Result',
      cell: (r) => <StatusBadge kind={runStatusTone(r.status)}>{RUN_STATUS_LABEL[r.status]}</StatusBadge>,
      value: (r) => r.status,
    },
    {
      key: 'why',
      header: 'Detail',
      cell: (r) => <span className='line-clamp-2 text-xs text-content-muted'>{r.reason ?? r.actions.map((a) => `${a.summary}: ${a.status}`).join(' · ')}</span>,
      value: (r) => r.reason ?? '',
    },
    {
      key: 'took',
      header: 'Took',
      cell: (r) => <span className='text-xs text-content-subtle'>{durationOf(r)}</span>,
      value: (r) => r.finishedAt ?? '',
      defaultHidden: true,
    },
  ]
  const total = runs.data?.total ?? 0

  return (
    <div className='space-y-3'>
      <PageActions>
        <Button variant='secondary' onClick={() => (location.href = '/platform?section=automation-platform')}>Platform rules</Button>
      </PageActions>
      <div className='grid gap-3 sm:grid-cols-3'>
        <Field label='Rule'>
          <Select
            value={q.rule ?? ''}
            onChange={(e) => {
              setPage(0)
              setQ({ ...q, rule: e.target.value || undefined })
            }}
            options={[{ value: '', label: 'Every rule' }, ...(rules.data?.items ?? []).map((r) => ({ value: r.id, label: r.rule.name }))]}
          />
        </Field>
        <Field label='Result'>
          <Select
            value={q.status ?? ''}
            onChange={(e) => {
              setPage(0)
              setQ({ ...q, status: (e.target.value || undefined) as RunStatus | undefined })
            }}
            options={[{ value: '', label: 'Any' }, ...(Object.keys(RUN_STATUS_LABEL) as RunStatus[]).map((s) => ({ value: s, label: RUN_STATUS_LABEL[s] }))]}
          />
        </Field>
      </div>
      {runs.isLoading
        ? <p className='text-sm text-content-muted'>Reading the run history…</p>
        : runs.error
        ? <EmptyState tone='error' title='Could not read the run history' description={errorText(runs.error)} />
        : !runs.data?.items.length
        ? (
          <EmptyState
            title='No runs'
            description={q.rule || q.status
              ? 'Nothing matches these filters.'
              : 'No platform rule has fired yet. A rule records a run every time an event selects it.'}
          />
        )
        : (
          <>
            <DataTable
              rows={runs.data.items}
              columns={columns}
              rowKey={(r) => r.id}
              tableId='automation-runs'
              dense
              onRowClick={(r) => setQ({ ...q, run: r.id })}
            />
            {total > 50
              ? (
                <div className='flex items-center justify-end gap-2 text-xs text-content-muted'>
                  <span>{page * 50 + 1}–{Math.min(total, page * 50 + 50)} of {total}</span>
                  <Button size='xs' variant='secondary' disabled={page === 0} onClick={() => setPage(page - 1)}>Newer</Button>
                  <Button size='xs' variant='secondary' disabled={(page + 1) * 50 >= total} onClick={() => setPage(page + 1)}>Older</Button>
                </div>
              )
              : null}
          </>
        )}
      {q.run ? <RunDetail id={q.run} onClose={() => setQ({ ...q, run: undefined })} /> : null}
    </div>
  )
}

function RunDetail({ id, onClose }: { id: string; onClose(): void }) {
  const run = useRun(id)
  const r = run.data
  return (
    <Modal
      open
      onClose={onClose}
      width='lg'
      title={r ? r.ruleName : 'Run'}
      description={r ? `${RUN_STATUS_LABEL[r.status]} · ${formatRelative(r.startedAt)}` : undefined}
    >
      {run.isLoading
        ? <p className='text-sm text-content-muted'>Reading the run…</p>
        : run.error
        ? <EmptyState tone='error' title='Could not read the run' description={errorText(run.error)} />
        : r
        ? (
          <div className='space-y-3'>
            <Card className='space-y-1 p-3 text-sm'>
              <p className='font-medium text-content'>{r.event.title}</p>
              <p className='text-xs text-content-muted'>
                {r.event.type} · {r.event.outcome}
                {r.event.application ? ` · ${r.event.application}` : ''}
                {r.event.environment ? ` · ${r.event.environment}` : ''}
                {r.event.namespace ? ` · ${r.event.namespace}` : ''} · {formatRelative(r.event.at)}
              </p>
              {r.event.href ? <a className='text-xs text-brand-600 underline' href={r.event.href}>Open what happened</a> : null}
              <p className='text-xs text-content-subtle'>
                {r.trigger === 'manual' ? `Run by hand by ${r.actor.name}` : `Fired on its own, acting as ${r.actor.name}`} · rule version {r.ruleVersion}{' '}
                · took {durationOf(r)}
              </p>
            </Card>
            <div className='flex items-center gap-2'>
              <StatusBadge kind={runStatusTone(r.status)}>{RUN_STATUS_LABEL[r.status]}</StatusBadge>
              {r.reason ? <span className='text-xs text-content-muted'>{r.reason}</span> : null}
            </div>
            {r.status === 'running' && r.finishedAt === undefined
              ? <p className='text-xs text-content-subtle'>Still running — or the console stopped in the middle of it. An interrupted run is not retried.</p>
              : null}
            {r.actions.map((a) => <ActionOutcome key={a.index} a={a} />)}
            <a className='text-xs text-brand-600 underline' href={historyHref({ rule: r.ruleId })}>Every run of this rule</a>
          </div>
        )
        : null}
    </Modal>
  )
}
