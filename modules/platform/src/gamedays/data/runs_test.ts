import { assert, assertEquals } from 'jsr:@std/assert@1'
import { checkpointRemaining, runModel, type RunWorkflow } from './runs.ts'
import { activeBlackout, blackoutOverlapping, catalogueFrom, parseCatalogue, parseSettings } from './catalogue.ts'

const plan = {
  objective: 'o',
  environment: 'test',
  stages: [
    { name: 'one-pod', faults: [{ scenario: 'pod-delete-one', app: 'cart' }] },
    { name: 'db-slow', checkpoint: { question: 'Proceed to Postgres latency?', timeout: '10m' }, faults: [{ scenario: 'network-latency', app: 'cart' }] },
  ],
}

const node = (id: string, displayName: string, phase: string, extra: Record<string, unknown> = {}) => ({ id, name: `gd-1.${displayName}`, displayName, phase, startedAt: '2026-12-01T10:00:00Z', ...extra })
const out = (o: Record<string, string>) => ({ outputs: { parameters: Object.entries(o).map(([name, value]) => ({ name, value })) } })

function wf(nodes: ReturnType<typeof node>[], status: Record<string, unknown> = { phase: 'Running', startedAt: '2026-12-01T10:00:00Z' }, extra: Partial<RunWorkflow> = {}): RunWorkflow {
  return {
    metadata: { name: 'gd-1', namespace: 'shop', labels: { 'adhar.io/gameday-plan': 'checkout' }, ...(extra.metadata ?? {}) },
    spec: { arguments: { parameters: [{ name: 'plan', value: JSON.stringify(plan) }, { name: 'dry-run', value: 'false' }] }, ...(extra.spec ?? {}) },
    status: { ...status, nodes: Object.fromEntries(nodes.map((n) => [n.id, n])) },
  } as RunWorkflow
}

Deno.test('a run waiting at a checkpoint reads as such, with stage 1 passed', () => {
  const m = runModel(wf([
    node('a', 'guard', 'Running'),
    node('b', 'preflight', 'Succeeded'),
    node('c', 's1-f0', 'Succeeded', out({ verdict: 'Pass', probeSuccess: '100', engine: 'gd-1-s1-0-pod-delete-one' })),
    node('d', 's1-recover', 'Succeeded', out({ recoverySeconds: '14', restored: 'true' })),
    { ...node('e', 'cp2', 'Running', { type: 'Suspend', inputs: { parameters: [{ name: 'question', value: 'Stage 1 held. Proceed?' }] } }) },
  ]))
  assertEquals(m.phase, 'checkpoint')
  assertEquals(m.plan, 'checkout')
  assertEquals(m.stages.length, 2)
  assertEquals(m.stages[0].verdict, 'Pass')
  assertEquals(m.stages[0].faults[0].probeSuccess, 100)
  assertEquals(m.stages[0].recover, { phase: 'done', seconds: 14, restored: true })
  assertEquals(m.waiting?.stage, 2)
  assertEquals(m.waiting?.question, 'Stage 1 held. Proceed?')
  assertEquals(m.waiting?.timeoutSeconds, 600)
  assertEquals(checkpointRemaining(m.waiting!, Date.parse('2026-12-01T10:04:00Z')), 360)
  assertEquals(m.stages[1].faults[0], { task: 's2-f0', index: 0, scenario: 'network-latency', app: 'cart', phase: 'waiting' })
})

Deno.test('a broken hypothesis is a failed run, not an error', () => {
  const m = runModel(wf([
    node('c', 's1-f0', 'Succeeded', out({ verdict: 'Fail' })),
    node('x', 'collect', 'Succeeded'),
  ], { phase: 'Succeeded', finishedAt: '2026-12-01T11:00:00Z' }))
  assertEquals(m.phase, 'failed')
  assert(!m.live)
})

Deno.test('the guard abort reason and collect verdict are read', () => {
  const m = runModel(wf([node('x', 'collect', 'Succeeded', out({ verdict: 'Aborted', score: '61', report: '{"a":1}' }))], { phase: 'Failed', finishedAt: 'z' }, {
    metadata: { name: 'gd-1', namespace: 'shop', annotations: { 'adhar.io/abort-reason': 'SLI avail below 95 for 1m' } },
  }))
  assertEquals(m.phase, 'aborted')
  assertEquals(m.abortReason, 'SLI avail below 95 for 1m')
  assertEquals(m.collect.score, 61)
  assertEquals(m.collect.report, { a: 1 })
})

Deno.test('a run being stopped reads as stopping until it finishes', () => {
  assertEquals(runModel(wf([node('c', 's1-f0', 'Running')], { phase: 'Running' }, { spec: { shutdown: 'Stop' } })).phase, 'stopping')
})

Deno.test('the catalogue reads one array key or one key per entry, else falls back', () => {
  const a = parseCatalogue({ 'catalogue.json': JSON.stringify([{ id: 'pod-delete-one', fault: 'pod-delete', family: 'availability', blast: 'low', hypothesis: 'h', env: { TOTAL_CHAOS_DURATION: '60' } }]) })
  assertEquals(a[0].seconds, 60)
  const b = parseCatalogue({ 'x.json': JSON.stringify({ id: 'x', fault: 'f' }), junk: 'not json' })
  assertEquals(b.map((e) => e.id), ['x'])
  assertEquals(catalogueFrom(undefined).source, 'console')
  assert(catalogueFrom(undefined).entries.some((e) => e.id === 'pod-delete-one'))
})

Deno.test('settings: lever, defaults, blackouts', () => {
  const s = parseSettings({ safetyLever: 'engaged', reason: 'incident', blackouts: JSON.stringify([{ from: '2026-12-20T00:00:00Z', to: '2027-01-03T00:00:00Z', reason: 'freeze' }, { from: 'bad', to: 'x' }]) })
  assertEquals(s.lever, 'engaged')
  assertEquals(s.maxRunMinutes, 240)
  assertEquals(s.blackouts.length, 1)
  assertEquals(activeBlackout(s, Date.parse('2026-12-25T00:00:00Z'))?.reason, 'freeze')
  assertEquals(activeBlackout(s, Date.parse('2027-01-03T00:00:00Z')), undefined)
  assert(blackoutOverlapping(s, Date.parse('2026-12-19T23:00:00Z'), Date.parse('2026-12-20T01:00:00Z')))
  assertEquals(parseSettings(undefined).present, false)
})
