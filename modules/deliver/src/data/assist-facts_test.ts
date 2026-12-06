import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@^1'
import { type argocd, kargo } from '@adhar/api-clients'
import {
  argoAppFacts,
  argoRefreshRisk,
  argoRefreshSummary,
  argoSyncRisk,
  argoSyncSummary,
  findMatrixCell,
  heldFreight,
  isProductionEnv,
  promoteRisk,
  promoteSummary,
  resolveFreight,
  rolloutPromoteRisk,
  rolloutPromoteSummary,
  stageFreightChoices,
} from './assist-facts.ts'
import type { RolloutEnv } from './rollout-apps.ts'

/**
 * The words on Adhar AI's approval card and the colour it gets are the
 * operator's only defence against a wrong call, so the rules are pinned here.
 */

function app(over: { automated?: boolean; sync?: 'Synced' | 'OutOfSync' } = {}): argocd.Application {
  return {
    metadata: { name: 'checkout-prod', namespace: 'argocd', labels: {} },
    spec: {
      project: 'shop',
      source: { repoURL: 'https://git/shop.git', path: 'apps/checkout', targetRevision: 'main' },
      sources: [],
      destination: { server: 'https://kubernetes.default.svc', namespace: 'shop-prod' },
      syncPolicy: { automated: over.automated ? { prune: true, selfHeal: false } : undefined, syncOptions: [] },
    },
    status: {
      sync: { status: over.sync ?? 'OutOfSync', revision: 'abcdef1234567890' },
      health: { status: 'Healthy' },
      conditions: [],
      images: ['reg/checkout:1.2.3'],
      deployments: 2,
      resources: { total: 12, outOfSync: 1, unhealthy: 0 },
      resourceList: [],
      history: [],
    },
  } as unknown as argocd.Application
}

Deno.test('argo sync: prune and force are destructive, a dry run never is', () => {
  assertEquals(argoSyncRisk({}), 'write')
  assertEquals(argoSyncRisk({ prune: true }), 'destructive')
  assertEquals(argoSyncRisk({ force: true }), 'destructive')
  assertEquals(argoSyncRisk({ prune: true, force: true, dryRun: true }), 'write')
})

Deno.test('argo sync summary names the app, the revision and what prune does', () => {
  const s = argoSyncSummary(app(), { prune: true })
  assertStringIncludes(s, 'Sync checkout-prod to main into shop-prod')
  assertStringIncludes(s, 'deletes managed resources no longer in Git')
  assertStringIncludes(argoSyncSummary(app({ sync: 'Synced' }), {}), 'already in sync')
  assertStringIncludes(argoSyncSummary(app(), { dryRun: true, prune: true }), 'applies nothing')
})

Deno.test('argo refresh is a read for a manual app, a write when auto-sync could deploy', () => {
  assertEquals(argoRefreshRisk(app()), 'read')
  assertEquals(argoRefreshRisk(app({ automated: true })), 'write')
  assertStringIncludes(argoRefreshSummary(app({ automated: true }), true), 'drop the cached manifests')
  assertStringIncludes(argoRefreshSummary(app({ automated: true }), false), 'deployed right away')
})

Deno.test('argo facts carry history ids for rollback and short revisions', () => {
  const f = argoAppFacts(app({ automated: true }), [
    { id: 7, revision: '0123456789abcdef', deployedAt: '2026-12-01T00:00:00Z', author: 'a', message: 'm', current: true },
  ])
  assertEquals(f.syncPolicy, 'automated + prune')
  assertEquals(f.history?.[0], { id: 7, revision: '01234567', deployedAt: '2026-12-01T00:00:00Z', current: true, message: 'm' })
  assertEquals(f.source.targetRevision, 'main')
})

/* ── Kargo ── */

function freight(id: string, over: Partial<kargo.Freight> = {}): kargo.Freight {
  return { id, project: 'shop', warehouse: 'checkout', images: [{ repoURL: 'reg/checkout', tag: `t-${id}` }], created: `2026-12-0${id.length % 9}T00:00:00Z`, ...over }
}

Deno.test('stage freight choices: requested origins only, not held, eligible first', () => {
  const stage = { name: 'prod', project: 'shop', phase: 'Steady', upstream: ['test'], origins: ['checkout'], currentFreight: 'held1' } as kargo.Stage
  const list = [
    freight('held1', { verifiedIn: ['test'] }),
    freight('unverified'),
    freight('verified', { verifiedIn: ['test'] }),
    freight('approved', { approvedFor: ['prod'] }),
    freight('other', { warehouse: 'cart', verifiedIn: ['test'] }),
  ]
  const out = stageFreightChoices(stage, list)
  assertEquals(out.map((c) => [c.freight.id, c.eligible]), [['verified', true], ['approved', true], ['unverified', false]])
})

Deno.test('a shared stage holds one freight per application', () => {
  assertEquals(heldFreight({ freightByOrigin: { a: 'f1', b: 'f2' }, currentFreight: 'f1' }), ['f1', 'f2'])
  assertEquals(heldFreight({ currentFreight: 'f1' }), ['f1'])
  assertEquals(heldFreight({}), [])
})

Deno.test('resolveFreight: id, prefix, alias, display name, tag — never a guess', () => {
  const list = [
    freight('a1b2c3d4e5f6', { alias: 'dunking-seagull', images: [{ repoURL: 'reg/checkout', tag: '1.4.0' }] }),
    freight('a1b2c3ffffff', { images: [{ repoURL: 'reg/checkout', tag: '1.5.0' }] }),
  ]
  const name = kargo.freightDisplayName
  assertEquals(resolveFreight(list, 'a1b2c3d4e5f6', name)?.id, 'a1b2c3d4e5f6')
  assertEquals(resolveFreight(list, 'a1b2c3d4', name)?.id, 'a1b2c3d4e5f6')
  assertEquals(resolveFreight(list, 'a1b2c3', name), undefined, 'ambiguous prefix')
  assertEquals(resolveFreight(list, 'dunking-seagull', name)?.id, 'a1b2c3d4e5f6')
  assertEquals(resolveFreight(list, 'checkout 1.5.0', name)?.id, 'a1b2c3ffffff')
  assertEquals(resolveFreight(list, '1.5.0', name)?.id, 'a1b2c3ffffff')
  assertEquals(resolveFreight(list, 'nope', name), undefined)
  assertEquals(resolveFreight(list, '', name), undefined)
})

Deno.test('production promotions get the red card', () => {
  for (const env of ['prod', 'PROD', 'production', 'checkout-prod', 'live']) assert(isProductionEnv(env), env)
  for (const env of ['dev', 'test', 'staging', 'product', 'preprod-x', undefined]) assert(!isProductionEnv(env), String(env))
  assertEquals(promoteRisk('prod'), 'destructive')
  assertEquals(promoteRisk('test'), 'write')
})

Deno.test('promote summary says where, what runs now, and flags production', () => {
  const s = promoteSummary({ what: 'checkout 33406bf', stage: 'prod', project: 'shop', env: 'prod', running: 'checkout 1f0a2b3', shared: true })
  assertEquals(s, 'Promote checkout 33406bf into shop/prod — it runs checkout 1f0a2b3 now; the stage is shared, only this application changes. This is production.')
  assertEquals(promoteSummary({ what: 'x', stage: 'checkout-test', env: 'test' }), 'Promote x into checkout-test (test).')
})

Deno.test('findMatrixCell matches app and env case-insensitively', () => {
  const m = {
    project: 'shop',
    envs: [],
    apps: ['checkout'],
    rows: [{ app: 'checkout', drifted: [], cells: [{ app: 'checkout', env: 'prod' }, { app: 'checkout', env: 'test' }] }],
    groups: new Map(),
    shape: 'shared',
  } as unknown as kargo.ProjectMatrix
  assertEquals(findMatrixCell(m, 'Checkout', 'TEST')?.env, 'test')
  assertEquals(findMatrixCell(m, 'cart', 'test'), undefined)
})

/* ── Argo Rollouts ── */

function rollout(over: Partial<RolloutEnv['view']> = {}): RolloutEnv {
  return {
    id: 'shop-prod/checkout',
    env: 'prod',
    namespace: 'shop-prod',
    name: 'checkout',
    tag: '1.5.0',
    images: [],
    analysis: [],
    conditions: [],
    view: { strategy: 'canary', currentStep: 1, totalSteps: 4, phase: 'Paused', canPromote: true, canPromoteFull: true, canAbort: true, canRetry: false, ...over },
  } as unknown as RolloutEnv
}

Deno.test('rollout promote: one step is a write, full is destructive and says it skips analysis', () => {
  assertEquals(rolloutPromoteRisk(false), 'write')
  assertEquals(rolloutPromoteRisk(true), 'destructive')
  assertEquals(rolloutPromoteSummary(rollout(), false), 'Advance shop-prod/checkout in prod to its next canary step (step 3 of 4).')
  assertStringIncludes(rolloutPromoteSummary(rollout(), true), 'skip every remaining step and analysis in prod')
  assertStringIncludes(rolloutPromoteSummary(rollout({ strategy: 'blueGreen' }), false), 'switch prod\'s live traffic to 1.5.0')
})
