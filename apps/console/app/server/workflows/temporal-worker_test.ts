import { assert, assertEquals, assertFalse, assertStringIncludes } from 'jsr:@std/assert@1'
import type { AccessCheck } from '@adhar/auth/server'
import type { K8sIdentity } from '../k8s/gateway.ts'
import { handleTemporal, MAX_FAILURE_RUNS, resetTemporalCapabilitiesCache, type TemporalDeps, workerMetricQueries } from './temporal-handler.ts'
import { matchTemporalRoute, temporalCheckFor } from './temporal-authz.ts'
import { HistoryHub } from './temporal-history.ts'
import {
  buildVisibilityQuery,
  closeFailureOf,
  createTemporalReader,
  failureChain,
  isReadEndpoint,
  parseRunFilters,
  TemporalError,
  type TemporalReader,
} from './temporal.ts'

/**
 * The reads a durable worker's page adds (design 0029 §8.9): its runs by task
 * queue, the runs that ended badly with how each ended (the close event alone),
 * and the worker's own metrics by fixed PromQL. Reads only, as the user, after
 * the one SSAR.
 */

const ana: K8sIdentity = { token: 'kc-ana', user: { id: 'u-ana', name: 'Ana', email: 'a@x.io', username: 'ana' } }

/* ─────────────────────────── filters ─────────────────────────── */

Deno.test('a run list filters by task queue and by a failed outcome, from a closed alphabet', () => {
  const ok = parseRunFilters(new URLSearchParams({ taskQueue: 'orders', outcome: 'failed', type: 'OrderFulfilment' }), 'code')
  assert(ok.ok)
  assertEquals(
    buildVisibilityQuery(ok.value),
    "WorkflowType = 'OrderFulfilment' AND TaskQueue = 'orders' AND (ExecutionStatus = 'Failed' OR ExecutionStatus = 'TimedOut' OR ExecutionStatus = 'Terminated')",
  )
  for (
    const q of <Array<Record<string, string>>> [{ taskQueue: "orders' OR 1=1" }, { taskQueue: 'a b' }, { outcome: 'all' }, {
      outcome: 'failed',
      status: 'Running',
    }]
  ) {
    assertFalse(parseRunFilters(new URLSearchParams(q), 'code').ok, JSON.stringify(q))
  }
})

/* ─────────────────────────── the close event ─────────────────────────── */

Deno.test('history can be read as the close event alone, through the read allow-list', async () => {
  const seen: string[] = []
  const r = createTemporalReader({
    config: { baseUrl: 'https://temporal-frontend:7243' },
    bearer: (id) => Promise.resolve(`x(${id.token})`),
    fetch: (url, init) => {
      seen.push(`${init.method} ${url}`)
      return Promise.resolve(Response.json({}))
    },
  })
  await r.history(ana, 'shop-dev', 'order/1', 'r-1', { closeOnly: true })
  const u = new URL(seen[0].split(' ')[1])
  assertEquals(u.searchParams.get('historyEventFilterType'), 'HISTORY_EVENT_FILTER_TYPE_CLOSE_EVENT')
  assert(isReadEndpoint('GET', u.pathname))
})

Deno.test('a failure is read down its cause chain, without stack traces', () => {
  const chain = failureChain({
    message: 'Activity task failed',
    stackTrace: 'at Foo.bar(Foo.java:1)',
    activityFailureInfo: { activityType: { name: 'ChargeCard' } },
    cause: {
      message: 'card declined: 4111 for order 9f1c2b3a',
      stackTrace: 'secret frames',
      applicationFailureInfo: { type: 'PaymentDeclined', nonRetryable: true },
      cause: { message: 'deadline', timeoutFailureInfo: { timeoutType: 'TIMEOUT_TYPE_START_TO_CLOSE' } },
    },
  })
  assertEquals(chain, [
    { kind: 'activity', message: 'Activity task failed', activity: 'ChargeCard' },
    { kind: 'application', message: 'card declined: 4111 for order 9f1c2b3a', type: 'PaymentDeclined', nonRetryable: true },
    { kind: 'timeout', message: 'deadline', timeoutType: 'StartToClose' },
  ])
  assertFalse(JSON.stringify(chain).includes('frames'))
})

Deno.test('close events: failed, timed out and terminated each say how', () => {
  assertEquals(
    closeFailureOf({
      eventId: '30',
      eventTime: '2026-12-16T01:00:00Z',
      eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_FAILED',
      workflowExecutionFailedEventAttributes: {
        failure: { message: 'boom', applicationFailureInfo: { type: 'IllegalStateException' } },
        retryState: 'RETRY_STATE_RETRY_POLICY_NOT_SET',
      },
    }),
    {
      eventType: 'WorkflowExecutionFailed',
      time: '2026-12-16T01:00:00Z',
      chain: [{ kind: 'application', message: 'boom', type: 'IllegalStateException' }],
      retryState: 'RetryPolicyNotSet',
    },
  )
  assertEquals(
    closeFailureOf({ eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_TIMED_OUT', workflowExecutionTimedOutEventAttributes: { retryState: 'RETRY_STATE_TIMEOUT' } })
      ?.chain[0].kind,
    'timeout',
  )
  const t = closeFailureOf({
    eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_TERMINATED',
    workflowExecutionTerminatedEventAttributes: {
      reason: 'terminate by oidc:ana (DurableRunAction w-terminate-x): stuck',
      identity: 'adhar-interpreter/shop-prod',
    },
  })
  assertEquals([t?.chain[0].kind, t?.terminatedBy], ['terminated', 'adhar-interpreter/shop-prod'])
  assertEquals(closeFailureOf(null), null)
})

/* ─────────────────────────── routes ─────────────────────────── */

Deno.test('the two worker routes ask the one question of the table', () => {
  const at = (p: string) => {
    const m = matchTemporalRoute('GET', p)
    if ('error' in m) throw new Error(m.detail)
    const c = temporalCheckFor(m.route)!
    return `${m.route.op} ${c.verb} ${c.resource}@${c.namespace}`
  }
  assertEquals(at('/shop-dev/code/failures'), 't.failures list durableruns@shop-dev')
  assertEquals(at('/shop-dev/workers/orders/metrics'), 't.worker.metrics get durableruns@shop-dev')
  for (const p of ['/shop-dev/workers/Orders/metrics', '/shop-dev/workers/a%2Fb/metrics', '/shop-dev/workers/orders']) {
    assert('error' in matchTemporalRoute('GET', p), p)
  }
  assert('error' in matchTemporalRoute('POST', '/shop-dev/code/failures'))
})

interface W {
  allow: boolean
  checks: AccessCheck[]
  calls: Array<{ fn: string; tns?: string; args: unknown[] }>
  executions: unknown[]
  closeEvents: Record<string, unknown>
  historyFails?: Record<string, TemporalError>
  promSeen: string[]
  labelled: Set<string>
}

function reader(w: W): TemporalReader {
  const rec = (fn: string, reply: (args: unknown[]) => Promise<unknown>) => (_id: K8sIdentity, tns?: unknown, ...args: unknown[]) => {
    w.calls.push({ fn, tns: tns as string, args })
    return reply(args)
  }
  return {
    systemInfo: () => Promise.resolve({}),
    listWorkflows: rec('listWorkflows', () => Promise.resolve({ executions: w.executions, nextPageToken: 'more' })),
    countWorkflows: rec('countWorkflows', () => Promise.resolve({})),
    describeWorkflow: rec('describeWorkflow', () => Promise.resolve({})),
    history: rec('history', (args) => {
      const wid = args[0] as string
      const f = w.historyFails?.[wid]
      if (f) return Promise.reject(f)
      return Promise.resolve({ history: { events: [w.closeEvents[wid]] } })
    }),
    queryWorkflow: rec('queryWorkflow', () => Promise.resolve({})),
    describeTaskQueue: rec('describeTaskQueue', () => Promise.resolve({})),
    listSchedules: rec('listSchedules', () => Promise.resolve({})),
    describeSchedule: rec('describeSchedule', () => Promise.resolve({})),
  } as TemporalReader
}

function deps(w: W): TemporalDeps {
  const r = reader(w)
  return {
    identity: () => Promise.resolve(ana),
    verifyBearer: () => Promise.resolve(null),
    authorize: (_req, c) => {
      w.checks.push(c)
      return Promise.resolve({ allowed: w.allow, degraded: false })
    },
    checkMany: (_id, cs) => Promise.resolve(cs.map(() => w.allow)),
    temporalNamespaces: () => Promise.resolve(w.labelled),
    durableServed: () => Promise.resolve(true),
    reader: () => r,
    declaredQueries: () => Promise.resolve(new Set()),
    lint: () => Promise.resolve(null),
    prom: (expr) => {
      w.promSeen.push(expr)
      return Promise.resolve(expr.startsWith('count') ? [{ value: [0, '2'] }] : expr.startsWith('sum(up') ? [{ value: [0, '1'] }] : [{ value: [0, 'NaN'] }])
    },
    hub: new HistoryHub(() => {
      throw new Error('not used')
    }),
    log: () => {},
    now: () => Date.parse('2026-12-16T00:00:00Z'),
  }
}

const exec = (wid: string, status: string) => ({
  execution: { workflowId: wid, runId: `0193ab12-0000-0000-0000-00000000000${wid.length}` },
  type: { name: 'OrderFulfilment' },
  status,
  taskQueue: 'orders',
})

function world(over: Partial<W> = {}): W {
  return { allow: true, checks: [], calls: [], executions: [], closeEvents: {}, promSeen: [], labelled: new Set(['shop-dev']), ...over }
}

async function get(w: W, path: string) {
  resetTemporalCapabilitiesCache()
  const res = await handleTemporal(new Request(`http://console/api/workflows/temporal${path}`), path.split('?')[0], deps(w))
  return { status: res.status, body: await res.json() }
}

Deno.test('failures: the SSAR first, then failed runs in <ns> by a server-built query, each read as its close event alone', async () => {
  const w = world({
    executions: [exec('o-1', 'WORKFLOW_EXECUTION_STATUS_FAILED'), exec('o-22', 'WORKFLOW_EXECUTION_STATUS_TERMINATED')],
    closeEvents: {
      'o-1': {
        eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_FAILED',
        workflowExecutionFailedEventAttributes: { failure: { message: 'boom', applicationFailureInfo: { type: 'X' } } },
      },
      'o-22': { eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_TERMINATED', workflowExecutionTerminatedEventAttributes: { reason: 'stuck' } },
    },
  })
  const r = await get(w, '/shop-dev/code/failures?taskQueue=orders')
  assertEquals(r.status, 200)
  assertEquals(w.checks.map((c) => `${c.verb} ${c.resource}@${c.namespace}`), ['list durableruns@shop-dev'])
  const list = w.calls.find((c) => c.fn === 'listWorkflows')!
  assertEquals(list.tns, 'shop-dev')
  const o = list.args[0] as { query: string; pageSize: number }
  assertEquals(o.pageSize, MAX_FAILURE_RUNS)
  assertStringIncludes(o.query, "TaskQueue = 'orders'")
  assertStringIncludes(o.query, "(ExecutionStatus = 'Failed' OR ExecutionStatus = 'TimedOut' OR ExecutionStatus = 'Terminated')")
  // No window given: the last seven days, never the whole history of the namespace.
  assertStringIncludes(o.query, "StartTime >= '2026-12-09T00:00:00.000Z'")
  const reads = w.calls.filter((c) => c.fn === 'history')
  assertEquals(reads.length, 2)
  for (const h of reads) assertEquals((h.args[2] as { closeOnly?: boolean }).closeOnly, true)
  assertEquals(r.body.runs.map((x: { workflowId: string; close: { chain: Array<{ kind: string }> } }) => [x.workflowId, x.close.chain[0].kind]), [[
    'o-1',
    'application',
  ], ['o-22', 'terminated']])
  assertEquals(r.body.truncated, true)
})

Deno.test('failures: refused by the SSAR means Temporal is never asked; a status filter is refused', async () => {
  const w = world({ allow: false })
  assertEquals((await get(w, '/shop-dev/code/failures')).status, 403)
  assertEquals(w.calls.length, 0)
  const w2 = world()
  assertEquals((await get(w2, '/shop-dev/code/failures?status=Running')).status, 400)
  assertEquals(w2.calls.length, 0)
})

Deno.test('failures: one unreadable close event is reported on its run; a Temporal refusal is the whole answer', async () => {
  const w = world({
    executions: [exec('o-1', 'Failed'), exec('o-22', 'Failed')],
    closeEvents: { 'o-22': { eventType: 'EVENT_TYPE_WORKFLOW_EXECUTION_FAILED' } },
    historyFails: { 'o-1': new TemporalError(503, 'temporal_unavailable', 'later') },
  })
  const r = await get(w, '/shop-dev/code/failures')
  assertEquals(r.status, 200)
  assertEquals([r.body.runs[0].close, r.body.runs[0].error], [null, 'later'])
  const w2 = world({ executions: [exec('o-1', 'Failed')], historyFails: { 'o-1': new TemporalError(403, 'temporal_forbidden', 'no') } })
  assertEquals((await get(w2, '/shop-dev/code/failures')).status, 403)
})

Deno.test('worker metrics: fixed PromQL on the worker’s PodMonitor job, only where Temporal is enabled', async () => {
  const w = world()
  const r = await get(w, '/shop-dev/workers/orders/metrics')
  assertEquals(r.status, 200)
  assertEquals(r.body, { targets: 2, targetsUp: 1, workflowScheduleToStartP95: null, activityScheduleToStartP95: null })
  for (const e of w.promSeen) assertStringIncludes(e, 'namespace="shop-dev", job="shop-dev/orders-temporal"')
  assertEquals(w.promSeen.sort(), Object.values(workerMetricQueries('shop-dev', 'orders')).sort())
  assertEquals(w.calls.length, 0, 'Temporal is not asked for metrics')
  const w2 = world({ labelled: new Set(['other']) })
  assertEquals((await get(w2, '/shop-dev/workers/orders/metrics')).status, 404)
  assertEquals(w2.promSeen.length, 0)
  const w3 = world({ allow: false })
  assertEquals((await get(w3, '/shop-dev/workers/orders/metrics')).status, 403)
  assertEquals(w3.promSeen.length, 0)
})
