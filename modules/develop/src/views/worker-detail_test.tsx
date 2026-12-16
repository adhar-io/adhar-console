import { assert, assertMatch, assertStringIncludes } from 'jsr:@std/assert@^1.0.0'
import { renderToStaticMarkup } from 'npm:react-dom@^19.2.0/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { accessCheckKey } from '@adhar/auth'
import { canResource, CONSOLE_PERMISSIONS, consoleCheck } from '@adhar/shell-ui'
import { DURABLE_RUNS_GVR, type WorkerGroup, type WorkerView } from '../data/workers-model.ts'
import { DURABLE_RUN_ACTIONS_GVR, type FailedRunIn } from '../data/worker-detail-model.ts'
import { type DrawerFrame, WorkerRunDrawer } from './worker-run-drawer.tsx'
import { WorkerDetail, type WorkerTab } from './worker-detail.tsx'

/**
 * The worker page and its run drawer, rendered from a seeded query cache: what
 * a person reads, and — the part that matters — which actions they are offered
 * and why the others are refused before anything is sent.
 */

const DrawerShell: DrawerFrame = ({ header, children }) => <div>{header}{children}</div>

const NS = 'test'
const RID = '0193ab12-aaaa-bbbb-cccc-1234567890ab'
const D = ['workers', 'detail'] as const

const worker: WorkerView = {
  key: `${NS}/workflow`,
  namespace: NS,
  name: 'workflow',
  application: 'workflow',
  mode: 'worker',
  temporalNamespace: NS,
  taskQueue: 'workflow',
  credential: { secret: 'temporal-w-workflow', derived: false },
  health: 'ready',
  types: [{ name: 'OrderFulfilment', signals: [{ name: 'cancelOrder' }], updates: [{ name: 'approveOrder' }] }],
}
const group: WorkerGroup = {
  key: 'app:workflow',
  application: 'workflow',
  cells: [{ env: 'dev', worker: { ...worker, key: 'dev/workflow', namespace: 'dev' } }, { env: 'test', worker }],
  pendingApp: false,
}

const CHECKS = {
  createAction: canResource(DURABLE_RUN_ACTIONS_GVR, 'create', { namespace: NS }),
  createRun: canResource(DURABLE_RUNS_GVR, 'create', { namespace: NS }),
  admin: consoleCheck(CONSOLE_PERMISSIONS.workflowsAdmin),
}

function mount(seed: (qc: QueryClient) => void, ui: ReactNode): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  seed(qc)
  return renderToStaticMarkup(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>)
}

function seedAccess(qc: QueryClient, a: { createAction?: boolean; createRun?: boolean; admin?: boolean }) {
  for (const [k, check] of Object.entries(CHECKS)) {
    const v = a[k as keyof typeof a]
    if (v !== undefined) qc.setQueryData(['k8s', 'can', '', accessCheckKey(check), 'anonymous'], v)
  }
}

const drawer = (o: { status: string; tier?: string; groups?: string[]; access?: Parameters<typeof seedAccess>[1] }) =>
  mount((qc) => {
    qc.setQueryData([...D, 'run', NS, 'order-1', RID], { status: o.status, runId: RID, type: 'OrderFulfilment', raw: {} })
    qc.setQueryData([...D, 'whoami'], { username: 'oidc:alice', groups: o.groups ?? ['oidc:developers'] })
    qc.setQueryData([...D, 'ns', NS], { 'adhar.io/tier': o.tier ?? 'test', 'adhar.io/organisation': 'shop' })
    seedAccess(qc, o.access ?? { createAction: true, createRun: true, admin: true })
  }, <WorkerRunDrawer worker={worker} env='test' workflowId='order-1' runId={RID} onTab={() => {}} onClose={() => {}} Frame={DrawerShell} />)

/**
 * `<button … data-action="x" title="why">` → { allowed, title }. Allowed means the button can be
 * PRESSED (not `disabled`) — what the person gets — and the gate's verdict (`data-allowed`) must agree.
 */
function button(html: string, action: string): { allowed: boolean; title?: string } | null {
  const m = new RegExp(`<button[^>]*data-action="${action}"[^>]*>`).exec(html)
  if (!m) return null
  const pressable = !/disabled=""/.test(m[0])
  const gate = /data-allowed="true"/.test(m[0])
  assert(pressable === gate, `${action}: pressable=${pressable} but the gate says allowed=${gate}`)
  const title = /title="([^"]*)"/.exec(m[0])?.[1]
  return { allowed: pressable, ...(title ? { title: title.replace(/&#x27;|&#39;/g, "'") } : {}) }
}

/* ─────────────────────────── the run drawer's actions ─────────────────────────── */

Deno.test('run drawer: a running run offers signal and cancel; terminate and reset for a workflows admin outside prod', () => {
  const html = drawer({ status: 'Running' })
  assertStringIncludes(html, 'order-1')
  assertStringIncludes(html, 'OrderFulfilment')
  assert(button(html, 'signal')?.allowed, 'signal: the type declares cancelOrder')
  assert(button(html, 'cancel')?.allowed)
  assert(button(html, 'terminate')?.allowed)
  assert(button(html, 'reset')?.allowed)
  assert(!button(html, 'retry'), 'no start-again on a running run')
  // The full run view and the replay are one click away.
  assertStringIncludes(html, 'section=workflow-runs')
  assertStringIncludes(html, '>Replay<')
})

Deno.test('run drawer: terminate and reset need the workflows-admin permission, said on the button', () => {
  const html = drawer({ status: 'Running', access: { createAction: true, createRun: true, admin: false } })
  for (const a of ['terminate', 'reset']) {
    const b = button(html, a)
    assert(b && !b.allowed, a)
    assertStringIncludes(b!.title ?? '', 'workflows-admin')
  }
  assert(button(html, 'cancel')?.allowed, 'cancel stays open to an editor')
})

Deno.test('run drawer: in a prod namespace terminate needs platform staff or the organisation’s admins (P5)', () => {
  const dev = drawer({ status: 'Running', tier: 'prod' })
  const t = button(dev, 'terminate')
  assert(t && !t.allowed)
  assertStringIncludes(t!.title ?? '', 'shop organisation')
  assert(button(drawer({ status: 'Running', tier: 'prod', groups: ['oidc:org-shop-admin'] }), 'terminate')?.allowed, 'the org’s admins')
  assert(button(drawer({ status: 'Running', tier: 'prod', groups: ['oidc:platform-engineer'] }), 'terminate')?.allowed, 'platform staff')
  assert(!button(drawer({ status: 'Running', tier: 'prod', groups: ['oidc:org-other-admin'] }), 'terminate')?.allowed, 'another org’s admins')
})

Deno.test('run drawer: without create durablerunactions nothing that acts on the run is offered', () => {
  const html = drawer({ status: 'Running', access: { createAction: false, createRun: true, admin: true } })
  for (const a of ['signal', 'cancel', 'terminate', 'reset']) {
    const b = button(html, a)
    assert(b && !b.allowed, a)
    assertStringIncludes(b!.title ?? '', 'create durablerunactions')
  }
})

Deno.test('run drawer: a closed run offers start again (once its input is read) and reset, nothing else', () => {
  const html = drawer({ status: 'Failed' })
  assert(!button(html, 'signal') && !button(html, 'cancel') && !button(html, 'terminate'))
  const retry = button(html, 'retry')
  assert(retry && !retry.allowed)
  assertStringIncludes(retry!.title ?? '', 'Reading the run’s input')
  assert(button(html, 'reset')?.allowed)
})

Deno.test('run drawer: while access is being asked, every action waits and says so', () => {
  const html = drawer({ status: 'Running', access: {} })
  const b = button(html, 'cancel')
  assert(b && !b.allowed)
  assertStringIncludes(b!.title ?? '', 'Checking your access')
})

/* ─────────────────────────── the worker page ─────────────────────────── */

const ago = (s: number) => new Date(Date.now() - s * 1000).toISOString()

const page = (tab: WorkerTab, seed: (qc: QueryClient) => void = () => {}) =>
  mount((qc) => {
    seedAccess(qc, { createAction: true, createRun: true, admin: true })
    seed(qc)
  }, <WorkerDetail group={group} worker={worker} env='test' tab={tab} onTab={() => {}} onSelectEnv={() => {}} onBack={() => {}} onRun={() => {}} />)

Deno.test('overview: pollers, backlog and versions per environment', () => {
  const html = page('overview', (qc) => {
    qc.setQueryData([...D, 'queue', NS, 'workflow', 'workflow'], {
      pollers: [{ identity: '1@workflow-7d9-abc', lastAccess: ago(5), ratePerSecond: 100000, buildId: 'b-42', versioned: true }],
      stats: { backlog: 3, backlogAgeSec: 7.5, addRate: 1, dispatchRate: 1 },
    })
    qc.setQueryData([...D, 'queue', NS, 'workflow', 'activity'], { pollers: [] })
    qc.setQueryData([...D, 'queue', 'dev', 'workflow', 'workflow'], { pollers: [] })
    const dep = (image: string) => ({
      items: [{
        metadata: { name: 'workflow', labels: { 'adhar.io/application': 'workflow' } },
        spec: { replicas: 1, template: { spec: { containers: [{ image }] } } },
        status: { readyReplicas: 1 },
      }],
      denied: false,
      installed: true,
    })
    qc.setQueryData([...D, 'deployments', 'dev', 'workflow'], dep('harbor/x/workflow:1.4.2'))
    qc.setQueryData([...D, 'deployments', NS, 'workflow'], dep('harbor/x/workflow:1.4.1'))
  })
  assertStringIncludes(html, '1@workflow-7d9-abc')
  assertStringIncludes(html, 'b-42')
  // The workflow poller serves, the oldest task waited 7.5s (red past 5s), nothing polls activities.
  assertStringIncludes(html, '1 workflow poller on workflow')
  assertStringIncludes(html, 'The oldest workflow task has waited 7.5 s (3 waiting)')
  assertStringIncludes(html, 'Nothing is polling activity tasks')
  assertStringIncludes(html, 'Degraded')
  // test runs 1.4.1, dev 1.4.2: the matrix says they differ.
  assertMatch(html, /data-env="dev".*1\.4\.2/)
  assertMatch(html, /data-env="test".*1\.4\.1.*≠ previous/)
})

Deno.test('overview: no workflow poller at all is "not serving"', () => {
  const html = page('overview', (qc) => {
    qc.setQueryData([...D, 'queue', NS, 'workflow', 'workflow'], { pollers: [{ identity: 'old', lastAccess: ago(600), versioned: false }] })
    qc.setQueryData([...D, 'queue', NS, 'workflow', 'activity'], { pollers: [] })
  })
  assertStringIncludes(html, 'Not serving')
  assertStringIncludes(html, 'No workflow poller has polled workflow in the last 2 minutes')
})

const failed = (id: string, chain: FailedRunIn['close']): FailedRunIn => ({
  workflowId: id,
  runId: RID,
  type: 'OrderFulfilment',
  status: 'Failed',
  closeTime: ago(60),
  close: chain,
})
const declined = (order: string) => ({
  eventType: 'WorkflowExecutionFailed',
  chain: [
    { kind: 'activity', message: 'activity error', activity: 'ChargeCard' },
    { kind: 'application', message: `card declined for order "${order}"`, type: 'PaymentDeclined', nonRetryable: true },
  ],
})

Deno.test('failures: grouped by the innermost cause, with the durable scorecard signals beside', () => {
  const html = page('failures', (qc) => {
    qc.setQueryData([...D, 'failures', NS, 'workflow'], {
      since: ago(7 * 86400),
      runs: [
        failed('order-1', declined('A-1')),
        failed('order-2', declined('B-77')),
        {
          ...failed('order-3', { eventType: 'WorkflowExecutionTerminated', chain: [], reason: 'terminate by oidc:bob (DurableRunAction t-1): stuck' }),
          status: 'Terminated',
        },
      ],
    })
    qc.setQueryData([...D, 'scorecards'], {
      configured: true,
      services: [{
        name: 'workflow',
        kind: 'application',
        grade: 'B',
        environment: 'test',
        signals: [
          { name: 'durable_steps_bounded', score: 1 },
          { name: 'durable_schedules_active', score: 1 },
          { name: 'durable_no_terminate', score: 0, detail: '1 terminate in prod in 30 days' },
          { name: 'durable_compensation', applicable: false },
          { name: 'uptime', score: 1 },
        ],
      }],
    })
  })
  assertStringIncludes(html, '3 runs in 2 causes')
  assertMatch(html, />2<\/span><span[^>]*>PaymentDeclined in ChargeCard</)
  assertStringIncludes(html, 'Terminated')
  assertStringIncludes(html, 'by bob')
  for (const s of ['durable_steps_bounded', 'durable_schedules_active', 'durable_no_terminate', 'durable_compensation']) {
    assertStringIncludes(html, `data-signal="${s}"`)
  }
  assert(!html.includes('data-signal="uptime"'), 'only the durable signals')
  assertStringIncludes(html, '1 terminate in prod in 30 days')
  assertStringIncludes(html, 'href="/scorecards"')
})

const DEF = (annotations: Record<string, string>) => ({
  items: [{
    metadata: { name: 'nightly-orders', annotations },
    spec: {
      templates: [{ name: 'main', dag: { tasks: [{ name: 'fulfil', workflow: { type: 'OrderFulfilment', taskQueue: 'workflow' } }] } }],
      schedules: [{ name: 'nightly', cron: ['0 2 * * *'], timezone: 'Asia/Singapore' }],
    },
  }],
  denied: false,
  installed: true,
})
const HASH = `sha256:${'a'.repeat(64)}`

Deno.test('schedules: trigger now is offered for a pinned definition; pause is a change in Git, said on the button', () => {
  const html = page('schedules', (qc) => {
    qc.setQueryData([...D, 'definitions', NS], DEF({ 'adhar.io/spec-hash': HASH, 'argocd.argoproj.io/tracking-id': 'x' }))
    qc.setQueryData([...D, 'schedules', NS], [{
      scheduleId: 'adhar-nightly-orders-nightly',
      info: { futureActionTimes: ['2026-12-17T18:00:00Z'], notes: `adhar.io/spec-hash=${HASH}` },
    }])
  })
  assertStringIncludes(html, 'nightly-orders/nightly')
  assertStringIncludes(html, 'cron 0 2 * * *')
  assertStringIncludes(html, 'Next:')
  const trig = /<button[^>]*data-action="trigger"[^>]*>/.exec(html)![0]
  assert(!/disabled=""/.test(trig), 'trigger now is offered')
  const pause = /<button[^>]*data-action="pause"[^>]*>/.exec(html)![0]
  assert(/disabled=""/.test(pause), 'pause is never a button that sends')
  assertStringIncludes(pause, 'in Git')
})

Deno.test('schedules: a definition with no spec hash cannot be triggered, and a schedule Temporal lacks is flagged', () => {
  const html = page('schedules', (qc) => {
    qc.setQueryData([...D, 'definitions', NS], DEF({}))
    qc.setQueryData([...D, 'schedules', NS], [])
  })
  const trig = /<button[^>]*data-action="trigger"[^>]*>/.exec(html)![0]
  assert(/disabled=""/.test(trig))
  assertStringIncludes(trig, 'spec-hash')
  assertStringIncludes(html, 'not on Temporal')
})
