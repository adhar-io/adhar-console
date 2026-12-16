import { assert, assertEquals } from 'jsr:@std/assert@1'
import {
  bodyFromForm,
  describeAction,
  describeTrigger,
  durationOf,
  emptyAction,
  emptyForm,
  formErrors,
  formFromRule,
  historyHref,
  parseParameters,
  type PlatformRule,
  readHistorySearch,
  runStatusTone,
  TRIGGERS,
} from './platform-rules-model.ts'

const saved: PlatformRule = {
  name: 'Roll back bad prod deploys',
  description: 'abort and tell us',
  enabled: true,
  scope: { kind: 'team', team: 'web' },
  trigger: { type: 'deploy', outcomes: ['failed'], applications: ['checkout', 'cart*'], environments: ['prod'] },
  actions: [
    { kind: 'rollback', mode: 'abort-rollout' },
    { kind: 'start-workflow', namespace: 'prod', template: 'triage', parameters: { app: '{{application}}', rev: '{{revision}}' } },
    { kind: 'open-issue', project: 'p-1', title: '[{{environment}}] {{title}}', priority: 'high' },
    { kind: 'notify', audience: 'team', severity: 'high' },
  ],
  maxPerHour: 5,
  owner: { id: 'u1', name: 'Alice' },
  organisation: 'acme',
  version: 3,
  savedAt: '2026-12-16T00:00:00Z',
}

Deno.test('a saved rule survives the form and back unchanged', () => {
  const body = bodyFromForm(formFromRule(saved))
  const { owner: _o, organisation: _g, version: _v, savedAt: _s, ...input } = saved
  assertEquals(body, input)
  assertEquals(formErrors(formFromRule(saved)), {})
})

Deno.test('the form sends only what a rule input has, and leaves out every-outcome and empty filters', () => {
  const f = { ...emptyForm(), name: ' x ', outcomes: ['succeeded', 'failed'], applications: ' a, b  c ', alertNames: 'ignored' }
  assertEquals(bodyFromForm(f), {
    name: 'x',
    enabled: true,
    scope: { kind: 'organisation' },
    trigger: { type: 'deploy', applications: ['a', 'b', 'c'] },
    actions: [{ kind: 'notify', audience: 'owner' }],
    maxPerHour: 12,
  })
  // outcomes of another trigger type are dropped when the type changes
  assertEquals((bodyFromForm({ ...f, trigger: 'promotion', outcomes: ['failed', 'succeeded'] }).trigger as { outcomes?: string[] }).outcomes, [
    'failed',
    'succeeded',
  ])
  assertEquals((bodyFromForm({ ...f, trigger: 'build-failed', outcomes: ['succeeded'] }).trigger as { outcomes?: string[] }).outcomes, undefined)
})

Deno.test('a member who is not an admin starts on their first team', () => {
  assertEquals([emptyForm(['web', 'api'], false).scope, emptyForm(['web', 'api'], false).team], ['team', 'web'])
  assertEquals(emptyForm(['web'], true).scope, 'organisation')
})

Deno.test('formErrors catches what the server would refuse', () => {
  const base = { ...emptyForm(), name: 'r' }
  assertEquals(formErrors(base), {})
  assert(formErrors({ ...base, name: '' }).name)
  assert(formErrors({ ...base, scope: 'team', team: '' }).team)
  assert(formErrors({ ...base, maxPerHour: '0' }).maxPerHour)
  assert(formErrors({ ...base, maxPerHour: '2.5' }).maxPerHour)
  assert(formErrors({ ...base, actions: [] }).actions)
  assert(formErrors({ ...base, actions: [{ ...emptyAction('notify'), audience: 'team' }] })['actions.0.audience'])
  assert(formErrors({ ...base, actions: [{ ...emptyAction('notify'), title: '{{password}}' }] })['actions.0.title'])
  const wf = formErrors({ ...base, actions: [{ ...emptyAction('start-workflow'), namespace: 'Dev', template: '', parameters: 'oops' }] })
  assert(wf['actions.0.namespace'] && wf['actions.0.template'] && wf['actions.0.parameters'])
  assert(formErrors({ ...base, actions: [emptyAction('open-issue')] })['actions.0.project'])
  // rollback: an alert names no rollout, so it needs a target; a rollout event does not
  assert(formErrors({ ...base, trigger: 'alert', actions: [emptyAction('rollback')] })['actions.0.target'])
  assertEquals(formErrors({ ...base, trigger: 'rollout', actions: [emptyAction('rollback')] }), {})
  assertEquals(formErrors({ ...base, trigger: 'alert', actions: [{ ...emptyAction('rollback'), target: 'prod/checkout' }] }), {})
  assert(
    formErrors({
      ...base,
      trigger: 'promotion',
      actions: [{ ...emptyAction('rollback'), mode: 'repromote-previous', target: 'bad target' }],
    })['actions.0.target'],
  )
})

Deno.test('parameters are name=value lines', () => {
  assertEquals(parseParameters('a=1\n\n b = {{title}} \nc=x=y'), { ok: true, value: { a: '1', b: '{{title}}', c: 'x=y' } })
  assertEquals(parseParameters('=1'), { ok: false, line: '=1' })
})

Deno.test('words for triggers, actions and statuses', () => {
  assertEquals(describeTrigger(saved.trigger), 'A deploy (failed) of checkout, cart* in prod')
  assertEquals(describeTrigger({ type: 'scorecard-drop', belowGrade: 'C' }), 'A scorecard grade drop below C')
  assertEquals(describeAction(saved.actions[0]), 'Abort the rollout')
  assertEquals(describeAction({ kind: 'rollback', mode: 'repromote-previous', target: 'adhar/prod' }), 'Re-promote previous freight to adhar/prod')
  assertEquals(runStatusTone('partial'), 'degraded')
  assertEquals(runStatusTone('refused'), 'failed')
  assertEquals(TRIGGERS.length, 6)
})

Deno.test('history links read back only valid ids', () => {
  assertEquals(historyHref({ rule: 'rule-1', run: 'run-ab' }), '/platform?section=automation-runs&rule=rule-1&run=run-ab')
  assertEquals(readHistorySearch('?section=automation-runs&rule=rule-1&run=run-ab&status=failed'), { rule: 'rule-1', run: 'run-ab', status: 'failed' })
  assertEquals(readHistorySearch('?rule=../x&run=<script>&status=weird'), {})
})

Deno.test('durationOf', () => {
  assertEquals(durationOf({ startedAt: '2026-12-16T00:00:00Z', finishedAt: '2026-12-16T00:00:01.500Z' }), '1.5 s')
  assertEquals(durationOf({ startedAt: '2026-12-16T00:00:00Z' }), '—')
})
