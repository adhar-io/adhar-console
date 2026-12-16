import { useMemo } from 'react'
import { useAssistAction, useAssistReadable } from '@adhar/shell-ui'
import type { plane } from '@adhar/api-clients'
import { memberDisplayName, useCreateIssue } from './plane.ts'
import { type AssistLookup, PRIORITIES, readableItems, resolveUpdate, type UpdateArgs } from './assist-model.ts'
import { markdownToHtml } from './work-text.ts'
import type { WorkScope } from './work-scope.ts'
import type { WorkItem } from './work-hooks.ts'

/**
 * Lets the ⌘K assistant see the work items on screen and act on them with the
 * page's own mutations. Opening an item runs at once; creating or changing one
 * stops at an approval card that states exactly what will happen.
 */
export function useDefineAssist({ page, projectId, scope, patch, open }: {
  page: string
  projectId?: string
  scope: WorkScope
  patch(item: WorkItem, p: Record<string, unknown>, ok?: string): void
  open(item: Pick<WorkItem, 'id' | 'project'>): void
}) {
  const create = useCreateIssue(projectId)
  const project = projectId ? scope.projectById.get(projectId) : undefined
  const lookup: AssistLookup = useMemo(() => ({
    items: scope.items.map((i) => ({ id: i.id, project: i.project, key: scope.keyOf(i), name: i.name, state: i.state, priority: i.priority, assignees: i.assignees, due: i.target_date })),
    states: scope.states.map((s) => ({ id: s.id, name: s.name, project: s.project })),
    members: scope.members.map((m) => ({ id: m.member?.id ?? m.id, name: memberDisplayName(m), email: m.member?.email ?? (m as { email?: string }).email })),
  }), [scope.items, scope.states, scope.members, scope.keyOf])

  useAssistReadable(
    `Work items on the Define → ${page} page${project ? ` of project ${project.name} (${project.identifier})` : ''}: ${scope.items.length} shown${scope.items.length > 40 ? ', first 40 listed' : ''}. Statuses available: ${[...new Set(scope.states.map((s) => s.name))].join(', ')}.`,
    scope.isLoading ? undefined : readableItems(lookup),
  )

  useAssistAction<{ key: string }>({
    name: 'open_work_item',
    title: 'Open work item',
    description: 'Open one of the work items listed on this page in its side panel, by key (e.g. CON-41).',
    parameters: { type: 'object', properties: { key: { type: 'string', description: 'The work item key, e.g. CON-41' } }, required: ['key'] },
    risk: 'read',
    handler: ({ key }) => {
      const hit = lookup.items.find((i) => i.key.toLowerCase() === String(key ?? '').trim().toLowerCase())
      if (!hit) return { ok: false, error: `No work item ${key} is on screen.` }
      open(hit)
      return { ok: true, opened: hit.key }
    },
  })

  useAssistAction<UpdateArgs & Record<string, unknown>>({
    name: 'update_work_item',
    title: 'Update work item',
    description: 'Change the status, priority, assignee or due date of one work item listed on this page. Use the names shown (status name, person name).',
    parameters: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'The work item key, e.g. CON-41' },
        state: { type: 'string', description: 'New status name, e.g. "In Progress"' },
        priority: { type: 'string', enum: [...PRIORITIES] },
        assignee: { type: 'string', description: 'Person name or email; "nobody" to unassign' },
        due_date: { type: 'string', description: 'yyyy-mm-dd, or "none" to clear' },
      },
      required: ['key'],
    },
    risk: 'write',
    summarize: (a) => {
      const r = resolveUpdate(a, lookup)
      return 'error' in r ? r.error : r.summary
    },
    handler: (a) => {
      const r = resolveUpdate(a, lookup)
      if ('error' in r) return { ok: false, error: r.error }
      const item = scope.itemById.get(r.item.id)
      if (!item) return { ok: false, error: 'That work item is no longer loaded.' }
      patch(item, r.patch, `Updated ${r.item.key}`)
      return { ok: true, changed: r.summary }
    },
  })

  useAssistAction<{ title: string; description?: string; priority?: string }>({
    name: 'create_work_item',
    title: 'Create work item',
    description: `Create a new work item in ${project ? `project ${project.name} (${project.identifier})` : 'the selected project'}. The description is Markdown.`,
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short title' },
        description: { type: 'string', description: 'Markdown description (optional)' },
        priority: { type: 'string', enum: [...PRIORITIES] },
      },
      required: ['title'],
    },
    risk: 'write',
    summarize: (a) => `Create “${String(a.title ?? '').trim()}” in ${project?.name ?? 'the project'}${a.priority && a.priority !== 'none' ? `, priority ${a.priority}` : ''}`,
    handler: async (a) => {
      const name = String(a.title ?? '').trim()
      if (!name) return { ok: false, error: 'A title is required.' }
      const priority = (PRIORITIES as readonly string[]).includes(String(a.priority)) ? String(a.priority) : 'none'
      const made = await create.mutateAsync({ name, priority, ...(a.description ? { description_html: markdownToHtml(String(a.description)) } : {}) } as Partial<plane.Issue>)
      return { ok: true, key: scope.keyOf(made as WorkItem), id: made.id }
    },
  }, !!projectId)
}
