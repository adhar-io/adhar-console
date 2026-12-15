/**
 * Console-side workflow rules and automation for Define.
 *
 * Plane's public API stores states (with groups, colours and a default) but
 * not transition rules or automations, so both live in the console's store
 * and are ENFORCED BY THE CONSOLE ONLY: a move made in Plane's own UI, or
 * through its API by another tool, is not checked. The UI says so wherever
 * these rules show.
 *
 * Pure functions — the hooks in `planning-store.ts` read the rules and call
 * these when an action happens in the console.
 */

import type { StateGroup } from './planning-model.ts'

/* ───── transitions ───── */

export interface WorkflowRules {
  /** When false the rules are documented but not enforced. */
  enforce: boolean
  /**
   * Allowed targets per source state id. A state that is absent from the map
   * is unrestricted; an empty array means "no moves out" (a terminal state).
   */
  transitions: Record<string, string[]>
  /** State ids that need at least one assignee before an item may enter. */
  requireAssignee?: string[]
}

export const EMPTY_RULES: WorkflowRules = { enforce: false, transitions: {} }

export type TransitionCheck = { ok: true } | { ok: false; reason: string }

export function checkTransition(
  rules: WorkflowRules | null | undefined,
  from: string,
  to: string,
  item?: { assignees?: string[] },
  stateName: (id: string) => string = (id) => id,
): TransitionCheck {
  if (!rules?.enforce || from === to) return { ok: true }
  const allowed = rules.transitions[from]
  if (allowed && !allowed.includes(to)) {
    return {
      ok: false,
      reason: allowed.length
        ? `${stateName(from)} can only move to ${allowed.map(stateName).join(', ')}.`
        : `${stateName(from)} is a final state in this project's workflow.`,
    }
  }
  if (rules.requireAssignee?.includes(to) && item && !(item.assignees ?? []).length) {
    return { ok: false, reason: `Assign someone before moving to ${stateName(to)}.` }
  }
  return { ok: true }
}

/** States an item in `from` may move to (all others when unrestricted). */
export function allowedTargets(rules: WorkflowRules | null | undefined, from: string, all: string[]): string[] {
  if (!rules?.enforce) return all.filter((s) => s !== from)
  const allowed = rules.transitions[from]
  return (allowed ?? all).filter((s) => s !== from)
}

/** Drop rules pointing at states that no longer exist. */
export function pruneRules(rules: WorkflowRules, stateIds: string[]): WorkflowRules {
  const ok = new Set(stateIds)
  const transitions: Record<string, string[]> = {}
  for (const [from, tos] of Object.entries(rules.transitions)) {
    if (ok.has(from)) transitions[from] = tos.filter((t) => ok.has(t))
  }
  return { ...rules, transitions, requireAssignee: rules.requireAssignee?.filter((s) => ok.has(s)) }
}

/* ───── automation ───── */

export type Trigger =
  | { kind: 'entered-group'; group: StateGroup }
  | { kind: 'entered-state'; state: string }
  | { kind: 'created' }
  | { kind: 'assigned' }
  /** The last assignee was removed. */
  | { kind: 'unassigned' }
  /** Priority changed — to `to` when given, to anything otherwise. */
  | { kind: 'priority-changed'; to?: Priority }
  /** `label` was added to the item. */
  | { kind: 'label-added'; label: string }
  | { kind: 'pr-merged' }
  | { kind: 'pr-opened' }
  /** A linked pull request was closed without being merged. */
  | { kind: 'pr-closed' }

export type Priority = 'urgent' | 'high' | 'medium' | 'low' | 'none'

export type Action =
  | { kind: 'set-state'; state: string }
  | { kind: 'set-priority'; priority: Priority }
  | { kind: 'add-label'; label: string }
  | { kind: 'remove-label'; label: string }
  | { kind: 'assign'; member: string }
  | { kind: 'unassign-all' }
  | { kind: 'set-target-today' }
  /** Due date = today + `days` (0 is today). */
  | { kind: 'set-target-in-days'; days: number }
  | { kind: 'clear-target' }

export interface AutomationRule {
  id: string
  name: string
  enabled: boolean
  trigger: Trigger
  /** Optional filters the item must match. */
  when?: { priority?: string[]; label?: string; assignee?: 'any' | 'none' }
  actions: Action[]
}

/** What the console knows of an item around an action. */
export interface ItemView {
  id: string
  state: string
  priority: string
  labels: string[]
  assignees: string[]
  target_date?: string | null
}

export interface AutomationEvent {
  kind: 'created' | 'updated' | 'pr-merged' | 'pr-opened' | 'pr-closed'
  before?: ItemView
  after: ItemView
  /** Group of a state id (from the project's states). */
  groupOf(state: string): StateGroup | undefined
  /** Today's `YYYY-MM-DD`, injectable for tests. */
  today?: string
}

export interface AutomationResult {
  /** Rules that fired, in order. */
  fired: Array<{ id: string; name: string }>
  /** The merged change to apply (empty when nothing changes). */
  patch: Partial<Pick<ItemView, 'state' | 'priority' | 'labels' | 'assignees' | 'target_date'>>
}

function triggered(t: Trigger, e: AutomationEvent): boolean {
  const { before, after } = e
  switch (t.kind) {
    case 'created':
      return e.kind === 'created'
    case 'pr-merged':
      return e.kind === 'pr-merged'
    case 'pr-opened':
      return e.kind === 'pr-opened'
    case 'pr-closed':
      return e.kind === 'pr-closed'
    case 'unassigned':
      return e.kind === 'updated' && !!before && before.assignees.length > 0 && after.assignees.length === 0
    case 'priority-changed':
      return e.kind === 'updated' && !!before && before.priority !== after.priority && (!t.to || after.priority === t.to)
    case 'label-added':
      return e.kind === 'updated' && !!before && after.labels.includes(t.label) && !before.labels.includes(t.label)
    case 'assigned':
      return e.kind === 'updated' && !!before && after.assignees.some((a) => !before.assignees.includes(a))
    case 'entered-state':
      return (e.kind === 'updated' || e.kind === 'created') && after.state === t.state && before?.state !== t.state
    case 'entered-group': {
      if (e.kind !== 'updated' && e.kind !== 'created') return false
      const was = before ? e.groupOf(before.state) : undefined
      return e.groupOf(after.state) === t.group && was !== t.group
    }
  }
}

function matches(r: AutomationRule, item: ItemView): boolean {
  if (r.when?.priority?.length && !r.when.priority.includes(item.priority)) return false
  if (r.when?.label && !item.labels.includes(r.when.label)) return false
  if (r.when?.assignee === 'any' && !item.assignees.length) return false
  if (r.when?.assignee === 'none' && item.assignees.length) return false
  return true
}

/** `YYYY-MM-DD` plus whole days, in UTC so it never drifts with the zone. */
export function addDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + Math.trunc(days))
  return d.toISOString().slice(0, 10)
}

/**
 * Rules that fire for an event and the single patch they produce. Later
 * rules win on the same field; a patch that would change nothing is dropped,
 * so applying the result and re-evaluating converges instead of looping.
 */
export function evaluateAutomation(rules: AutomationRule[] | null | undefined, e: AutomationEvent): AutomationResult {
  const fired: AutomationResult['fired'] = []
  const next: ItemView = { ...e.after, labels: [...e.after.labels], assignees: [...e.after.assignees] }
  for (const r of rules ?? []) {
    if (!r.enabled || !triggered(r.trigger, e) || !matches(r, e.after)) continue
    fired.push({ id: r.id, name: r.name })
    for (const a of r.actions) {
      switch (a.kind) {
        case 'set-state':
          next.state = a.state
          break
        case 'set-priority':
          next.priority = a.priority
          break
        case 'add-label':
          if (!next.labels.includes(a.label)) next.labels.push(a.label)
          break
        case 'remove-label':
          next.labels = next.labels.filter((l) => l !== a.label)
          break
        case 'assign':
          if (!next.assignees.includes(a.member)) next.assignees.push(a.member)
          break
        case 'unassign-all':
          next.assignees = []
          break
        case 'set-target-today':
          next.target_date = e.today ?? new Date().toISOString().slice(0, 10)
          break
        case 'set-target-in-days':
          next.target_date = addDays(e.today ?? new Date().toISOString().slice(0, 10), Number.isFinite(a.days) ? a.days : 0)
          break
        case 'clear-target':
          next.target_date = null
          break
      }
    }
  }
  const patch: AutomationResult['patch'] = {}
  const a = e.after
  if (next.state !== a.state) patch.state = next.state
  if (next.priority !== a.priority) patch.priority = next.priority
  if (!sameSet(next.labels, a.labels)) patch.labels = next.labels
  if (!sameSet(next.assignees, a.assignees)) patch.assignees = next.assignees
  if ((next.target_date ?? null) !== (a.target_date ?? null)) patch.target_date = next.target_date
  return { fired, patch }
}

const sameSet = (x: string[], y: string[]) => x.length === y.length && x.every((v) => y.includes(v))

export function describeTrigger(t: Trigger, stateName: (id: string) => string, labelName?: (id: string) => string): string {
  switch (t.kind) {
    case 'entered-group':
      return `an item moves into ${t.group === 'completed' ? 'Done' : t.group}`
    case 'entered-state':
      return `an item moves to ${stateName(t.state)}`
    case 'created':
      return 'an item is created from the console'
    case 'assigned':
      return 'someone is assigned'
    case 'pr-merged':
      return 'a linked Gitea pull request is merged'
    case 'pr-opened':
      return 'a linked Gitea pull request is opened'
    case 'pr-closed':
      return 'a linked Gitea pull request is closed without merging'
    case 'unassigned':
      return 'the last assignee is removed'
    case 'priority-changed':
      return t.to ? `priority changes to ${t.to}` : 'priority changes'
    case 'label-added':
      return `the label ${labelName ? labelName(t.label) : 'chosen'} is added`
  }
}

export function describeAction(a: Action, names: { state(id: string): string; label(id: string): string; member(id: string): string }): string {
  switch (a.kind) {
    case 'set-state':
      return `move to ${names.state(a.state)}`
    case 'set-priority':
      return `set priority ${a.priority}`
    case 'add-label':
      return `add label ${names.label(a.label)}`
    case 'remove-label':
      return `remove label ${names.label(a.label)}`
    case 'assign':
      return `assign ${names.member(a.member)}`
    case 'unassign-all':
      return 'clear assignees'
    case 'set-target-today':
      return 'set the due date to today'
    case 'set-target-in-days':
      return a.days === 0 ? 'set the due date to today' : `set the due date ${a.days} day${a.days === 1 ? '' : 's'} out`
    case 'clear-target':
      return 'clear the due date'
  }
}

/* ───── rule management ───── */

/** How often each rule has run and when it last did, from the run log (newest first). */
export function ruleStats(
  rules: AutomationRule[],
  log: ReadonlyArray<{ at: string; rule: string; ruleId?: string }> | undefined,
): Map<string, { runs: number; last?: string }> {
  const out = new Map<string, { runs: number; last?: string }>(rules.map((r) => [r.id, { runs: 0 }]))
  // Older log entries carry the rule's name only.
  const byName = new Map(rules.map((r) => [r.name, r.id]))
  for (const l of log ?? []) {
    const id = l.ruleId && out.has(l.ruleId) ? l.ruleId : byName.get(l.rule)
    const st = id ? out.get(id) : undefined
    if (!st) continue
    st.runs++
    if (!st.last || l.at > st.last) st.last = l.at
  }
  return out
}

/** Move the rule at `index` one place up (-1) or down (+1). Order matters: later rules win. */
export function moveRule(rules: AutomationRule[], index: number, dir: -1 | 1): AutomationRule[] {
  const to = index + dir
  if (index < 0 || index >= rules.length || to < 0 || to >= rules.length) return rules
  const next = [...rules]
  ;[next[index], next[to]] = [next[to], next[index]]
  return next
}

/**
 * The items a rule's conditions cover right now — "if its trigger happened to
 * each of these, the rule would act". For a state trigger, items already in
 * that state (or group) are left out: they cannot enter it.
 */
export function ruleScope(rule: AutomationRule, items: ItemView[], groupOf: (state: string) => StateGroup | undefined): ItemView[] {
  return items.filter((i) => {
    if (!matches(rule, i)) return false
    const t = rule.trigger
    if (t.kind === 'entered-state') return i.state !== t.state
    if (t.kind === 'entered-group') return groupOf(i.state) !== t.group
    if (t.kind === 'unassigned') return i.assignees.length > 0
    if (t.kind === 'label-added') return !i.labels.includes(t.label)
    if (t.kind === 'priority-changed') return !t.to || i.priority !== t.to
    return true
  })
}

/** What a rule refers to by id: states and labels belong to one project. */
function refsOf(rule: AutomationRule): { states: string[]; labels: string[] } {
  const states: string[] = []
  const labels: string[] = []
  if (rule.trigger.kind === 'entered-state') states.push(rule.trigger.state)
  if (rule.trigger.kind === 'label-added') labels.push(rule.trigger.label)
  if (rule.when?.label) labels.push(rule.when.label)
  for (const a of rule.actions) {
    if (a.kind === 'set-state') states.push(a.state)
    if (a.kind === 'add-label' || a.kind === 'remove-label') labels.push(a.label)
  }
  return { states, labels }
}

export interface NamedRef {
  id: string
  name: string
}

/**
 * Copy rules from one project to another. States and labels are per project,
 * so each reference is carried over BY NAME (case-insensitive); a rule that
 * refers to a state or label the target project has no namesake for is
 * returned in `skipped` with what was missing, not copied half-working.
 * Members are workspace-wide and are kept as they are.
 */
export function remapRules(
  rules: AutomationRule[],
  from: { states: NamedRef[]; labels: NamedRef[] },
  to: { states: NamedRef[]; labels: NamedRef[] },
  newRuleId: () => string,
): { rules: AutomationRule[]; skipped: Array<{ name: string; missing: string[] }> } {
  const table = (src: NamedRef[], dst: NamedRef[]) => {
    const byName = new Map(dst.map((d) => [d.name.trim().toLowerCase(), d.id]))
    return new Map(src.map((x) => [x.id, { name: x.name, to: byName.get(x.name.trim().toLowerCase()) }]))
  }
  const states = table(from.states, to.states)
  const labels = table(from.labels, to.labels)
  const out: AutomationRule[] = []
  const skipped: Array<{ name: string; missing: string[] }> = []
  for (const r of rules) {
    const refs = refsOf(r)
    const missing = [
      ...refs.states.filter((id) => !states.get(id)?.to).map((id) => `state “${states.get(id)?.name ?? 'removed'}”`),
      ...refs.labels.filter((id) => !labels.get(id)?.to).map((id) => `label “${labels.get(id)?.name ?? 'removed'}”`),
    ]
    if (missing.length) {
      skipped.push({ name: r.name, missing: [...new Set(missing)] })
      continue
    }
    const st = (id: string) => states.get(id)!.to!
    const lb = (id: string) => labels.get(id)!.to!
    const trigger: Trigger = r.trigger.kind === 'entered-state'
      ? { kind: 'entered-state', state: st(r.trigger.state) }
      : r.trigger.kind === 'label-added'
      ? { kind: 'label-added', label: lb(r.trigger.label) }
      : r.trigger
    out.push({
      ...r,
      id: newRuleId(),
      trigger,
      when: r.when ? { ...r.when, label: r.when.label ? lb(r.when.label) : undefined } : undefined,
      actions: r.actions.map((a): Action =>
        a.kind === 'set-state' ? { ...a, state: st(a.state) } : a.kind === 'add-label' || a.kind === 'remove-label' ? { ...a, label: lb(a.label) } : a
      ),
    })
  }
  return { rules: out, skipped }
}

/* ───── Gitea PR ↔ work item keys ───── */

/**
 * Work item keys (`CON-42`) mentioned in a PR's title, branch or body, for the
 * given project identifiers. Case-insensitive; `con-42` in a branch name counts.
 */
export function issueKeysIn(text: string, identifiers: string[]): Array<{ identifier: string; sequence: number }> {
  if (!text || !identifiers.length) return []
  const alt = identifiers.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  const re = new RegExp(`(?:^|[^A-Za-z0-9])(${alt})-(\\d+)(?![0-9])`, 'gi')
  const out = new Map<string, { identifier: string; sequence: number }>()
  for (const m of text.matchAll(re)) {
    const identifier = identifiers.find((i) => i.toLowerCase() === m[1].toLowerCase()) ?? m[1]
    const sequence = Number(m[2])
    out.set(`${identifier}-${sequence}`, { identifier, sequence })
  }
  return [...out.values()]
}
