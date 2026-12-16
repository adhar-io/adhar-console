import { useState } from 'react'
import { Button, Input, useOptionalUser, useToast } from '@adhar/shell-ui'
import type { plane } from '@adhar/api-clients'
import { type EpicLinkDoc, linkProblem } from '../data/item-extras.ts'
import { KINDS, newId, storeError, useDocById, usePutDoc } from '../data/work-store.ts'
import { safeUrl } from '../data/work-text.ts'
import { ConsoleSide, IconLink, PickButton } from './work-ui.tsx'

/** Who works on the epic. Stored on the Plane module (`members`). */
export function EpicMembers({ epic, members, onSave }: { epic: plane.Module; members: plane.ProjectMemberLite[]; onSave(ids: string[]): void }) {
  const ids = epic.members ?? []
  const name = (m: plane.ProjectMemberLite) => m.display_name || [m.first_name, m.last_name].filter(Boolean).join(' ') || m.email || m.id
  const chosen = members.filter((m) => ids.includes(m.id))
  return (
    <PickButton
      items={members.map((m) => ({ id: m.id, label: name(m) }))}
      selected={ids}
      multi
      onPick={(id) => onSave(ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id])}
      className="flex h-10 w-full items-center truncate rounded-md border border-edge-default bg-surface-raised px-3 text-left text-[13px] text-content hover:border-edge-strong"
    >
      {chosen.length ? chosen.map(name).join(', ') : <span className="text-content-subtle">{ids.length ? `${ids.length} member${ids.length === 1 ? '' : 's'}` : 'No members'}</span>}
    </PickButton>
  )
}

/** Reference links for an epic: specs, designs, dashboards. Plane's public API has no module links, so the console keeps them. */
export function EpicLinks({ projectId, epicId }: { projectId: string; epicId: string }) {
  const user = useOptionalUser()
  const toast = useToast()
  const { doc } = useDocById<EpicLinkDoc>(KINDS.epicLink, epicId)
  const put = usePutDoc<EpicLinkDoc>(KINDS.epicLink)
  const [url, setUrl] = useState('')
  const [title, setTitle] = useState('')
  const links = doc?.data.links ?? []
  const problem = url.trim() ? linkProblem(url) : null
  const write = (fn: (ls: EpicLinkDoc['links']) => EpicLinkDoc['links'], done?: () => void) =>
    put.mutate({ id: epicId, update: (prev) => ({ projectId, links: fn(prev?.links ?? []) }) }, { onSuccess: done, onError: (e) => toast.error(storeError(e)) })
  return (
    <section className="space-y-2">
      <h3 className="flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-[0.06em] text-content-subtle">Links <ConsoleSide /></h3>
      {links.length ? (
        <ul className="divide-y divide-edge-subtle rounded-lg border border-edge-default">
          {links.map((l) => (
            <li key={l.id} className="group flex items-center gap-2 px-2.5 py-1.5 text-[13px]">
              <span className="text-content-subtle"><IconLink /></span>
              {safeUrl(l.url, 'href')
                ? <a href={safeUrl(l.url, 'href')} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate text-brand-700 hover:underline dark:text-brand-300">{l.title || l.url}</a>
                : <span className="min-w-0 flex-1 truncate text-content-muted">{l.title || l.url}</span>}
              {l.by ? <span className="hidden text-[11px] text-content-subtle sm:inline">{l.by}</span> : null}
              <button type="button" aria-label={`Remove link ${l.title || l.url}`} onClick={() => write((ls) => ls.filter((x) => x.id !== l.id))} className="text-content-subtle opacity-0 hover:text-rose-600 focus:opacity-100 group-hover:opacity-100">×</button>
            </li>
          ))}
        </ul>
      ) : null}
      <form
        className="grid grid-cols-1 gap-2 sm:grid-cols-[1.4fr_1fr_auto]"
        onSubmit={(e) => {
          e.preventDefault()
          const p = linkProblem(url)
          if (p) return toast.error(p)
          write((ls) => [...ls, { id: newId(), url: url.trim(), title: title.trim() || undefined, by: user?.name || user?.email, at: new Date().toISOString() }], () => {
            setUrl('')
            setTitle('')
          })
        }}
      >
        <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" aria-label="Epic link URL" aria-invalid={!!problem} />
        <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Title (optional)" aria-label="Epic link title" />
        <Button type="submit" disabled={!url.trim() || !!problem} loading={put.isPending}>Add link</Button>
      </form>
    </section>
  )
}
