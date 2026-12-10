import { assert, assertEquals, assertThrows } from 'jsr:@std/assert@1'
import { fallbackCatalogue } from './catalogue.ts'
import { GAMEDAY_KIND, type GameDayXR, validatePlan } from './plan.ts'
import {
  ANNOTATION_DRAFTED_BY,
  coverage,
  coverageTrend,
  cronError,
  isDraft,
  nextCronRuns,
  planFromTemplate,
  PLAN_TEMPLATES,
  programs,
  reviewDraft,
  templatesFor,
  upcoming,
} from './program.ts'

const iso = (t: number) => new Date(t).toISOString()

Deno.test('cron: fields, steps, names, aliases and the day-of-month OR day-of-week rule', () => {
  const from = Date.parse('2026-12-10T10:30:00Z') // a Thursday
  assertEquals(nextCronRuns('0 9 * * mon', from, 2).map(iso), ['2026-12-14T09:00:00.000Z', '2026-12-21T09:00:00.000Z'])
  assertEquals(nextCronRuns('*/20 11 * * *', from, 3).map(iso), ['2026-12-10T11:00:00.000Z', '2026-12-10T11:20:00.000Z', '2026-12-10T11:40:00.000Z'])
  assertEquals(nextCronRuns('@monthly', from, 2).map(iso), ['2027-01-01T00:00:00.000Z', '2027-02-01T00:00:00.000Z'])
  // Both day fields restricted: the 15th OR any Sunday.
  assertEquals(nextCronRuns('0 0 15 * 0', from, 3).map(iso), ['2026-12-13T00:00:00.000Z', '2026-12-15T00:00:00.000Z', '2026-12-20T00:00:00.000Z'])
  assertEquals(nextCronRuns('0 0 * * 7', from, 1).map(iso), ['2026-12-13T00:00:00.000Z']) // 7 = Sunday
  assertEquals(nextCronRuns('0 0 1 feb *', from, 1).map(iso), ['2027-02-01T00:00:00.000Z'])
  assert(cronError('0 9 * *'))
  assert(cronError('61 * * * *'))
  assert(cronError('0 9 * * funday'))
  assertEquals(cronError('0 9 1-5/2 * mon-fri'), undefined)
})

Deno.test('cron in a timezone, across a DST change', () => {
  // 09:00 in Berlin is 08:00Z in winter.
  assertEquals(nextCronRuns('0 9 * * *', Date.parse('2026-12-10T00:00:00Z'), 1, 'Europe/Berlin').map(iso), ['2026-12-10T08:00:00.000Z'])
  // New York springs forward on 2027-03-14: 09:00 is 14:00Z before, 13:00Z after.
  assertEquals(
    nextCronRuns('0 9 * * *', Date.parse('2027-03-13T00:00:00Z'), 2, 'America/New_York').map(iso),
    ['2027-03-13T14:00:00.000Z', '2027-03-14T13:00:00.000Z'],
  )
  // 02:30 does not exist that night in New York: it does not fire then.
  const gap = nextCronRuns('30 2 * * *', Date.parse('2027-03-13T12:00:00Z'), 2, 'America/New_York').map(iso)
  assertEquals(gap, ['2027-03-15T06:30:00.000Z', '2027-03-16T06:30:00.000Z'])
  // An unknown zone falls back to UTC rather than throwing in the calendar.
  assertEquals(nextCronRuns('0 9 * * *', Date.parse('2026-12-10T00:00:00Z'), 1, 'Mars/Olympus').map(iso), ['2026-12-10T09:00:00.000Z'])
})

const plan = (name: string, over: Record<string, unknown> = {}): GameDayXR => ({
  apiVersion: 'platform.adhar.io/v1alpha1',
  kind: GAMEDAY_KIND,
  metadata: { name, namespace: 'shop' },
  spec: {
    parameters: {
      objective: 'x',
      environment: 'test',
      stages: [{ name: 's1', faults: [{ scenario: 'pod-delete-one', app: 'checkout', duration: '60s' }] }],
      ...over,
    },
  },
})

Deno.test('calendar: one-off and cron starts in the window, shaded by the blackout they overlap', () => {
  const from = Date.parse('2026-12-14T00:00:00Z')
  const to = Date.parse('2026-12-28T00:00:00Z')
  const plans = [
    plan('weekly', { mode: 'unattended', program: 'monthly-resilience', schedule: { cron: ['0 10 * * mon'], timezone: 'UTC' } }),
    plan('once', { schedule: { at: '2026-12-16T15:00:00Z' } }),
    plan('past', { schedule: { at: '2026-12-01T15:00:00Z' } }),
    plan('none'),
  ]
  const blackouts = [{ from: '2026-12-21T00:00:00Z', to: '2026-12-22T00:00:00Z', reason: 'freeze' }]
  const cal = upcoming(plans, { blackouts }, from, to)
  assertEquals(cal.map((e) => `${e.plan}@${iso(e.at)}${e.blackout ? '!' : ''}`), [
    'weekly@2026-12-14T10:00:00.000Z',
    'once@2026-12-16T15:00:00.000Z',
    'weekly@2026-12-21T10:00:00.000Z!',
  ])
  assertEquals(cal[0].program, 'monthly-resilience')
  assert(cal[0].end > cal[0].at)
  assertEquals(programs(plans).map((g) => g.program), ['monthly-resilience', ''])
})

const run = (apps: string[], phase: string, finishedAt: string, dryRun = false) => ({
  phase: phase as 'passed',
  dryRun,
  finishedAt,
  snapshot: { objective: 'x', environment: 'test' as const, stages: [{ name: 's', faults: apps.map((app) => ({ scenario: 'pod-delete-one', app })) }] },
})

Deno.test('coverage counts passed, non-rehearsal runs in the window, per team', () => {
  const now = Date.parse('2026-12-10T00:00:00Z')
  const apps = [
    { name: 'checkout', team: 'payments' },
    { name: 'ledger', team: 'payments' },
    { name: 'catalog', team: 'web' },
    { name: 'orphan' },
  ]
  const runs = [
    run(['checkout'], 'passed', '2026-12-01T00:00:00Z'),
    run(['ledger'], 'failed', '2026-12-02T00:00:00Z'),
    run(['catalog'], 'passed', '2026-12-03T00:00:00Z', true), // rehearsal: no evidence
    run(['ledger'], 'passed', '2026-06-01T00:00:00Z'), // outside 90 days
  ]
  const c = coverage(apps, runs, now)
  assertEquals(c.overall.covered, 1)
  assertEquals(c.overall.apps, 4)
  const byTeam = Object.fromEntries(c.teams.map((t) => [t.team, t]))
  assertEquals(byTeam.payments.covered, 1)
  assertEquals(byTeam.payments.uncovered, ['ledger'])
  assertEquals(byTeam.web.ratio, 0)
  assertEquals(byTeam.unassigned.apps, 1)

  const trend = coverageTrend(apps, runs, now, 3)
  assertEquals(trend.length, 3)
  assertEquals(trend[trend.length - 1].coverage, 0.25)
  assertEquals(trend.reduce((n, p) => n + p.runs, 0), 2) // the rehearsal is not counted as a run
})

Deno.test('templates: every built plan validates; data and batch templates need their scenario', () => {
  const cat = fallbackCatalogue()
  const avail = Object.fromEntries(templatesFor(cat).map((a) => [a.template.id, a]))
  assertEquals(Object.keys(avail).sort(), ['batch-restartability', 'data-service-failover', 'dependency-degradation', 'pod-resilience-basics', 'validate-last-incident'])
  assertEquals(avail['data-service-failover'].available, false)
  assertEquals(avail['batch-restartability'].available, false)
  for (const t of PLAN_TEMPLATES.filter((t) => avail[t.id].available)) {
    const p = planFromTemplate(t.id, { environment: 'test', app: 'checkout', owner: 'ana', incident: 'checkout 502s' }, cat)
    assertEquals(p.fromTemplate, t.id)
    const blocking = validatePlan(p, { scenarios: new Set(cat.map((e) => e.id)) }).filter((i) => i.level === 'block')
    assertEquals(blocking, [], t.id)
  }
  const withDb = [...cat, { id: 'cnpg-switchover', fault: 'cnpg-switchover', family: 'database', blast: 'medium' as const, hypothesis: 'h' }]
  assertThrows(() => planFromTemplate('data-service-failover', { environment: 'test', app: 'checkout' }, withDb))
  const db = planFromTemplate('data-service-failover', { environment: 'test', app: 'checkout', database: 'shop-db' }, withDb)
  assertEquals(db.stages[0].faults[0].database, 'shop-db')
  assertThrows(() => planFromTemplate('batch-restartability', { environment: 'test', app: 'x', batchJob: 'nightly' }, cat))
})

Deno.test('an AI draft is reviewed into an attended, unscheduled, labelled plan and never more', () => {
  const draft = `
apiVersion: platform.adhar.io/v1alpha1
kind: GameDay
metadata:
  name: Checkout Outage Replay
  namespace: someone-else
spec:
  parameters:
    objective: Replay the checkout outage
    environment: prod
    mode: unattended
    schedule:
      cron:
        - "*/5 * * * *"
    runNow: true
    stages:
      - name: replay
        faults:
          - scenario: pod-delete-one
            app: checkout
status:
  ready: true
`
  const r = reviewDraft(draft, { namespace: 'shop', taken: ['checkout-outage-replay'] })
  assert(r.ok)
  const xr = r.xr!
  assertEquals(xr.metadata.namespace, 'shop')
  assertEquals(xr.metadata.name, 'checkout-outage-replay-2')
  assertEquals(xr.spec.parameters.mode, 'attended')
  assertEquals(xr.spec.parameters.schedule, undefined)
  assertEquals((xr.spec.parameters as unknown as Record<string, unknown>).runNow, undefined)
  assertEquals(xr.status, undefined)
  assertEquals(xr.metadata.annotations?.[ANNOTATION_DRAFTED_BY], 'adhar-ai')
  assert(isDraft(xr))
  assert(r.changes.some((c) => c.includes('schedule')))
  assert(r.changes.some((c) => c.includes('attended')))
  assert(r.changes.some((c) => c.includes('runNow')))
  // Production stays production, and validation (not the draft) decides whether it may run.
  assertEquals(xr.spec.parameters.environment, 'prod')
  assert(r.issues.some((i) => i.level === 'block'))

  const json = reviewDraft('```json\n{"objective":"x","environment":"test","stages":[]}\n```', { namespace: 'shop', name: 'j' })
  assert(json.ok)
  assertEquals(json.xr!.spec.parameters.mode, 'attended')
  assertEquals(reviewDraft('kind: Workflow\nspec: {}', { namespace: 'shop' }).ok, false)
  assertEquals(reviewDraft('', { namespace: 'shop' }).ok, false)
})
