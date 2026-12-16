import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@1'
import type { AccessCheck } from '@adhar/auth/server'
import { describeCheck } from './authz.ts'
import { handleAutomation, type HandlerDeps, type RequestCtx } from './handler.ts'
import { eventDocIdOf, sampleEvent } from './model.ts'
import { ADMIN_GROUPS, type Directory, fakeExec, identityDeps, MemoryStore, rule, user } from './testkit.ts'

const T = 't-acme'

/**
 * People, by the `x-user` header: their token groups, and (separately) what
 * Keycloak says now. `denied` is what each may not do on the cluster.
 */
const PEOPLE: Record<string, { groups: string[] }> = {
  alice: { groups: ADMIN_GROUPS },
  carol: { groups: ADMIN_GROUPS },
  bob: { groups: ['org-acme', 'ws-team-acme.web'] },
  mia: { groups: ['org-acme'] },
  eve: { groups: ['org-zeta'] },
}

function setup(
  o: {
    live?: Record<string, string[]>
    liveDown?: boolean
    denied?: (user: string, c: AccessCheck) => boolean
    dir?: Partial<Directory>
    org?: string | null
  } = {},
) {
  const store = new MemoryStore()
  const f = fakeExec({ allowed: (u, c) => !(o.denied?.(u, c) ?? false) })
  const audits: Array<{ actor: string; action: string; target: string }> = []
  const asked: Array<{ user: string; check: string }> = []
  let n = 0
  const dir: Directory = {
    users: Object.fromEntries(Object.keys(PEOPLE).map((id) => [id, user(id)])),
    groups: Object.fromEntries(Object.entries(PEOPLE).map(([id, p]) => [id, o.live?.[id] ?? p.groups])),
    ...o.dir,
  }
  const deps: HandlerDeps = {
    context(req) {
      const id = req.headers.get('x-user')
      if (!id || !PEOPLE[id]) return Promise.resolve(null)
      const ctx: RequestCtx = { user: { id, name: id.toUpperCase(), groups: PEOPLE[id].groups }, tenant: T, org: o.org === undefined ? 'acme' : o.org }
      return Promise.resolve(ctx)
    },
    identity(req) {
      const id = req.headers.get('x-user')!
      return Promise.resolve({ token: `tok-${id}`, user: { id, name: id, email: '', username: id, groups: PEOPLE[id].groups } })
    },
    liveGroups(id) {
      if (o.liveDown) return Promise.reject(new Error('keycloak down'))
      return Promise.resolve(o.live?.[id] ?? PEOPLE[id].groups)
    },
    authorize(_req, check, id) {
      asked.push({ user: id.user.id, check: describeCheck(check) })
      return Promise.resolve(!(o.denied?.(id.user.id, check) ?? false))
    },
    store,
    exec: f.deps,
    identityDeps: identityDeps(dir),
    audit(_t, actor, action, target) {
      audits.push({ actor: actor.id, action, target: target.id })
      return Promise.resolve()
    },
    status: () => ({ running: true }),
    now: () => Date.parse('2026-12-16T12:00:00Z'),
    newId: () => `id${++n}`,
  }
  const call = async (who: string | null, method: string, path: string, body?: unknown) => {
    const res = await handleAutomation(
      new Request(`http://console/api/automation${path}`, {
        method,
        headers: { ...(who ? { 'x-user': who } : {}), 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      path.split('?')[0],
      deps,
    )
    return { status: res.status, body: await res.json() }
  }
  return { store, f, audits, asked, call, deps }
}

const wfRule = (o: Record<string, unknown> = {}) => ({
  name: 'Triage failed deploys',
  trigger: { type: 'deploy', outcomes: ['failed'] },
  actions: [{ kind: 'start-workflow', namespace: 'dev', template: 'triage', parameters: { app: '{{application}}' } }],
  ...o,
})

Deno.test('who may see anything: signed in, in an organisation, a member of it', async () => {
  const s = setup()
  assertEquals((await s.call(null, 'GET', '/rules')).status, 401)
  assertEquals((await s.call('eve', 'GET', '/rules')).status, 403)
  assertEquals((await setup({ org: null }).call('alice', 'GET', '/rules')).body.error, 'no_organisation')
  assertEquals((await s.call('mia', 'GET', '/rules')).status, 200)
  // samples are for anyone signed in
  assertEquals((await s.call('eve', 'GET', '/samples')).body.items.length, 6)
})

Deno.test('create: the saver becomes the owner — whatever the body says — and the save is audited', async () => {
  const s = setup()
  const r = await s.call('alice', 'POST', '/rules', { ...wfRule(), owner: { id: 'mallory', name: 'M' }, organisation: 'zeta', version: 50 })
  assertEquals(r.status, 201)
  assertEquals(r.body.rule.owner, { id: 'alice', name: 'ALICE' })
  assertEquals(r.body.rule.organisation, 'acme')
  assertEquals(r.body.rule.version, 1)
  assertEquals(s.audits, [{ actor: 'alice', action: 'automation-rule.create', target: r.body.id }])
  // the saver passed, as themselves, what the action will be asked
  assertEquals(s.asked, [{ user: 'alice', check: 'create workflows.argoproj.io in dev' }, {
    user: 'alice',
    check: 'get workflowtemplates.argoproj.io "triage" in dev',
  }])
})

Deno.test("create: organisation rules need an organisation admin; a team member may manage their team's", async () => {
  const s = setup()
  const orgRule = await s.call('bob', 'POST', '/rules', wfRule())
  assertEquals(orgRule.status, 403)
  assertStringIncludes(orgRule.body.detail, 'scope the rule to one of your teams')
  assertEquals((await s.call('bob', 'POST', '/rules', wfRule({ scope: { kind: 'team', team: 'web' } }))).status, 201)
  assertEquals((await s.call('bob', 'POST', '/rules', wfRule({ scope: { kind: 'team', team: 'search' } }))).status, 403)
  assertEquals((await s.call('mia', 'POST', '/rules', wfRule({ scope: { kind: 'team', team: 'web' } }))).status, 403)
})

Deno.test('create: membership is read live — a token that still says admin is not enough', async () => {
  const s = setup({ live: { alice: ['org-acme'] } })
  assertEquals((await s.call('alice', 'POST', '/rules', wfRule())).status, 403)
  const down = setup({ liveDown: true })
  const r = await down.call('alice', 'POST', '/rules', wfRule())
  assertEquals(r.status, 503)
  assertEquals(down.store.rules.size, 0)
})

Deno.test('SAVE CHECKS: an enabled rule whose actions the saver may not take is refused; a paused one is saved', async () => {
  const s = setup({ denied: (_u, c) => c.resource === 'workflows' })
  const r = await s.call('alice', 'POST', '/rules', wfRule())
  assertEquals(r.status, 403)
  assertEquals(r.body.error, 'actions_not_allowed')
  assertStringIncludes(r.body.detail, 'create workflows.argoproj.io in dev')
  assertEquals(s.store.rules.size, 0)
  const paused = await s.call('alice', 'POST', '/rules', wfRule({ enabled: false }))
  assertEquals(paused.status, 201)
  // enabling it later asks again
  const en = await s.call('alice', 'POST', `/rules/${paused.body.id}/enabled`, { enabled: true })
  assertEquals(en.status, 403)
  assertEquals((await s.store.getRule(T, paused.body.id))!.data.enabled, false)
})

Deno.test('edit: the editor takes the rule over; moving scope needs both scopes', async () => {
  const s = setup()
  const made = await s.call('alice', 'POST', '/rules', wfRule())
  const id = made.body.id
  const edited = await s.call('carol', 'PUT', `/rules/${id}`, wfRule({ name: 'Renamed' }))
  assertEquals(edited.status, 200)
  assertEquals([edited.body.rule.owner.id, edited.body.rule.version, edited.body.rule.name], ['carol', 2, 'Renamed'])
  // bob may manage team web, but not take an organisation rule into it
  assertEquals((await s.call('bob', 'PUT', `/rules/${id}`, wfRule({ scope: { kind: 'team', team: 'web' } }))).status, 403)
  // and nobody may move a team rule to a team they cannot manage
  const t = await s.call('bob', 'POST', '/rules', wfRule({ scope: { kind: 'team', team: 'web' } }))
  assertEquals((await s.call('bob', 'PUT', `/rules/${t.body.id}`, wfRule({ scope: { kind: 'team', team: 'search' } }))).status, 403)
  assertEquals((await s.call('mia', 'DELETE', `/rules/${t.body.id}`)).status, 403)
  assertEquals((await s.call('bob', 'DELETE', `/rules/${t.body.id}`)).status, 200)
  assertEquals((await s.call('bob', 'GET', `/rules/${t.body.id}`)).status, 404)
})

Deno.test('pausing needs only the right to manage; enabling re-binds the owner', async () => {
  const s = setup()
  const id = (await s.call('alice', 'POST', '/rules', wfRule())).body.id
  const off = await s.call('carol', 'POST', `/rules/${id}/enabled`, { enabled: false })
  assertEquals([off.status, off.body.rule.enabled, off.body.rule.owner.id], [200, false, 'alice'])
  const on = await s.call('carol', 'POST', `/rules/${id}/enabled`, { enabled: true })
  assertEquals([on.status, on.body.rule.enabled, on.body.rule.owner.id], [200, true, 'carol'])
  assertEquals((await s.call('mia', 'POST', `/rules/${id}/enabled`, { enabled: false })).status, 403)
})

Deno.test('DRY RUN of a saved rule: as its owner, with every answer, and nothing done', async () => {
  const s = setup({ denied: (u, c) => u === 'alice' && c.resource === 'workflowtemplates' })
  await s.store.putRule(
    T,
    'rule-x',
    rule({ actions: [{ kind: 'start-workflow', namespace: 'dev', template: 'triage' }, { kind: 'notify', audience: 'owner' }] }),
  )
  const r = await s.call('carol', 'POST', '/rules/rule-x/dry-run', {})
  assertEquals(r.status, 200)
  assertEquals([r.body.as, r.body.matches], ['owner', true])
  assertEquals(r.body.actions.map((a: { status: string }) => a.status), ['would-refuse', 'would-run'])
  assertStringIncludes(r.body.actions[0].detail, "The rule's owner (ALICE) may not get workflowtemplates")
  assertEquals(s.f.writes(), [])
  assertEquals(s.f.notes, [])
  assertEquals(s.store.runs.size, 0)
  // as the caller instead
  const asMe = await s.call('carol', 'POST', '/rules/rule-x/dry-run', { as: 'caller' })
  assertEquals(asMe.body.actions.map((a: { status: string }) => a.status), ['would-run', 'would-run'])
  assertEquals(s.f.reviews.slice(-2).map((x) => x.user), ['carol', 'carol'])
  // a member who cannot manage it cannot dry-run it
  assertEquals((await s.call('mia', 'POST', '/rules/rule-x/dry-run', {})).status, 403)
})

Deno.test('DRY RUN: against a recorded event, a described one, or a sample; says when it would not fire', async () => {
  const s = setup()
  await s.store.putRule(T, 'rule-x', rule())
  const ev = { ...sampleEvent('deploy', { organisation: 'acme' }), id: 'argocd-sync:a:1:succeeded', outcome: 'succeeded' }
  const docId = await eventDocIdOf(ev.id)
  await s.store.putEvent(T, docId, ev)
  const r = await s.call('alice', 'POST', '/rules/rule-x/dry-run', { eventId: docId })
  assertEquals(r.body.matches, false)
  assertStringIncludes(r.body.mismatch, 'this event is succeeded')
  assertEquals((await s.call('alice', 'POST', '/rules/rule-x/dry-run', { eventId: 'ev-nope' })).status, 400)
  const described = await s.call('alice', 'POST', '/rules/rule-x/dry-run', { event: { ...ev, outcome: 'failed' } })
  assertEquals(described.body.matches, true)
  const owner = await s.call('alice', 'POST', '/rules/rule-x/dry-run', { type: 'deploy' })
  assertEquals(owner.body.event.id, 'sample:deploy')
})

Deno.test('DRY RUN of a saved rule whose owner is gone says so instead of planning', async () => {
  const s = setup({ dir: { users: { carol: user('carol') } } })
  await s.store.putRule(T, 'rule-x', rule())
  const r = await s.call('carol', 'POST', '/rules/rule-x/dry-run', {})
  assertStringIncludes(r.body.refused, 'no longer has an account')
  assertEquals(r.body.actions, [])
})

Deno.test('DRY RUN of a draft: validated, scope-checked, as the caller', async () => {
  const s = setup()
  const r = await s.call('bob', 'POST', '/dry-run', { rule: wfRule({ scope: { kind: 'team', team: 'web' } }) })
  assertEquals(r.status, 200)
  assertEquals(r.body.as, 'caller')
  assertEquals(r.body.actions[0].status, 'would-run')
  assertEquals(s.f.writes(), [])
  assertEquals((await s.call('bob', 'POST', '/dry-run', { rule: wfRule() })).status, 403)
  assertEquals((await s.call('bob', 'POST', '/dry-run', { rule: { name: 'x' } })).status, 400)
})

Deno.test('RUN NOW: only against a recorded event the rule selects, as the caller, recorded and audited', async () => {
  const s = setup()
  await s.store.putRule(T, 'rule-x', rule({ actions: [{ kind: 'start-workflow', namespace: 'dev', template: 'triage' }] }))
  const ev = { ...sampleEvent('deploy', { organisation: 'acme' }), id: 'argocd-sync:a:1:failed' }
  const docId = await eventDocIdOf(ev.id)
  await s.store.putEvent(T, docId, ev)
  // a described event is not enough to act on
  assertEquals((await s.call('carol', 'POST', '/rules/rule-x/run', { event: ev })).status, 400)
  const r = await s.call('carol', 'POST', '/rules/rule-x/run', { eventId: docId })
  assertEquals(r.status, 200)
  assertEquals([r.body.status, r.body.trigger, r.body.actor.as, r.body.actor.id], ['succeeded', 'manual', 'caller', 'carol'])
  assert(r.body.id.startsWith('manual-'))
  assertEquals(s.f.writes().map((c) => [c.user, c.as]), [['carol', 'caller']])
  assertEquals(s.audits.at(-1)?.action, 'automation-rule.run')
  // an event the rule would never select is refused
  const other = { ...ev, id: 'argocd-sync:a:2:succeeded', outcome: 'succeeded' }
  const otherId = await eventDocIdOf(other.id)
  await s.store.putEvent(T, otherId, other)
  const mismatch = await s.call('carol', 'POST', '/rules/rule-x/run', { eventId: otherId })
  assertEquals(mismatch.status, 409)
  assertEquals((await s.call('mia', 'POST', '/rules/rule-x/run', { eventId: docId })).status, 403)
})

Deno.test('history: runs by rule and status, one run, recent events', async () => {
  const s = setup()
  const base = {
    ruleName: 'R',
    ruleVersion: 1,
    trigger: 'event' as const,
    event: { id: 'e', type: 'deploy' as const, outcome: 'failed', at: 'x', title: 't' },
    actor: { id: 'alice', name: 'A', as: 'owner' as const },
    actions: [],
  }
  await s.store.putRun(T, 'run-1', { ...base, ruleId: 'rule-a', status: 'succeeded', startedAt: '2026-12-16T01:00:00Z' })
  await s.store.putRun(T, 'run-2', { ...base, ruleId: 'rule-a', status: 'failed', startedAt: '2026-12-16T02:00:00Z' })
  await s.store.putRun(T, 'run-3', { ...base, ruleId: 'rule-b', status: 'failed', startedAt: '2026-12-16T03:00:00Z' })
  const all = await s.call('mia', 'GET', '/runs')
  assertEquals([all.body.total, all.body.items[0].id], [3, 'run-3'])
  assertEquals((await s.call('mia', 'GET', '/runs?rule=rule-a&status=failed')).body.items.map((r: { id: string }) => r.id), ['run-2'])
  assertEquals((await s.call('mia', 'GET', '/runs?status=weird')).status, 400)
  assertEquals((await s.call('mia', 'GET', '/runs/run-2')).body.status, 'failed')
  assertEquals((await s.call('mia', 'GET', '/runs/run-9')).status, 404)
  assertEquals((await s.call('mia', 'GET', '/runs/..%2Fx')).status, 400)
  await s.store.putEvent(T, 'ev-1', sampleEvent('alert'))
  const evs = await s.call('mia', 'GET', '/events?type=alert')
  assertEquals(
    evs.body.items,
    [{ docId: 'ev-1', event: JSON.parse(JSON.stringify(sampleEvent('alert'))) }].map((x) => ({ ...x, event: { ...x.event, at: evs.body.items[0].event.at } })),
  )
})

Deno.test('a rule list shows what the caller may manage', async () => {
  const s = setup()
  await s.store.putRule(T, 'rule-o', rule())
  await s.store.putRule(T, 'rule-t', rule({ scope: { kind: 'team', team: 'web' } }))
  await s.store.putRule(T, 'rule-z', rule({ organisation: 'zeta' }))
  const r = await s.call('bob', 'GET', '/rules')
  assertEquals(r.body.items.map((i: { id: string; canManage: boolean }) => [i.id, i.canManage]), [['rule-o', false], ['rule-t', true]])
})
