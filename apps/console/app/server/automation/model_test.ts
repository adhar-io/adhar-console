import { assert, assertEquals, assertNotEquals, assertStringIncludes } from 'jsr:@std/assert@1'
import {
  type AutomationEvent,
  eventFromAlert,
  eventFromScorecardDrop,
  eventFromSignal,
  eventSummary,
  explainMismatch,
  globMatch,
  hierarchyOf,
  parseEvent,
  parseRule,
  parseScoreHistory,
  renderTemplate,
  ruleSelects,
  runIdOf,
  runStatusOf,
  sampleEvent,
  scorecardDrops,
  TRIGGER_TYPES,
  triggerMatches,
  unknownPlaceholders,
} from './model.ts'

const ok = (b: unknown) => {
  const p = parseRule(b)
  if (!p.ok) throw new Error(`expected a valid rule, got: ${p.detail}`)
  return p.value
}
const bad = (b: unknown) => {
  const p = parseRule(b)
  if (p.ok) throw new Error('expected the rule to be refused')
  return p.detail
}
const notifyOwner = { kind: 'notify', audience: 'owner' }

/* ─────────── validation ─────────── */

Deno.test('parseRule: a minimal rule gets the defaults and only the fields it may have', () => {
  const r = ok({ name: ' Page me ', trigger: { type: 'deploy' }, actions: [notifyOwner], owner: { id: 'forged' }, organisation: 'other', version: 99 })
  assertEquals(r, {
    name: 'Page me',
    enabled: true,
    scope: { kind: 'organisation' },
    trigger: { type: 'deploy' },
    actions: [{ kind: 'notify', audience: 'owner' }],
    maxPerHour: 12,
  })
  assert(!('owner' in r) && !('organisation' in r) && !('version' in r))
})

Deno.test('parseRule: names, actions and throttles are bounded', () => {
  assertStringIncludes(bad({ trigger: { type: 'deploy' }, actions: [notifyOwner] }), 'name')
  assertStringIncludes(bad({ name: 'x', trigger: { type: 'deploy' }, actions: [] }), 'at least one action')
  assertStringIncludes(bad({ name: 'x', trigger: { type: 'deploy' }, actions: Array(11).fill(notifyOwner) }), 'At most 10')
  assertStringIncludes(bad({ name: 'x', trigger: { type: 'deploy' }, actions: [notifyOwner], maxPerHour: 0 }), 'maxPerHour')
  assertStringIncludes(bad({ name: 'x', trigger: { type: 'deploy' }, actions: [notifyOwner], maxPerHour: 121 }), 'maxPerHour')
  assertEquals(ok({ name: 'x', trigger: { type: 'deploy' }, actions: [notifyOwner], maxPerHour: 120 }).maxPerHour, 120)
})

Deno.test('parseRule: triggers only accept their own outcomes and filters', () => {
  assertStringIncludes(bad({ name: 'x', trigger: { type: 'nope' }, actions: [notifyOwner] }), 'trigger.type')
  assertStringIncludes(bad({ name: 'x', trigger: { type: 'deploy', outcomes: ['degraded'] }, actions: [notifyOwner] }), 'succeeded, failed')
  assertStringIncludes(bad({ name: 'x', trigger: { type: 'deploy', alertNames: ['X'] }, actions: [notifyOwner] }), 'not an alert trigger')
  assertStringIncludes(bad({ name: 'x', trigger: { type: 'deploy', belowGrade: 'C' }, actions: [notifyOwner] }), 'scorecard drops only')
  assertStringIncludes(bad({ name: 'x', trigger: { type: 'scorecard-drop', belowGrade: 'F' }, actions: [notifyOwner] }), 'A, B, C or D')
  assertStringIncludes(bad({ name: 'x', trigger: { type: 'deploy', applications: ['a b'] }, actions: [notifyOwner] }), 'not a name')
  assertEquals(ok({ name: 'x', trigger: { type: 'alert', alertNames: ['High*'], severities: ['critical'] }, actions: [notifyOwner] }).trigger, {
    type: 'alert',
    alertNames: ['High*'],
    severities: ['critical'],
  })
})

Deno.test('parseRule: a team scope names a team, and only a team rule may notify its team', () => {
  assertStringIncludes(bad({ name: 'x', scope: { kind: 'team' }, trigger: { type: 'deploy' }, actions: [notifyOwner] }), 'names its team')
  assertStringIncludes(bad({ name: 'x', trigger: { type: 'deploy' }, actions: [{ kind: 'notify', audience: 'team' }] }), 'team-scoped')
  assertEquals(
    ok({ name: 'x', scope: { kind: 'team', team: 'payments' }, trigger: { type: 'deploy' }, actions: [{ kind: 'notify', audience: 'team' }] }).scope,
    {
      kind: 'team',
      team: 'payments',
    },
  )
})

Deno.test('parseRule: actions are rebuilt from known fields; templates may only name known values', () => {
  const r = ok({
    name: 'x',
    trigger: { type: 'build-failed' },
    actions: [{ kind: 'start-workflow', namespace: 'dev', template: 'triage', parameters: { app: '{{application}}' }, serviceAccountName: 'cluster-admin' }],
  })
  assertEquals(r.actions, [{ kind: 'start-workflow', namespace: 'dev', template: 'triage', parameters: { app: '{{application}}' } }])
  assertStringIncludes(bad({ name: 'x', trigger: { type: 'deploy' }, actions: [{ kind: 'notify', title: '{{secret}}' }] }), '{{secret}}')
  assertStringIncludes(bad({ name: 'x', trigger: { type: 'deploy' }, actions: [{ kind: 'start-workflow', namespace: 'Dev!', template: 't' }] }), 'namespace')
  assertStringIncludes(bad({ name: 'x', trigger: { type: 'deploy' }, actions: [{ kind: 'open-issue', project: '' }] }), 'Plane project')
  assertStringIncludes(bad({ name: 'x', trigger: { type: 'deploy' }, actions: [{ kind: 'exec', command: 'rm' }] }), 'kind must be')
})

Deno.test('parseRule: a rollback needs a target the event does not supply', () => {
  // rollouts and deploys name their rollout; promotions their stage
  ok({ name: 'x', trigger: { type: 'rollout' }, actions: [{ kind: 'rollback', mode: 'abort-rollout' }] })
  ok({ name: 'x', trigger: { type: 'deploy' }, actions: [{ kind: 'rollback', mode: 'abort-rollout' }] })
  ok({ name: 'x', trigger: { type: 'promotion' }, actions: [{ kind: 'rollback', mode: 'repromote-previous' }] })
  assertStringIncludes(bad({ name: 'x', trigger: { type: 'alert' }, actions: [{ kind: 'rollback', mode: 'abort-rollout' }] }), 'give the rollback a target')
  assertStringIncludes(bad({ name: 'x', trigger: { type: 'scorecard-drop' }, actions: [{ kind: 'rollback', mode: 'repromote-previous' }] }), 'target')
  ok({ name: 'x', trigger: { type: 'alert' }, actions: [{ kind: 'rollback', mode: 'abort-rollout', target: 'prod/checkout' }] })
  assertStringIncludes(
    bad({ name: 'x', trigger: { type: 'alert' }, actions: [{ kind: 'rollback', mode: 'abort-rollout', target: 'prod/a/b' }] }),
    '<namespace>/<rollout>',
  )
})

/* ─────────── templating ─────────── */

Deno.test('renderTemplate substitutes values and evaluates nothing', () => {
  const ev = sampleEvent('scorecard-drop')
  assertEquals(renderTemplate('{{application}} went {{previousGrade}}→{{grade}} ({{score}})', ev), 'checkout went B→D (61)')
  assertEquals(renderTemplate('{{ constructor }}{{__proto__}}${1+1}', ev), '{{__proto__}}${1+1}')
  assertEquals(renderTemplate('x'.repeat(50), ev, 10), 'x'.repeat(10))
  assertEquals(unknownPlaceholders('{{title}} {{nope}} {{ team }}'), ['nope'])
})

/* ─────────── matching ─────────── */

Deno.test('globMatch is a literal match except for *', () => {
  assert(globMatch('check*', 'checkout'))
  assert(globMatch('*', 'anything'))
  assert(!globMatch('a.c', 'abc'))
  assert(!globMatch('check', 'checkout'))
})

Deno.test('triggerMatches: type, outcome, application/environment globs, alert and grade filters', () => {
  const deploy = sampleEvent('deploy') // failed, checkout, dev
  assert(triggerMatches({ type: 'deploy' }, deploy))
  assert(!triggerMatches({ type: 'promotion' }, deploy))
  assert(!triggerMatches({ type: 'deploy', outcomes: ['succeeded'] }, deploy))
  assert(triggerMatches({ type: 'deploy', applications: ['check*'], environments: ['dev', 'test'] }, deploy))
  assert(!triggerMatches({ type: 'deploy', environments: ['prod'] }, deploy))
  assert(!triggerMatches({ type: 'deploy', applications: ['x'] }, { ...deploy, application: undefined }))
  const alert = sampleEvent('alert')
  assert(triggerMatches({ type: 'alert', alertNames: ['High*'], severities: ['critical'] }, alert))
  assert(!triggerMatches({ type: 'alert', severities: ['warning'] }, alert))
  const drop = sampleEvent('scorecard-drop') // B → D
  assert(triggerMatches({ type: 'scorecard-drop', belowGrade: 'C' }, drop))
  assert(!triggerMatches({ type: 'scorecard-drop', belowGrade: 'D' }, drop))
  // an outcome the type never reports never matches, even with no outcome filter
  assert(!triggerMatches({ type: 'deploy' }, { ...deploy, outcome: 'running' }))
})

Deno.test('ruleSelects: a paused rule and a team rule on another team select nothing', () => {
  const ev = { ...sampleEvent('deploy'), team: 'payments' }
  const rule = { enabled: true, scope: { kind: 'organisation' } as const, trigger: { type: 'deploy' as const } }
  assert(ruleSelects(rule, ev))
  assert(!ruleSelects({ ...rule, enabled: false }, ev))
  assert(ruleSelects({ ...rule, scope: { kind: 'team', team: 'payments' } }, ev))
  assert(!ruleSelects({ ...rule, scope: { kind: 'team', team: 'search' } }, ev))
  assert(!ruleSelects({ ...rule, scope: { kind: 'team', team: 'search' } }, { ...ev, team: undefined }))
})

Deno.test('explainMismatch says why, in words', () => {
  const ev = sampleEvent('deploy')
  const rule = { enabled: true, scope: { kind: 'organisation' } as const, trigger: { type: 'deploy' as const } }
  assertEquals(explainMismatch(rule, ev), null)
  assertStringIncludes(explainMismatch({ ...rule, trigger: { type: 'alert' } }, ev)!, 'alert events')
  assertStringIncludes(explainMismatch({ ...rule, trigger: { type: 'deploy', outcomes: ['succeeded'] } }, ev)!, 'this event is failed')
  assertStringIncludes(explainMismatch({ ...rule, scope: { kind: 'team', team: 'search' } }, ev)!, 'not about any team')
  assertStringIncludes(explainMismatch({ ...rule, enabled: false }, ev)!, 'paused')
})

/* ─────────── tenancy of an event ─────────── */

Deno.test('hierarchyOf: the namespace decides; an object label counts only where the namespace belongs to no organisation', () => {
  const nsAcme = { 'adhar.io/organisation': 'acme', 'adhar.io/team': 'web' }
  // a tenant labelling its own object as another organisation's changes nothing
  assertEquals(hierarchyOf({ 'adhar.io/organisation': 'victim', 'adhar.io/team': 'x' }, nsAcme), { organisation: 'acme', team: 'web' })
  assertEquals(hierarchyOf({ 'adhar.io/organisation': 'adhar', 'adhar.io/team': 'platform' }, {}), { organisation: 'adhar', team: 'platform' })
  assertEquals(hierarchyOf(undefined, undefined), {})
})

const argoApp = (o: { org?: string; app?: string; dest?: string } = {}) => ({
  metadata: {
    name: 'adhar-checkout-dev',
    namespace: 'adhar-system',
    labels: {
      ...(o.app !== '' ? { 'adhar.io/application': o.app ?? 'checkout' } : {}),
      'adhar.io/environment': 'dev',
      'adhar.io/organisation': o.org ?? 'victim',
    },
  },
  spec: { destination: { namespace: o.dest ?? 'dev' } },
  status: { operationState: { syncResult: { revision: 'abcdef0123456789' } } },
})
const nsLabels = (m: Record<string, Record<string, string>>) => (ns: string) => m[ns]

Deno.test('eventFromSignal: an Argo CD sync of a workload app is a deploy in its destination namespace', () => {
  const ev = eventFromSignal(
    'argocd-sync',
    argoApp(),
    { signature: '2026-12-16T00:00:00Z/failed', doc: { title: 'Sync failed', key: 'argocd-sync:adhar-system/adhar-checkout-dev:2026-12-16T00:00:00Z:failed' } },
    nsLabels({
      dev: { 'adhar.io/organisation': 'adhar', 'adhar.io/team': 'platform' },
    }),
  )!
  assertEquals(ev.type, 'deploy')
  assertEquals(ev.outcome, 'failed')
  assertEquals(ev.id, 'argocd-sync:adhar-system/adhar-checkout-dev:2026-12-16T00:00:00Z:failed')
  assertEquals([ev.namespace, ev.organisation, ev.team, ev.application, ev.environment, ev.revision], [
    'dev',
    'adhar',
    'platform',
    'checkout',
    'dev',
    'abcdef0',
  ])
  // a platform package (no application label) is not a deploy of anyone's app
  assertEquals(eventFromSignal('argocd-sync', argoApp({ app: '' }), { signature: 'x/failed', doc: { title: 't', key: 'k' } }, nsLabels({})), null)
  // running is not an outcome; no key is no event
  assertEquals(eventFromSignal('argocd-sync', argoApp(), { signature: 'x/running', doc: { title: 't', key: 'k' } }, nsLabels({})), null)
  assertEquals(eventFromSignal('argocd-sync', argoApp(), { signature: 'x/failed', doc: { title: 't' } }, nsLabels({})), null)
})

Deno.test('eventFromSignal: promotions, failed builds and rollouts', () => {
  const nsl = nsLabels({
    adhar: { 'adhar.io/organisation': 'adhar' },
    prod: { 'adhar.io/organisation': 'adhar', 'adhar.io/team': 'platform', 'adhar.io/environment': 'prod' },
  })
  const promo = eventFromSignal(
    'kargo-promotion',
    {
      metadata: { name: 'test.01abc', namespace: 'adhar', annotations: { 'adhar.io/automation-rule': 'rule-1' } },
      spec: { stage: 'test' },
      status: { freight: { origin: { name: 'checkout' } } },
    },
    { signature: 'failed', doc: { title: 'p', key: 'kargo-promotion:adhar/test.01abc:failed' } },
    nsl,
  )!
  assertEquals([promo.type, promo.outcome, promo.application, promo.environment, promo.causedByRule], ['promotion', 'failed', 'checkout', 'test', 'rule-1'])
  assertEquals(promo.subject?.stage, { project: 'adhar', name: 'test' })

  const build = eventFromSignal('tekton', {
    metadata: { name: 'app-ci-x', namespace: 'adhar-system', labels: { 'adhar.io/app': 'checkout', 'tekton.dev/pipeline': 'app-ci' } },
  }, {
    signature: 'False/Failed',
    doc: { title: 'b', key: 'tekton:adhar-system/app-ci-x:False' },
  }, nsl)!
  assertEquals([build.type, build.outcome, build.application], ['build-failed', 'failed', 'checkout'])
  assertEquals(
    eventFromSignal('tekton', { metadata: { name: 'r', namespace: 'x' } }, { signature: 'True/Succeeded', doc: { title: 'b', key: 'k' } }, nsl),
    null,
  )

  const ro = eventFromSignal('argo-rollouts', { metadata: { name: 'checkout', namespace: 'prod', labels: { 'adhar.io/organisation': 'victim' } } }, {
    signature: 'h1/degraded',
    doc: { title: 'r', key: 'argo-rollouts:prod/checkout:h1:degraded' },
  }, nsl)!
  assertEquals([ro.type, ro.outcome, ro.organisation, ro.team, ro.environment], ['rollout', 'degraded', 'adhar', 'platform', 'prod'])
  assertEquals(ro.subject?.rollout, { namespace: 'prod', name: 'checkout' })
  assertEquals(
    eventFromSignal('argo-rollouts', { metadata: { name: 'c', namespace: 'prod' } }, { signature: 'h/healthy', doc: { title: 'r', key: 'k' } }, nsl),
    null,
  )
  assertEquals(eventFromSignal('cnpg', { metadata: { name: 'c', namespace: 'prod' } }, { signature: 's', doc: { title: 'r', key: 'k' } }, nsl), null)
})

Deno.test('eventFromAlert: only firing alerts with a fingerprint; one id per (fingerprint, start)', () => {
  const a = {
    status: 'firing',
    labels: { alertname: 'HighErrorRate', severity: 'critical', namespace: 'prod' },
    annotations: { summary: 'Errors' },
    startsAt: '2026-12-16T01:00:00Z',
    fingerprint: 'fp1',
  }
  const ev = eventFromAlert(a, 'adhar', nsLabels({ prod: { 'adhar.io/organisation': 'adhar', 'adhar.io/team': 'platform', 'adhar.io/environment': 'prod' } }))!
  assertEquals(ev.id, 'alert:fp1:2026-12-16T01:00:00Z')
  assertEquals([ev.organisation, ev.team, ev.environment, ev.subject?.alert?.severity], ['adhar', 'platform', 'prod', 'critical'])
  assertEquals(eventFromAlert({ ...a, status: 'resolved' }, 'adhar', nsLabels({})), null)
  assertEquals(eventFromAlert({ ...a, fingerprint: undefined }, 'adhar', nsLabels({})), null)
  assertEquals(eventFromAlert({ ...a, labels: { alertname: 'Watchdog' } }, 'adhar', nsLabels({})), null)
})

/* ─────────── scorecards ─────────── */

Deno.test('scorecardDrops: consecutive runs only, worse grades only, newer than the cursor', () => {
  const history = parseScoreHistory(JSON.stringify([
    { at: '2026-12-16T02:00:00Z', services: { checkout: { score: 55, grade: 'D' }, search: { score: 90, grade: 'A' }, cart: { score: 80, grade: 'B' } } },
    { at: '2026-12-16T01:00:00Z', services: { checkout: { score: 80, grade: 'B' }, search: { score: 85, grade: 'B' } } },
    { at: 'garbage', services: {} },
    { at: '2026-12-16T00:00:00Z', services: { checkout: { score: 82, grade: 'B' } } },
  ]))
  assertEquals(history.length, 3)
  const drops = scorecardDrops(history, 0, (s) => (s === 'checkout' ? { namespace: 'prod', environment: 'prod' } : undefined))
  // checkout B→D; search improved; cart is new
  assertEquals(drops, [{ service: 'checkout', from: 'B', to: 'D', score: 55, at: '2026-12-16T02:00:00Z', namespace: 'prod', environment: 'prod' }])
  assertEquals(scorecardDrops(history, Date.parse('2026-12-16T02:00:00Z'), () => undefined), [])
  const ev = eventFromScorecardDrop(drops[0], nsLabels({ prod: { 'adhar.io/organisation': 'acme', 'adhar.io/team': 'shop' } }))
  assertEquals([ev.id, ev.organisation, ev.team, ev.subject?.scorecard?.to], ['scorecard:checkout:2026-12-16T02:00:00Z', 'acme', 'shop', 'D'])
  assertEquals(parseScoreHistory('{not json'), [])
})

/* ─────────── runs ─────────── */

Deno.test('runIdOf is deterministic per (rule, event) and distinct otherwise', async () => {
  assertEquals(await runIdOf('rule-a', 'ev-1'), await runIdOf('rule-a', 'ev-1'))
  assertNotEquals(await runIdOf('rule-a', 'ev-1'), await runIdOf('rule-a', 'ev-2'))
  assertNotEquals(await runIdOf('rule-a', 'ev-1'), await runIdOf('rule-b', 'ev-1'))
  // the separator keeps (a, bc) and (ab, c) apart
  assertNotEquals(await runIdOf('rule-a', 'bc'), await runIdOf('rule-ab', 'c'))
  assert(/^run-[0-9a-f]{40}$/.test(await runIdOf('rule-a', 'ev-1')))
})

Deno.test('runStatusOf summarises the actions', () => {
  const a = (status: 'succeeded' | 'failed' | 'refused' | 'skipped') => ({ index: 0, kind: 'notify' as const, summary: '', status })
  assertEquals(runStatusOf([]), 'skipped')
  assertEquals(runStatusOf([a('succeeded'), a('skipped')]), 'succeeded')
  assertEquals(runStatusOf([a('succeeded'), a('failed')]), 'partial')
  assertEquals(runStatusOf([a('refused'), a('refused')]), 'refused')
  assertEquals(runStatusOf([a('refused'), a('failed')]), 'failed')
})

Deno.test('samples cover every trigger type and match a default rule of that type', () => {
  for (const t of TRIGGER_TYPES) {
    const ev = sampleEvent(t, { organisation: 'acme' })
    assert(triggerMatches({ type: t }, ev), t)
    assertEquals(ev.organisation, 'acme')
  }
})

Deno.test('parseEvent re-validates a client-described event and drops anything unknown', () => {
  const ev = parseEvent({ ...sampleEvent('rollout'), injected: 'x', subject: { rollout: { namespace: 'prod', name: 'c' }, stage: { project: 1 } } }) as
    & AutomationEvent
    & { injected?: string }
  assertEquals(ev.type, 'rollout')
  assertEquals(ev.injected, undefined)
  assertEquals(ev.subject, { rollout: { namespace: 'prod', name: 'c' } })
  assertEquals(parseEvent({ type: 'deploy', outcome: 'exploded' }), null)
  assertEquals(parseEvent('x'), null)
})

Deno.test('eventSummary keeps a bounded subset', () => {
  const s = eventSummary({ ...sampleEvent('deploy'), title: 'x'.repeat(500) })
  assertEquals(s.title.length, 200)
  assert(!('subject' in s) && !('description' in s))
})
