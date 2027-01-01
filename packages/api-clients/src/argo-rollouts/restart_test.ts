import { assertEquals } from 'jsr:@std/assert@^1'
import { RolloutSchema, restartPatch } from './index.ts'

// `kubectl argo rollouts restart` sets spec.restartAt, RFC 3339 to the second.
Deno.test('a restart is spec.restartAt, at second precision', () => {
  assertEquals(restartPatch(new Date('2027-01-01T08:00:00.789Z')), { spec: { restartAt: '2027-01-01T08:00:00Z' } })
})

// The templates' blueGreen strategy: what the page reads must survive the schema.
Deno.test('the schema keeps what a blue/green rollout reports', () => {
  const r = RolloutSchema.parse({
    metadata: { name: 'shop', namespace: 'dev' },
    spec: { restartAt: '2027-01-01T08:00:00Z', strategy: { blueGreen: { activeService: 'shop', previewService: 'shop-preview', autoPromotionEnabled: false, autoPromotionSeconds: 30 } } },
    status: { restartedAt: '2027-01-01T08:00:04Z', blueGreen: { activeSelector: 'a', previewSelector: 'b' } },
  })
  assertEquals(r.spec.strategy?.blueGreen?.previewService, 'shop-preview')
  assertEquals(r.spec.strategy?.blueGreen?.autoPromotionEnabled, false)
  assertEquals(r.status.blueGreen, { activeSelector: 'a', previewSelector: 'b' })
  assertEquals([r.spec.restartAt, r.status.restartedAt], ['2027-01-01T08:00:00Z', '2027-01-01T08:00:04Z'])
})
