import { assertEquals } from 'jsr:@std/assert@1'
import type { kargo } from '@adhar/api-clients'
import {
  abortPromotionPatch,
  abortVerificationPatch,
  actorLabel,
  describeSources,
  downstreamPlan,
  filterPromotions,
  formatDuration,
  freightHistory,
  freightJourney,
  kargoErrorKind,
  nearestNode,
  promotionMs,
  promotionSteps,
  type RawStageFull,
  reverifyPatch,
  shortInterval,
  stageConfig,
  stageEvents,
  stepProgress,
  verificationActions,
  verificationWord,
} from './kargo-detail.ts'

const rawStage: RawStageFull = {
  metadata: { name: 'test', namespace: 'shop' },
  spec: {
    requestedFreight: [
      { origin: { kind: 'Warehouse', name: 'web' }, sources: { stages: ['dev'], requiredSoakTime: '10m', autoPromotionOptions: { selectionPolicy: 'NewestFreight' } } },
      { origin: { kind: 'Warehouse', name: 'api' }, sources: { direct: true, stages: ['dev', 'qa'], availabilityStrategy: 'All' } },
      { sources: { direct: true } },
    ],
    promotionTemplate: { spec: { vars: [{}], steps: [{ uses: 'git-clone' }, { uses: 'git-push', as: 'push', continueOnError: true }, { task: { name: 'deploy', kind: 'ClusterPromotionTask' } }] } },
    verification: { analysisTemplates: [{ name: 'smoke' }, { name: 'latency' }], args: [{}] },
  },
  status: {
    autoPromotionEnabled: false,
    freightHistory: [
      {
        items: { 'Warehouse/web': { name: 'f2', origin: { kind: 'Warehouse', name: 'web' } }, 'Warehouse/api': { name: 'f9' } },
        verificationHistory: [
          { id: 'v2', phase: 'Successful', startTime: '2026-12-01T10:00:00Z', finishTime: '2026-12-01T10:02:00Z', actor: 'ana', analysisRun: { name: 'test.abc' } },
          { id: 'v1', phase: 'Failed', message: 'latency over budget' },
        ],
      },
      { items: { 'Warehouse/web': { name: 'f1' } } },
    ],
  },
}

Deno.test('stage config: requested freight, steps, verification and auto-promotion', () => {
  const c = stageConfig(rawStage)
  assertEquals(c.requested, [
    { origin: 'web', direct: false, stages: ['dev'], all: false, soak: '10m', selectionPolicy: 'NewestFreight' },
    { origin: 'api', direct: true, stages: ['dev', 'qa'], all: true },
  ])
  assertEquals(c.steps.map((s) => [s.alias, s.uses, s.task, s.continueOnError]), [
    ['step-0', 'git-clone', false, false],
    ['push', 'git-push', false, true],
    ['step-2', 'cluster task deploy', true, false],
  ])
  assertEquals(c.vars, 1)
  assertEquals(c.verification, { templates: ['smoke', 'latency'], args: 1 })
  assertEquals(c.autoPromotion, false)
  assertEquals(stageConfig(undefined), { requested: [], steps: [], vars: 0 })
  assertEquals(stageConfig({ metadata: { name: 'x' } }).autoPromotion, undefined)
})

Deno.test('describeSources reads as a sentence', () => {
  assertEquals(describeSources({ direct: true, stages: [], all: false }), 'straight from the warehouse')
  assertEquals(describeSources({ direct: false, stages: ['dev', 'qa'], all: true }), 'verified in dev and qa')
  assertEquals(describeSources({ direct: true, stages: ['dev', 'qa'], all: false }), 'straight from the warehouse, or verified in dev or qa')
  assertEquals(describeSources({ direct: false, stages: [], all: false }), 'no source configured')
})

Deno.test('freight history keeps Kargo order and names each origin', () => {
  const h = freightHistory(rawStage)
  assertEquals(h.length, 2)
  assertEquals(h[0].items, [{ origin: 'api', freight: 'f9' }, { origin: 'web', freight: 'f2' }])
  assertEquals(h[0].verifications[0], { id: 'v2', phase: 'Successful', startTime: '2026-12-01T10:00:00Z', finishTime: '2026-12-01T10:02:00Z', actor: 'ana', analysisRun: { name: 'test.abc', namespace: 'shop' } })
  assertEquals(h[1].verifications, [])
})

Deno.test('verification actions: re-run a finished one, abort a running one, nothing without an id', () => {
  assertEquals(verificationActions(rawStage), { reverify: 'v2' })
  const running: RawStageFull = { metadata: { name: 's' }, status: { freightHistory: [{ verificationHistory: [{ id: 'v9', phase: 'Running' }] }] } }
  assertEquals(verificationActions(running), { abort: 'v9' })
  assertEquals(verificationActions({ metadata: { name: 's' }, status: { freightHistory: [{ verificationHistory: [{ phase: 'Failed' }] }] } }), {})
  assertEquals(verificationActions({ metadata: { name: 's' } }), {})
})

Deno.test('the patches carry exactly what Kargo reads', () => {
  assertEquals(reverifyPatch('v2'), { metadata: { annotations: { 'kargo.akuity.io/reverify': 'v2' } } })
  assertEquals(abortVerificationPatch('v9'), { metadata: { annotations: { 'kargo.akuity.io/abort': 'v9' } } })
  assertEquals(abortPromotionPatch(), { metadata: { annotations: { 'kargo.akuity.io/abort': '{"action":"terminate"}' } } })
})

Deno.test('promotion steps: recorded outcomes, the running step, and what never ran', () => {
  const steps = promotionSteps({
    metadata: { name: 'p1' },
    spec: { steps: [{ uses: 'git-clone' }, { uses: 'kustomize-set-image', as: 'set' }, { uses: 'git-push' }, { uses: 'argocd-update' }] },
    status: {
      phase: 'Running',
      currentStep: 2,
      stepExecutionMetadata: [
        { alias: 'step-0', status: 'Succeeded', startedAt: '2026-12-01T10:00:00Z', finishedAt: '2026-12-01T10:00:04Z' },
        { alias: 'set', status: 'Succeeded', startedAt: '2026-12-01T10:00:04Z', finishedAt: '2026-12-01T10:00:05Z' },
        { alias: 'step-2', startedAt: '2026-12-01T10:00:05Z', errorCount: 2, message: 'remote rejected' },
      ],
    },
  })
  assertEquals(steps.map((s) => [s.alias, s.uses, s.status, s.ms, s.errors]), [
    ['step-0', 'git-clone', 'Succeeded', 4000, 0],
    ['set', 'kustomize-set-image', 'Succeeded', 1000, 0],
    ['step-2', 'git-push', 'Running', undefined, 2],
    ['step-3', 'argocd-update', 'Pending', undefined, 0],
  ])
  assertEquals(steps[2].message, 'remote rejected')
  assertEquals(stepProgress(steps), { done: 2, total: 4, failed: 0 })

  const failed = promotionSteps({ metadata: { name: 'p2' }, spec: { steps: [{ uses: 'a' }, { uses: 'b' }, { uses: 'c' }] }, status: { phase: 'Failed', stepExecutionMetadata: [{ status: 'Succeeded' }, { status: 'Failed', message: 'boom' }] } })
  assertEquals(failed.map((s) => s.status), ['Succeeded', 'Failed', 'Skipped'])
  assertEquals(stepProgress(failed), { done: 2, total: 3, failed: 1 })
  assertEquals(promotionSteps(undefined), [])
  // Metadata without a spec (an older promotion) still lists its steps.
  assertEquals(promotionSteps({ metadata: { name: 'p3' }, status: { phase: 'Succeeded', stepExecutionMetadata: [{ alias: 'push', status: 'Succeeded' }] } }).map((s) => [s.alias, s.uses]), [['push', 'unknown']])
})

Deno.test('durations', () => {
  assertEquals(formatDuration(450), '450ms')
  assertEquals(formatDuration(42_000), '42s')
  assertEquals(formatDuration(185_000), '3m 05s')
  assertEquals(formatDuration(4_320_000), '1h 12m')
  assertEquals(formatDuration(undefined), '—')
  assertEquals(promotionMs({ created: '2026-12-01T10:00:00Z', finished: '2026-12-01T10:01:30Z' }, 0), 90_000)
  assertEquals(promotionMs({ created: '2026-12-01T10:00:00Z' }, Date.parse('2026-12-01T10:00:10Z')), 10_000)
  assertEquals(promotionMs({ created: 'nope' }, 0), undefined)
})

const stage = (o: Partial<kargo.Stage> & { name: string }): kargo.Stage => ({ project: 'shop', phase: 'NotApplicable', ...o })
const stages: kargo.Stage[] = [
  stage({ name: 'dev', origins: ['api', 'web'], freightByOrigin: { web: 'f2', api: 'f9' }, currentFreight: 'f9' }),
  stage({ name: 'test', upstream: ['dev'], origins: ['api', 'web'], freightByOrigin: { web: 'f2', api: 'f8' }, currentFreight: 'f8' }),
  stage({ name: 'prod', upstream: ['test'], origins: ['api', 'web'], freightByOrigin: { web: 'f1' }, currentFreight: 'f1' }),
  stage({ name: 'perf', upstream: ['dev'], origins: ['web'], currentPromotion: 'perf.1' }),
  stage({ name: 'dev', project: 'other', upstream: ['dev'] }),
]

Deno.test('promote downstream: only what the next stage requests and lacks', () => {
  // test already has web f2; perf is busy; the other project's stage is not ours.
  assertEquals(downstreamPlan(stages[0], stages), [{ stage: 'test', freight: 'f9', origin: 'api' }])
  assertEquals(downstreamPlan(stages[1], stages), [{ stage: 'prod', freight: 'f8', origin: 'api' }, { stage: 'prod', freight: 'f2', origin: 'web' }])
  assertEquals(downstreamPlan(stages[2], stages), [])
  // A per-app stage: one freight, one warehouse.
  const solo = [stage({ name: 'a', warehouse: 'web', currentFreight: 'f5' }), stage({ name: 'b', upstream: ['a'], warehouse: 'web', currentFreight: 'f4' })]
  assertEquals(downstreamPlan(solo[0], solo), [{ stage: 'b', freight: 'f5', origin: 'web' }])
})

const promo = (o: Partial<kargo.Promotion> & { name: string; stage: string; freight: string }): kargo.Promotion => ({ project: 'shop', phase: 'Succeeded', created: '2026-12-01T10:00:00Z', ...o })

Deno.test('a freight’s journey: live, promoting, verified, approved, failed, not yet', () => {
  const f: kargo.Freight = { id: 'f2', project: 'shop', warehouse: 'web', images: [], verifiedIn: ['dev'], approvedFor: [], created: '2026-12-01T09:00:00Z' }
  const ps = [promo({ name: 'p-dev', stage: 'dev', freight: 'f2' }), promo({ name: 'p-prod', stage: 'prod', freight: 'f2', phase: 'Failed' }), promo({ name: 'p-perf', stage: 'perf', freight: 'f2', phase: 'Running' })]
  assertEquals(freightJourney(f, stages, ps).map((s) => [s.stage, s.state, s.promotion?.name]), [
    ['dev', 'live', 'p-dev'],
    ['test', 'live', undefined],
    ['prod', 'failed', 'p-prod'],
    ['perf', 'promoting', 'p-perf'],
  ])
  const older: kargo.Freight = { id: 'f0', project: 'shop', warehouse: 'api', images: [], verifiedIn: ['dev'], approvedFor: ['prod'], created: '2026-11-01T09:00:00Z' }
  // perf does not request the api warehouse, so it is not a stop for this freight.
  assertEquals(freightJourney(older, stages, []).map((s) => [s.stage, s.state]), [['dev', 'verified'], ['test', 'not-yet'], ['prod', 'approved']])
})

Deno.test('promotion filter: stage, phase group and free text', () => {
  const list = [
    promo({ name: 'test.1', stage: 'test', freight: 'f2', actor: 'email:ana@x.io' }),
    promo({ name: 'prod.1', stage: 'prod', freight: 'f2', phase: 'Failed', message: 'argocd sync timed out' }),
    promo({ name: 'prod.2', stage: 'prod', freight: 'f8', phase: 'Running' }),
    promo({ name: 'dev.1', stage: 'dev', freight: 'f9', phase: 'Aborted' }),
  ]
  const label = (id: string) => (id === 'f2' ? 'web 33406bf' : id)
  const names = (f: Parameters<typeof filterPromotions>[1]) => filterPromotions(list, f, label).map((p) => p.name)
  assertEquals(names({ stage: 'prod' }), ['prod.1', 'prod.2'])
  assertEquals(names({ phase: 'running' }), ['prod.2'])
  assertEquals(names({ phase: 'failed' }), ['prod.1', 'dev.1'])
  assertEquals(names({ phase: 'succeeded' }), ['test.1'])
  assertEquals(names({ q: '33406bf' }), ['test.1', 'prod.1'])
  assertEquals(names({ q: 'timed prod' }), ['prod.1'])
  assertEquals(names({ q: 'ana' }), ['test.1'])
  assertEquals(names({ stage: 'all', phase: 'all' }).length, 4)
})

Deno.test('actor label', () => {
  assertEquals(actorLabel('email:ana@x.io'), 'ana@x.io')
  assertEquals(actorLabel('kargo-controller'), 'Auto-promotion')
  assertEquals(actorLabel('system:serviceaccount:kargo:kargo-controller'), 'Auto-promotion')
  assertEquals(actorLabel(undefined), '—')
})

Deno.test('stage events: the stage, its promotions, and events Kargo stamped with its name', () => {
  const ev = stageEvents([
    { metadata: { uid: '1' }, involvedObject: { kind: 'Stage', name: 'test' }, type: 'Normal', reason: 'Refreshed', message: 'ok', lastTimestamp: '2026-12-01T10:00:00Z' },
    { metadata: { uid: '2' }, involvedObject: { kind: 'Promotion', name: 'test.1' }, type: 'Warning', reason: 'PromotionFailed', message: 'boom', eventTime: '2026-12-01T11:00:00Z', count: 3 },
    { metadata: { uid: '3' }, involvedObject: { kind: 'Promotion', name: 'prod.1' }, reason: 'PromotionSucceeded' },
    { metadata: { uid: '4', annotations: { 'event.kargo.akuity.io/stage-name': 'test', 'event.kargo.akuity.io/actor': 'ana' } }, involvedObject: { kind: 'Freight', name: 'f2' }, reason: 'FreightVerificationSucceeded', firstTimestamp: '2026-12-01T10:30:00Z' },
    { metadata: { uid: '5' }, involvedObject: { kind: 'Stage', name: 'dev' }, reason: 'Refreshed' },
    { metadata: { uid: '6' }, involvedObject: { kind: 'Pod', name: 'test' }, reason: 'Started' },
  ], 'test', ['test.1'])
  assertEquals(ev.map((e) => [e.id, e.warning, e.count, e.actor]), [['2', true, 3, undefined], ['4', false, 1, 'ana'], ['1', false, 1, undefined]])
  assertEquals(ev[0].object, 'Promotion test.1')
})

Deno.test('list failures: not installed, no access, anything else', () => {
  assertEquals(kargoErrorKind({ status: 404 }), 'not-installed')
  assertEquals(kargoErrorKind({ status: 403 }), 'forbidden')
  assertEquals(kargoErrorKind(new Error('network')), 'error')
})

Deno.test('warehouse interval drops its zero parts', () => {
  assertEquals(shortInterval('5m0s'), '5m')
  assertEquals(shortInterval('1h0m0s'), '1h')
  assertEquals(shortInterval('1h30m0s'), '1h 30m')
  assertEquals(shortInterval('45s'), '45s')
  assertEquals(shortInterval('0s'), '0s')
  assertEquals(shortInterval(undefined), '')
})

Deno.test('verification in pipeline words', () => {
  assertEquals(verificationWord(undefined), undefined)
  assertEquals(verificationWord('Successful'), { label: 'Verified', state: 'passed' })
  assertEquals(verificationWord('Pending')?.state, 'running')
  assertEquals(verificationWord('Error'), { label: 'Verification failed', state: 'failed' })
  assertEquals(verificationWord('Inconclusive'), { label: 'Verification inconclusive', state: 'unknown' })
})

Deno.test('arrow keys walk the pipeline: along the row first, then the nearest in that direction', () => {
  const pos = new Map([
    ['wh', { x: 0, y: 100 }],
    ['dev', { x: 300, y: 100 }],
    ['qa', { x: 600, y: 0 }],
    ['perf', { x: 600, y: 200 }],
    ['prod', { x: 900, y: 100 }],
  ])
  assertEquals(nearestNode(pos, 'wh', 'ArrowRight'), 'dev')
  assertEquals(nearestNode(pos, 'dev', 'ArrowLeft'), 'wh')
  assertEquals(nearestNode(pos, 'qa', 'ArrowDown'), 'perf')
  assertEquals(nearestNode(pos, 'perf', 'ArrowUp'), 'qa')
  assertEquals(nearestNode(pos, 'qa', 'ArrowRight'), 'prod')
  assertEquals(nearestNode(pos, 'prod', 'ArrowRight'), undefined)
  assertEquals(nearestNode(pos, 'wh', 'ArrowUp'), undefined)
  assertEquals(nearestNode(pos, 'dev', 'Enter'), undefined)
})
