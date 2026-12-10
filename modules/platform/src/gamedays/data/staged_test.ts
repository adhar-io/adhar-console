import { assert, assertEquals, assertNotStrictEquals } from 'jsr:@std/assert@1'
import type { GameDayParameters } from './plan.ts'
import { addExpectation, addStage, blastSentence, escalationLadder, graphToPlan, layout, moveFault, planToGraph, removeStage, setCheckpoint } from './staged.ts'

/** A plan using every field the XRD defines, plus keys the console does not know. */
const FULL: GameDayParameters = {
  displayName: 'Checkout dependency failures',
  type: 'validate-past-outage',
  objective: 'Checkout degrades gracefully when Postgres is slow.',
  environment: 'test',
  mode: 'attended',
  dryRun: false,
  participants: [{ role: 'owner', user: 'ana' }, { role: 'responder', group: 'payments', briefed: false }],
  comms: { channels: ['inapp', 'email'], announce: ['24h', '1h'], silencePaging: true },
  schedule: { at: '2026-12-12T09:00:00Z', window: '2h', timezone: 'Asia/Singapore' },
  steadyState: { holdFor: '5m', slis: [{ name: 'avail', app: 'checkout', kind: 'http-availability', objective: '>= 99.5%' }, { name: 'q', kind: 'promql', query: 'sum(up{namespace="$NS"})', objective: '>= 2' }] },
  abortWhen: [{ sli: 'avail', below: 95, for: '1m' }, { alerts: { severity: 'critical' } }, { checkpointTimeout: '15m' }, { errorBudgetConsumed: '2%' }, { deploy: true }],
  load: [{ app: 'checkout', via: 'gateway', rate: '50/s', path: '/api/cart' }],
  stages: [
    { name: 'one-pod', onHypothesisFailure: 'stop', faults: [{ scenario: 'pod-delete-one', app: 'checkout', mode: 'one', duration: '60s', probe: { path: '/healthz', status: 200 }, expect: { recoveryWithin: '30s' } }] },
    {
      name: 'db-slow',
      checkpoint: { question: 'Stage 1 held. Proceed to Postgres latency?', timeout: '10m' },
      faults: [
        { scenario: 'network-latency', app: 'checkout', mode: 'percent', percent: 50, params: { NETWORK_LATENCY: '2000' } },
        { scenario: 'pod-cpu-hog', app: 'payments' },
      ],
      expect: { alerts: [{ name: 'CheckoutLatencyHigh', within: '3m' }] },
    },
    { name: 'empty-expect', faults: [{ scenario: 'pod-delete-one', app: 'checkout' }], expect: {} },
    // An unknown stage key from a newer XRD survives the designer.
    { name: 'future', faults: [{ scenario: 'pod-delete-one', app: 'checkout' }], futureKnob: { a: 1 } } as never,
  ],
  recovery: { between: '60s', steadyStateFor: '2m' },
  runbooks: ['https://runbooks/checkout'],
  dashboards: ['checkout-overview'],
  actionItems: { tracker: 'gitea', repo: 'shop/checkout' },
  ...({ futureTopLevel: 'kept' } as Record<string, unknown>),
}

Deno.test('plan → staged graph → plan is lossless', () => {
  const g = planToGraph(FULL)
  const back = graphToPlan(g)
  assertEquals(back, FULL)
  // A copy, not the same objects: editing the graph never edits the plan.
  assertNotStrictEquals(back.stages[0], FULL.stages[0])
})

Deno.test('lossless for a minimal plan: no keys are invented', () => {
  const min: GameDayParameters = { objective: 'o', environment: 'dev', stages: [{ name: 'a', faults: [{ scenario: 's', app: 'x' }] }] }
  const back = graphToPlan(planToGraph(min))
  assertEquals(back, min)
  assertEquals(Object.keys(back).sort(), ['environment', 'objective', 'stages'])
  assertEquals(Object.keys(back.stages[0]).sort(), ['faults', 'name'])
})

Deno.test('lossless after JSON (what the API server returns)', () => {
  const viaJson = JSON.parse(JSON.stringify(FULL))
  assertEquals(graphToPlan(planToGraph(viaJson)), viaJson)
})

Deno.test('edges follow order: checkpoint gates its stage, every fault feeds the next stage', () => {
  const { nodes, edges } = layout(planToGraph(FULL))
  assert(nodes.some((n) => n.id === 'load-0' && n.column === -1))
  const e = edges.map((x) => `${x.from}>${x.to}`)
  assert(e.includes('s1-f0>s2-cp'))
  assert(e.includes('s2-cp>s2-f0') && e.includes('s2-cp>s2-f1'))
  assert(e.includes('s2-f0>s2-x0') && e.includes('s2-f1>s2-x0'))
  assert(e.includes('s2-f0>s3-f0') && e.includes('s2-f1>s3-f0'))
  // Same input, same layout.
  assertEquals(layout(planToGraph(FULL)), layout(planToGraph(FULL)))
})

Deno.test('operations compose and still compile to a valid shape', () => {
  let g = planToGraph(FULL)
  g = addStage(g, 1, 'one-pod') // name collides → made unique
  assertEquals(g.columns[1].name, 'one-pod-2')
  g = moveFault(g, { stage: 2, index: 1 }, { stage: 1 })
  assertEquals(g.columns[1].faults.map((f) => f.scenario), ['pod-cpu-hog'])
  g = setCheckpoint(g, 1, { question: 'go?' })
  g = addExpectation(g, 1, { name: 'X', within: '1m' })
  g = removeStage(g, 4)
  const p = graphToPlan(g)
  assertEquals(p.stages.map((s) => s.name), ['one-pod', 'one-pod-2', 'db-slow', 'empty-expect'])
  assertEquals(p.stages[1], { name: 'one-pod-2', faults: [{ scenario: 'pod-cpu-hog', app: 'payments' }], checkpoint: { question: 'go?' }, expect: { alerts: [{ name: 'X', within: '1m' }] } })
})

Deno.test('the escalation ladder is three stages of growing blast radius with checkpoints', () => {
  const g = escalationLadder(planToGraph({ objective: 'o', environment: 'test', stages: [] }), 0, 'pod-delete', 'cart')
  const p = graphToPlan(g)
  assertEquals(p.stages.map((s) => s.name), ['pod-delete-one', 'pod-delete-half', 'pod-delete-majority'])
  assertEquals(p.stages.map((s) => s.faults[0].percent ?? 1), [1, 50, 75])
  assertEquals(p.stages.map((s) => Boolean(s.checkpoint)), [false, true, true])
})

Deno.test('blast sentences state the radius in words', () => {
  assertEquals(blastSentence({ scenario: 's', app: 'payments' }, 2, 'shop-test'), '1 of 2 payments pods in shop-test')
  assertEquals(blastSentence({ scenario: 's', app: 'payments', mode: 'percent', percent: 50 }, 3, undefined), '2 of 3 payments pods (50%)')
  assertEquals(blastSentence({ scenario: 's', app: 'payments', mode: 'all' }, undefined, 'x'), 'all payments pods in x')
})
