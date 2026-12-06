/**
 * Delivery tools (Argo CD, Tekton, Kargo, Argo Workflows, Argo Rollouts,
 * what_changed) against a stubbed apiserver. No network: every read goes
 * through the injected `api`, which also records what was asked for.
 *
 * The properties pinned here are the ones an agent's answer depends on:
 * results are summarised and bounded; a 403 is `{error, denied}` and never an
 * empty list; a missing CRD is `{error, unavailable}`; a cluster-wide denial
 * falls back to a NARROWER namespace only; names that could walk out of a URL
 * path never reach one.
 */
import { assert, assertEquals, assertFalse, assertStringIncludes } from 'jsr:@std/assert@1'
import {
  type ApiGet,
  DELIVERY_TOOL_AGENTS,
  DELIVERY_TOOL_DEFS,
  DELIVERY_TOOL_NAMES,
  DELIVERY_TOOL_PATTERNS,
  DELIVERY_TOOL_TITLES,
  executeDeliveryTool,
} from './tools-delivery.ts'
import { TOOL_DEFS } from './tools.ts'
import { GIT_TOOL_DEFS } from './git-tools.ts'
import { GRAPH_TOOL_DEFS } from './graph-tools.ts'
import { AGENTIC_TOOL_DEFS, AGENTS } from './agui/agents.ts'

const NOW = Date.parse('2026-12-06T12:00:00Z')
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString()

type Route = { status?: number; body?: unknown; text?: string }

/** A fake apiserver: exact path → response; anything else is a 404 "page not found" (= API not served). */
function fakeApi(routes: Record<string, Route | ((search: string) => Route)>) {
  const calls: Array<{ path: string; search: string }> = []
  const api: ApiGet = (path, search = '') => {
    calls.push({ path, search })
    const r = routes[path]
    const route = typeof r === 'function' ? r(search) : r
    if (!route) return Promise.resolve(new Response('404 page not found', { status: 404 }))
    if (route.text !== undefined) return Promise.resolve(new Response(route.text, { status: route.status ?? 200 }))
    return Promise.resolve(Response.json(route.body ?? {}, { status: route.status ?? 200 }))
  }
  return { api, calls }
}

const forbidden = (what = 'applications.argoproj.io is forbidden: User "ann" cannot list resource') => ({
  status: 403,
  body: { kind: 'Status', reason: 'Forbidden', message: what },
})
const list = (items: unknown[], cont?: string) => ({ body: { items, metadata: cont ? { continue: cont } : {} } })

async function run(name: string, args: Record<string, unknown>, api: ApiGet) {
  const out = await executeDeliveryTool(name, args, 'token', { api, now: () => NOW, argocdNamespace: 'argocd' })
  assert(out !== null, `${name} returned null`)
  return JSON.parse(out) as Record<string, any>
}

/* ─────────────────────────── schema sanity ─────────────────────────── */

Deno.test('schema: unique names, no reserved prefix, no collision with existing tools', () => {
  assertEquals(new Set(DELIVERY_TOOL_NAMES).size, DELIVERY_TOOL_NAMES.length)
  for (const n of DELIVERY_TOOL_NAMES) {
    assertFalse(n.startsWith('mcp__'), n)
    assert(/^[a-z][a-z0-9_]{2,63}$/.test(n), `tool name shape: ${n}`)
  }
  // TOOL_DEFS now includes this module's own defs (tools.ts spreads them), so
  // the clash check is against everything that is NOT this module.
  const own = new Set(DELIVERY_TOOL_NAMES)
  const existing = new Set([...TOOL_DEFS, ...GIT_TOOL_DEFS, ...GRAPH_TOOL_DEFS, ...AGENTIC_TOOL_DEFS].map((d) => d.function.name).filter((n) => !own.has(n)))
  assertEquals(TOOL_DEFS.filter((d) => own.has(d.function.name)).length, own.size, 'every delivery tool is in the shared catalogue exactly once')
  for (const n of DELIVERY_TOOL_NAMES) assertFalse(existing.has(n), `collides with an existing tool: ${n}`)
})

Deno.test('schema: every tool is titled, every required/pattern field is a declared property', () => {
  for (const d of DELIVERY_TOOL_DEFS) {
    const n = d.function.name
    assert(DELIVERY_TOOL_TITLES[n], `title for ${n}`)
    assert(d.function.description.length > 40, `description for ${n}`)
    const p = d.function.parameters as { type: string; properties: Record<string, unknown>; required?: string[] }
    assertEquals(p.type, 'object')
    for (const r of p.required ?? []) assert(r in p.properties, `${n}.required ${r}`)
    for (const f of Object.keys(DELIVERY_TOOL_PATTERNS[n] ?? {})) assert(f in p.properties, `${n} pattern for ${f}`)
  }
  assertEquals(Object.keys(DELIVERY_TOOL_TITLES).sort(), [...DELIVERY_TOOL_NAMES].sort())
})

Deno.test('schema: agent map names real agents and real tools; delivery gets everything', () => {
  const ids = new Set(AGENTS.map((a) => a.id))
  for (const [agent, tools] of Object.entries(DELIVERY_TOOL_AGENTS)) {
    assert(ids.has(agent as never), `unknown agent ${agent}`)
    assertFalse(agent === 'adhar-ai', 'delegated agent takes no console tools')
    for (const t of tools) assert(DELIVERY_TOOL_NAMES.includes(t), `${agent}: unknown tool ${t}`)
  }
  assertEquals([...DELIVERY_TOOL_AGENTS.delivery].sort(), [...DELIVERY_TOOL_NAMES].sort())
})

Deno.test('dispatch: a tool it does not own returns null without touching the apiserver', async () => {
  const { api, calls } = fakeApi({})
  assertEquals(await executeDeliveryTool('k8s_list', {}, 'token', { api }), null)
  assertEquals(calls.length, 0)
})

Deno.test('names that could leave the URL path are refused before any read', async () => {
  const { api, calls } = fakeApi({})
  for (const [tool, args] of [
    ['argocd_app_history', { name: '..', namespace: 'argocd' }],
    ['pipelinerun_get', { namespace: '../kube-system', name: 'x' }],
    ['workflow_get', { namespace: 'shop', name: 'a/b' }],
    ['rollout_status', { namespace: 'shop', name: '../../secrets' }],
    ['what_changed', { namespace: 'Shop Prod' }],
  ] as const) {
    const out = await run(tool, args, api)
    assertStringIncludes(out.error, 'invalid')
  }
  const missing = await run('pipelinerun_get', { name: 'x' }, api)
  assertStringIncludes(missing.error, 'namespace is required')
  assertEquals(calls.length, 0)
})

/* ─────────────────────────── Argo CD ─────────────────────────── */

const app = (name: string, o: { project?: string; sync?: string; health?: string; dest?: string; op?: string; ns?: string } = {}) => ({
  metadata: { name, namespace: o.ns ?? 'argocd' },
  spec: {
    project: o.project ?? 'default',
    source: { repoURL: 'https://gitea.example/acme/deploy.git', path: `apps/${name}`, targetRevision: 'main' },
    destination: { namespace: o.dest ?? name },
  },
  status: {
    sync: { status: o.sync ?? 'Synced', revision: 'a'.repeat(40) },
    health: { status: o.health ?? 'Healthy' },
    ...(o.op ? { operationState: { phase: o.op, message: 'one or more objects failed to apply', finishedAt: ago(5) } } : {}),
  },
})

Deno.test('argocd_apps_list: summarised, worst first, counted, filtered and bounded', async () => {
  const apps = [
    app('alpha'),
    app('bravo', { sync: 'OutOfSync' }),
    app('charlie', { health: 'Degraded', project: 'shop' }),
    app('delta', { op: 'Failed', project: 'shop' }),
    app('echo', { health: 'Progressing' }),
  ]
  const { api, calls } = fakeApi({ '/apis/argoproj.io/v1alpha1/applications': list(apps) })
  const all = await run('argocd_apps_list', {}, api)
  assertEquals(all.scope, 'all namespaces')
  assertEquals(all.total, 5)
  assertEquals(all.counts.outOfSync, 1)
  assertEquals(all.counts.degraded, 1)
  assertEquals(all.counts.operationFailed, 1)
  assertEquals(all.apps.map((a: { name: string }) => a.name), ['charlie', 'delta', 'bravo', 'echo', 'alpha'])
  assertEquals(all.apps[4].revision, 'aaaaaaaa')
  assertEquals(all.apps[4].source, 'acme/deploy apps/alpha @ main')
  assertStringIncludes(calls[0].search, 'limit=500')

  const oos = await run('argocd_apps_list', { outOfSync: true }, api)
  assertEquals(oos.apps.map((a: { name: string }) => a.name), ['bravo'])

  const sick = await run('argocd_apps_list', { unhealthy: true, project: 'shop' }, api)
  assertEquals(sick.apps.map((a: { name: string }) => a.name), ['charlie', 'delta'])
  assertEquals(sick.total, 2)

  const capped = await run('argocd_apps_list', { limit: 2 }, api)
  assertEquals(capped.apps.length, 2)
  assertEquals(capped.truncated, true)
})

Deno.test('argocd_apps_list: a denied cluster-wide list falls back to the Argo CD namespace, never wider', async () => {
  const { api, calls } = fakeApi({
    '/apis/argoproj.io/v1alpha1/applications': forbidden(),
    '/apis/argoproj.io/v1alpha1/namespaces/argocd/applications': list([app('alpha')]),
  })
  const out = await run('argocd_apps_list', {}, api)
  assertEquals(out.scope, 'namespace argocd')
  assert(out.scopeNote)
  assertEquals(out.apps.length, 1)
  assertEquals(calls.map((c) => c.path), [
    '/apis/argoproj.io/v1alpha1/applications',
    '/apis/argoproj.io/v1alpha1/namespaces/argocd/applications',
  ])
})

Deno.test('argocd_apps_list: denied everywhere is {error, denied}, never an empty list', async () => {
  const { api } = fakeApi({
    '/apis/argoproj.io/v1alpha1/applications': forbidden(),
    '/apis/argoproj.io/v1alpha1/namespaces/argocd/applications': forbidden(),
  })
  const out = await run('argocd_apps_list', {}, api)
  assertEquals(out.denied, true)
  assert(out.error)
  assert(out.hint)
  assertEquals(out.apps, undefined)
})

Deno.test('a CRD that is not installed is {error, unavailable}', async () => {
  const { api } = fakeApi({})
  const argo = await run('argocd_apps_list', {}, api)
  assertEquals(argo.unavailable, true)
  assertStringIncludes(argo.error, 'not installed')
  const kargo = await run('kargo_stages', {}, api)
  assertEquals(kargo.unavailable, true)
  assertStringIncludes(kargo.error, 'Kargo')
  const tekton = await run('pipelineruns_list', { namespace: 'ci' }, api)
  assertEquals(tekton.unavailable, true)
  assertStringIncludes(tekton.error, 'Tekton')
})

const historyApp = {
  ...app('shop', { ns: 'tenant-apps' }),
  status: {
    sync: { status: 'Synced', revision: 'c'.repeat(40) },
    health: { status: 'Healthy' },
    history: [
      { id: 1, revision: 'a'.repeat(40), deployStartedAt: ago(300), deployedAt: ago(299), initiatedBy: { automated: true } },
      { id: 3, revision: 'c'.repeat(40), deployStartedAt: ago(10), deployedAt: ago(9), initiatedBy: { username: 'ann' } },
      { id: 2, revision: 'b'.repeat(40), deployedAt: ago(100) },
    ],
    operationState: { phase: 'Succeeded', startedAt: ago(10), finishedAt: ago(9), syncResult: { revision: 'c'.repeat(40) } },
  },
}

Deno.test('argocd_app_history: newest first, current marked, initiator kept; found by name when not in the default namespace', async () => {
  const { api, calls } = fakeApi({
    '/apis/argoproj.io/v1alpha1/namespaces/argocd/applications/shop': {
      status: 404,
      body: { kind: 'Status', reason: 'NotFound', message: 'applications.argoproj.io "shop" not found', details: { name: 'shop' } },
    },
    '/apis/argoproj.io/v1alpha1/applications': list([historyApp]),
  })
  const out = await run('argocd_app_history', { name: 'shop', limit: 2 }, api)
  assertEquals(out.namespace, 'tenant-apps')
  assertEquals(out.history.map((h: { id: number }) => h.id), [3, 2])
  assertEquals(out.history[0].current, true)
  assertEquals(out.history[0].initiatedBy, 'ann')
  assertEquals(out.history[0].took, '1m 0s')
  assertEquals(out.truncated, true)
  assertEquals(out.count, 3)
  assertStringIncludes(decodeURIComponent(calls[1].search), 'fieldSelector=metadata.name=shop')
})

Deno.test('argocd_app_history: a missing Application is notFound with a hint', async () => {
  const { api } = fakeApi({
    '/apis/argoproj.io/v1alpha1/namespaces/argocd/applications/ghost': {
      status: 404,
      body: { kind: 'Status', reason: 'NotFound', message: 'applications.argoproj.io "ghost" not found', details: { name: 'ghost' } },
    },
    '/apis/argoproj.io/v1alpha1/applications': list([]),
  })
  const out = await run('argocd_app_history', { name: 'ghost' }, api)
  assertEquals(out.notFound, true)
  assert(out.hint)
})

const resourcesApp = {
  ...app('shop', { sync: 'OutOfSync', health: 'Degraded' }),
  spec: { ...app('shop').spec, syncPolicy: { automated: { prune: true, selfHeal: false } } },
  status: {
    sync: { status: 'OutOfSync', revision: 'd'.repeat(40), comparedTo: { source: { repoURL: 'https://gitea.example/acme/deploy.git', path: 'apps/shop', targetRevision: 'main' } } },
    health: { status: 'Degraded' },
    conditions: [{ type: 'SyncError', message: 'Failed sync attempt: one or more objects failed to apply' }],
    resources: [
      { kind: 'Service', name: 'shop', status: 'Synced', health: { status: 'Healthy' } },
      { group: 'apps', kind: 'Deployment', name: 'shop', status: 'Synced', health: { status: 'Degraded', message: 'Deployment "shop" exceeded its progress deadline' } },
      { kind: 'ConfigMap', name: 'shop-config', status: 'OutOfSync' },
      { kind: 'ConfigMap', name: 'old', status: 'OutOfSync', requiresPruning: true },
    ],
    operationState: {
      phase: 'Failed',
      message: 'one or more objects failed to apply',
      finishedAt: ago(3),
      syncResult: { revision: 'd'.repeat(40), resources: [{ kind: 'ConfigMap', name: 'shop-config', status: 'SyncFailed', message: 'admission webhook denied' }] },
    },
  },
}

Deno.test('argocd_app_resources: problems only by default, all on request', async () => {
  const { api } = fakeApi({ '/apis/argoproj.io/v1alpha1/namespaces/argocd/applications/shop': { body: resourcesApp } })
  const out = await run('argocd_app_resources', { name: 'shop' }, api)
  assertEquals(out.counts.total, 4)
  assertEquals(out.counts.outOfSync, 2)
  assertEquals(out.counts.requiresPruning, 1)
  assertEquals(out.resources.length, 3)
  assertFalse(out.resources.some((r: { resource: string }) => r.resource === 'Service/shop'))
  const all = await run('argocd_app_resources', { name: 'shop', all: true }, api)
  assertEquals(all.resources.length, 4)
  const deploys = await run('argocd_app_resources', { name: 'shop', kind: 'deployment' }, api)
  assertEquals(deploys.resources.map((r: { resource: string }) => r.resource), ['Deployment/shop'])
})

Deno.test('argocd_app_diff: which resources drift, why the sync failed, and the policy', async () => {
  const { api } = fakeApi({ '/apis/argoproj.io/v1alpha1/namespaces/argocd/applications/shop': { body: resourcesApp } })
  const out = await run('argocd_app_diff', { name: 'shop' }, api)
  assertEquals(out.driftCount, 2)
  assertEquals(out.drifted.find((d: { resource: string }) => d.resource === 'ConfigMap/old').change, 'exists live but not in Git (prune)')
  assertEquals(out.comparedTo.revision, 'dddddddd')
  assertEquals(out.autoSync, { enabled: true, prune: true, selfHeal: false })
  assertEquals(out.lastSync.failedResources[0].message, 'admission webhook denied')
  assertStringIncludes(out.conditions[0], 'SyncError')
})

/* ─────────────────────────── Tekton ─────────────────────────── */

const pr = (name: string, state: 'ok' | 'fail' | 'run', pipeline = 'build', startedMinAgo = 10) => ({
  metadata: { name, namespace: 'ci', creationTimestamp: ago(startedMinAgo), labels: { 'tekton.dev/pipeline': pipeline } },
  spec: { pipelineRef: { name: pipeline }, params: [{ name: 'revision', value: 'main' }] },
  status: {
    startTime: ago(startedMinAgo),
    ...(state !== 'run' ? { completionTime: ago(startedMinAgo - 4) } : {}),
    conditions: [{
      type: 'Succeeded',
      status: state === 'ok' ? 'True' : state === 'fail' ? 'False' : 'Unknown',
      reason: state === 'ok' ? 'Succeeded' : state === 'fail' ? 'Failed' : 'Running',
      message: state === 'fail'
        ? 'Tasks Completed: 2 (Failed: 1, Cancelled 0), Skipped: 1'
        : 'Tasks Completed: 3 (Failed: 0, Cancelled 0), Skipped: 0',
    }],
  },
})

Deno.test('pipelineruns_list: newest first, counted, filtered by state, pipeline and age', async () => {
  const { api } = fakeApi({
    '/apis/tekton.dev/v1/namespaces/ci/pipelineruns': list([
      pr('b-1', 'ok', 'build', 120),
      pr('b-2', 'fail', 'build', 30),
      pr('b-3', 'run', 'build', 2),
      pr('d-1', 'fail', 'deploy', 600),
    ]),
  })
  const out = await run('pipelineruns_list', { namespace: 'ci' }, api)
  assertEquals(out.counts, { succeeded: 1, failed: 2, running: 1, cancelled: 0, pending: 0 })
  assertEquals(out.runs.map((r: { name: string }) => r.name), ['b-3', 'b-2', 'b-1', 'd-1'])
  const failed = await run('pipelineruns_list', { namespace: 'ci', state: 'failed', pipeline: 'build' }, api)
  assertEquals(failed.runs.map((r: { name: string }) => r.name), ['b-2'])
  assertEquals(failed.runs[0].tasks, '2/3 done, 1 failed, 1 skipped')
  assertEquals(failed.runs[0].duration, '4m 0s')
  assert(failed.runs[0].message)
  const recent = await run('pipelineruns_list', { namespace: 'ci', sinceHours: 1 }, api)
  assertEquals(recent.total, 2)
})

Deno.test('pipelineruns_list: an install serving only tekton.dev/v1beta1 still answers', async () => {
  const { api } = fakeApi({ '/apis/tekton.dev/v1beta1/namespaces/ci/pipelineruns': list([pr('old', 'ok')]) })
  const out = await run('pipelineruns_list', { namespace: 'ci' }, api)
  assertEquals(out.runs.length, 1)
})

Deno.test('pipelineruns_list: cluster-wide denial is reported, with a hint to pass the namespace', async () => {
  const { api } = fakeApi({ '/apis/tekton.dev/v1/pipelineruns': forbidden('pipelineruns.tekton.dev is forbidden') })
  const out = await run('pipelineruns_list', {}, api)
  assertEquals(out.denied, true)
  assertStringIncludes(out.hint, 'namespace')
})

const taskRuns = [
  {
    metadata: { name: 'b-2-clone', namespace: 'ci', creationTimestamp: ago(30), labels: { 'tekton.dev/pipelineTask': 'clone' } },
    status: {
      startTime: ago(30), completionTime: ago(29), podName: 'b-2-clone-pod',
      conditions: [{ type: 'Succeeded', status: 'True', reason: 'Succeeded' }],
      steps: [{ name: 'clone', container: 'step-clone', terminated: { exitCode: 0, reason: 'Completed' } }],
    },
  },
  {
    metadata: { name: 'b-2-test', namespace: 'ci', creationTimestamp: ago(29), labels: { 'tekton.dev/pipelineTask': 'test' } },
    status: {
      startTime: ago(29), completionTime: ago(27), podName: 'b-2-test-pod',
      conditions: [{ type: 'Succeeded', status: 'False', reason: 'Failed', message: '"step-unit" exited with code 2' }],
      steps: [
        { name: 'deps', container: 'step-deps', terminated: { exitCode: 0, reason: 'Completed' } },
        { name: 'unit', container: 'step-unit', terminated: { exitCode: 2, reason: 'Error' } },
      ],
    },
  },
]

Deno.test('pipelinerun_get: task breakdown with the failing step and where to look next', async () => {
  const { api, calls } = fakeApi({
    '/apis/tekton.dev/v1/namespaces/ci/pipelineruns/b-2': { body: pr('b-2', 'fail') },
    '/apis/tekton.dev/v1/namespaces/ci/taskruns': list(taskRuns),
  })
  const out = await run('pipelinerun_get', { namespace: 'ci', name: 'b-2' }, api)
  assertEquals(out.state, 'failed')
  assertEquals(out.tasks.length, 2)
  assertEquals(out.tasks[0].state, 'succeeded')
  assertEquals(out.tasks[1].failedStep, { name: 'unit', container: 'step-unit', exitCode: 2, reason: 'Error' })
  assertStringIncludes(out.next, 'b-2-test')
  assertEquals(out.params, [{ name: 'revision', value: 'main' }])
  assertStringIncludes(decodeURIComponent(calls[1].search), 'labelSelector=tekton.dev/pipelineRun=b-2')
})

Deno.test('taskrun_logs: the failing TaskRun and step are chosen, and the tail is bounded', async () => {
  const big = 'x'.repeat(9000) + '\nFAIL: TestCheckout expected 200 got 500\n'
  const { api, calls } = fakeApi({
    '/apis/tekton.dev/v1/namespaces/ci/taskruns': list(taskRuns),
    '/api/v1/namespaces/ci/pods/b-2-test-pod/log': { text: big },
  })
  const out = await run('taskrun_logs', { namespace: 'ci', pipelineRun: 'b-2', tailLines: 5000 }, api)
  assertEquals(out.taskRun, 'b-2-test')
  assertEquals(out.step, 'unit')
  assertEquals(out.exitCode, 2)
  assertEquals(out.truncated, true)
  assert(out.log.length <= 6000)
  assertStringIncludes(out.log, 'FAIL: TestCheckout')
  const logCall = calls.find((c) => c.path.endsWith('/log'))!
  assertStringIncludes(logCall.search, 'container=step-unit')
  assertStringIncludes(logCall.search, 'tailLines=300')
})

Deno.test('taskrun_logs: a pruned pod says the logs are gone; a denied read says denied', async () => {
  const gone = fakeApi({
    '/apis/tekton.dev/v1/namespaces/ci/taskruns/b-2-test': { body: taskRuns[1] },
    '/api/v1/namespaces/ci/pods/b-2-test-pod/log': { status: 404, body: { message: 'pods "b-2-test-pod" not found' } },
  })
  const g = await run('taskrun_logs', { namespace: 'ci', taskRun: 'b-2-test' }, gone.api)
  assertEquals(g.gone, true)
  assertEquals(g.exitCode, 2)
  const denied = fakeApi({
    '/apis/tekton.dev/v1/namespaces/ci/taskruns/b-2-test': { body: taskRuns[1] },
    '/api/v1/namespaces/ci/pods/b-2-test-pod/log': forbidden('pods "b-2-test-pod" is forbidden: cannot get resource "pods/log"'),
  })
  const d = await run('taskrun_logs', { namespace: 'ci', taskRun: 'b-2-test', step: 'deps' }, denied.api)
  assertEquals(d.denied, true)
  assertEquals(d.step, 'deps')
  const none = await run('taskrun_logs', { namespace: 'ci' }, denied.api)
  assertStringIncludes(none.error, 'pipelineRun or taskRun')
})

/* ─────────────────────────── Kargo ─────────────────────────── */

const stages = [
  {
    metadata: { name: 'dev', namespace: 'shop', labels: { 'adhar.io/environment': 'dev' } },
    spec: { requestedFreight: [{ origin: { kind: 'Warehouse', name: 'shop' }, sources: { direct: true } }] },
    status: {
      health: { status: 'Healthy' },
      freightHistory: [{ items: { 'Warehouse/shop': { name: 'f2', origin: { kind: 'Warehouse', name: 'shop' } } }, verificationHistory: [{ phase: 'Successful', finishTime: ago(20) }] }],
      lastPromotion: { name: 'p-dev', finishedAt: ago(25), status: { phase: 'Succeeded' } },
    },
  },
  {
    metadata: { name: 'prod', namespace: 'shop' },
    spec: { requestedFreight: [{ origin: { kind: 'Warehouse', name: 'shop' }, sources: { stages: ['dev'] } }] },
    status: {
      health: { status: 'Unhealthy', issues: ['Argo CD app shop-prod is Degraded'] },
      freightHistory: [{ items: { 'Warehouse/shop': { name: 'f1' } }, verificationHistory: [{ phase: 'Failed', message: 'analysis error-rate failed' }] }],
      lastPromotion: { name: 'p-prod', finishedAt: ago(15), status: { phase: 'Succeeded' } },
    },
  },
]
const freights = [
  { metadata: { name: 'f1', namespace: 'shop', creationTimestamp: ago(600) }, origin: { kind: 'Warehouse', name: 'shop' }, images: [{ repoURL: 'harbor.example/acme/shop', tag: 'v1.0.0' }], status: { verifiedIn: { dev: {}, prod: {} } } },
  { metadata: { name: 'f2', namespace: 'shop', creationTimestamp: ago(60) }, alias: 'brave-otter', origin: { kind: 'Warehouse', name: 'shop' }, images: [{ repoURL: 'harbor.example/acme/shop', tag: 'v1.1.0' }], commits: [{ repoURL: 'https://gitea.example/acme/shop.git', id: 'f'.repeat(40), message: 'fix checkout\n\nlong body' }], status: { verifiedIn: { dev: {} } } },
]

Deno.test('kargo_stages: problem stages first, current freight resolved to its artifact', async () => {
  const { api } = fakeApi({
    '/apis/kargo.akuity.io/v1alpha1/namespaces/shop/stages': list(stages),
    '/apis/kargo.akuity.io/v1alpha1/namespaces/shop/freights': list(freights),
  })
  const out = await run('kargo_stages', { project: 'shop' }, api)
  assertEquals(out.needingAttention, 1)
  assertEquals(out.stages[0].name, 'prod')
  assertEquals(out.stages[0].verification.phase, 'Failed')
  assertEquals(out.stages[0].currentFreight, [{ id: 'f1', artifact: 'acme/shop:v1.0.0' }])
  assertEquals(out.stages[0].upstream, ['dev'])
  assertEquals(out.stages[1].currentFreight[0].artifact, 'acme/shop:v1.1.0')
  assertEquals(out.stages[1].warehouses, ['shop'])
  const bad = await run('kargo_stages', { project: 'shop', unhealthy: true }, api)
  assertEquals(bad.stages.map((s: { name: string }) => s.name), ['prod'])
})

Deno.test('kargo_freight: newest first with images and first-line commit messages', async () => {
  const { api } = fakeApi({ '/apis/kargo.akuity.io/v1alpha1/namespaces/shop/freights': list(freights) })
  const out = await run('kargo_freight', { project: 'shop' }, api)
  assertEquals(out.freight.map((f: { id: string }) => f.id), ['f2', 'f1'])
  assertEquals(out.freight[0].commits[0], { repo: 'acme/shop', id: 'ffffffff', message: 'fix checkout' })
  assertEquals(out.freight[0].verifiedIn, ['dev'])
})

const promotions = [
  { metadata: { name: 'p-dev', namespace: 'shop', creationTimestamp: ago(26), annotations: { 'kargo.akuity.io/create-actor': 'email:ann@acme.test' } }, spec: { stage: 'dev', freight: 'f2' }, status: { phase: 'Succeeded', finishedAt: ago(25), state: { 'git-push': { commit: '0123456789abcdef' } } } },
  { metadata: { name: 'p-prod-2', namespace: 'shop', creationTimestamp: ago(6) }, spec: { stage: 'prod', freight: 'f2' }, status: { phase: 'Failed', message: 'step git-push failed: non-fast-forward', finishedAt: ago(5) } },
]

Deno.test('kargo_promotions: newest first, failures filtered, actor and pushed commit kept', async () => {
  const { api } = fakeApi({ '/apis/kargo.akuity.io/v1alpha1/namespaces/shop/promotions': list(promotions) })
  const out = await run('kargo_promotions', { project: 'shop' }, api)
  assertEquals(out.promotions.map((p: { name: string }) => p.name), ['p-prod-2', 'p-dev'])
  assertEquals(out.promotions[1].commit, '01234567')
  assertEquals(out.promotions[1].actor, 'email:ann@acme.test')
  assertEquals(out.counts, { Succeeded: 1, Failed: 1 })
  const failed = await run('kargo_promotions', { project: 'shop', failed: true }, api)
  assertEquals(failed.promotions.length, 1)
  assertStringIncludes(failed.promotions[0].message, 'non-fast-forward')
})

/* ─────────────────────────── Argo Workflows ─────────────────────────── */

const wf = (name: string, phase: string, min: number) => ({
  metadata: { name, namespace: 'jobs', creationTimestamp: ago(min), labels: { 'workflows.argoproj.io/cron-workflow': 'nightly' } },
  spec: { workflowTemplateRef: { name: 'etl' } },
  status: { phase, startedAt: ago(min), ...(phase !== 'Running' ? { finishedAt: ago(min - 1) } : {}), progress: '2/3', ...(phase === 'Failed' ? { message: 'child failed' } : {}) },
})

Deno.test('workflows_list: newest first, counted, phase filter', async () => {
  const { api } = fakeApi({ '/apis/argoproj.io/v1alpha1/namespaces/jobs/workflows': list([wf('a', 'Succeeded', 300), wf('b', 'Failed', 60), wf('c', 'Running', 5)]) })
  const out = await run('workflows_list', { namespace: 'jobs' }, api)
  assertEquals(out.workflows.map((w: { name: string }) => w.name), ['c', 'b', 'a'])
  assertEquals(out.counts, { Succeeded: 1, Failed: 1, Running: 1 })
  assertEquals(out.workflows[1].template, 'etl')
  assertEquals(out.workflows[1].cronWorkflow, 'nightly')
  const failed = await run('workflows_list', { namespace: 'jobs', phase: 'Failed' }, api)
  assertEquals(failed.workflows.map((w: { name: string }) => w.name), ['b'])
  assertEquals(failed.workflows[0].message, 'child failed')
})

Deno.test('workflow_get: failing leaf nodes with messages and pod names; offloaded status is said so', async () => {
  const full = {
    ...wf('b', 'Failed', 60),
    status: {
      ...wf('b', 'Failed', 60).status,
      nodes: {
        b: { id: 'b', name: 'b', type: 'Steps', phase: 'Failed', displayName: 'b' },
        'b-1': { id: 'b-1', name: 'b[0].extract', displayName: 'extract', type: 'Pod', phase: 'Succeeded', templateName: 'extract' },
        'b-2': { id: 'b-2', name: 'b[1].load', displayName: 'load', type: 'Pod', phase: 'Failed', templateName: 'load', message: 'Error (exit code 1)', startedAt: ago(59), finishedAt: ago(58) },
      },
    },
  }
  const { api } = fakeApi({ '/apis/argoproj.io/v1alpha1/namespaces/jobs/workflows/b': { body: full } })
  const out = await run('workflow_get', { namespace: 'jobs', name: 'b' }, api)
  assertEquals(out.nodes.total, 3)
  assertEquals(out.failing.length, 1)
  assertEquals(out.failing[0].node, 'load')
  assertEquals(out.failing[0].message, 'Error (exit code 1)')
  assert(String(out.failing[0].pod).startsWith('b-load-'))
  assert(out.next)

  const offloaded = { ...wf('o', 'Failed', 60), status: { ...wf('o', 'Failed', 60).status, offloadNodeStatusVersion: 'abc' } }
  const o = fakeApi({ '/apis/argoproj.io/v1alpha1/namespaces/jobs/workflows/o': { body: offloaded } })
  const oo = await run('workflow_get', { namespace: 'jobs', name: 'o' }, o.api)
  assertStringIncludes(oo.nodesNote, 'offloaded')
})

Deno.test('cronworkflows_list: schedules, suspension and submission errors first', async () => {
  const { api } = fakeApi({
    '/apis/argoproj.io/v1alpha1/namespaces/jobs/cronworkflows': list([
      { metadata: { name: 'nightly', namespace: 'jobs' }, spec: { schedule: '0 2 * * *' }, status: { lastScheduledTime: ago(600), active: [], succeeded: 10, failed: 1 } },
      { metadata: { name: 'broken', namespace: 'jobs' }, spec: { schedules: ['*/5 * * * *'], suspend: true }, status: { conditions: [{ type: 'SubmissionError', status: 'True', message: 'workflowtemplate "x" not found' }] } },
    ]),
  })
  const out = await run('cronworkflows_list', { namespace: 'jobs' }, api)
  assertEquals(out.cronWorkflows[0].name, 'broken')
  assertEquals(out.cronWorkflows[0].suspended, true)
  assertStringIncludes(out.cronWorkflows[0].errors[0], 'SubmissionError')
  assertEquals(out.cronWorkflows[1].schedule, '0 2 * * *')
  assertEquals(out.suspended, 1)
})

/* ─────────────────────────── Argo Rollouts ─────────────────────────── */

const rollout = {
  metadata: { name: 'shop', namespace: 'shop-prod' },
  spec: {
    replicas: 4,
    template: { spec: { containers: [{ name: 'app', image: 'harbor.example/acme/shop:v1.1.0' }] } },
    strategy: { canary: { steps: [{ setWeight: 20 }, { pause: {} }, { analysis: {} }, { setWeight: 100 }] } },
  },
  status: {
    phase: 'Paused',
    currentStepIndex: 1,
    stableRS: 'aaa',
    currentPodHash: 'bbb',
    replicas: 5,
    updatedReplicas: 1,
    readyReplicas: 5,
    availableReplicas: 5,
    pauseConditions: [{ reason: 'CanaryPauseStep', startTime: ago(4) }],
    canary: { weights: { canary: { weight: 20 }, stable: { weight: 80 } }, currentBackgroundAnalysisRunStatus: { name: 'shop-bbb-bg', status: 'Running' } },
  },
}

Deno.test('rollout_status: step, weight, revisions and its AnalysisRuns with metric results', async () => {
  const { api } = fakeApi({
    '/apis/argoproj.io/v1alpha1/namespaces/shop-prod/rollouts/shop': { body: rollout },
    '/apis/argoproj.io/v1alpha1/namespaces/shop-prod/analysisruns': list([
      {
        metadata: { name: 'shop-bbb-bg', creationTimestamp: ago(4), ownerReferences: [{ kind: 'Rollout', name: 'shop' }], labels: { 'rollout-type': 'Background' } },
        status: { phase: 'Running', metricResults: [{ name: 'error-rate', phase: 'Running', successful: 3, failed: 1, measurements: [{ phase: 'Failed', value: '[0.07]' }] }] },
      },
      { metadata: { name: 'other', creationTimestamp: ago(4), ownerReferences: [{ kind: 'Rollout', name: 'cart' }] }, status: { phase: 'Failed' } },
    ]),
  })
  const out = await run('rollout_status', { namespace: 'shop-prod', name: 'shop' }, api)
  assertEquals(out.phase, 'Paused')
  assertEquals(out.step, '1/4')
  assertEquals(out.currentStep, 'pause until promoted')
  assertEquals(out.canaryWeight, 20)
  assertEquals(out.stableWeight, 80)
  assertEquals(out.images, ['harbor.example/acme/shop:v1.1.0'])
  assertEquals(out.pausedBecause, ['CanaryPauseStep'])
  assertEquals(out.analysisRuns.length, 1)
  assertEquals(out.analysisRuns[0].metrics[0], { name: 'error-rate', phase: 'Running', successful: 3, failed: 1, lastValue: '[0.07]' })
  assertEquals(out.liveAnalysis[0].kind, 'background')
})

Deno.test('rollout_status: without a name, every rollout in the namespace, problems first', async () => {
  const healthy = { metadata: { name: 'a', namespace: 'shop-prod' }, spec: {}, status: { phase: 'Healthy' } }
  const aborted = { metadata: { name: 'z', namespace: 'shop-prod' }, spec: {}, status: { phase: 'Degraded', abort: true } }
  const { api } = fakeApi({ '/apis/argoproj.io/v1alpha1/namespaces/shop-prod/rollouts': list([healthy, aborted, rollout]) })
  const out = await run('rollout_status', { namespace: 'shop-prod' }, api)
  assertEquals(out.rollouts.map((r: { name: string }) => r.name), ['z', 'shop', 'a'])
  assertEquals(out.rollouts[0].aborted, true)
})

Deno.test('rollout_status: a missing Rollout is notFound, not "CRD missing"', async () => {
  const { api } = fakeApi({
    '/apis/argoproj.io/v1alpha1/namespaces/shop-prod/rollouts/nope': {
      status: 404,
      body: { kind: 'Status', reason: 'NotFound', message: 'rollouts.argoproj.io "nope" not found', details: { name: 'nope' } },
    },
  })
  const out = await run('rollout_status', { namespace: 'shop-prod', name: 'nope' }, api)
  assertEquals(out.notFound, true)
  assertEquals(out.unavailable, undefined)
})

/* ─────────────────────────── what_changed ─────────────────────────── */

Deno.test('what_changed: one newest-first timeline across Argo CD, ReplicaSets, Kargo and direct edits, inside the window', async () => {
  const syncedApp = {
    ...app('shop-prod', { dest: 'shop-prod' }),
    status: {
      ...app('shop-prod').status,
      history: [
        { id: 7, revision: 'e'.repeat(40), deployedAt: ago(30), initiatedBy: { automated: true } },
        { id: 6, revision: 'd'.repeat(40), deployedAt: ago(5000) },
      ],
      operationState: { phase: 'Failed', message: 'hook failed', finishedAt: ago(10) },
    },
  }
  const elsewhere = { ...app('cart', { dest: 'cart-prod' }), status: { history: [{ id: 1, revision: 'x', deployedAt: ago(1) }] } }
  const { api } = fakeApi({
    '/apis/argoproj.io/v1alpha1/applications': list([syncedApp, elsewhere]),
    '/apis/apps/v1/namespaces/shop-prod/replicasets': list([
      {
        metadata: { name: 'shop-bbb', creationTimestamp: ago(28), annotations: { 'rollout.argoproj.io/revision': '12' }, ownerReferences: [{ kind: 'Rollout', name: 'shop' }] },
        spec: { template: { spec: { containers: [{ image: 'harbor.example/acme/shop:v1.1.0' }] } } },
      },
      { metadata: { name: 'shop-aaa', creationTimestamp: ago(9000), ownerReferences: [{ kind: 'Rollout', name: 'shop' }] } },
    ]),
    '/apis/kargo.akuity.io/v1alpha1/promotions': forbidden('promotions.kargo.akuity.io is forbidden'),
    '/apis/kargo.akuity.io/v1alpha1/namespaces/shop/promotions': list(promotions),
    '/apis/apps/v1/namespaces/shop-prod/deployments': list([
      {
        metadata: {
          name: 'worker',
          managedFields: [
            { manager: 'kubectl-edit', operation: 'Update', time: ago(12) },
            { manager: 'kube-controller-manager', operation: 'Update', time: ago(11), subresource: 'status' },
            { manager: 'argocd-controller', operation: 'Apply', time: ago(4000) },
          ],
        },
      },
    ]),
    '/api/v1/namespaces/shop-prod/configmaps': forbidden('configmaps is forbidden'),
  })
  const out = await run('what_changed', { namespace: 'shop-prod', sinceMinutes: 60 }, api)
  assertEquals(out.sources, { argocd: 'ok', replicasets: 'ok', kargo: 'ok', deployments: 'ok', configmaps: 'denied' })
  assert(out.caveat)
  const what = out.changes.map((c: { source: string; what: string }) => `${c.source}: ${c.what}`)
  assertEquals(what, [
    'kargo: Kargo promotion to prod failed',
    'argocd: Argo CD sync of shop-prod failed',
    'edit: Deployment/worker changed by kubectl-edit',
    'kargo: Kargo promotion to dev succeeded',
    'replicaset: New revision 12 of Rollout/shop',
    'argocd: Argo CD synced shop-prod to eeeeeeee',
  ])
  assertEquals(out.changes[4].detail.images, ['harbor.example/acme/shop:v1.1.0'])
  assertFalse(JSON.stringify(out).includes('cart'))

  const filtered = await run('what_changed', { namespace: 'shop-prod', sinceMinutes: 60, app: 'worker' }, api)
  assertEquals(filtered.changes.length, 1)
})

Deno.test('what_changed: nothing readable at all is {error, denied}, not "nothing changed"', async () => {
  const f = forbidden('forbidden')
  const { api } = fakeApi({
    '/apis/argoproj.io/v1alpha1/applications': f,
    '/apis/argoproj.io/v1alpha1/namespaces/argocd/applications': f,
    '/apis/argoproj.io/v1alpha1/namespaces/shop-prod/applications': f,
    '/apis/apps/v1/namespaces/shop-prod/replicasets': f,
    '/apis/kargo.akuity.io/v1alpha1/promotions': f,
    '/apis/kargo.akuity.io/v1alpha1/namespaces/shop/promotions': f,
    '/apis/apps/v1/namespaces/shop-prod/deployments': f,
    '/api/v1/namespaces/shop-prod/configmaps': f,
  })
  const out = await run('what_changed', { namespace: 'shop-prod' }, api)
  assertEquals(out.denied, true)
  assert(out.error)
  assertEquals(out.changes, undefined)
})

Deno.test('what_changed: an empty window says so explicitly', async () => {
  const { api } = fakeApi({
    '/apis/argoproj.io/v1alpha1/applications': list([]),
    '/apis/apps/v1/namespaces/quiet/replicasets': list([]),
    '/apis/kargo.akuity.io/v1alpha1/promotions': list([]),
    '/apis/apps/v1/namespaces/quiet/deployments': list([]),
    '/api/v1/namespaces/quiet/configmaps': list([]),
  })
  const out = await run('what_changed', { namespace: 'quiet', sinceMinutes: 999_999 }, api)
  assertEquals(out.count, 0)
  assertEquals(out.window.minutes, 10_080)
  assertStringIncludes(out.summary, 'Nothing changed')
})

Deno.test('a list cut short at the source is announced', async () => {
  const { api } = fakeApi({ '/apis/argoproj.io/v1alpha1/namespaces/jobs/workflows': list([wf('a', 'Succeeded', 3)], 'more') })
  const out = await run('workflows_list', { namespace: 'jobs' }, api)
  assertEquals(out.truncated, true)
  assertStringIncludes(out.note, 'first 500')
})
