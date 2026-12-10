import { useMemo } from 'react'
import { Badge, Button, EmptyState, StatusBadge } from '@adhar/shell-ui'
import { formatAbsolute, formatRelative } from '@adhar/utils'
import type { Capabilities } from '../data/api.ts'
import { useTemporalRuns } from '../data/hooks.ts'
import type { TemporalRun, TemporalRunFilters, TemporalScope } from '../data/temporal.ts'
import { EngineBadge, ErrorNote, Loading } from './common.tsx'

/**
 * Approvals waiting (design 0029 §8.8): per visible namespace ONE visibility
 * query — `ExecutionStatus='Running' AND AdharAwaiting IS NOT NULL` in
 * `<ns>.adhar` (the BFF builds it from `status=Running&awaiting=true`) — as the
 * user, every 30 s on this page only; no worker round trip. Opening a row
 * shows the run's graph with the waiting node selected, where the approval
 * card decides (a `DurableApproval` created as the user). Who may decide is
 * the interpreter's judgement against the frozen snapshot, so this page lists
 * what is waiting in namespaces the person can see, not a promise they may
 * answer it. Argo approvals stay on the overview's "Needs your attention".
 */

export const APPROVALS_POLL_MS = 30_000

/** The one visibility query per namespace: running AND awaiting, canvas scope (`<ns>.adhar`) only. */
export const AWAITING_QUERY: { filters: TemporalRunFilters; scopes: TemporalScope[] } = { filters: { status: 'Running', awaiting: true }, scopes: ['canvas'] }

/** The awaiting nodes of a run (`AdharAwaiting`, a keyword list rendered comma-separated). */
export function awaitingNodes(r: Pick<TemporalRun, 'awaiting'>): string[] {
  return (r.awaiting ?? '').split(',').map((s) => s.trim()).filter(Boolean)
}

export function ApprovalsView({ caps, onOpen }: { caps: Capabilities; onOpen(r: TemporalRun, node?: string): void }) {
  const namespaces = caps.temporal?.namespaces ?? []
  const enabled = caps.temporal?.installed === true && caps.temporal.reachable
  const q = useTemporalRuns(namespaces, AWAITING_QUERY.filters, { enabled, scopes: AWAITING_QUERY.scopes, refetchMs: APPROVALS_POLL_MS })
  const rows = useMemo(() => (q.data?.items ?? []).filter((r) => awaitingNodes(r).length > 0).sort((a, b) => (a.startTime ?? '').localeCompare(b.startTime ?? '')), [q.data])
  if (!caps.temporal?.installed) return <EmptyState title="No durable workflows here" description="Approvals of Argo runs are on the overview, under “Needs your attention”." />
  if (!enabled || !namespaces.length) return <EmptyState compact title="No namespace of yours runs durable workflows" />
  return (
    <div className="space-y-3">
      <p className="text-xs text-content-subtle">Durable runs waiting for a decision in {namespaces.length} namespace{namespaces.length === 1 ? '' : 's'} you can see. Refreshed every 30 s.</p>
      {q.data?.failed.length ? <p role="status" className="text-xs text-amber-700 dark:text-amber-300">Not readable: {q.data.failed.map((f) => f.namespace).join(', ')}</p> : null}
      {q.isLoading ? <Loading label="Looking for waiting approvals…" /> : q.error ? <ErrorNote title="Could not list waiting approvals" error={q.error} /> : !rows.length ? (
        <EmptyState compact title="Nothing is waiting for an approval" />
      ) : (
        <ul className="divide-y divide-edge-subtle rounded-xl border border-edge-default bg-surface-raised" aria-label="Waiting approvals">
          {rows.map((r) => (
            <li key={`${r.namespace}/${r.workflowId}/${r.runId}`} className="flex flex-wrap items-center gap-2 px-4 py-3 text-sm">
              <EngineBadge engine="temporal" />
              <span className="font-mono text-[13px] text-content">{r.workflowId}</span>
              {r.definition ? <Badge>{r.definition}</Badge> : null}
              <span className="text-xs text-content-muted">{r.namespace}</span>
              {awaitingNodes(r).map((n) => <StatusBadge key={n} kind="paused">{n}</StatusBadge>)}
              {r.submitter ? <span className="text-xs text-content-subtle">by {r.submitter.replace(/^oidc:/, '')}</span> : null}
              {r.startTime ? <span className="text-xs text-content-subtle" title={formatAbsolute(r.startTime)}>started {formatRelative(r.startTime)}</span> : null}
              <Button size="xs" className="ml-auto" onClick={() => onOpen(r, awaitingNodes(r)[0])}>Review</Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
