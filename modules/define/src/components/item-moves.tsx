import { useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Button, EmptyState, Field, Modal, Select, usePlaneWorkspace, useToast } from '@adhar/shell-ui'
import { formatRelative } from '@adhar/utils'
import { planeClient, planeError, useProjectMembers, useProjects, useStates } from '../data/plane.ts'
import { workClient, type WorkItem } from '../data/work-hooks.ts'
import { type ArchivedDoc, moveBody } from '../data/item-extras.ts'
import { KINDS, storeError, useDocs, useRemoveDoc } from '../data/work-store.ts'
import { escapeHtml } from '../data/work-text.ts'
import { EmptyIcon } from './empty-icon.tsx'
import { DefineSkeleton } from './skeletons.tsx'

/**
 * Two things Plane's public API has no single call for:
 *
 *  - restoring an archived work item — the API cannot list archived items, so
 *    the console lists the ones it archived itself (the `define.archived`
 *    ledger) and restores by clearing `archived_at`;
 *  - moving a work item to another project — done as create-in-target, copy
 *    comments and links, delete the original, and said so before it runs.
 */

export function ArchivedItemsModal({ projectIds, onClose, onOpen }: { projectIds: string[]; onClose(): void; onOpen?(projectId: string, id: string): void }) {
  const slug = usePlaneWorkspace()
  const qc = useQueryClient()
  const toast = useToast()
  const docs = useDocs<ArchivedDoc>(KINDS.archived)
  const forget = useRemoveDoc(KINDS.archived)
  const [busy, setBusy] = useState<string | null>(null)
  const rows = useMemo(
    () => (docs.data ?? []).filter((d) => !projectIds.length || projectIds.includes(d.data.projectId)).sort((a, b) => b.data.at.localeCompare(a.data.at)),
    [docs.data, projectIds],
  )
  const restore = async (d: (typeof rows)[number]) => {
    setBusy(d.id)
    try {
      await workClient.unarchiveIssue(slug, d.data.projectId, d.data.issueId)
      await forget.mutateAsync(d.id)
      qc.invalidateQueries({ queryKey: ['plane', 'issues', slug, d.data.projectId] })
      qc.invalidateQueries({ queryKey: ['plane', 'issues-lite', slug, d.data.projectId] })
      toast.success(`Restored ${d.data.key || d.data.name}`)
      onOpen?.(d.data.projectId, d.data.issueId)
    } catch (e) {
      toast.error(planeError(e, "Couldn't restore the item. Restore it in Plane if this keeps failing."))
    } finally {
      setBusy(null)
    }
  }
  return (
    <Modal open onClose={onClose} title="Archived work items" width="lg">
      {docs.isLoading ? <DefineSkeleton variant="list" rows={4} label="Loading archived work items…" /> : docs.isError ? <p className="text-[13px] text-content-muted">{storeError(docs.error)}</p> : rows.length ? (
        <div className="space-y-3">
          <ul className="divide-y divide-edge-subtle rounded-lg border border-edge-default">
            {rows.map((d) => (
              <li key={d.id} className="flex items-center gap-3 px-3 py-2 text-[13px]">
                {d.data.key ? <span className="shrink-0 font-mono text-[11px] text-content-subtle">{d.data.key}</span> : null}
                <span className="min-w-0 flex-1 truncate text-content">{d.data.name}</span>
                <span className="hidden shrink-0 text-[11px] text-content-subtle sm:inline">archived {formatRelative(d.data.at)}{d.data.by ? ` by ${d.data.by}` : ''}</span>
                <Button size="xs" loading={busy === d.id} disabled={!!busy && busy !== d.id} onClick={() => restore(d)}>Restore</Button>
                <Button size="xs" variant="ghost" title="Take it off this list. The item stays archived in Plane." onClick={() => forget.mutate(d.id, { onError: (e) => toast.error(storeError(e)) })}>Forget</Button>
              </li>
            ))}
          </ul>
          <p className="text-[11.5px] text-content-subtle">Items archived from the console. Plane's API cannot list its archive, so items archived inside Plane, or by Plane's auto-archive, are restored there.</p>
        </div>
      ) : (
        <EmptyState icon={<EmptyIcon name="issues" />} title="Nothing archived from the console" description="Done or cancelled items you archive here are listed for restore. Items archived inside Plane are restored in Plane." />
      )}
    </Modal>
  )
}

export function MoveItemModal({ item, itemKey, onClose, onMoved }: { item: WorkItem; itemKey: string; onClose(): void; onMoved(projectId: string, id: string): void }) {
  const slug = usePlaneWorkspace()
  const qc = useQueryClient()
  const toast = useToast()
  const projects = useProjects()
  const targets = (projects.data ?? []).filter((p) => p.id !== item.project && !p.archived_at)
  const [target, setTarget] = useState('')
  const fromStates = useStates(item.project)
  const toStates = useStates(target || undefined)
  const toMembers = useProjectMembers(target || undefined)
  const [step, setStep] = useState<string | null>(null)
  const ready = !!target && !!toStates.data && !!toMembers.data
  const plan = ready
    ? moveBody(
      { name: item.name, description_html: item.description_html, priority: item.priority, start_date: item.start_date, target_date: item.target_date, assignees: item.assignees ?? [], state: item.state },
      { states: fromStates.data ?? [] },
      { states: toStates.data!, memberIds: toMembers.data!.map((m) => m.id) },
    )
    : undefined
  const targetProject = targets.find((p) => p.id === target)
  const left = [...(plan?.dropped ?? []), ...(item.labels?.length ? ['labels'] : []), ...(item.cycle ? ['sprint'] : []), ...(item.module ? ['epic'] : []), ...(item.parent ? ['parent'] : [])]

  const run = async () => {
    if (!plan || !targetProject) return
    try {
      setStep('Creating the copy…')
      const created = await planeClient.createIssue(slug, target, { ...plan.body, description_html: `${String(plan.body.description_html ?? '')}<p><em>Moved from ${escapeHtml(itemKey)}.</em></p>` } as never)
      // Comments and links travel as copies, one at a time so they keep their order.
      let lost = 0
      setStep('Copying comments and links…')
      const [comments, links] = await Promise.all([planeClient.listComments(slug, item.project, item.id).catch(() => []), planeClient.listLinks(slug, item.project, item.id).catch(() => [])])
      for (const c of comments.slice().sort((a, b) => a.created_at.localeCompare(b.created_at))) {
        await planeClient.createComment(slug, target, created.id, { comment_html: c.comment_html ?? '' }).catch(() => lost++)
      }
      for (const l of links) await planeClient.createLink(slug, target, created.id, { url: l.url, title: l.title ?? undefined }).catch(() => lost++)
      if (lost) {
        // Never delete the original when something did not make it across.
        toast.error(`Copied to ${targetProject.identifier}-${created.sequence_id}, but ${lost} comment${lost === 1 ? '' : 's'} or link${lost === 1 ? '' : 's'} did not copy. ${itemKey} was kept — delete it once you have checked.`)
      } else {
        setStep('Removing the original…')
        await planeClient.deleteIssue(slug, item.project, item.id)
        toast.success(`Moved to ${targetProject.identifier}-${created.sequence_id}`)
      }
      for (const p of [item.project, target]) {
        qc.invalidateQueries({ queryKey: ['plane', 'issues', slug, p] })
        qc.invalidateQueries({ queryKey: ['plane', 'issues-lite', slug, p] })
      }
      onMoved(target, created.id)
    } catch (e) {
      toast.error(planeError(e, "Couldn't move the item. Nothing was deleted."))
    } finally {
      setStep(null)
    }
  }

  return (
    <Modal
      open
      onClose={step ? () => {} : onClose}
      title={`Move ${itemKey} to another project`}
      width="md"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={!!step}>Cancel</Button>
          <Button variant="primary" onClick={run} disabled={!ready} loading={!!step}>{step ?? 'Move'}</Button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label="Project" hint={targets.length ? undefined : 'There is no other project to move to.'}>
          <Select value={target} onChange={(e) => setTarget(e.target.value)} aria-label="Target project" options={[{ value: '', label: 'Choose a project' }, ...targets.map((p) => ({ value: p.id, label: `${p.identifier} · ${p.name}` }))]} />
        </Field>
        <div className="space-y-1.5 text-[12.5px] text-content-muted">
          <p>Plane's API cannot move an item, so the console creates a copy in the target project — with a new key — copies its comments and links, then deletes “{item.name}” here.</p>
          <p>History, attachments, sub-items, dependencies and time logged stay behind with the original and are lost when it is deleted.</p>
          {target && !ready ? <p>Checking the target project…</p> : null}
          {plan ? <p>Status becomes <strong className="text-content">{toStates.data!.find((s) => s.id === plan.body.state)?.name ?? 'the default'}</strong>.{left.length ? ` Not carried over: ${left.join(', ')}.` : ''}</p> : null}
        </div>
      </div>
    </Modal>
  )
}
