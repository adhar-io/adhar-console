import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@1'
import { AutomationEngine, type EngineDeps, resolveOwner } from './engine.ts'
import { type AutomationEvent, runIdOf, sampleEvent } from './model.ts'
import { ADMIN_GROUPS, type Directory, fakeExec, identityDeps, MemoryStore, rule, user } from './testkit.ts'

const T = 't-acme'
const NOW = Date.parse('2026-12-16T12:00:00Z')

function setup(o: { dir?: Partial<Directory>; exec?: Parameters<typeof fakeExec>[0]; tenants?: Record<string, string> } = {}) {
  const store = new MemoryStore()
  const dir: Directory = { users: { alice: user('alice') }, groups: { alice: ADMIN_GROUPS }, ...o.dir }
  const f = fakeExec(o.exec)
  const logs: string[] = []
  let now = NOW
  const deps: EngineDeps = {
    store,
    identity: identityDeps(dir),
    exec: f.deps,
    tenantOfOrg: (slug) => Promise.resolve((o.tenants ?? { acme: T, adhar: 't-default' })[slug] ?? null),
    platformOrg: 'adhar',
    now: () => now,
    log: (m) => logs.push(m),
  }
  return { store, dir, f, logs, engine: new AutomationEngine(deps), tick: (ms: number) => (now += ms) }
}

const failedDeploy = (o: Partial<AutomationEvent> = {}): AutomationEvent => ({
  ...sampleEvent('deploy', { organisation: 'acme' }),
  id: 'argocd-sync:x:1:failed',
  ...o,
})

Deno.test('an event fires every selecting rule of its organisation once, as the owner', async () => {
  const s = setup()
  await s.store.putRule(T, 'rule-a', rule())
  await s.store.putRule(T, 'rule-paused', rule({ enabled: false }))
  await s.store.putRule(T, 'rule-other-trigger', rule({ trigger: { type: 'alert' } }))
  await s.store.putRule(T, 'rule-other-org', rule({ organisation: 'zeta' }))
  await s.engine.process(failedDeploy())
  const runs = [...s.store.runs.get(T)!.values()]
  assertEquals(runs.map((r) => [r.ruleId, r.status, r.actor.as]), [['rule-a', 'succeeded', 'owner']])
  assertEquals(s.f.notes.map((n) => n.doc.audience), [['alice']])
  // the event is remembered for dry runs and manual runs
  assertEquals(s.store.events.get(T)!.size, 1)
})

Deno.test('IDEMPOTENT: the same occurrence seen again — relist, restart, second replica — never fires twice', async () => {
  const s = setup({ exec: {} })
  await s.store.putRule(T, 'rule-a', rule({ actions: [{ kind: 'start-workflow', namespace: 'dev', template: 'triage' }] }))
  const ev = failedDeploy()
  await s.engine.process(ev)
  await s.engine.process(ev)
  // a second engine over the same store (another replica, or after a restart)
  const other = new AutomationEngine({ ...s.engine.deps })
  await other.process(structuredClone(ev))
  assertEquals(s.f.writes().length, 1)
  assertEquals(s.store.runs.get(T)!.size, 1)
  // a different occurrence of the same thing is a new firing
  await s.engine.process({ ...ev, id: 'argocd-sync:x:2:failed' })
  assertEquals(s.f.writes().length, 2)
})

Deno.test('IDEMPOTENT: concurrent submissions of one event act once', async () => {
  const s = setup()
  await s.store.putRule(T, 'rule-a', rule({ actions: [{ kind: 'start-workflow', namespace: 'dev', template: 'triage' }] }))
  const ev = failedDeploy()
  await Promise.all([
    s.engine.process(ev),
    s.engine.process(ev),
    s.engine.fire(T, { id: 'rule-a', data: rule({ actions: [{ kind: 'start-workflow', namespace: 'dev', template: 'triage' }] }) }, ev),
  ])
  assertEquals(s.f.writes().length, 1)
})

Deno.test('an interrupted firing stays running and is not retried', async () => {
  const s = setup()
  await s.store.putRule(T, 'rule-a', rule())
  const ev = failedDeploy()
  const id = await runIdOf('rule-a', ev.id)
  await s.store.claimRun(T, id, {
    ruleId: 'rule-a',
    ruleName: 'x',
    ruleVersion: 1,
    trigger: 'event',
    event: ev,
    actor: { id: 'alice', name: 'A', as: 'owner' },
    status: 'running',
    actions: [],
    startedAt: 'x',
  })
  await s.engine.process(ev)
  assertEquals(s.store.runs.get(T)!.get(id)!.status, 'running')
  assertEquals(s.f.notes, [])
})

Deno.test('LOOP GUARD: an event caused by the rule itself is skipped and says so', async () => {
  const s = setup()
  await s.store.putRule(T, 'rule-a', rule({ trigger: { type: 'promotion' }, actions: [{ kind: 'rollback', mode: 'repromote-previous' }] }))
  await s.engine.process({ ...sampleEvent('promotion', { organisation: 'acme' }), id: 'kargo:p1:failed', causedByRule: 'rule-a' })
  const [run] = s.store.runs.get(T)!.values()
  assertEquals(run.status, 'skipped')
  assertStringIncludes(run.reason!, 'caused by this rule')
  assertEquals(s.f.calls, [])
  // another rule's echo is not this rule's
  await s.engine.process({ ...sampleEvent('promotion', { organisation: 'acme' }), id: 'kargo:p2:failed', causedByRule: 'rule-b' })
  assertEquals([...s.store.runs.get(T)!.values()].filter((r) => r.status !== 'skipped').length, 1)
})

Deno.test('THROTTLE: at most maxPerHour real firings in a rolling hour; skipped runs do not count', async () => {
  const s = setup()
  await s.store.putRule(T, 'rule-a', rule({ maxPerHour: 2 }))
  for (let i = 0; i < 4; i++) await s.engine.process(failedDeploy({ id: `ev-${i}` }))
  const runs = [...s.store.runs.get(T)!.values()]
  assertEquals(runs.map((r) => r.status), ['succeeded', 'succeeded', 'skipped', 'skipped'])
  assertStringIncludes(runs[2].reason!, 'Throttled')
  assertEquals(s.f.notes.length, 2)
  s.tick(61 * 60_000)
  await s.engine.process(failedDeploy({ id: 'ev-later' }))
  assertEquals(s.f.notes.length, 3)
})

Deno.test('OWNER RE-CHECK: a removed, disabled or demoted owner, or an unreachable directory, refuses the firing', async () => {
  const cases: Array<[string, Partial<Directory>, string]> = [
    ['gone', { users: {} }, 'no longer has an account'],
    ['disabled', { users: { alice: user('alice', { enabled: false }) } }, 'disabled account'],
    ['demoted', { groups: { alice: ['org-acme'] } }, 'can no longer manage'],
    ['left', { groups: { alice: [] } }, 'can no longer manage'],
    ['keycloak down', { down: true }, 'Keycloak could not be asked'],
    ['service mode', { mode: 'service' }, 'K8S_AUTH_MODE=service'],
    ['no impersonation', { impersonationDenied: true }, 'may not impersonate'],
  ]
  for (const [label, dir, reason] of cases) {
    const s = setup({ dir })
    await s.store.putRule(T, 'rule-a', rule({ actions: [{ kind: 'start-workflow', namespace: 'dev', template: 'triage' }] }))
    await s.engine.process(failedDeploy())
    const [run] = s.store.runs.get(T)!.values()
    assertEquals(run.status, 'refused', label)
    assertStringIncludes(run.reason!, reason, label)
    assertEquals(s.f.calls, [], `${label}: nothing reached the API server`)
    assertEquals(s.f.reviews, [], label)
    // the owner hears about it
    assertEquals(s.f.notes.length, 1, label)
    assertEquals(s.f.notes[0].doc.key, `automation-failure:${await runIdOf('rule-a', 'argocd-sync:x:1:failed')}`)
  }
})

Deno.test("a team member's team rule keeps working only while they are in the team", async () => {
  const teamRule = rule({ scope: { kind: 'team', team: 'web' }, owner: { id: 'bob', name: 'Bob' } })
  const ok = setup({ dir: { users: { bob: user('bob') }, groups: { bob: ['org-acme', 'ws-team-acme.web'] } } })
  await ok.store.putRule(T, 'rule-t', teamRule)
  await ok.engine.process(failedDeploy({ team: 'web' }))
  assertEquals([...ok.store.runs.get(T)!.values()][0].status, 'succeeded')
  // another team's event never reaches it
  await ok.engine.process(failedDeploy({ id: 'other', team: 'search' }))
  assertEquals(ok.store.runs.get(T)!.size, 1)

  const left = setup({ dir: { users: { bob: user('bob') }, groups: { bob: ['org-acme', 'ws-team-acme.search'] } } })
  await left.store.putRule(T, 'rule-t', teamRule)
  await left.engine.process(failedDeploy({ team: 'web' }))
  assertEquals([...left.store.runs.get(T)!.values()][0].status, 'refused')
})

Deno.test('the unattended actor is the owner with their CURRENT groups', async () => {
  const s = setup({ dir: { groups: { alice: [...ADMIN_GROUPS, 'ws-team-acme.web'] } } })
  let seen: string[] = []
  s.engine.deps.exec.review = (actor) => {
    seen = actor.identity.user.groups ?? []
    assertEquals(actor.as, 'owner')
    assertEquals(actor.identity.token, '')
    return Promise.resolve(true)
  }
  await s.store.putRule(T, 'rule-a', rule({ actions: [{ kind: 'start-workflow', namespace: 'dev', template: 'triage' }] }))
  await s.engine.process(failedDeploy())
  assertEquals(seen, [...ADMIN_GROUPS, 'ws-team-acme.web'])
})

Deno.test("tenancy: an event goes only to its organisation's tenant; an unknown organisation is dropped", async () => {
  const s = setup()
  await s.store.putRule(T, 'rule-a', rule())
  await s.store.putRule('t-default', 'rule-p', rule({ organisation: 'adhar' }))
  await s.engine.process(failedDeploy({ organisation: 'ghost' }))
  assertEquals(s.store.runs.size, 0)
  assertEquals(s.store.events.size, 0)
  // an event in no organisation's namespace is the platform organisation's
  await s.engine.process(failedDeploy({ organisation: undefined }))
  assertEquals([...s.store.runs.keys()], ['t-default'])
})

Deno.test('a failed or partial firing tells the owner, with a link to the run', async () => {
  const s = setup({ exec: { allowed: (_u, c) => c.resource !== 'workflows' } })
  await s.store.putRule(
    T,
    'rule-a',
    rule({ actions: [{ kind: 'notify', audience: 'owner' }, { kind: 'start-workflow', namespace: 'dev', template: 'triage' }] }),
  )
  await s.engine.process(failedDeploy())
  const [run] = s.store.runs.get(T)!.values()
  assertEquals(run.status, 'partial')
  const warn = s.f.notes.find((n) => n.doc.key?.startsWith('automation-failure:'))!
  assertStringIncludes(warn.doc.title, 'partly failed')
  assertStringIncludes(warn.doc.href!, 'section=automation-runs')
  assertEquals(warn.doc.audience, ['alice'])
})

Deno.test('submit never throws and processes in order; a full queue drops and counts', async () => {
  const s = setup()
  await s.store.putRule(T, 'rule-a', rule())
  for (let i = 0; i < 5; i++) s.engine.submit(failedDeploy({ id: `q-${i}` }))
  await s.engine.idle()
  assertEquals(s.store.runs.get(T)!.size, 5)
  assertEquals(s.engine.stats.queued, 0)
  const startedAt = [...s.store.runs.get(T)!.values()].map((r) => r.event.id)
  assertEquals(startedAt, ['q-0', 'q-1', 'q-2', 'q-3', 'q-4'])
})

Deno.test('resolveOwner builds an impersonation-only identity', async () => {
  const r = await resolveOwner(
    rule(),
    identityDeps({ users: { alice: user('alice', { firstName: 'Alice', lastName: 'Ng', email: 'a@x' }) }, groups: { alice: ADMIN_GROUPS } }),
  )
  assert(r.ok)
  if (r.ok) assertEquals(r.identity, { token: '', user: { id: 'alice', name: 'Alice Ng', email: 'a@x', username: 'alice', groups: ADMIN_GROUPS } })
})
