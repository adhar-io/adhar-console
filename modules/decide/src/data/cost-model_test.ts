import { assertAlmostEquals, assertEquals } from 'jsr:@std/assert@1'
import {
  blendedRates,
  componentTotals,
  cpuQuantity,
  memQuantity,
  periodChange,
  requestsSnippet,
  savingsSummary,
  spikes,
  stackByGroup,
  unusedSpend,
  dailyOf,
  efficiencyOf,
  evaluateBudget,
  forecastMonth,
  formatUsd,
  movers,
  prevSamePeriod,
  regroup,
  rightsize,
  rowsOf,
} from './cost-model.ts'
import { buildStats, toBuildRun } from './builds-model.ts'
import { toCsv } from './csv.ts'

const DAY = 86_400_000
const GiB = 1024 ** 3
const MiB = 1024 ** 2

Deno.test('rows: idle split out, pseudo keys dropped, efficiency cost-weighted', () => {
  const { rows, idle, allocated } = rowsOf({
    data: [{
      a: { totalCost: 10, cpuCost: 6, ramCost: 4, cpuCoreRequestAverage: 1, cpuCoreUsageAverage: 0.5, ramByteRequestAverage: 2, ramByteUsageAverage: 2 },
      __idle__: { totalCost: 5 },
      __unallocated__: { totalCost: 1 },
    }],
  })
  assertEquals(rows.length, 1)
  assertEquals(idle, 5)
  assertEquals(allocated, 10)
  assertAlmostEquals(rows[0].efficiency!, (0.5 * 6 + 1 * 4) / 10)
  assertEquals(efficiencyOf({ cpuReq: 0, cpuUsed: 0, ramReq: 0, ramUsed: 0, components: rows[0].components }), null)
})

Deno.test('regroup splits a multi-key row evenly', () => {
  const { rows } = rowsOf({ data: [{ ns1: { totalCost: 10 }, ns2: { totalCost: 4 } }] })
  const g = regroup(rows, (r) => (r.key === 'ns1' ? ['a', 'b'] : ['a']))
  assertEquals(g.map((r) => [r.key, r.total]), [['a', 9], ['b', 5]])
})

Deno.test('daily series and forecast use complete days only', () => {
  const now = Date.UTC(2026, 9, 11, 12) // Oct 11, 12:00 → 10.5 days elapsed
  const resp = {
    data: Array.from({ length: 11 }, (_, i) => ({
      x: { totalCost: i === 10 ? 3 : 10, window: { start: new Date(Date.UTC(2026, 9, 1 + i)).toISOString() } },
    })),
  }
  const days = dailyOf(resp)
  assertEquals(days.length, 11)
  const f = forecastMonth(days, now)!
  assertEquals(f.mtd, 103)
  assertEquals(f.runRate, 10)
  assertEquals(f.basisDays, 7)
  assertAlmostEquals(f.forecast, 103 + 10 * (31 - 10.5))
  assertEquals(forecastMonth(days.slice(10), now), null)
})

Deno.test('previous month like-for-like', () => {
  const now = Date.UTC(2026, 9, 3, 6)
  const days = Array.from({ length: 30 }, (_, i) => ({ day: Date.UTC(2026, 8, 1) + i * DAY, total: 1, idle: 0, byKey: {} }))
  const p = prevSamePeriod(days, now)
  assertEquals(p.total, 3)
  assertEquals(p.full, 30)
  assertEquals(p.covered, true)
  assertEquals(prevSamePeriod([], now).covered, false)
})

Deno.test('movers rank by absolute delta, new spend has no pct', () => {
  const r = (key: string, total: number) => ({ key, total, components: { cpu: 0, ram: 0, gpu: 0, storage: 0, network: 0, other: 0 }, cpuReq: 0, cpuUsed: 0, ramReq: 0, ramUsed: 0, efficiency: null })
  const m = movers([r('a', 10), r('b', 50), r('c', 5)], [r('a', 20), r('b', 30)])
  assertEquals(m.map((x) => x.key), ['b', 'a', 'c'])
  assertEquals(m[2].pct, null)
  assertEquals(m[1].pct, -0.5)
})

Deno.test('budget status', () => {
  const b = { monthlyUsd: 100, alertPct: 80 }
  assertEquals(evaluateBudget(b, 120, 150).status, 'over')
  assertEquals(evaluateBudget(b, 50, 110).status, 'forecast-over')
  assertEquals(evaluateBudget(b, 85, 95).status, 'warning')
  assertEquals(evaluateBudget(b, 20, 60).status, 'ok')
  assertEquals(evaluateBudget(b, null, null).status, 'no-data')
})

Deno.test('rightsizing: over-provisioned with savings, under-provisioned flagged', () => {
  const rates = blendedRates([{ cpuCost: 73, cpuCoreHours: 730, ramCost: 7.3, ramByteHours: 730 * GiB }])
  assertAlmostEquals(rates.cpu!, 0.1)
  assertAlmostEquals(rates.ramGiB!, 0.01)
  const recs = rightsize(
    [
      { namespace: 'a', container: 'api', cpuReq: 1, cpuP95: 0.1, memReq: 2 * GiB, memMax: 200 * MiB, replicas: 2 },
      { namespace: 'a', container: 'ok', cpuReq: 0.2, cpuP95: 0.15, memReq: 256 * MiB, memMax: 200 * MiB, replicas: 1 },
      { namespace: 'a', container: 'hot', cpuReq: 0.1, cpuP95: 0.3, memReq: 256 * MiB, memMax: 100 * MiB, replicas: 1 },
    ],
    rates,
  )
  assertEquals(recs.map((r) => [r.container, r.kind]), [['api', 'over'], ['hot', 'under']])
  assertAlmostEquals(recs[0].cpuRec!, 0.12)
  assertEquals(recs[0].memRec, 240 * MiB)
  // (0.88 cores × 0.1 + (2 GiB − 240 MiB) × 0.01) × 730 × 2
  assertAlmostEquals(recs[0].monthlySavings!, (0.88 * 0.1 + ((2 * GiB - 240 * MiB) / GiB) * 0.01) * 730 * 2, 1e-6)
  // 'hot' is under on CPU (risk wins the kind) but still frees memory.
  assertAlmostEquals(recs[1].monthlySavings!, (128 / 1024) * 0.01 * 730)
})

Deno.test('build stats: success excludes cancelled, durations and queue', () => {
  const mk = (name: string, status: string, reason: string, created: string, start: string, end: string) =>
    toBuildRun({
      metadata: { name, creationTimestamp: created, labels: { 'tekton.dev/pipeline': 'app-ci' } },
      status: { conditions: [{ type: 'Succeeded', status, reason }], startTime: start, completionTime: end },
    })
  const runs = [
    mk('a', 'True', 'Succeeded', '2026-10-01T00:00:00Z', '2026-10-01T00:00:10Z', '2026-10-01T00:01:10Z'),
    mk('b', 'False', 'Failed', '2026-10-01T00:00:00Z', '2026-10-01T00:00:20Z', '2026-10-01T00:03:20Z'),
    mk('c', 'False', 'Cancelled', '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', '2026-10-01T00:00:30Z'),
  ]
  const s = buildStats(runs, Date.UTC(2026, 9, 1), Date.UTC(2026, 9, 2))
  assertEquals([s.total, s.succeeded, s.failed, s.cancelled], [3, 1, 1, 1])
  assertEquals(s.successRate, 0.5)
  assertEquals(s.durationP50, 120)
  assertEquals(s.queueP50, 10)
  assertEquals(s.byPipeline[0].pipeline, 'app-ci')
})

Deno.test('csv quoting and formula guard', () => {
  assertEquals(toCsv(['a', 'b'], [['x,y', '=SUM(1)'], [1.5, null]]), 'a,b\r\n"x,y",\'=SUM(1)\r\n1.5,\r\n')
  assertEquals(formatUsd(12345), '$12.3K')
  assertEquals(formatUsd(-5.5, { precise: true }), '−$5.50')
})

Deno.test('spend windows: MTD compares the same elapsed span of last month', async () => {
  const { spendWindow } = await import('./cost-model.ts')
  const now = Date.UTC(2026, 9, 20, 12, 30)
  const w = spendWindow('mtd', now)
  assertEquals([w.start, w.end], [Date.UTC(2026, 9, 1), Date.UTC(2026, 9, 20, 12)])
  assertEquals([w.prevStart, w.prevEnd], [Date.UTC(2026, 8, 1), Date.UTC(2026, 8, 20, 12)])
  const lm = spendWindow('lastmonth', now)
  assertEquals([lm.start, lm.end, lm.prevStart, lm.prevEnd], [Date.UTC(2026, 8, 1), Date.UTC(2026, 9, 1), Date.UTC(2026, 7, 1), Date.UTC(2026, 8, 1)])
  const d7 = spendWindow('7d', now)
  assertEquals(d7.end - d7.start, 7 * DAY)
  assertEquals(d7.prevEnd, d7.start)
  assertEquals(spendWindow('bogus', now).id, 'mtd')
})

const dayOf = (i: number, byKey: Record<string, number>, idle = 0) => ({ day: i * DAY, total: Object.values(byKey).reduce((a, b) => a + b, 0) + idle, idle, byKey })

Deno.test('stackByGroup keeps the largest groups and folds the rest into Other', () => {
  const days = [dayOf(0, { a: 5, b: 4, c: 3, d: 2, e: 1, f: 1 }), dayOf(1, { a: 1, b: 1, f: 9 })]
  const s = stackByGroup(days, (ns) => [ns], 0, 2 * DAY, 3)
  assertEquals(s.names, ['f', 'a', 'b', 'Other'])
  assertEquals(s.series[0].points, [[0, 1], [DAY, 9]])
  assertEquals(s.series[3].points, [[0, 6], [DAY, 0]])
  // No fold when every group fits.
  assertEquals(stackByGroup(days, (ns) => [ns], 0, DAY, 6).names.includes('Other'), false)
  // Several keys split the cost; the window bounds are honoured.
  const t = stackByGroup(days, () => ['x', 'y'], DAY, 2 * DAY)
  assertEquals(t.series.map((x) => x.points), [[[DAY, 5.5]], [[DAY, 5.5]]])
})

Deno.test('componentTotals ranks resource types and drops empty ones', () => {
  const { rows } = rowsOf({ data: [{ a: { cpuCost: 6, ramCost: 2, pvCost: 2 }, b: { cpuCost: 0, ramCost: 10 } }] })
  const c = componentTotals(rows)
  assertEquals(c.map((x) => [x.id, x.value]), [['ram', 12], ['cpu', 6], ['storage', 2]])
  assertAlmostEquals(c[0].share, 0.6)
  assertEquals(componentTotals([]), [])
})

Deno.test('unusedSpend prices the unused share of each request', () => {
  const c = { cpu: 10, ram: 8, gpu: 0, storage: 0, network: 0, other: 0 }
  assertAlmostEquals(unusedSpend({ cpuReq: 2, cpuUsed: 0.5, ramReq: 4, ramUsed: 4, components: c })!, 7.5)
  // Use above the request is not negative waste.
  assertEquals(unusedSpend({ cpuReq: 1, cpuUsed: 3, ramReq: 0, ramUsed: 0, components: c }), 0)
  assertEquals(unusedSpend({ cpuReq: 0, cpuUsed: 0, ramReq: 0, ramUsed: 0, components: c }), null)
})

Deno.test('periodChange: per-day rate, and no comparison without a previous period', () => {
  const p = periodChange(70, 50, 0, 7 * DAY)
  assertEquals([p.perDay, p.delta], [10, 20])
  assertAlmostEquals(p.pct!, 0.4)
  assertEquals(periodChange(70, 0, 0, 7 * DAY).pct, null)
  assertEquals(periodChange(70, null, 0, 7 * DAY).previous, null)
})

Deno.test('spikes: a day far above its trailing week, with the key that drove it', () => {
  const days = [0, 1, 2, 3, 4].map((i) => dayOf(i, { a: 10, b: 10 }))
  days.push(dayOf(5, { a: 10, b: 30 }), dayOf(6, { a: 10, b: 10 }), dayOf(7, { a: 50, b: 50 }))
  const s = spikes(days, 7 * DAY + 3_600_000)
  // Day 7 is today (partial) and is not judged; day 5 is the spike.
  assertEquals(s.map((x) => x.day), [5 * DAY])
  assertEquals([s[0].expected, s[0].delta, s[0].driver?.key], [20, 20, 'b'])
  // Steady spend, and a rise below the thresholds, raise nothing.
  assertEquals(spikes([0, 1, 2, 3, 4, 5].map((i) => dayOf(i, { a: 10 + i * 0.1 })), 10 * DAY), [])
})

Deno.test('savings summary and the requests snippet', () => {
  const recs = rightsize([
    { namespace: 'shop-prod', container: 'api', cpuReq: 2, cpuP95: 0.2, memReq: 4 * GiB, memMax: 1 * GiB, replicas: 2 },
    { namespace: 'shop-prod', container: 'db', cpuReq: 0.1, cpuP95: 0.5, memReq: GiB, memMax: 0.5 * GiB, replicas: 1 },
  ], { cpu: 0.03, ramGiB: 0.004 })
  const s = savingsSummary(recs, 14, 0, 7 * DAY)
  assertEquals([s.overCount, s.underCount], [1, 1])
  assertAlmostEquals(s.rightsizing, recs.find((r) => r.container === 'api')!.monthlySavings!)
  assertAlmostEquals(s.idleMonthly!, 2 * 30.4)
  assertEquals(savingsSummary([], null, 0, DAY).idleMonthly, null)
  assertEquals([cpuQuantity(0.25), cpuQuantity(2), memQuantity(256 * MiB), memQuantity(2 * GiB), memQuantity(1536 * MiB)], ['250m', '2', '256Mi', '2Gi', '1536Mi'])
  assertEquals(requestsSnippet({ container: 'api', cpuRec: 0.24, memRec: 1232 * MiB }), '# container: api\nresources:\n  requests:\n    cpu: 240m\n    memory: 1232Mi\n')
})
