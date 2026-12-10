import { assert, assertEquals } from 'jsr:@std/assert@1'
import { preflightChecks, runEvents } from './room.ts'
import type { RunModel } from './runs.ts'

const m: RunModel = {
  name: 'gd-1',
  namespace: 'shop',
  plan: 'checkout',
  phase: 'failed',
  live: false,
  dryRun: false,
  stages: [{
    index: 1,
    name: 'one-pod',
    checkpoint: { task: 'cp1', phase: 'done', decision: 'proceed', approver: 'lead', finishedAt: '2026-12-01T10:01:00Z', timeoutSeconds: 900 },
    faults: [{ task: 's1-f0', index: 0, scenario: 'pod-delete-one', app: 'checkout', phase: 'failed', verdict: 'Fail', startedAt: '2026-12-01T10:02:00Z', endedAt: '2026-12-01T10:03:00Z' }],
  }],
  guard: 'done',
  preflight: { phase: 'done' },
  revert: 'done',
  collect: { phase: 'done', verdict: 'Failed' },
  startedAt: '2026-12-01T10:00:00Z',
  finishedAt: '2026-12-01T10:05:00Z',
}

Deno.test('run events: ordered facts, and the blind view never names a fault or an app', () => {
  const open = runEvents(m, false).map((e) => e.text)
  assertEquals(open[0], 'Game day started')
  assert(open.some((t) => t.includes('pod-delete-one on checkout injected')))
  assert(open.some((t) => t.startsWith('Checkpoint before stage 1: proceed by lead')))
  assertEquals(open[open.length - 1], 'Finished: Failed')
  const blind = runEvents(m, true).map((e) => e.text).join('\n')
  assert(!blind.includes('pod-delete'))
  assert(!blind.includes('checkout'))
  assert(blind.includes('Stage 1 fault 1 injected'))
})

Deno.test('preflight checklist shapes', () => {
  assertEquals(preflightChecks({ checks: [{ name: 'lever', ok: true }, { name: 'replicas', passed: false, message: '1 < 2' }] }), [{ name: 'lever', ok: true }, { name: 'replicas', ok: false, message: '1 < 2' }])
  assertEquals(preflightChecks([{ name: 'a', ok: true }, { nope: 1 }]), [{ name: 'a', ok: true }])
  assertEquals(preflightChecks({ lever: true, blackout: false, note: 'x' }), [{ name: 'lever', ok: true }, { name: 'blackout', ok: false }])
  assertEquals(preflightChecks(undefined), [])
})
