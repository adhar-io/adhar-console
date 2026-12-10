import { assert, assertEquals } from 'jsr:@std/assert@1'
import { approvalHolds, blocks, pickablePlans, planHref, estimateSeconds, formatDuration, type GameDayParameters, holdsRole, parseDuration, prune, quickPlan, uniqueName, validatePlan } from './plan.ts'

const base = (over: Partial<GameDayParameters> = {}): GameDayParameters => ({
  objective: 'Checkout survives losing a replica.',
  environment: 'test',
  steadyState: { slis: [{ name: 'avail', kind: 'http-availability', objective: '>= 99%' }] },
  abortWhen: [{ sli: 'avail', below: 95, for: '1m' }],
  stages: [{ name: 'one-pod', faults: [{ scenario: 'pod-delete-one', app: 'checkout' }] }],
  ...over,
})

Deno.test('durations parse the XRD pattern and refuse anything else', () => {
  assertEquals(parseDuration('1h30m'), 5400)
  assertEquals(parseDuration('90s'), 90)
  assertEquals(parseDuration('1.5m'), undefined)
  assertEquals(parseDuration(''), undefined)
  assertEquals(formatDuration(3725), '1h 2m 5s')
  assertEquals(formatDuration(0), '0s')
})

Deno.test('the estimate counts the hold, the longest fault per stage and recovery', () => {
  const p = base({ stages: [
    { name: 'a', faults: [{ scenario: 'x', app: 'a', duration: '30s' }, { scenario: 'y', app: 'a', duration: '2m' }] },
    { name: 'b', faults: [{ scenario: 'x', app: 'a' }] },
  ] })
  // hold 5m + (120 + 120 + 60) + (60 + 120 + 60)
  assertEquals(estimateSeconds(p), 300 + 300 + 240)
})

Deno.test('a valid test plan has no blocking issue', () => {
  const issues = validatePlan(base(), { scenarios: new Set(['pod-delete-one']), apps: new Set(['checkout']) })
  assert(!blocks(issues), JSON.stringify(issues))
})

Deno.test('the rails the composition enforces are mirrored', () => {
  const cases: Array<[Partial<GameDayParameters>, string]> = [
    [{ objective: '' }, 'objective'],
    [{ stages: [] }, 'stages'],
    [{ stages: [{ name: 'Bad Name', faults: [{ scenario: 'pod-delete-one', app: 'checkout' }] }] }, 'stages[0].name'],
    [{ stages: [{ name: 'a', faults: [{ scenario: 'pod-delete-one', app: 'checkout', duration: '11m' }] }] }, 'stages[0].faults[0].duration'],
    [{ stages: [{ name: 'a', faults: [{ scenario: 'nope', app: 'checkout' }] }] }, 'stages[0].faults[0].scenario'],
    [{ stages: [{ name: 'a', faults: [{ scenario: 'pod-delete-one', app: 'other' }] }] }, 'stages[0].faults[0].app'],
    [{ stages: [{ name: 'a', faults: [{ scenario: 'pod-delete-one', app: 'checkout', mode: 'percent' }] }] }, 'stages[0].faults[0].percent'],
    [{ schedule: { cron: ['0 3 * * 1'] } }, 'schedule.cron'],
    [{ abortWhen: [{ sli: 'missing', below: 1 }] }, 'abortWhen[0].sli'],
    [{ load: [{ app: 'checkout', rate: 'fast' }] }, 'load[0].rate'],
  ]
  for (const [over, path] of cases) {
    const issues = validatePlan(base(over), { scenarios: new Set(['pod-delete-one']), apps: new Set(['checkout']) })
    assert(issues.some((i) => i.level === 'block' && i.path === path), `${path}: ${JSON.stringify(issues)}`)
  }
})

Deno.test('production needs the platform switch, attendance, checkpoints, an SLI floor and approval', () => {
  const prod = base({ environment: 'prod' })
  const off = validatePlan(prod, {})
  assert(off.some((i) => i.message.includes('turned off')))
  assert(off.some((i) => i.message.includes('checkpoint before every stage')))
  assert(off.some((i) => i.message.includes('approval')))
  const ok = validatePlan({ ...prod, stages: [{ ...prod.stages[0], checkpoint: { question: 'go?' } }] }, { allowProductionGameDays: true, productionApproved: true })
  assert(!blocks(ok), JSON.stringify(ok))
  const unattended = validatePlan({ ...prod, mode: 'unattended' }, { allowProductionGameDays: true, productionApproved: true })
  assert(unattended.some((i) => i.path === 'mode'))
})

Deno.test('a plan longer than maxRunMinutes is blocked', () => {
  assert(validatePlan(base(), { maxRunMinutes: 5 }).some((i) => i.level === 'block' && i.message.includes('limit')))
})

Deno.test('a quick game day is one stage, attended, and states its hypothesis', () => {
  const xr = quickPlan({ name: 'q', namespace: 'shop', environment: 'test', app: 'checkout', scenarios: ['pod-delete-one'], owner: 'ana' }, { 'pod-delete-one': 'One replica can go.' })
  const p = xr.spec.parameters
  assertEquals(p.stages.length, 1)
  assertEquals(p.stages[0].faults, [{ scenario: 'pod-delete-one', app: 'checkout' }])
  assertEquals(p.mode, 'attended')
  assertEquals(p.objective, 'One replica can go.')
  assertEquals(p.participants, [{ role: 'owner', user: 'ana' }])
  assertEquals(xr.metadata.namespace, 'shop')
})

Deno.test('prune drops undefined and empty objects only', () => {
  assertEquals(prune<Record<string, unknown>>({ a: undefined, b: {}, c: { d: undefined }, e: [], f: 0, g: false }), { e: [], f: 0, g: false })
})

Deno.test('names are made unique', () => {
  assertEquals(uniqueName('Checkout Day', []), 'checkout-day')
  assertEquals(uniqueName('checkout-day', ['checkout-day', 'checkout-day-2']), 'checkout-day-3')
})

Deno.test('roles: an unnamed role is open; a named one admits users and groups', () => {
  const p = base({ participants: [{ role: 'coordinator', user: 'Ana' }, { role: 'approver', group: 'sre' }] })
  assert(holdsRole(p, ['coordinator'], { username: 'ana' }))
  assert(!holdsRole(p, ['coordinator'], { username: 'bob' }))
  assert(holdsRole(p, ['approver'], { username: 'bob', groups: ['/sre'] }))
  assert(holdsRole(p, ['scribe'], { username: 'anyone' }))
})

Deno.test('a production approval holds only for the generation it was given for', () => {
  const xr = (gen: number, approved?: { at?: string; generation?: number }) => ({
    metadata: { name: 'p', generation: gen },
    status: approved ? { productionApproved: approved } : {},
  })
  assertEquals(approvalHolds(xr(3, { at: 'x', generation: 3 })), true)
  assertEquals(approvalHolds(xr(4, { at: 'x', generation: 3 })), false)
  assertEquals(approvalHolds(xr(4, { at: 'x' })), true)
  assertEquals(approvalHolds(xr(4, { generation: 4 })), false)
  assertEquals(approvalHolds(xr(4)), false)
})

Deno.test('the workflow designer offers only plans that are ready and not blocked', () => {
  const plan = (name: string, status: Record<string, unknown>) => ({
    apiVersion: 'platform.adhar.io/v1alpha1',
    kind: 'GameDay',
    metadata: { name, namespace: 'shop' },
    spec: { parameters: { objective: 'x', environment: 'test', mode: 'attended', stages: [] } },
    status,
  }) as unknown as Parameters<typeof pickablePlans>[0][number]
  const ready = { ready: true, template: 'gameday-x', validation: [] }
  const got = pickablePlans([
    plan('zeta', ready),
    plan('alpha', ready),
    plan('no-template', { ready: true, validation: [] }),
    plan('not-ready', { ready: false, template: 'gameday-n', validation: [] }),
    plan('blocked', { ready: true, template: 'gameday-b', validation: [{ level: 'block', message: 'no' }] }),
    plan('warned', { ready: true, template: 'gameday-w', validation: [{ level: 'warn', message: 'careful' }] }),
  ])
  assertEquals(got.map((p) => p.metadata.name), ['alpha', 'warned', 'zeta'])
  assertEquals(planHref('shop', 'alpha'), '/deliver?section=chaos&tab=gamedays&gdplan=shop%2Falpha')
})
