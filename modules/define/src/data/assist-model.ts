/**
 * What the ⌘K assistant may ask the Issues page to do, resolved against what
 * is loaded (pure; tested in `assist-model_test.ts`). The model speaks in
 * names — "CON-41", "In Progress", "Ada" — and this turns them into Plane ids
 * or a refusal it can read. Nothing is guessed: an ambiguous name is refused.
 */

export interface AssistItem {
  id: string
  project: string
  key: string
  name: string
  state: string
  priority: string
  assignees: string[]
  due?: string | null
}

export interface AssistLookup {
  items: AssistItem[]
  states: Array<{ id: string; name: string; project: string }>
  members: Array<{ id: string; name: string; email?: string }>
}

export const PRIORITIES = ['urgent', 'high', 'medium', 'low', 'none'] as const

const norm = (s: string) => s.trim().toLowerCase()

function pick<T>(list: T[], names: (t: T) => string[], wanted: string, what: string): { hit: T } | { error: string } {
  const w = norm(wanted)
  const exact = list.filter((t) => names(t).some((n) => norm(n) === w))
  if (exact.length === 1) return { hit: exact[0] }
  const partial = exact.length ? exact : list.filter((t) => names(t).some((n) => norm(n).includes(w)))
  if (partial.length === 1) return { hit: partial[0] }
  const shown = (partial.length ? partial : list).slice(0, 8).map((t) => names(t)[0]).join(', ')
  return { error: partial.length ? `More than one ${what} matches "${wanted}": ${shown}.` : `No ${what} is called "${wanted}". Known: ${shown || 'none'}.` }
}

export interface UpdateArgs {
  key?: string
  state?: string
  priority?: string
  assignee?: string
  due_date?: string
}

export type Resolved = { item: AssistItem; patch: Record<string, unknown>; summary: string } | { error: string }

/** Turn an update request into a Plane patch for one loaded item. */
export function resolveUpdate(args: UpdateArgs, l: AssistLookup): Resolved {
  const key = norm(args.key ?? '')
  const item = l.items.find((i) => norm(i.key) === key)
  if (!item) return { error: `No work item ${args.key ?? '(no key given)'} is on screen. Open or search for it first.` }
  const patch: Record<string, unknown> = {}
  const said: string[] = []
  if (args.state) {
    const s = pick(l.states.filter((x) => x.project === item.project), (x) => [x.name], args.state, 'status')
    if ('error' in s) return s
    patch.state = s.hit.id
    said.push(`status → ${s.hit.name}`)
  }
  if (args.priority) {
    const p = norm(args.priority)
    if (!(PRIORITIES as readonly string[]).includes(p)) return { error: `Priority must be one of ${PRIORITIES.join(', ')}.` }
    patch.priority = p
    said.push(`priority → ${p}`)
  }
  if (args.assignee !== undefined && args.assignee !== '') {
    if (['nobody', 'none', 'unassigned'].includes(norm(args.assignee))) {
      patch.assignees = []
      said.push('unassigned')
    } else {
      const m = pick(l.members, (x) => [x.name, x.email ?? ''].filter(Boolean), args.assignee, 'person')
      if ('error' in m) return m
      patch.assignees = [m.hit.id]
      said.push(`assignee → ${m.hit.name}`)
    }
  }
  if (args.due_date !== undefined && args.due_date !== '') {
    if (['none', 'clear'].includes(norm(args.due_date))) {
      patch.target_date = null
      said.push('due date cleared')
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(args.due_date) && !Number.isNaN(Date.parse(args.due_date))) {
      patch.target_date = args.due_date
      said.push(`due → ${args.due_date}`)
    } else return { error: 'due_date must be yyyy-mm-dd, or "none" to clear it.' }
  }
  if (!said.length) return { error: 'Nothing to change: give a state, priority, assignee or due_date.' }
  return { item, patch, summary: `${item.key} “${item.name}”: ${said.join(', ')}` }
}

/** What the assistant is told about the list on screen — capped, names instead of ids. */
export function readableItems(l: AssistLookup, max = 40): Array<Record<string, unknown>> {
  const state = new Map(l.states.map((s) => [s.id, s.name]))
  const who = new Map(l.members.map((m) => [m.id, m.name]))
  return l.items.slice(0, max).map((i) => ({
    key: i.key,
    title: i.name.length > 90 ? `${i.name.slice(0, 89)}…` : i.name,
    status: state.get(i.state) ?? '',
    priority: i.priority,
    assignees: i.assignees.map((a) => who.get(a) ?? '').filter(Boolean),
    ...(i.due ? { due: i.due } : {}),
  }))
}
