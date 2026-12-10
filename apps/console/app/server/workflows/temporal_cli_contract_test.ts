import { assert, assertEquals } from 'jsr:@std/assert@1'
import type { K8sIdentity } from '../k8s/gateway.ts'
import { handleWorkflows, type WorkflowsDeps } from './handler.ts'
import { matchTemporalRoute } from './temporal-authz.ts'
import type { TemporalDeps } from './temporal-handler.ts'
import { type HistoryHub, sseViewer, type Viewer } from './temporal-history.ts'
import { parseRunFilters, runSummary, type TemporalReader } from './temporal.ts'

/**
 * The CLI half of `/api/workflows/temporal/*`: what `adhar workflow`
 * (adhar platform/workflows/bff.go, the p3-temporal lane's FOR LEAD 4) sends
 * and decodes. A drift here is a CLI that reads `runs: null`, fails to decode
 * a count, or never sees a history event.
 */

const cli: K8sIdentity = { token: 'cli-jwt', user: { id: 'u-cli', name: 'Cli', email: '', username: 'cli' } }
const b64 = (s: string) => btoa(s)
const sa = (v: unknown) => ({ metadata: { encoding: b64('json/plain') }, data: b64(JSON.stringify(v)) })

const EXEC = {
  execution: { workflowId: 'release-42', runId: '0b9b5c5e-2f9f-4c1e-9d1a-3c1f2a1b0c9d' },
  type: { name: 'adhar.interpreter' },
  status: 'WORKFLOW_EXECUTION_STATUS_RUNNING',
  startTime: '2026-12-10T10:00:00Z',
  taskQueue: 'adhar-interpreter',
  searchAttributes: { indexedFields: { AdharDefinition: sa('release'), AdharSubmitter: sa('ana'), AdharProvenance: sa('request'), AdharAwaiting: sa(['approve-prod', 'approve-dba']) } },
}

function deps(answers: Record<string, unknown>, hub?: Partial<HistoryHub>): TemporalDeps {
  const r = (fn: string) => () => Promise.resolve(answers[fn] ?? {})
  const reader = {
    systemInfo: r('systemInfo'),
    listWorkflows: r('listWorkflows'),
    countWorkflows: r('countWorkflows'),
    describeWorkflow: () => Promise.resolve({ workflowExecutionInfo: { execution: { runId: EXEC.execution.runId } } }),
    history: (_id: unknown, _t: unknown, _w: unknown, _r: unknown, o: { pageToken?: string }) => {
      ;(answers.pageTokens as unknown[] | undefined)?.push(o.pageToken)
      return Promise.resolve(answers.history ?? { history: { events: [] } })
    },
    queryWorkflow: r('queryWorkflow'),
    describeTaskQueue: r('describeTaskQueue'),
    listSchedules: r('listSchedules'),
    describeSchedule: r('describeSchedule'),
  } as unknown as TemporalReader
  return {
    identity: () => Promise.resolve(null),
    verifyBearer: () => Promise.resolve({ ok: true, id: cli }),
    authorize: () => Promise.resolve({ allowed: true, degraded: false }),
    checkMany: (_id, cs) => Promise.resolve(cs.map(() => true)),
    temporalNamespaces: () => Promise.resolve(new Set(['shop-dev'])),
    durableServed: () => Promise.resolve(true),
    reader: () => reader,
    declaredQueries: () => Promise.resolve(new Set()),
    lint: () => Promise.resolve(null),
    prom: () => Promise.resolve([]),
    hub: (hub ?? {}) as HistoryHub,
    log: () => {},
    now: () => 0,
  }
}

async function get(d: TemporalDeps, path: string, accept = 'application/json') {
  const req = new Request(`http://console/api/workflows${path}`, { headers: { authorization: 'Bearer cli', accept } })
  return await handleWorkflows(req, path.split('?')[0], {} as WorkflowsDeps, d)
}

Deno.test('the CLI names the current run `latest`', () => {
  const m = matchTemporalRoute('GET', '/shop-dev/canvas/runs/release-42/latest/history')
  assert('route' in m && m.route.op === 't.run.history' && m.route.runId === undefined, JSON.stringify(m))
  const g = matchTemporalRoute('GET', '/shop-dev/canvas/runs/release-42/latest')
  assert('route' in g && g.route.op === 't.run.get' && g.route.runId === undefined)
})

Deno.test('a run list carries `runs` in the CLI\'s shape beside Temporal\'s page', async () => {
  const res = await get(deps({ listWorkflows: { executions: [EXEC, { execution: {} }], nextPageToken: 'abc=' } }), '/temporal/shop-dev/canvas/runs')
  const body = await res.json()
  assertEquals(body.nextPageToken, 'abc=')
  assertEquals(body.executions.length, 2, 'the browser still reads executions')
  assertEquals(body.runs, [{
    workflowId: 'release-42',
    runId: EXEC.execution.runId,
    type: 'adhar.interpreter',
    status: 'Running',
    startTime: '2026-12-10T10:00:00Z',
    definition: 'release',
    submitter: 'ana',
    provenance: 'request',
    awaiting: ['approve-prod', 'approve-dba'],
    taskQueue: 'adhar-interpreter',
  }])
  assertEquals(runSummary({ ...EXEC, status: 'WORKFLOW_EXECUTION_STATUS_TIMED_OUT' })?.status, 'TimedOut')
})

Deno.test('the count is a number (Temporal sends its int64 as a string)', async () => {
  const res = await get(deps({ countWorkflows: { count: '12' } }), '/temporal/shop-dev/canvas/runs/count')
  assertEquals(await res.json(), { count: 12 })
})

Deno.test('the CLI\'s filters: a window like 7d, and the Argo phase names its --status falls back to', () => {
  const now = Date.UTC(2026, 11, 10)
  const f = parseRunFilters(new URLSearchParams({ since: '7d', status: 'Succeeded' }), 'canvas', now)
  assert(f.ok)
  assertEquals(f.value.since, '2026-12-03T00:00:00.000Z')
  assertEquals(f.value.status, 'Completed')
  assert(!parseRunFilters(new URLSearchParams({ since: '7 days' }), 'canvas', now).ok)
})

Deno.test('history pages from the CLI\'s pageToken', async () => {
  const tokens: unknown[] = []
  const res = await get(deps({ pageTokens: tokens, history: { history: { events: [{ eventId: '7' }] } } }), '/temporal/shop-dev/canvas/runs/release-42/latest/history?pageToken=p2')
  assertEquals((await res.json()).events, [{ eventId: '7' }])
  assertEquals(tokens, ['p2'])
})

Deno.test('schedules lift paused, nextActionTime and recentAction to the top', async () => {
  const s = { scheduleId: 'adhar-release-nightly', info: { paused: true, futureActionTimes: ['2026-12-11T02:00:00Z'], recentActions: [{ scheduleTime: 'a' }, { scheduleTime: 'b' }] } }
  const res = await get(deps({ listSchedules: { schedules: [s] } }), '/temporal/shop-dev/schedules')
  const [row] = (await res.json()).schedules
  assertEquals([row.scheduleId, row.paused, row.nextActionTime, row.recentAction], ['adhar-release-nightly', true, '2026-12-11T02:00:00Z', { scheduleTime: 'b' }])
  assert(row.info, 'Temporal\'s own fields stay for the browser')
})

/** platform/workflows/bff.go readSSE, line for line: what the CLI does with the stream. */
function readSSE(text: string): { events: unknown[]; error?: { error: string; detail: string } } {
  const events: unknown[] = []
  let data = ''
  let event = ''
  for (const line of [...text.split('\n'), '']) {
    if (line === '') {
      if (data) {
        if (event === 'error') return { events, error: JSON.parse(data) }
        if (event === 'end') return { events }
        events.push(JSON.parse(data))
      }
      data = ''
      event = ''
    } else if (line.startsWith('data:')) data += (data ? '\n' : '') + line.slice(5).replace(/^ /, '')
    else if (line.startsWith('event:')) event = line.slice(6).trim()
  }
  return { events }
}

async function streamed(framing: 'event' | 'batch' | undefined, drive: (v: Viewer) => void): Promise<string> {
  const res = sseViewer({ id: cli, authorize: () => Promise.resolve(true), signal: new AbortController().signal, framing, join: (v) => (drive(v), () => {}) })
  return await res.text()
}

Deno.test('a following CLI reads each history event, then the end; a withdrawn stream is an error', async () => {
  const ok = readSSE(await streamed('event', (v) => {
    v.send([{ eventId: '1' }, { eventId: '2' }], { snapshot: true, truncated: false })
    v.send([{ eventId: '3' }], { snapshot: false, truncated: false })
    v.end('closed')
  }))
  assertEquals(ok, { events: [{ eventId: '1' }, { eventId: '2' }, { eventId: '3' }] })
  const refused = readSSE(await streamed('event', (v) => v.end('forbidden')))
  assertEquals(refused.error?.error, 'forbidden')
  // The browser's framing is unchanged: one batch object per message.
  const browser = await streamed('batch', (v) => {
    v.send([{ eventId: '1' }], { snapshot: true, truncated: false })
    v.end('closed')
  })
  assert(browser.includes('event: events\ndata: {"events":[{"eventId":"1"}],"snapshot":true,"truncated":false}'))
})

Deno.test('a bearer caller following history gets the per-event framing', async () => {
  const hub = { subscribe: (_k: unknown, v: Viewer) => (v.send([{ eventId: '1' }], { snapshot: true, truncated: false }), v.end('closed'), () => {}) }
  const res = await get(deps({}, hub as unknown as Partial<HistoryHub>), '/temporal/shop-dev/canvas/runs/release-42/latest/history?follow=true', 'text/event-stream')
  assertEquals(readSSE(await res.text()), { events: [{ eventId: '1' }] })
})
