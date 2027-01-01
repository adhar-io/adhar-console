import { assert, assertEquals } from 'jsr:@std/assert@1'
import {
  averageRetention,
  breakdownLabel,
  decodeFunnelSpec,
  encodeFunnelSpec,
  filtersFromPostHog,
  filterSavedInsights,
  funnelCsv,
  type FunnelSpec,
  parseFunnelTrends,
  parseTimeToConvert,
  totalSteps,
  buildCohortFilters,
  buildFunnelsQuery,
  buildTrendsQuery,
  describeCohort,
  filterRecordings,
  filtersToHogQL,
  flagDraftToFilters,
  funnelMath,
  funnelSpecFromInsight,
  hogqlString,
  normalizeRecording,
  parseFlag,
  parseFunnel,
  parsePaths,
  parseRetention,
  parseTrends,
  pctChange,
  variantsValid,
  windowClause,
  worstStep,
} from './posthog.ts'

Deno.test('HogQL literals are escaped', () => {
  assertEquals(hogqlString("o'brien\\x"), "'o\\'brien\\\\x'")
})

Deno.test('property filters compile to HogQL', () => {
  assertEquals(
    filtersToHogQL([
      { key: '$browser', value: 'Chrome', type: 'event' },
      { key: 'plan', value: ['team', 'enterprise'], type: 'person' },
      { key: '$current_url', value: 'pricing', operator: 'icontains', type: 'event' },
      { key: 'weird key', operator: 'is_set', type: 'event' },
      { key: 'id', value: 7, type: 'cohort' },
    ]),
    "properties.$browser = 'Chrome' and person.properties.plan IN ('team', 'enterprise') and properties.$current_url ILIKE '%pricing%' and properties['weird key'] IS NOT NULL and person_id IN COHORT 7",
  )
  assertEquals(filtersToHogQL([{ key: '', type: 'event' }]), '')
})

Deno.test('window clauses cover the current and the previous period', () => {
  assertEquals(windowClause('-7d'), 'timestamp >= now() - interval 168 hour')
  assertEquals(windowClause('-24h', true), 'timestamp >= now() - interval 48 hour and timestamp < now() - interval 24 hour')
})

Deno.test('trends query carries math, breakdown, compare and filters', () => {
  const q = buildTrendsQuery({ event: '$pageview', math: 'dau', range: '-30d', breakdown: '$browser', compare: true, filters: [{ key: 'plan', value: 'team', type: 'person' }] })
  assertEquals(q.kind, 'TrendsQuery')
  assertEquals((q.series as Array<Record<string, unknown>>)[0].math, 'dau')
  assertEquals(q.interval, 'day')
  assertEquals(q.compareFilter, { compare: true })
  assertEquals((q.breakdownFilter as Record<string, unknown>).breakdown, '$browser')
  assertEquals((q.properties as unknown[]).length, 1)
  assertEquals(buildTrendsQuery({ event: null, math: 'total', range: '-24h' }).interval, 'hour')
})

Deno.test('trend results parse with timestamps, breakdown and compare labels', () => {
  const s = parseTrends([
    { label: '$pageview', data: [1, 2, 3], days: ['2026-10-01', '2026-10-02', '2026-10-03'], count: 6, breakdown_value: 'Chrome', compare_label: 'current' },
    { label: '$pageview', data: [0, 1], days: ['2026-10-01 10:00:00', '2026-10-01 11:00:00'], breakdown_value: '$$_posthog_breakdown_other_$$' },
  ])
  assertEquals(s[0].count, 6)
  assertEquals(s[0].breakdown, 'Chrome')
  assertEquals(s[0].compare, 'current')
  assertEquals(s[0].times.length, 3)
  assertEquals(s[1].breakdown, 'Other')
  assertEquals(s[1].count, 1)
  assertEquals(parseTrends(null), [])
})

Deno.test('pct change is null without a baseline', () => {
  assertEquals(pctChange(150, 100), 50)
  assertEquals(pctChange(5, 0), null)
})

Deno.test('funnel query and math: conversion, drop-off, worst step', () => {
  const q = buildFunnelsQuery({ steps: [{ event: 'a' }, { event: 'b' }], range: '-30d', windowDays: 7, breakdown: '$browser' })
  assertEquals((q.funnelsFilter as Record<string, unknown>).funnelWindowInterval, 7)
  const groups = parseFunnel([
    { name: 'a', order: 0, count: 200, average_conversion_time: null },
    { name: 'b', order: 1, count: 100, average_conversion_time: 30, median_conversion_time: 20 },
    { name: 'c', order: 2, count: 20, average_conversion_time: 300 },
  ])
  assertEquals(groups.length, 1)
  const m = funnelMath(groups[0].steps)
  assertEquals(m.overall, 0.1)
  assertEquals(m.steps[1].fromPrevious, 0.5)
  assertEquals(m.steps[2].dropped, 80)
  assertEquals(m.steps[1].avgTime, 30)
  assertEquals(m.steps[0].avgTime, null)
  assertEquals(worstStep(m.steps), 2)
  assertEquals(funnelMath([]).overall, 0)
})

Deno.test('breakdown funnels parse into groups', () => {
  const g = parseFunnel([
    [{ name: 'a', order: 0, count: 10, breakdown_value: ['Chrome'] }, { name: 'b', order: 1, count: 5, breakdown_value: ['Chrome'] }],
    [{ name: 'a', order: 0, count: 4, breakdown_value: ['Safari'] }, { name: 'b', order: 1, count: 1, breakdown_value: ['Safari'] }],
  ])
  assertEquals(g.map((x) => x.value), ['Chrome', 'Safari'])
})

Deno.test('saved funnel insights round-trip to a spec (new query + legacy filters)', () => {
  const spec = funnelSpecFromInsight({
    query: { kind: 'InsightVizNode', source: buildFunnelsQuery({ steps: [{ event: 'signup' }, { event: 'paid', name: 'Paid' }], range: '-14d', windowDays: 3 }) },
  })
  assertEquals(spec?.steps, [{ event: 'signup', name: undefined }, { event: 'paid', name: 'Paid' }])
  assertEquals(spec?.windowDays, 3)
  assertEquals(spec?.range, '-14d')
  const legacy = funnelSpecFromInsight({ filters: { insight: 'FUNNELS', events: [{ id: 'b', order: 1 }, { id: 'a', order: 0 }], date_from: '-80d' } })
  assertEquals(legacy?.steps.map((s) => s.event), ['a', 'b'])
  assertEquals(legacy?.range, '-90d')
  assertEquals(funnelSpecFromInsight({ query: { kind: 'TrendsQuery' } }), null)
})

Deno.test('retention parses counts to percentages and averages by cohort size', () => {
  const c = parseRetention([
    { label: 'Week 0', date: '2026-09-01', values: [{ count: 100 }, { count: 50 }, { count: 25 }] },
    { label: 'Week 1', date: '2026-09-08', values: [{ count: 50 }, { count: 10 }] },
  ])
  assertEquals(c[0].pct, [100, 50, 25])
  const avg = averageRetention(c)
  assertEquals(avg[0], 100)
  assertEquals(avg[1], 40)
  assertEquals(avg[2], 25)
})

Deno.test('paths strip the step prefix', () => {
  const p = parsePaths([{ source: '1_/home', target: '2_/pricing', value: 5 }, { source: '1_/home', target: '2_/docs', value: 9 }])
  assertEquals(p[0].to, '/docs')
  assertEquals(p[0].from, '/home')
  assertEquals(p[0].step, 1)
})

Deno.test('flag parsing: rollout, conditions, variants, experiments', () => {
  const f = parseFlag({
    id: 3,
    key: 'new-nav',
    name: 'New nav',
    active: true,
    filters: {
      groups: [
        { properties: [{ key: 'email', value: '@adhar.dev', operator: 'icontains', type: 'person' }], rollout_percentage: 100 },
        { properties: [], rollout_percentage: 25 },
      ],
      multivariate: { variants: [{ key: 'control', rollout_percentage: 50 }, { key: 'test', rollout_percentage: 50 }] },
    },
    experiment_set: [9],
  })
  assertEquals(f.rollout, 25)
  assertEquals(f.conditions[0].properties, ['email contains @adhar.dev'])
  assertEquals(f.variants.length, 2)
  assertEquals(f.experiments, ['9'])
  assert(!f.fullyRolledOut)
  assertEquals(parseFlag({ id: 1, key: 'x', active: true, filters: { groups: [{ properties: [], rollout_percentage: null }] } }).fullyRolledOut, true)
  assertEquals(parseFlag({ id: 1, key: 'x', active: false, filters: { groups: [{ properties: [{ key: 'a', value: 1 }] }] } }).rollout, null)
})

Deno.test('flag drafts serialise to PostHog filters and validate variant splits', () => {
  const body = flagDraftToFilters({
    key: 'k',
    name: '',
    active: true,
    conditions: [{ rollout: 120, properties: [{ key: 'plan', value: 'team', type: 'person' }] }],
    variants: [{ key: 'a', rollout: 60 }, { key: 'b', rollout: 40 }],
  })
  const g = (body.groups as Array<Record<string, unknown>>)[0]
  assertEquals(g.rollout_percentage, 100)
  assertEquals((g.properties as unknown[]).length, 1)
  assert(variantsValid([{ rollout: 60 }, { rollout: 40 }]))
  assert(!variantsValid([{ rollout: 60 }, { rollout: 30 }]))
  assert(variantsValid([]))
})

Deno.test('cohort filters build and describe (behavioural + property)', () => {
  const filters = buildCohortFilters([
    { kind: 'behavioral', key: '$pageview', verb: 'performed_event_multiple', times: 5, days: 7 },
    { kind: 'person', key: 'plan', operator: 'exact', value: 'team' },
  ])
  const d = describeCohort({ id: 1, name: 'x', filters: filters as never })
  assertEquals(d.joiner, 'OR')
  assertEquals(d.groups[0], ['did $pageview ≥ 5 times in the last 7 days', 'plan = team'])
})

Deno.test('recordings normalise real rows and filter client-side', () => {
  const r = normalizeRecording({
    id: 's1',
    distinct_id: 'd1',
    recording_duration: 125,
    console_error_count: 2,
    click_count: 4,
    start_time: '2026-10-17T10:00:00Z',
    start_url: 'https://app/pricing',
    person: { uuid: 'p1', properties: { email: 'a@b.c', $browser: 'Chrome' } },
  })
  assertEquals(r.personName, 'a@b.c')
  assertEquals(r.durationS, 125)
  assertEquals(r.browser, 'Chrome')
  assertEquals(filterRecordings([r], { errorsOnly: true, minDurationS: 60, url: 'pricing', person: 'a@b' }).length, 1)
  assertEquals(filterRecordings([r], { minDurationS: 300 }).length, 0)
})

Deno.test('funnel spec: per-step filters, window unit, exclusions and global filters survive a save → load', () => {
  const spec: FunnelSpec = {
    steps: [{ event: '$pageview', filters: [{ type: 'event', key: '$pathname', operator: 'icontains', value: '/pricing' }] }, { event: 'paid', name: 'Paid' }],
    range: '-7d',
    windowDays: 45,
    windowUnit: 'minute',
    order: 'strict',
    breakdown: 'plan',
    breakdownType: 'person',
    filters: [{ type: 'person', key: 'country', operator: 'exact', value: ['IN', 'US'] }, { type: 'cohort', key: 'id', value: '12' }],
    exclusions: ['logout'],
  }
  const q = buildFunnelsQuery(spec)
  const ff = q.funnelsFilter as Record<string, unknown>
  assertEquals(ff.funnelWindowIntervalUnit, 'minute')
  assertEquals(ff.exclusions, [{ kind: 'EventsNode', event: 'logout', name: 'logout', funnelFromStep: 0, funnelToStep: 1 }])
  assertEquals((q.series as Array<Record<string, unknown>>)[0].properties, [{ type: 'event', key: '$pathname', value: '/pricing', operator: 'icontains' }])
  assertEquals(funnelSpecFromInsight({ query: { kind: 'InsightVizNode', source: q } }), { ...spec, steps: [{ ...spec.steps[0], name: undefined }, spec.steps[1]] })
  // Unordered funnels cannot carry exclusions.
  assertEquals((buildFunnelsQuery({ ...spec, order: 'unordered' }).funnelsFilter as Record<string, unknown>).exclusions, undefined)
})

Deno.test('funnel query variants: previous period, trend interval, histogram without breakdown', () => {
  const spec: FunnelSpec = { steps: [{ event: 'a' }, { event: 'b' }], range: '-7d', windowDays: 14, breakdown: '$browser' }
  assertEquals(buildFunnelsQuery(spec, 'steps', { previous: true }).dateRange, { date_from: '-336h', date_to: '-168h' })
  const t = buildFunnelsQuery(spec, 'trends')
  assertEquals([(t.funnelsFilter as Record<string, unknown>).funnelVizType, t.interval], ['trends', 'day'])
  assert('breakdownFilter' in t)
  assert(!('breakdownFilter' in buildFunnelsQuery(spec, 'time_to_convert')))
})

Deno.test('funnel spec encodes to a URL value and rejects what it does not understand', () => {
  const spec: FunnelSpec = { steps: [{ event: 'a', filters: [{ type: 'event', key: 'k', operator: 'is_set' }] }, { event: 'b', name: 'B' }], range: '-14d', windowDays: 2, windowUnit: 'hour', order: 'unordered', breakdown: 'plan', breakdownType: 'person', exclusions: ['x'] }
  assertEquals(decodeFunnelSpec(encodeFunnelSpec(spec)), spec)
  assertEquals(decodeFunnelSpec(encodeFunnelSpec({ steps: [{ event: 'a' }, { event: '' }], range: '-30d', windowDays: 14 })), { steps: [{ event: 'a' }], range: '-30d', windowDays: 14, order: 'ordered' })
  assertEquals(decodeFunnelSpec('not json'), null)
  assertEquals(decodeFunnelSpec('{"s":[]}'), null)
  assertEquals(decodeFunnelSpec('{"s":[{"e":"a"}],"r":"-999d","w":-5,"u":"year","o":"weird"}'), { steps: [{ event: 'a' }], range: '-30d', windowDays: 1, order: 'ordered' })
  assertEquals(decodeFunnelSpec(undefined), null)
})

Deno.test('PostHog property arrays and groups read back as filters', () => {
  assertEquals(filtersFromPostHog({ type: 'AND', values: [{ type: 'AND', values: [{ type: 'event', key: 'a', value: ['x'], operator: 'exact' }, { type: 'cohort', key: 'id', value: 3 }] }] }), [
    { type: 'event', key: 'a', operator: 'exact', value: ['x'] },
    { type: 'cohort', key: 'id', value: '3' },
  ])
  assertEquals(filtersFromPostHog([{ type: 'hogql', key: 'x' }, { type: 'person', key: '' }, null]), [])
})

Deno.test('funnel totals, conversion trend, time to convert and CSV', () => {
  const groups = parseFunnel([
    [{ name: 'a', order: 0, count: 10, breakdown_value: ['Chrome'] }, { name: 'b', order: 1, count: 5, average_conversion_time: 60, breakdown_value: ['Chrome'] }],
    [{ name: 'a', order: 0, count: 4, breakdown_value: ['$$_posthog_breakdown_null_$$'] }, { name: 'b', order: 1, count: 1, breakdown_value: ['$$_posthog_breakdown_null_$$'] }],
  ])
  assertEquals(totalSteps(groups).map((s) => [s.count, s.avgTime]), [[14, null], [6, null]])
  assertEquals(breakdownLabel(groups[1].value), '(none)')
  assertEquals(funnelCsv(groups, '$browser').split('\n').slice(0, 3), [
    '$browser,step,event,label,people,from_first_pct,from_previous_pct,dropped,avg_seconds,median_seconds',
    'Chrome,1,a,a,10,100,100,0,,',
    'Chrome,2,b,b,5,50,50,5,60,',
  ])
  assertEquals(funnelCsv(parseFunnel([{ name: '=cmd', order: 0, count: 1 }])).split('\n')[1], "1,'=cmd,'=cmd,1,100,100,0,,")

  const tr = parseFunnelTrends([{ count: 0, data: [50, 25.5], days: ['2026-01-01', '2026-01-02'], labels: ['1-Jan', '2-Jan'] }])
  assertEquals([tr.length, tr[0].label, tr[0].data, tr[0].times.length], [1, 'Conversion', [50, 25.5], 2])
  assertEquals(parseFunnelTrends([{ data: [1], days: ['2026-01-01'], breakdown_value: ['Chrome'] }])[0].label, 'Chrome')

  const ttc = parseTimeToConvert({ bins: [[0, 4], [60, 2], [120, 0]], average_conversion_time: 42.5 })
  assertEquals(ttc, { bins: [{ from: 0, to: 60, count: 4 }, { from: 60, to: 120, count: 2 }], average: 42.5, people: 6 })
  assertEquals(parseTimeToConvert([]), { bins: [], average: null, people: 0 })
})

Deno.test('saved funnels filter by name or description and sort', () => {
  const list = [
    { id: 1, name: 'Onboarding', derived_name: null, description: 'signup to deploy', last_modified_at: '2026-01-02' },
    { id: 2, name: null, derived_name: 'checkout flow', description: '', last_modified_at: '2026-01-05' },
    { id: 3, name: 'Billing', derived_name: null, description: null, last_modified_at: '2026-01-01' },
  ]
  assertEquals(filterSavedInsights(list, '', 'recent').map((i) => i.id), [2, 1, 3])
  assertEquals(filterSavedInsights(list, '', 'name').map((i) => i.id), [3, 2, 1])
  assertEquals(filterSavedInsights(list, 'DEPLOY', 'recent').map((i) => i.id), [1])
  assertEquals(filterSavedInsights(list, 'flow check', 'recent').map((i) => i.id), [2])
})
