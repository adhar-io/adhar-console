import { useEffect, useMemo, useState } from 'react'
import {
  DataTable,
  StatusBadge,
  type StatusKind,
} from '@adhar/shell-ui'
import { useActiveNamespace } from '../data/client.ts'
import { useEvents } from '../data/hooks.ts'
import { useUrlChange } from '../data/url-change.ts'
import { age } from '../data/format.ts'
import { ListEmpty, ListShell, StatusFilterPills, matchesSearch, scopeLabel } from './list-shell.tsx'

const TYPE_KIND: Record<string, StatusKind> = {
  Normal: 'info',
  Warning: 'degraded',
}

type EventType = 'Normal' | 'Warning'

/** `?namespace=<ns>` on `/platform?section=events` — the namespace a signal or alert link names. */
function readNamespaceParam(): string | undefined {
  if (typeof location === 'undefined') return undefined
  return new URLSearchParams(location.search).get('namespace') || undefined
}

export function EventsView({ namespace }: { namespace?: string }) {
  // A link that names a namespace applies it as the page's namespace filter —
  // the shared Namespace selection, so the top bar shows it and clears it.
  // Applied once per value: changing the picker afterwards is the user's call.
  const { namespace: picked, setNamespace } = useActiveNamespace()
  const [linkedNs, setLinkedNs] = useState(readNamespaceParam)
  useUrlChange(() => setLinkedNs(readNamespaceParam()))
  useEffect(() => {
    if (linkedNs && linkedNs !== picked) setNamespace(linkedNs)
    // Only when the link changes — not when the picker does.
  }, [linkedNs])
  const q = useEvents(namespace)
  const [search, setSearch] = useState('')
  const [type, setType] = useState<EventType | 'all'>('all')

  const all = q.data ?? []
  const counts = useMemo(() => {
    let normal = 0
    let warning = 0
    for (const e of all) {
      if (e.type === 'Warning') warning++
      else normal++
    }
    return { Normal: normal, Warning: warning }
  }, [all])

  const rows = useMemo(() => {
    return all
      .filter((e) => type === 'all' || e.type === type)
      .filter(
        (e) =>
          !search ||
          matchesSearch(e.reason, search) ||
          matchesSearch(e.message, search) ||
          matchesSearch(e.involvedObject?.name, search) ||
          matchesSearch(e.involvedObject?.kind, search) ||
          matchesSearch(e.involvedObject?.namespace, search),
      )
      .slice()
      .sort((a, b) => {
        const ta = new Date(seenAt(a) || 0).getTime()
        const tb = new Date(seenAt(b) || 0).getTime()
        return tb - ta
      })
  }, [all, search, type])

  return (
    <ListShell
      title="Events"
      total={all.length}
      visible={rows.length}
      loading={q.isLoading}
      error={q.isError ? q.error : undefined}
      onRefresh={() => q.refetch()}
      search={search}
      onSearchChange={setSearch}
      searchPlaceholder="Search reason, object, message…"
      caption="newest first · live"
      filters={
        <StatusFilterPills<EventType>
          value={type}
          onChange={setType}
          pills={[
            { value: 'Warning', label: 'Warning', count: counts.Warning, tone: 'rose' },
            { value: 'Normal', label: 'Normal', count: counts.Normal, tone: 'sky' },
          ]}
        />
      }
    >
      <DataTable
        loading={q.isLoading}
        columns={[
          {
            key: 'type',
            header: 'Type',
            cell: (e) => (
              <StatusBadge kind={TYPE_KIND[e.type] ?? 'unknown'}>{e.type}</StatusBadge>
            ),
          },
          {
            key: 'reason',
            header: 'Reason',
            cell: (e) => <span className="font-medium text-content">{e.reason}</span>,
          },
          {
            key: 'object',
            header: 'Object',
            cell: (e) => {
              const obj = e.involvedObject ?? { kind: '', name: '', namespace: undefined }
              return (
                <div>
                  <div className="text-sm text-content">
                    <span className="font-mono text-[11px] text-content-muted">{obj.kind || '—'}</span>
                    {' / '}
                    {obj.name || '—'}
                  </div>
                  <div className="text-xs text-content-muted">{obj.namespace ?? '—'}</div>
                </div>
              )
            },
          },
          {
            key: 'message',
            header: 'Message',
            cell: (e) => (
              <span className="line-clamp-2 min-w-[16rem] max-w-md break-words text-sm text-content" title={e.message}>
                {e.message}
              </span>
            ),
          },
          {
            key: 'last',
            header: 'Last seen',
            value: (e) => seenAt(e),
            cell: (e) => <span className="whitespace-nowrap">{age(seenAt(e) || undefined)}</span>,
          },
          { key: 'count', header: 'Count', numeric: true, cell: (e) => e.count ?? 1 },
        ]}
        rows={rows}
        rowKey={(e) => `${e.metadata.namespace}/${e.metadata.name}`}
        empty={
          <ListEmpty
            what={type === 'all' ? 'events' : `${type.toLowerCase()} events`}
            search={search}
            onClearSearch={() => setSearch('')}
            hint={
              type === 'Warning'
                ? `Nothing has gone wrong in ${scopeLabel(namespace)} within the apiserver's event window.`
                : `Kubernetes keeps events for about an hour — nothing has happened in ${scopeLabel(namespace)} in that window.`
            }
          />
        }
      />
    </ListShell>
  )
}

/** When an event was last seen — `events.k8s.io` style events carry only `eventTime`. */
function seenAt(e: { lastTimestamp?: string; eventTime?: string; metadata?: { creationTimestamp?: string } }): string {
  return e.lastTimestamp ?? e.eventTime ?? e.metadata?.creationTimestamp ?? ''
}
