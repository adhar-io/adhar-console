import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@1'
import type { K8sIdentity } from '../k8s/gateway.ts'
import { type Actor, executeRule, previousFreight, workflowManifest } from './executor.ts'
import { CAUSED_BY_ANNOTATION, type RuleAction, sampleEvent } from './model.ts'
import { fakeExec } from './testkit.ts'

const identity = (id: string): K8sIdentity => ({ token: '', user: { id, name: id, email: '', username: id, groups: [] } })
const owner: Actor = { identity: identity('alice'), as: 'owner', org: 'acme', tenant: 't-acme' }
const ruleWith = (...actions: RuleAction[]) => ({ id: 'rule-1', name: 'R', scope: { kind: 'organisation' } as const, actions })
const ARGO = '/apis/argoproj.io/v1alpha1'
const KARGO = '/apis/kargo.akuity.io/v1alpha1'

type Item = { name: string; origin: { kind: string; name: string } }
const stage: { status: { freightHistory: Array<{ items: Record<string, Item> }> } } = {
  status: {
    freightHistory: [
      {
        items: {
          'Warehouse/checkout': { name: 'f3', origin: { kind: 'Warehouse', name: 'checkout' } },
          'Warehouse/cart': { name: 'c2', origin: { kind: 'Warehouse', name: 'cart' } },
        },
      },
      // cart moved, checkout did not
      {
        items: {
          'Warehouse/checkout': { name: 'f3', origin: { kind: 'Warehouse', name: 'checkout' } },
          'Warehouse/cart': { name: 'c1', origin: { kind: 'Warehouse', name: 'cart' } },
        },
      },
      { items: { 'Warehouse/checkout': { name: 'f2', origin: { kind: 'Warehouse', name: 'checkout' } } } },
    ],
  },
}

Deno.test('previousFreight compares per warehouse on a shared stage', () => {
  assertEquals(previousFreight(stage, 'checkout'), { warehouse: 'checkout', current: 'f3', previous: 'f2' })
  assertEquals(previousFreight(stage, 'cart'), { warehouse: 'cart', current: 'c2', previous: 'c1' })
  assertStringIncludes(previousFreight(stage, undefined) as string, 'several warehouses')
  assertStringIncludes(previousFreight(stage, 'search') as string, 'no freight from the search warehouse')
  assertStringIncludes(previousFreight({ status: { freightHistory: [stage.status.freightHistory[0]] } }, 'checkout') as string, 'no earlier freight')
  assertStringIncludes(previousFreight({}, 'checkout') as string, 'no freight yet')
})

Deno.test('workflowManifest: a template reference, rendered parameters, and the rule that caused it', () => {
  const ev = sampleEvent('build-failed')
  const wf = workflowManifest(
    { kind: 'start-workflow', namespace: 'dev', template: 'triage', parameters: { app: '{{application}}', why: '{{title}}' } },
    'rule-1',
    ev,
  ) as {
    metadata: { annotations: Record<string, string>; labels: Record<string, string> }
    spec: { workflowTemplateRef: unknown; arguments: { parameters: unknown } }
  }
  assertEquals(wf.metadata.annotations[CAUSED_BY_ANNOTATION], 'rule-1')
  assertEquals(wf.metadata.labels['workflows.argoproj.io/workflow-template'], 'triage')
  assertEquals(wf.spec.workflowTemplateRef, { name: 'triage' })
  assertEquals(wf.spec.arguments.parameters, [{ name: 'app', value: 'checkout' }, { name: 'why', value: 'Build of checkout failed' }])
  assert(!('serviceAccountName' in (wf.spec as Record<string, unknown>)))
})

Deno.test('a dry run asks every question as the actor and writes nothing', async () => {
  const f = fakeExec({
    routes: {
      [`GET ${ARGO}/namespaces/prod/rollouts/checkout`]: { status: { currentPodHash: 'new', stableRS: 'old' } },
      [`GET ${KARGO}/namespaces/adhar/stages/prod`]: stage,
    },
  })
  const rule = ruleWith(
    { kind: 'start-workflow', namespace: 'dev', template: 'triage' },
    { kind: 'open-issue', project: 'p1' },
    { kind: 'notify', audience: 'owner' },
    { kind: 'rollback', mode: 'abort-rollout' },
    { kind: 'rollback', mode: 'repromote-previous', target: 'adhar/prod' },
  )
  const out = await executeRule(rule, sampleEvent('rollout'), owner, f.deps, { dryRun: true })
  assertEquals(out.map((a) => a.status), ['would-run', 'would-run', 'would-run', 'would-run', 'would-run'])
  assertEquals(f.writes(), [])
  assertEquals(f.issues, [])
  assertEquals(f.notes, [])
  // the requests it would send are shown
  assertEquals(out[3].request, { method: 'PATCH', path: `${ARGO}/namespaces/prod/rollouts/checkout/status`, body: { status: { abort: true } } })
  assertEquals((out[4].request?.body as { spec: unknown }).spec, { stage: 'prod', freight: 'f2' })
  // every review was the owner's
  assert(f.reviews.length >= 6)
  assert(f.reviews.every((r) => r.user === 'alice'))
})

Deno.test('a refused question stops that action only, and says who may not', async () => {
  const f = fakeExec({ allowed: (_u, c) => c.resource !== 'workflows' })
  const out = await executeRule(
    ruleWith({ kind: 'start-workflow', namespace: 'dev', template: 'triage' }, { kind: 'notify', audience: 'owner' }),
    sampleEvent('deploy'),
    owner,
    f.deps,
    {
      dryRun: false,
    },
  )
  assertEquals(out[0].status, 'refused')
  assertStringIncludes(out[0].detail!, "The rule's owner (alice) may not create workflows.argoproj.io in dev")
  assertEquals(out[1].status, 'succeeded')
  assertEquals(f.writes(), [])
  assertEquals(f.notes.length, 1)
  // the same in a dry run is a would-refuse
  const dry = await executeRule(ruleWith({ kind: 'start-workflow', namespace: 'dev', template: 'triage' }), sampleEvent('deploy'), owner, f.deps, {
    dryRun: true,
  })
  assertEquals(dry[0].status, 'would-refuse')
})

Deno.test('acting: every write goes to the API server AS the actor', async () => {
  const f = fakeExec({
    routes: {
      [`GET ${ARGO}/namespaces/prod/rollouts/checkout`]: { status: { currentPodHash: 'new', stableRS: 'old' } },
      [`GET ${KARGO}/namespaces/adhar/stages/test`]: stage,
    },
  })
  const promo = { ...sampleEvent('promotion'), application: 'checkout' }
  const out = await executeRule(
    ruleWith({ kind: 'start-workflow', namespace: 'dev', template: 'triage' }, { kind: 'rollback', mode: 'repromote-previous' }, {
      kind: 'rollback',
      mode: 'abort-rollout',
      target: 'prod/checkout',
    }),
    promo,
    owner,
    f.deps,
    { dryRun: false },
  )
  assertEquals(out.map((a) => a.status), ['succeeded', 'succeeded', 'succeeded'])
  const w = f.writes()
  assertEquals(w.map((c) => `${c.method} ${c.path}`), [
    `POST ${ARGO}/namespaces/dev/workflows`,
    `POST ${KARGO}/namespaces/adhar/promotions`,
    `PATCH ${ARGO}/namespaces/prod/rollouts/checkout/status`,
  ])
  assert(w.every((c) => c.user === 'alice' && c.as === 'owner'))
  // the promotion carries the loop guard
  assertEquals((w[1].body as { metadata: { annotations: Record<string, string> } }).metadata.annotations[CAUSED_BY_ANNOTATION], 'rule-1')
  assertEquals(out[0].ref?.label, 'dev/made-1')
})

Deno.test("abort: skips when already aborted or nothing to abort; finds a deploy's rollout by application", async () => {
  const f = fakeExec({
    routes: {
      [`GET ${ARGO}/namespaces/prod/rollouts/checkout`]: { status: { abort: true } },
      [`GET ${ARGO}/namespaces/prod/rollouts/cart`]: { status: { currentPodHash: 'same', stableRS: 'same' } },
      [`GET ${ARGO}/namespaces/dev/rollouts`]: { items: [{ metadata: { name: 'checkout-ro' } }] },
      [`GET ${ARGO}/namespaces/dev/rollouts/checkout-ro`]: { status: { currentPodHash: 'a', stableRS: 'b' } },
    },
  })
  const run = (a: RuleAction, ev = sampleEvent('rollout')) => executeRule(ruleWith(a), ev, owner, f.deps, { dryRun: false })
  assertEquals((await run({ kind: 'rollback', mode: 'abort-rollout' }))[0].status, 'skipped')
  assertEquals((await run({ kind: 'rollback', mode: 'abort-rollout', target: 'prod/cart' }))[0].status, 'skipped')
  const deploy = await run({ kind: 'rollback', mode: 'abort-rollout' }, sampleEvent('deploy'))
  assertEquals(deploy[0].status, 'succeeded')
  assertEquals(f.writes().map((c) => c.path), [`${ARGO}/namespaces/dev/rollouts/checkout-ro/status`])
  assertEquals(f.calls.find((c) => c.path === `${ARGO}/namespaces/dev/rollouts`)?.search, '?labelSelector=adhar.io%2Fapplication%3Dcheckout&limit=5')
})

Deno.test('abort: an app with no rollout, or a missing one, is refused with the reason', async () => {
  const f = fakeExec({ routes: { [`GET ${ARGO}/namespaces/dev/rollouts`]: { items: [] } } })
  const out = await executeRule(ruleWith({ kind: 'rollback', mode: 'abort-rollout' }), sampleEvent('deploy'), owner, f.deps, { dryRun: false })
  assertEquals(out[0].status, 'refused')
  assertStringIncludes(out[0].detail!, 'plain Deployment')
  const missing = await executeRule(ruleWith({ kind: 'rollback', mode: 'abort-rollout', target: 'prod/gone' }), sampleEvent('alert'), owner, f.deps, {
    dryRun: false,
  })
  assertStringIncludes(missing[0].detail!, 'does not exist')
})

Deno.test("a failed write is reported with the API server's reason and does not stop the next action", async () => {
  const f = fakeExec({ routes: { [`POST ${ARGO}/namespaces/dev/workflows`]: () => Response.json({ message: 'admission webhook denied' }, { status: 403 }) } })
  const out = await executeRule(
    ruleWith({ kind: 'start-workflow', namespace: 'dev', template: 't' }, { kind: 'notify', audience: 'owner' }),
    sampleEvent('deploy'),
    owner,
    f.deps,
    { dryRun: false },
  )
  assertEquals(out[0].status, 'failed')
  assertStringIncludes(out[0].detail!, 'HTTP 403 — admission webhook denied')
  assertEquals(out[1].status, 'succeeded')
})

Deno.test('notify: owner, team (members from the directory) and organisation (broadcast permission)', async () => {
  const f = fakeExec({ teams: { empty: [], gone: null } })
  const teamRule = { id: 'rule-t', name: 'T', scope: { kind: 'team', team: 'web' } as const, actions: [{ kind: 'notify', audience: 'team' } as RuleAction] }
  await executeRule(teamRule, sampleEvent('deploy'), owner, f.deps, { dryRun: false })
  assertEquals(f.notes[0].doc.audience, ['u-team-1', 'u-team-2'])
  assertEquals(f.notes[0].doc.key, 'automation:rule-t:sample:deploy')
  assertEquals(f.notes[0].tenant, 't-acme')
  const empty = await executeRule({ ...teamRule, scope: { kind: 'team', team: 'empty' } }, sampleEvent('deploy'), owner, f.deps, { dryRun: false })
  assertEquals(empty[0].status, 'skipped')
  const gone = await executeRule({ ...teamRule, scope: { kind: 'team', team: 'gone' } }, sampleEvent('deploy'), owner, f.deps, { dryRun: false })
  assertEquals(gone[0].status, 'failed')

  const denied = fakeExec({ allowed: () => false })
  const org = await executeRule(ruleWith({ kind: 'notify', audience: 'organisation' }), sampleEvent('deploy'), owner, denied.deps, { dryRun: false })
  assertEquals(org[0].status, 'refused')
  assertEquals(denied.notes, [])
  const me = await executeRule(ruleWith({ kind: 'notify', audience: 'owner' }), sampleEvent('deploy'), owner, denied.deps, { dryRun: false })
  assertEquals(me[0].status, 'succeeded')
  assertEquals(denied.notes[0].doc.audience, ['alice'])
})

Deno.test("open-issue: in the organisation's workspace, refused when Plane is not wired", async () => {
  const f = fakeExec()
  const out = await executeRule(
    ruleWith({ kind: 'open-issue', project: 'p1', title: '[{{environment}}] {{title}}', priority: 'high' }),
    sampleEvent('alert'),
    owner,
    f.deps,
    { dryRun: false },
  )
  assertEquals(out[0].status, 'succeeded')
  assertEquals(out[0].ref, { label: '#42', href: 'https://plane.example/p1/iss-1' })
  const body = f.issues[0].body as { name: string; description_html: string; priority: string }
  assertEquals([body.name, body.priority], ['[prod] High error rate on checkout', 'high'])
  const off = fakeExec({ plane: false })
  assertEquals(
    (await executeRule(ruleWith({ kind: 'open-issue', project: 'p1' }), sampleEvent('alert'), owner, off.deps, { dryRun: false }))[0].status,
    'refused',
  )
})

Deno.test("open-issue escapes event text into the work item's HTML", async () => {
  const f = fakeExec()
  await executeRule(ruleWith({ kind: 'open-issue', project: 'p1' }), { ...sampleEvent('alert'), description: '<img src=x onerror=alert(1)>' }, owner, f.deps, {
    dryRun: false,
  })
  const html = (f.issues[0].body as { description_html: string }).description_html
  assert(!html.includes('<img'))
  assertStringIncludes(html, '&lt;img')
})
