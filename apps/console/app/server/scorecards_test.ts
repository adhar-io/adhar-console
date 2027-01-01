import { assertEquals } from 'jsr:@std/assert@1'
import { historyOfServices, normaliseScorerConfigMap, PLATFORM_CATEGORIES, scorecardsOfOrganisation } from './scorecards.ts'

// The scorer grades delivered applications on performance and resilience too,
// from the resilience runner's automated k6 + Litmus evidence. The console used
// to keep only the four original categories, dropping both — and read a missing
// category as 0, which would show every platform package as "0% resilient".
const summary = {
  generatedAt: '2026-10-18T03:00:00Z',
  weights: { reliability: 35, security: 25, observability: 15, operations: 25, performance: 20, resilience: 25 },
  services: [
    {
      kind: 'application', name: 'shop', namespace: 'prod', environment: 'prod', score: 93, grade: 'A',
      health: 'Healthy', sync: 'Synced', stateful: false,
      categories: { reliability: 100, security: 100, observability: 100, operations: 100, performance: 66, resilience: 87 },
      environments: [{ name: 'dev', namespace: 'dev', health: 'Healthy', sync: 'Synced', argocdApp: 'adhar-shop-dev' }],
      evidence: {
        environment: 'test', performance: { status: 'passed', p95Ms: 120 }, chaos: { status: 'passed', probeSuccessPercentage: 100 },
        chaosSuite: { 'pod-cpu-hog': { status: 'failed' } },
      },
      perfCenter: { count: 2, tests: ['shop-load'], latest: { test: 'shop-load', verdict: 'pass' } },
      gameDays: { count: 1, experiments: ['pod-network-loss'], latest: { experiment: 'pod-network-loss', verdict: 'Pass' } },
      signals: [{ name: 'chaos_pod_delete', category: 'resilience', applicable: true, score: 1, detail: 'passed: kept answering' }],
    },
    {
      kind: 'package', name: 'keycloak', namespace: 'adhar-system', score: 75, grade: 'C', health: 'Healthy', sync: 'Synced',
      categories: { reliability: 100, security: 100, observability: 100, operations: 0, performance: null, resilience: null },
      signals: [],
    },
  ],
}

Deno.test('the scorer\'s performance and resilience categories reach the console', () => {
  assertEquals(PLATFORM_CATEGORIES.includes('performance'), true)
  assertEquals(PLATFORM_CATEGORIES.includes('resilience'), true)
  const out = normaliseScorerConfigMap({ 'summary.json': JSON.stringify(summary) }, 'adhar-system', 'adhar-scorecards')
  const shop = out.services.find((s) => s.name === 'shop')!
  assertEquals(shop.kind, 'application')
  assertEquals(shop.categories.performance, 66)
  assertEquals(shop.categories.resilience, 87)
  assertEquals(shop.signals[0].detail, 'passed: kept answering')
  assertEquals(shop.environments?.[0].argocdApp, 'adhar-shop-dev')
  assertEquals(shop.evidence?.chaos?.probeSuccessPercentage, 100)
  // The Performance Center readiness report reads these three through this API.
  assertEquals(shop.evidence?.chaosSuite?.['pod-cpu-hog']?.status, 'failed')
  assertEquals((shop.perfCenter as { count: number }).count, 2)
  assertEquals((shop.gameDays as { latest: { verdict: string } }).latest.verdict, 'Pass')
})

Deno.test('a category nothing applies to is n/a, never a zero', () => {
  const out = normaliseScorerConfigMap({ 'summary.json': JSON.stringify(summary) }, 'adhar-system', 'adhar-scorecards')
  const kc = out.services.find((s) => s.name === 'keycloak')!
  assertEquals(kc.kind, 'package')
  assertEquals(kc.categories.resilience, null)
  assertEquals(kc.categories.performance, null)
  // A real zero stays a zero.
  assertEquals(kc.categories.operations, 0)
})

// One ConfigMap holds every organisation's grades; a caller who is not platform
// staff sees their own organisation's services only, with their own average.
Deno.test('a caller outside platform staff sees only their organisation\'s services', () => {
  const svc = (name: string, namespace: string, score: number) => ({ name, namespace, score })
  const p = normaliseScorerConfigMap({
    'summary.json': JSON.stringify({ services: [svc('exam', 'pariksha-dev', 80), svc('shop', 'acme-web-dev', 20), svc('console', 'adhar-system', 60)] }),
  }, 'adhar-system', 'adhar-scorecards')
  const orgs = new Map([['pariksha-dev', 'adhar'], ['acme-web-dev', 'acme']])
  const of = (org: string | null) => scorecardsOfOrganisation(p, org, (ns) => orgs.get(ns))
  assertEquals([of('acme').services.map((s) => s.name), of('acme').serviceCount, of('acme').averageScore], [['shop'], 1, 20])
  // An unlabelled namespace is the platform organisation's.
  assertEquals([of('adhar').services.map((s) => s.name), of('adhar').averageScore], [['exam', 'console'], 70])
  assertEquals([of(null).services, of(null).averageScore], [[], undefined])
})

Deno.test('the score trend a tenant sees holds only its organisation\'s services, recounted', () => {
  const entries = [{
    at: '2027-01-01T10:00:00Z',
    serviceCount: 3,
    averageScore: 70,
    grades: { A: 1, B: 1, D: 1 },
    services: { billing: { score: 90, grade: 'A' as const }, taxonomy: { score: 80, grade: 'B' as const }, 'acme-cart': { score: 40, grade: 'D' as const } },
  }]
  const [mine] = historyOfServices(entries, new Set(['billing', 'taxonomy']))
  assertEquals(Object.keys(mine.services), ['billing', 'taxonomy'])
  assertEquals([mine.serviceCount, mine.averageScore, mine.grades], [2, 85, { A: 1, B: 1 }])
  const [none] = historyOfServices(entries, new Set())
  assertEquals([none.serviceCount, none.averageScore, none.grades, none.services], [0, undefined, {}, {}])
})
