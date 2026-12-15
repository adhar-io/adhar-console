import { assertEquals } from 'jsr:@std/assert@1'
import {
  addDays,
  allowedTargets,
  type AutomationRule,
  checkTransition,
  evaluateAutomation,
  issueKeysIn,
  type ItemView,
  moveRule,
  pruneRules,
  remapRules,
  ruleScope,
  ruleStats,
  type WorkflowRules,
} from './planning-workflow.ts'
import type { StateGroup } from './planning-model.ts'

const rules: WorkflowRules = {
  enforce: true,
  transitions: { todo: ['doing'], doing: ['review', 'todo'], done: [] },
  requireAssignee: ['doing'],
}

Deno.test('transitions: listed targets only, terminal states, unrestricted states, assignee rule', () => {
  assertEquals(checkTransition(rules, 'todo', 'done').ok, false)
  assertEquals(checkTransition(rules, 'todo', 'doing', { assignees: ['u'] }).ok, true)
  const blocked = checkTransition(rules, 'todo', 'doing', { assignees: [] })
  assertEquals(blocked.ok ? '' : blocked.reason, 'Assign someone before moving to doing.')
  const terminal = checkTransition(rules, 'done', 'todo')
  assertEquals(terminal.ok ? '' : terminal.reason, 'done is a final state in this project\'s workflow.')
  assertEquals(checkTransition(rules, 'review', 'done').ok, true)
  assertEquals(checkTransition({ ...rules, enforce: false }, 'todo', 'done').ok, true)
  assertEquals(allowedTargets(rules, 'doing', ['todo', 'doing', 'review', 'done']), ['review', 'todo'])
  assertEquals(pruneRules(rules, ['todo', 'doing']).transitions, { todo: ['doing'], doing: ['todo'] })
})

const groups: Record<string, StateGroup> = { todo: 'unstarted', doing: 'started', done: 'completed', review: 'started' }
const view = (o: Partial<ItemView> = {}): ItemView => ({ id: 'i', state: 'todo', priority: 'none', labels: [], assignees: [], target_date: null, ...o })

Deno.test('automation: moving into Done fires; later rules win; no-op patches are dropped', () => {
  const r: AutomationRule[] = [
    { id: 'r1', name: 'Done clears assignees', enabled: true, trigger: { kind: 'entered-group', group: 'completed' }, actions: [{ kind: 'unassign-all' }, { kind: 'add-label', label: 'shipped' }] },
    { id: 'r2', name: 'disabled', enabled: false, trigger: { kind: 'entered-group', group: 'completed' }, actions: [{ kind: 'set-priority', priority: 'urgent' }] },
    { id: 'r3', name: 'urgent only', enabled: true, trigger: { kind: 'entered-group', group: 'completed' }, when: { priority: ['urgent'] }, actions: [{ kind: 'set-priority', priority: 'low' }] },
  ]
  const res = evaluateAutomation(r, { kind: 'updated', before: view({ assignees: ['u'] }), after: view({ state: 'done', assignees: ['u'] }), groupOf: (s) => groups[s] })
  assertEquals(res.fired.map((f) => f.id), ['r1'])
  assertEquals(res.patch, { labels: ['shipped'], assignees: [] })
  // Re-evaluating on the result does not fire again (already in Done).
  const again = evaluateAutomation(r, { kind: 'updated', before: view({ state: 'done' }), after: view({ state: 'done', labels: ['shipped'] }), groupOf: (s) => groups[s] })
  assertEquals(again.fired, [])
})

Deno.test('automation: PR merged moves the item; assignment and creation triggers', () => {
  const r: AutomationRule[] = [
    { id: 'pr', name: 'PR merged → Review', enabled: true, trigger: { kind: 'pr-merged' }, actions: [{ kind: 'set-state', state: 'review' }] },
    { id: 'as', name: 'Assigned → Doing', enabled: true, trigger: { kind: 'assigned' }, actions: [{ kind: 'set-state', state: 'doing' }] },
    { id: 'cr', name: 'Created → due today', enabled: true, trigger: { kind: 'created' }, actions: [{ kind: 'set-target-today' }] },
  ]
  assertEquals(evaluateAutomation(r, { kind: 'pr-merged', after: view(), groupOf: (s) => groups[s] }).patch, { state: 'review' })
  assertEquals(evaluateAutomation(r, { kind: 'updated', before: view(), after: view({ assignees: ['u'] }), groupOf: (s) => groups[s] }).patch, { state: 'doing' })
  assertEquals(evaluateAutomation(r, { kind: 'created', after: view(), groupOf: (s) => groups[s], today: '2026-10-21' }).patch, { target_date: '2026-10-21' })
})

Deno.test('issue keys in PR text match project identifiers case-insensitively', () => {
  assertEquals(issueKeysIn('feat/con-42-cards: fixes CON-42, see WEB-7 and XCON-9', ['CON', 'WEB']), [
    { identifier: 'CON', sequence: 42 },
    { identifier: 'WEB', sequence: 7 },
  ])
  assertEquals(issueKeysIn('nothing here', ['CON']), [])
})

Deno.test('automation: unassigned, priority-changed, label-added and PR-closed triggers; the assignee condition', () => {
  const g = (s: string) => groups[s]
  const r: AutomationRule[] = [
    { id: 'un', name: 'Unassigned → todo', enabled: true, trigger: { kind: 'unassigned' }, actions: [{ kind: 'set-state', state: 'todo' }] },
    { id: 'pu', name: 'Urgent → label', enabled: true, trigger: { kind: 'priority-changed', to: 'urgent' }, actions: [{ kind: 'add-label', label: 'hot' }] },
    { id: 'la', name: 'Blocked label → low', enabled: true, trigger: { kind: 'label-added', label: 'blocked' }, when: { assignee: 'none' }, actions: [{ kind: 'set-priority', priority: 'low' }] },
    { id: 'pc', name: 'PR closed → todo', enabled: true, trigger: { kind: 'pr-closed' }, when: { assignee: 'any' }, actions: [{ kind: 'set-state', state: 'todo' }] },
  ]
  assertEquals(evaluateAutomation(r, { kind: 'updated', before: view({ state: 'doing', assignees: ['u'] }), after: view({ state: 'doing' }), groupOf: g }).fired.map((f) => f.id), ['un'])
  // Removing one of two assignees is not "unassigned".
  assertEquals(evaluateAutomation(r, { kind: 'updated', before: view({ assignees: ['u', 'v'] }), after: view({ assignees: ['u'] }), groupOf: g }).fired, [])
  assertEquals(evaluateAutomation(r, { kind: 'updated', before: view({ priority: 'low' }), after: view({ priority: 'urgent' }), groupOf: g }).patch, { labels: ['hot'] })
  assertEquals(evaluateAutomation(r, { kind: 'updated', before: view({ priority: 'low' }), after: view({ priority: 'high' }), groupOf: g }).fired, [])
  assertEquals(evaluateAutomation(r, { kind: 'updated', before: view(), after: view({ labels: ['blocked'] }), groupOf: g }).patch, { priority: 'low' })
  // The same label on an assigned item: the "nobody assigned" condition holds it back.
  assertEquals(evaluateAutomation(r, { kind: 'updated', before: view({ assignees: ['u'] }), after: view({ assignees: ['u'], labels: ['blocked'] }), groupOf: g }).fired, [])
  assertEquals(evaluateAutomation(r, { kind: 'pr-closed', after: view({ state: 'doing', assignees: ['u'] }), groupOf: g }).patch, { state: 'todo' })
  assertEquals(evaluateAutomation(r, { kind: 'pr-closed', after: view({ state: 'doing' }), groupOf: g }).fired, [])
})

Deno.test('automation: due-date actions', () => {
  const g = (s: string) => groups[s]
  const due = (a: AutomationRule['actions']) => evaluateAutomation([{ id: 'd', name: 'd', enabled: true, trigger: { kind: 'created' }, actions: a }], { kind: 'created', after: view({ target_date: '2026-01-01' }), groupOf: g, today: '2026-12-30' }).patch
  assertEquals(due([{ kind: 'set-target-in-days', days: 3 }]), { target_date: '2027-01-02' })
  assertEquals(due([{ kind: 'clear-target' }]), { target_date: null })
  assertEquals(addDays('2026-02-27', 2), '2026-03-01')
})

Deno.test('rule stats count by id and fall back to the name for older log entries', () => {
  const rules: AutomationRule[] = [
    { id: 'a', name: 'A', enabled: true, trigger: { kind: 'created' }, actions: [] },
    { id: 'b', name: 'B', enabled: true, trigger: { kind: 'created' }, actions: [] },
  ]
  const st = ruleStats(rules, [
    { at: '2026-12-15T10:00:00Z', rule: 'A renamed', ruleId: 'a' },
    { at: '2026-12-14T10:00:00Z', rule: 'A' },
    { at: '2026-12-13T10:00:00Z', rule: 'gone' },
  ])
  assertEquals(st.get('a'), { runs: 2, last: '2026-12-15T10:00:00Z' })
  assertEquals(st.get('b'), { runs: 0 })
})

Deno.test('moveRule swaps neighbours and leaves the ends alone', () => {
  const rs = ['a', 'b', 'c'].map((id): AutomationRule => ({ id, name: id, enabled: true, trigger: { kind: 'created' }, actions: [] }))
  assertEquals(moveRule(rs, 0, 1).map((r) => r.id), ['b', 'a', 'c'])
  assertEquals(moveRule(rs, 2, -1).map((r) => r.id), ['a', 'c', 'b'])
  assertEquals(moveRule(rs, 0, -1), rs)
  assertEquals(moveRule(rs, 2, 1), rs)
})

Deno.test('ruleScope: the items a rule would act on, leaving out those already there', () => {
  const g = (s: string) => groups[s]
  const items = [view({ id: '1', state: 'todo', priority: 'high' }), view({ id: '2', state: 'done', priority: 'high' }), view({ id: '3', state: 'doing', priority: 'low' })]
  const rule: AutomationRule = { id: 'r', name: 'r', enabled: true, trigger: { kind: 'entered-group', group: 'completed' }, when: { priority: ['high'] }, actions: [] }
  assertEquals(ruleScope(rule, items, g).map((i) => i.id), ['1'])
  assertEquals(ruleScope({ ...rule, when: undefined, trigger: { kind: 'pr-merged' } }, items, g).length, 3)
})

Deno.test('remapRules carries states and labels over by name and reports what a project lacks', () => {
  const rules: AutomationRule[] = [
    { id: 'r1', name: 'Merged → Done', enabled: true, trigger: { kind: 'pr-merged' }, when: { label: 'l-bug' }, actions: [{ kind: 'set-state', state: 's-done' }, { kind: 'assign', member: 'm1' }] },
    { id: 'r2', name: 'To QA', enabled: true, trigger: { kind: 'entered-state', state: 's-qa' }, actions: [{ kind: 'add-label', label: 'l-bug' }] },
  ]
  let n = 0
  const res = remapRules(
    rules,
    { states: [{ id: 's-done', name: 'Done' }, { id: 's-qa', name: 'QA' }], labels: [{ id: 'l-bug', name: 'Bug' }] },
    { states: [{ id: 't-done', name: 'done ' }], labels: [{ id: 't-bug', name: 'bug' }] },
    () => `new-${++n}`,
  )
  assertEquals(res.rules, [{ id: 'new-1', name: 'Merged → Done', enabled: true, trigger: { kind: 'pr-merged' }, when: { label: 't-bug' }, actions: [{ kind: 'set-state', state: 't-done' }, { kind: 'assign', member: 'm1' }] }])
  assertEquals(res.skipped, [{ name: 'To QA', missing: ['state “QA”'] }])
})
