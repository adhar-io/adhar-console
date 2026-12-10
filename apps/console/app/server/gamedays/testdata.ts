import type { WfLike } from './report-model.ts'

/** One finished two-stage run: stage 1 held, stage 2 broke (shared by the report and handler tests). */
const plan = {
  displayName: 'Checkout dependency failures',
  objective: 'Checkout degrades gracefully.',
  environment: 'test',
  participants: [{ role: 'owner', user: 'ana' }],
  stages: [
    { name: 'one-pod', faults: [{ scenario: 'pod-delete-one', app: 'cart', expect: { recoveryWithin: '30s' } }], expect: { alerts: [{ name: 'CartPodRestarted', within: '2m' }] } },
    { name: 'db-slow', checkpoint: { question: 'Proceed?', timeout: '10m' }, faults: [{ scenario: 'network-latency', app: 'cart' }] },
  ],
}
const p = (o: Record<string, string>) => ({ outputs: { parameters: Object.entries(o).map(([name, value]) => ({ name, value })) } })

export const FINISHED: WfLike = {
  metadata: { name: 'gameday-checkout-x7k2p', namespace: 'shop', uid: 'u-1', labels: { 'adhar.io/gameday-plan': 'checkout', 'adhar.io/project': 'shop' }, annotations: { 'adhar.io/plan-generation': '7' } },
  spec: { arguments: { parameters: [{ name: 'plan', value: JSON.stringify(plan) }] } },
  status: {
    phase: 'Succeeded',
    startedAt: '2026-12-01T10:00:00Z',
    finishedAt: '2026-12-01T10:40:00Z',
    nodes: {
      a: { id: 'a', displayName: 'preflight', phase: 'Succeeded', startedAt: '2026-12-01T10:00:05Z', finishedAt: '2026-12-01T10:05:10Z' },
      b: { id: 'b', displayName: 's1-f0', phase: 'Succeeded', startedAt: '2026-12-01T10:06:00Z', finishedAt: '2026-12-01T10:07:00Z', ...p({ verdict: 'Pass', probeSuccess: '100', startedAt: '2026-12-01T10:06:00Z', endedAt: '2026-12-01T10:07:00Z' }) },
      c: { id: 'c', displayName: 's1-recover', phase: 'Succeeded', ...p({ recoverySeconds: '14', restored: 'true' }) },
      d: { id: 'd', displayName: 'cp2', type: 'Suspend', phase: 'Succeeded', startedAt: '2026-12-01T10:10:00Z', finishedAt: '2026-12-01T10:12:00Z', inputs: { parameters: [{ name: 'question', value: 'Stage 1 held. Proceed?' }] }, ...p({ decision: 'proceed', approver: 'ana', note: 'go' }) },
      e: { id: 'e', displayName: 's2-f0', phase: 'Succeeded', startedAt: '2026-12-01T10:13:00Z', ...p({ verdict: 'Fail', probeSuccess: '62' }) },
      f: { id: 'f', displayName: 'collect', phase: 'Succeeded', ...p({ verdict: 'Failed', report: '{"slo":{"consumed":1.5,"allowance":1}}' }) },
    },
  },
}

