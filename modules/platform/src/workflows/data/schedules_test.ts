import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { parse } from 'yaml'
import { argoCronError, calendarAsCron, describeArgoCron, describeScheduleDecl, durationMs, formatFire, nextDeclFires, nextFires, onceCron, readScheduleDecl } from './cron.ts'
import type { Workflow } from './nodes.ts'
import { type CronObj, cronRow, cronWorkflowManifest, defaultScheduleForm, formFromCronWorkflow, ONCE_STOP_STRATEGY, scheduleFormErrors, scheduleRows, suspendedYaml, suspendMode, temporalRows, triggerNowStart, withServerSchedules } from './schedules.ts'
import { readDurableWorkflow } from './temporal-catalog.ts'
import { readScheduleEntry, scheduleSpecHash } from './temporal.ts'

/**
 * Design 0026 §6.9 "Schedules" and §7.1, 0029 §8.8 (W4-C1, T5-C1): what the
 * Schedules page reads off a CronWorkflow and a DurableWorkflow's declared
 * schedules, and the CronWorkflow the schedule form writes.
 */

const NOW = Date.UTC(2026, 11, 10, 12, 0) // Thu 10 Dec 2026 12:00 UTC
const HASH = `sha256:${'a'.repeat(64)}`

Deno.test('the form writes a v4 CronWorkflow around a template reference, Forbid and a deadline by default', () => {
  const f = defaultScheduleForm('ledger-check', 'shop-prod')
  assertEquals(scheduleFormErrors(f), {})
  const m = cronWorkflowManifest({ ...f, name: 'nightly-ledger-check', timezone: 'Asia/Singapore', parameters: { mode: 'full', empty: '' }, stopAfterFailures: 3 })
  assertEquals(m, {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'CronWorkflow',
    metadata: { name: 'nightly-ledger-check', namespace: 'shop-prod' },
    spec: {
      schedules: ['0 2 * * *'],
      timezone: 'Asia/Singapore',
      concurrencyPolicy: 'Forbid',
      startingDeadlineSeconds: 300,
      successfulJobsHistoryLimit: 3,
      failedJobsHistoryLimit: 3,
      stopStrategy: { expression: 'cronworkflow.failed >= 3' },
      workflowSpec: { workflowTemplateRef: { name: 'ledger-check' }, arguments: { parameters: [{ name: 'mode', value: 'full' }] } },
    },
  })
  assert(!('schedule' in (m.spec as Record<string, unknown>)), 'v4 removed spec.schedule')
})

Deno.test('"run once at T" is that minute in the zone, stopped after its one run', () => {
  const at = Date.UTC(2026, 11, 24, 18, 30) // 02:30 on the 25th in Singapore
  assertEquals(onceCron(at, 'Asia/Singapore'), '30 2 25 12 *')
  const m = cronWorkflowManifest({ ...defaultScheduleForm('t', 'shop-dev'), mode: 'once', onceAt: at, timezone: 'Asia/Singapore' }) as { spec: { schedules: string[]; stopStrategy: { expression: string } } }
  assertEquals(m.spec.schedules, ['30 2 25 12 *'])
  assertEquals(m.spec.stopStrategy.expression, ONCE_STOP_STRATEGY)
})

Deno.test('the form refuses what Argo would refuse', () => {
  const f = defaultScheduleForm('t', 'shop-dev')
  const e = scheduleFormErrors({ ...f, name: 'Bad_Name', schedules: ['61 * * * *'], timezone: 'Mars/Olympus', startingDeadlineSeconds: -1 })
  assertEquals(Object.keys(e).sort(), ['name', 'schedules', 'startingDeadlineSeconds', 'timezone'])
  assertEquals(scheduleFormErrors({ ...f, schedules: [] }).schedules, 'Add at least one cron expression.')
  assertEquals(scheduleFormErrors({ ...f, name: 'x'.repeat(53) }).name !== undefined, true)
  assertEquals(scheduleFormErrors({ ...f, schedules: ['@every 1h30m'] }), {})
  assertEquals(scheduleFormErrors({ ...f, mode: 'once' }).onceAt, 'Choose when it runs.')
})

const CRON: CronObj = {
  metadata: { name: 'nightly', namespace: 'shop-prod', annotations: { 'adhar.io/source': 'acme/shop@deploy/base/workflows/nightly.cron.yaml' } },
  spec: {
    schedules: ['0 2 * * *', '0 14 * * *'],
    timezone: 'Asia/Singapore',
    concurrencyPolicy: 'Forbid',
    startingDeadlineSeconds: 300,
    successfulJobsHistoryLimit: 3,
    failedJobsHistoryLimit: 2,
    stopStrategy: { expression: 'cronworkflow.failed >= 3' },
    workflowSpec: { workflowTemplateRef: { name: 'ledger-check' }, arguments: { parameters: [{ name: 'mode', value: 'full' }] } },
  },
}

Deno.test('an existing schedule round-trips through the form; an inline one is refused, not mangled', () => {
  const r = formFromCronWorkflow(CRON)
  assert(r.ok)
  assertEquals(cronWorkflowManifest(r.form), { apiVersion: 'argoproj.io/v1alpha1', kind: 'CronWorkflow', metadata: { name: 'nightly', namespace: 'shop-prod' }, spec: CRON.spec })
  const inline = formFromCronWorkflow({ metadata: { name: 'x', namespace: 'n' }, spec: { schedules: ['* * * * *'], workflowSpec: { entrypoint: 'main' } } })
  assert(!inline.ok && inline.detail.includes('saved template'))
  const odd = formFromCronWorkflow({ ...CRON, spec: { ...CRON.spec, stopStrategy: { expression: 'cronworkflow.succeeded >= 2' } } })
  assert(!odd.ok && odd.detail.includes('stop strategy'))
})

const run = (name: string, phase: string, finishedAt: string, cron = 'nightly', ns = 'shop-prod'): Workflow => ({
  metadata: { name, namespace: ns, creationTimestamp: finishedAt, labels: { 'workflows.argoproj.io/cron-workflow': cron, 'workflows.argoproj.io/phase': phase, 'workflows.argoproj.io/completed': phase === 'Running' ? 'false' : 'true' } },
  status: { phase, finishedAt: phase === 'Running' ? undefined : finishedAt, startedAt: finishedAt },
})

Deno.test('a cron row: words, the next fires in its own zone, 14 days of outcomes, the last run', () => {
  const runs = [
    run('n-1', 'Succeeded', '2026-11-20T02:00:00Z'), // older than 14 days: not an outcome
    run('n-2', 'Failed', '2026-12-08T18:00:00Z'),
    run('n-3', 'Succeeded', '2026-12-09T18:00:00Z'),
    run('n-4', 'Running', '2026-12-10T06:00:00Z'),
    run('other', 'Failed', '2026-12-09T18:00:00Z', 'other-cron'),
    run('elsewhere', 'Failed', '2026-12-09T18:00:00Z', 'nightly', 'shop-dev'),
  ]
  const r = cronRow(CRON, runs, [{ namespace: 'shop-prod', role: 'environment', environment: 'prod', tier: 'prod', project: 'shop' }], NOW)
  assertEquals(r.words, ['Every day at 02:00', 'Every day at 14:00'])
  // 12:00 UTC is 20:00 in Singapore: next are 02:00 and 14:00 SGT = 18:00 and 06:00 UTC.
  assertEquals(r.next, [Date.UTC(2026, 11, 10, 18), Date.UTC(2026, 11, 11, 6), Date.UTC(2026, 11, 11, 18)])
  assertEquals(r.outcomes, ['fail', 'ok'])
  assertEquals(r.lastRun?.name, 'n-4')
  assertEquals(r.home, 'App')
  assertEquals(r.owner, 'shop')
  assertEquals(r.suspendMode, 'commit')
  // A suspended schedule has no next fire.
  assertEquals(cronRow({ ...CRON, spec: { ...CRON.spec, suspend: true } }, [], [], NOW).next, [])
  // One its stop strategy stopped says so.
  assert(cronRow({ ...CRON, status: { phase: 'Stopped' } }, [], [], NOW).problem?.includes('stop strategy'))
})

Deno.test('suspend patches in dev and commits where Git owns the object', () => {
  assertEquals(suspendMode({ namespace: 'a', role: 'environment', tier: 'dev' }, 'App'), 'patch')
  assertEquals(suspendMode({ namespace: 'a', role: 'environment', tier: 'test' }, 'Unmanaged'), 'commit')
  assertEquals(suspendMode({ namespace: 'a', role: 'environment', environment: 'prod' }, 'Unmanaged'), 'commit')
  assertEquals(suspendMode({ namespace: 'a', role: 'home' }, 'Project'), 'commit')
  assertEquals(suspendMode({ namespace: 'a', role: 'home' }, 'Unmanaged'), 'patch')
  const y = parse(suspendedYaml({ ...CRON, status: { phase: 'Running' } } as CronObj, true))
  assertEquals(y.spec.suspend, true)
  assertEquals(y.status, undefined)
  assertEquals(parse(suspendedYaml({ ...CRON, spec: { ...CRON.spec, suspend: true } }, false)).spec.suspend, undefined)
})

Deno.test('Temporal rows are read-only, from the declaration, and Trigger now pins the spec hash', () => {
  const entry = readDurableWorkflow({
    metadata: { name: 'deploy', annotations: { 'adhar.io/spec-hash': HASH } },
    spec: { schedules: [{ name: 'nightly', cron: ['0 2 * * 1-5'], timezone: 'Asia/Singapore', parameters: { env: 'prod' } }, { name: 'six', interval: [{ every: '6h', offset: '15m' }], paused: true }, { cron: ['no name'] }] },
  }, 'shop-prod')
  assertEquals(entry.scheduleDecls?.map((d) => d.name), ['nightly', 'six'])
  const rows = temporalRows([entry], NOW)
  assertEquals(rows.map((r) => r.name), ['adhar-deploy-nightly', 'adhar-deploy-six'])
  assert(rows.every((r) => r.engine === 'temporal' && r.suspendMode === 'none' && r.home === 'Definition'))
  assertEquals(rows[0].words, ['Weekdays at 02:00'])
  assertEquals(rows[0].next[0], Date.UTC(2026, 11, 10, 18)) // Fri 02:00 SGT
  assertEquals(rows[1].next, [], 'a paused schedule has no next fire')
  assertEquals(triggerNowStart(rows[0]), { kind: 'canvas', definition: 'deploy', specHash: HASH, parameters: { env: 'prod' } })
  // No spec hash on the definition: no Trigger now (the run would be refused as DefinitionChanged).
  const unhashed = temporalRows([readDurableWorkflow({ metadata: { name: 'x' }, spec: { schedules: [{ name: 'a', cron: ['* * * * *'] }] } }, 'n')], NOW)
  assertEquals(triggerNowStart(unhashed[0]), undefined)
  // Argo rows never offer it.
  assertEquals(triggerNowStart(cronRow(CRON, [], [], NOW)), undefined)
  // One table, both engines.
  assertEquals(scheduleRows([CRON], [], [entry], [], NOW).map((r) => r.engine), ['temporal', 'temporal', 'argo'])
})

Deno.test('cron words and previews: @every, calendars, intervals, durations', () => {
  assertEquals(argoCronError('@every 90s'), null)
  assert(argoCronError('@every soon'))
  assert(describeArgoCron('@every 1h').startsWith('Every 1h'))
  assertEquals(nextFires(['@every 1h'], NOW, 3), [], 'no wall-clock preview for @every')
  assertEquals(nextFires(['0 * * * *', '30 * * * *'], NOW, 3), [NOW + 30 * 60_000, NOW + 60 * 60_000, NOW + 90 * 60_000])
  assertEquals(calendarAsCron({ hour: '2' }), '0 2 * * *')
  assertEquals(calendarAsCron({ second: '30', hour: '2' }), undefined)
  assertEquals(describeScheduleDecl({ name: 'x', calendar: [{ hour: '2', dayOfWeek: '1-5', comment: 'weekdays' }], interval: [{ every: '6h' }] }), ['Weekdays at 02:00 (weekdays)', 'Every 6h'])
  assertEquals(nextDeclFires({ name: 'x', interval: [{ every: '6h', offset: '15m' }] }, NOW, 2), [Date.UTC(2026, 11, 10, 12, 15), Date.UTC(2026, 11, 10, 18, 15)])
  assertEquals(durationMs('1h30m'), 5_400_000)
  assertEquals(durationMs('soon'), undefined)
  assertEquals(readScheduleDecl({ name: 'a', cron: ['x', 3], paused: 'yes' }), { name: 'a', cron: ['x'] })
  assertEquals(readScheduleDecl({ cron: ['x'] }), null)
  assert(formatFire(Date.UTC(2026, 11, 10, 18), 'Asia/Singapore').endsWith('02:00 Asia/Singapore'))
})

/* ─────────────── T5-C1: the Temporal server's own state beside the declaration ─────────────── */

// ListSchedules entries as the BFF passes them through (go.temporal.io/api JSON).
const serverEntry = (scheduleId: string, info: Record<string, unknown> = {}) => readScheduleEntry({ scheduleId, info }, 'shop-prod')!

Deno.test('a declared schedule shows the server’s last and next action; the server’s note carries the spec hash', () => {
  const entry = readDurableWorkflow({
    metadata: { name: 'deploy', annotations: { 'adhar.io/spec-hash': HASH } },
    spec: { schedules: [{ name: 'nightly', cron: ['0 2 * * 1-5'] }] },
  }, 'shop-prod')
  const s = serverEntry('adhar-deploy-nightly', {
    paused: false,
    notes: `adhar.io/spec-hash=${HASH}`,
    futureActionTimes: ['2026-12-11T02:00:00Z', '2026-12-14T02:00:00Z'],
    recentActions: [
      { scheduleTime: '2026-12-08T02:00:00Z', actualTime: '2026-12-08T02:00:01Z', startWorkflowResult: { workflowId: 'w-old', runId: 'r-old' } },
      { scheduleTime: '2026-12-09T02:00:00Z', actualTime: '2026-12-09T02:00:02Z', startWorkflowResult: { workflowId: 'w-new', runId: 'r-new' } },
    ],
  })
  assertEquals(scheduleSpecHash(s), HASH)
  const [row] = withServerSchedules(temporalRows([entry], NOW), [{ namespace: 'shop-prod', schedules: [s] }])
  assertEquals(row.drift, undefined, 'in step')
  assertEquals(row.server, { paused: false, next: Date.UTC(2026, 11, 11, 2), last: { at: '2026-12-09T02:00:02Z', workflowId: 'w-new', runId: 'r-new' }, specHash: HASH })
  assertEquals(row.lastRun, { name: 'w-new', at: '2026-12-09T02:00:02Z' }, 'Last run is the server’s most recent action')
  assert(row.decl && row.definition, 'still the declaration’s row (Trigger now, YAML)')
})

Deno.test('declared but absent on the server is “missing”; on the server but undeclared is its own row; an older spec hash is “stale”', () => {
  const entry = readDurableWorkflow({
    metadata: { name: 'deploy', annotations: { 'adhar.io/spec-hash': HASH } },
    spec: { schedules: [{ name: 'nightly', cron: ['0 2 * * *'] }, { name: 'weekly', cron: ['0 3 * * 0'] }] },
  }, 'shop-prod')
  const rows = withServerSchedules(temporalRows([entry], NOW), [{
    namespace: 'shop-prod',
    schedules: [
      serverEntry('adhar-deploy-weekly', { notes: `adhar.io/spec-hash=sha256:${'b'.repeat(64)}` }),
      serverEntry('adhar-gone-hourly', { paused: true, futureActionTimes: ['2026-12-10T13:00:00Z'], recentActions: [{ actualTime: '2026-12-10T11:00:00Z', startWorkflowResult: { workflowId: 'w1' } }] }),
    ],
  }])
  const by = Object.fromEntries(rows.map((r) => [r.name, r]))
  assertEquals(Object.keys(by), ['adhar-deploy-nightly', 'adhar-deploy-weekly', 'adhar-gone-hourly'])
  assertEquals(by['adhar-deploy-nightly'].drift, 'missing')
  assertEquals(by['adhar-deploy-nightly'].server, undefined)
  assertEquals(by['adhar-deploy-weekly'].drift, 'stale')
  const orphan = by['adhar-gone-hourly']
  assertEquals(orphan.drift, 'undeclared')
  assertEquals([orphan.engine, orphan.namespace, orphan.template, orphan.suspended, orphan.suspendMode], ['temporal', 'shop-prod', 'gone', true, 'none'])
  assertEquals(orphan.next, [], 'paused: no next fire')
  assertEquals(orphan.lastRun, { name: 'w1', at: '2026-12-10T11:00:00Z' })
  assertEquals(triggerNowStart(orphan), undefined, 'nothing declares it: no Trigger now')
})

Deno.test('a namespace whose schedules could not be read is not judged, and Argo rows pass through', () => {
  const entry = readDurableWorkflow({ metadata: { name: 'deploy', annotations: { 'adhar.io/spec-hash': HASH } }, spec: { schedules: [{ name: 'nightly', cron: ['0 2 * * *'] }] } }, 'shop-prod')
  const rows = withServerSchedules(scheduleRows([CRON], [], [entry], [], NOW), [{ namespace: 'shop-dev', schedules: [] }])
  assertEquals(rows.map((r) => [r.engine, r.drift ?? null, r.server ?? null]), [['temporal', null, null], ['argo', null, null]])
  // A namespace read only in part (more pages than the console reads) proves nothing by an absent id.
  const partial = withServerSchedules(temporalRows([entry], NOW), [{ namespace: 'shop-prod', schedules: [], truncated: true }])
  assertEquals(partial[0].drift, undefined)
  // An Argo schedule in a namespace whose Temporal schedules WERE read is never judged against them.
  const argo = withServerSchedules([cronRow(CRON, [], [], NOW)], [{ namespace: 'shop-prod', schedules: [] }])
  assertEquals([argo[0].engine, argo[0].drift ?? null], ['argo', null])
  // An unhashed definition is never “stale”, even against a hashed server note.
  const unhashed = readDurableWorkflow({ metadata: { name: 'x' }, spec: { schedules: [{ name: 'a', cron: ['* * * * *'] }] } }, 'n')
  const [r] = withServerSchedules(temporalRows([unhashed], NOW), [{ namespace: 'n', schedules: [readScheduleEntry({ scheduleId: 'adhar-x-a', info: { notes: `adhar.io/spec-hash=${HASH}` } }, 'n')!] }])
  assertEquals(r.drift, undefined)
  assertEquals(scheduleSpecHash({ notes: 'something else' }), undefined)
  assertEquals(scheduleSpecHash({ notes: 'adhar.io/spec-hash=' }), undefined)
})
