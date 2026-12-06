import { assert, assertEquals, assertFalse, assertStringIncludes } from 'jsr:@std/assert@^1.0.0'
import {
  executePlatformTool,
  PLATFORM_TOOL_AGENTS,
  PLATFORM_TOOL_DEFS,
  PLATFORM_TOOL_NAMES,
  PLATFORM_TOOL_PATTERNS,
  PLATFORM_TOOL_TITLES,
  XR_KINDS_CEILING,
  xrKindsToRead,
} from './tools-platform.ts'
import {
  headroom,
  nodeViews,
  parseQuantity,
  podResources,
  type QuotaObj,
  quotaViews,
  scrub,
  summariseBackups,
  summariseCertificates,
  summariseChaos,
  summarisePolicyReports,
} from './tools-platform-model.ts'
import { TOOL_DEFS } from './tools.ts'
import { AGENTIC_TOOL_DEFS, AGENTS } from './agui/agents.ts'

/* ─────────────────────────── stubbed apiserver ─────────────────────────── */

Deno.env.set('K8S_API_URL', 'https://apiserver.test')

interface Call {
  method: string
  path: string
  search: URLSearchParams
  body?: string
  headers: Record<string, string>
}

type Handler = (c: Call) => Response | unknown

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const status = (code: number, message = 'nope') => json({ kind: 'Status', message, code }, code)
const list = (items: unknown[], cont?: string) => ({ items, metadata: cont ? { continue: cont } : {} })

/** Route every apiserver call through `handler`; a returned value that is not a Response is sent as JSON. */
async function withApi<T>(handler: Handler, fn: (calls: Call[]) => Promise<T>): Promise<T> {
  const calls: Call[] = []
  const real = globalThis.fetch
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
    const headers: Record<string, string> = {}
    for (const [k, v] of (init?.headers ?? []) as Array<[string, string]>) headers[k.toLowerCase()] = v
    const call: Call = {
      method: (init?.method ?? 'GET').toUpperCase(),
      path: url.pathname,
      search: url.searchParams,
      body: typeof init?.body === 'string' ? init.body : undefined,
      headers,
    }
    calls.push(call)
    const out = handler(call)
    return Promise.resolve(out instanceof Response ? out : out === undefined ? status(404, 'not found') : json(out))
  }) as typeof fetch
  try {
    return await fn(calls)
  } finally {
    globalThis.fetch = real
  }
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const out = await executePlatformTool(name, args, 'test-token')
  assert(out !== null, `${name} returned null`)
  return JSON.parse(out)
}

/* ─────────────────────────── schema sanity ─────────────────────────── */

Deno.test('platform tool schema: unique, titled, assigned to real agents, no MCP prefix', () => {
  assertEquals(new Set(PLATFORM_TOOL_NAMES).size, PLATFORM_TOOL_NAMES.length)
  const agentIds = new Set(AGENTS.map((a) => a.id))
  for (const d of PLATFORM_TOOL_DEFS) {
    const name = d.function.name
    assertEquals(d.type, 'function')
    assert(/^[a-z][a-z0-9_]{2,63}$/.test(name), name)
    assertFalse(name.startsWith('mcp__'), name)
    assert(d.function.description.length > 40, `${name} needs a real description`)
    assert(PLATFORM_TOOL_TITLES[name], `${name} has no title`)
    const agents = PLATFORM_TOOL_AGENTS[name]
    assert(agents?.length, `${name} is assigned to no agent`)
    for (const a of agents) assert(agentIds.has(a as never), `${name}: unknown agent ${a}`)
    const params = d.function.parameters as { type?: string; properties?: Record<string, unknown>; required?: string[] }
    assertEquals(params.type, 'object')
    for (const r of params.required ?? []) assert(params.properties?.[r], `${name}: required ${r} is not a property`)
  }
  assertEquals(Object.keys(PLATFORM_TOOL_TITLES).sort(), [...PLATFORM_TOOL_NAMES].sort())
  assertEquals(Object.keys(PLATFORM_TOOL_AGENTS).sort(), [...PLATFORM_TOOL_NAMES].sort())
  for (const [tool, pats] of Object.entries(PLATFORM_TOOL_PATTERNS)) {
    assert(PLATFORM_TOOL_NAMES.includes(tool))
    for (const p of Object.values(pats)) new RegExp(p)
  }
})

Deno.test('platform tool names collide with no existing or sibling tool', async () => {
  // TOOL_DEFS includes this module's defs (tools.ts spreads them): clash-check against the rest.
  const own = new Set(PLATFORM_TOOL_NAMES)
  const existing = new Set([...TOOL_DEFS, ...AGENTIC_TOOL_DEFS].map((d) => d.function.name).filter((n) => !own.has(n)))
  assertEquals(TOOL_DEFS.filter((d) => own.has(d.function.name)).length, own.size, 'every platform tool is in the shared catalogue exactly once')
  // The two modules built alongside this one, when they exist.
  for (const file of ['./tools-observe.ts', './tools-delivery.ts']) {
    try {
      await Deno.stat(new URL(file, import.meta.url))
    } catch {
      continue
    }
    const mod = (await import(file)) as Record<string, unknown>
    for (const [k, v] of Object.entries(mod)) {
      if (k.endsWith('_TOOL_DEFS') && Array.isArray(v)) {
        for (const d of v as Array<{ function: { name: string } }>) existing.add(d.function.name)
      }
    }
  }
  for (const n of PLATFORM_TOOL_NAMES) assertFalse(existing.has(n), `${n} collides with an existing tool`)
})

Deno.test('a tool it does not own returns null; a bad namespace is refused before any request', async () => {
  assertEquals(await executePlatformTool('k8s_list', {}, 'tok'), null)
  await withApi(() => list([]), async (calls) => {
    const out = await call('quota_usage', { namespace: '../../secrets' })
    assertStringIncludes(String(out.error), 'invalid namespace')
    assertEquals(calls.length, 0)
  })
})

/* ─────────────────────────── never read Secrets ─────────────────────────── */

Deno.test('no tool ever requests a Secret, and only the self-review endpoints are POSTed', async () => {
  await withApi((c) => {
    if (c.path === '/apis') return { groups: [] }
    if (c.method === 'POST') return { status: { allowed: true, userInfo: { username: 'u' } } }
    return list([])
  }, async (calls) => {
    for (const name of PLATFORM_TOOL_NAMES) {
      const args = name === 'rbac_can_i' ? { verb: 'get', resource: 'pods', namespace: 'a' } : name === 'rbac_who_am_i' ? { namespace: 'a' } : {}
      await call(name, args)
      await call(name, { ...args, namespace: 'team-a' })
    }
    for (const c of calls) {
      assertFalse(/\/secrets(\/|$)/.test(c.path), `requested ${c.path}`)
      if (c.method !== 'GET') assert(/\/self(subject(access|rules)?)reviews$/.test(c.path) || /selfsubjectreviews$/.test(c.path), `${c.method} ${c.path}`)
    }
  })
})

/* ─────────────────────────── security ─────────────────────────── */

const vulnTable = {
  kind: 'Table',
  apiVersion: 'meta.k8s.io/v1',
  columnDefinitions: ['Name', 'Repository', 'Tag', 'Scanner', 'Age', 'Critical', 'High', 'Medium', 'Low', 'Unknown'].map((name) => ({ name })),
  rows: [
    { cells: ['replicaset-api-7d9f8c6b5d-api', 'shop/api', '1.0', 'Trivy', '1d', 0, 50, 3, 1, 0], object: { metadata: { name: 'replicaset-api-7d9f8c6b5d-api', namespace: 'shop', labels: { 'trivy-operator.resource.kind': 'ReplicaSet', 'trivy-operator.resource.name': 'api-7d9f8c6b5d', 'trivy-operator.container.name': 'api' } } } },
    { cells: ['statefulset-db-db', 'library/postgres', '16', 'Trivy', '1d', 1, 0, 0, 0, 0], object: { metadata: { name: 'statefulset-db-db', namespace: 'data', labels: { 'trivy-operator.resource.kind': 'StatefulSet', 'trivy-operator.resource.name': 'db' } } } },
    { cells: ['deployment-clean-web', 'library/nginx', '1.27', 'Trivy', '1d', 0, 0, 0, 0, 0], object: { metadata: { name: 'deployment-clean-web', namespace: 'shop', labels: {} } } },
  ],
  metadata: {},
}

const fullReport = (ns: string, name: string, vulns: unknown[]) => ({
  metadata: { name, namespace: ns, labels: name.startsWith('statefulset') ? { 'trivy-operator.resource.name': 'db' } : { 'trivy-operator.resource.kind': 'ReplicaSet', 'trivy-operator.resource.name': 'api-7d9f8c6b5d' } },
  report: { vulnerabilities: vulns },
})

Deno.test('vulnerabilities_summary: reads a Table, ranks critical before high, ranks only fixable CVEs', async () => {
  await withApi((c) => {
    if (c.path === '/apis/aquasecurity.github.io/v1alpha1/vulnerabilityreports') return vulnTable
    if (c.path.endsWith('/vulnerabilityreports/statefulset-db-db')) {
      return fullReport('data', 'statefulset-db-db', [
        { vulnerabilityID: 'CVE-CRIT-1', severity: 'CRITICAL', resource: 'openssl', installedVersion: '3.0.1', fixedVersion: '3.0.9', score: 9.8 },
      ])
    }
    if (c.path.endsWith('/vulnerabilityreports/replicaset-api-7d9f8c6b5d-api')) {
      return fullReport('shop', 'replicaset-api-7d9f8c6b5d-api', [
        { vulnerabilityID: 'CVE-HIGH-1', severity: 'HIGH', resource: 'zlib', installedVersion: '1', fixedVersion: '2' },
        { vulnerabilityID: 'CVE-HIGH-NOFIX', severity: 'HIGH', resource: 'glibc', installedVersion: '1', fixedVersion: '' },
      ])
    }
  }, async (calls) => {
    const out = await call('vulnerabilities_summary')
    assertStringIncludes(calls[0].headers.accept, 'as=Table')
    assertEquals(out.reports, 3)
    assertEquals(out.totals, { critical: 1, high: 50, medium: 3, low: 1, unknown: 0 })
    const worst = out.worstWorkloads as Array<{ workload: string; critical: number }>
    // One critical outranks fifty highs; the clean workload is not listed.
    assertEquals(worst.map((w) => w.workload), ['StatefulSet/db', 'ReplicaSet/api'])
    const fix = out.topFixable as Array<{ id: string; severity: string; fixed: string }>
    assertEquals(fix.map((f) => f.id), ['CVE-CRIT-1', 'CVE-HIGH-1'])
    assertEquals(fix[0].severity, 'critical')
    // Only the reports with critical/high were fetched in full.
    assertEquals(calls.filter((c) => /vulnerabilityreports\/.+/.test(c.path)).length, 2)
  })
})

Deno.test('vulnerabilities_summary: bounds the rows and the full-report sample', async () => {
  const rows = Array.from({ length: 120 }, (_, i) => ({
    cells: [`r${i}`, `img${i}`, 'x', 'Trivy', '1d', 1, i, 0, 0, 0],
    object: { metadata: { name: `r${i}`, namespace: `ns${i % 50}` } },
  }))
  await withApi((c) => {
    if (c.path.endsWith('/vulnerabilityreports')) return { ...vulnTable, rows }
    return { metadata: { name: 'x' }, report: { vulnerabilities: [] } }
  }, async (calls) => {
    const out = await call('vulnerabilities_summary', { limit: 9999 })
    assertEquals((out.worstWorkloads as unknown[]).length, 40)
    assertEquals((out.byNamespace as unknown[]).length, 40)
    assert(calls.filter((c) => /vulnerabilityreports\/.+/.test(c.path)).length <= 8)
  })
})

Deno.test('a denied cluster-wide read says denied and asks for a namespace; a missing CRD says unavailable', async () => {
  await withApi(() => status(403, 'pods is forbidden: User "oidc:dev" cannot list'), async () => {
    const out = await call('vulnerabilities_summary')
    assertEquals(out.denied, true)
    assertStringIncludes(String(out.error), 'HTTP 403')
    assertStringIncludes(String(out.hint), 'namespace')
  })
  await withApi(() => status(404), async () => {
    for (const name of ['vulnerabilities_summary', 'policy_violations', 'certificates_expiring', 'backups_status', 'chaos_results', 'crossplane_status', 'supply_chain_status']) {
      const out = await call(name)
      assertEquals(out.unavailable, true, name)
      assertFalse('denied' in out, name)
    }
  })
})

Deno.test('config_audit_summary groups failing checks and never returns the exposed secret itself', async () => {
  // Assembled at runtime so the source never contains a key-shaped literal
  // (GitHub push protection rejects one even in a test).
  const leaked = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('')
  await withApi((c) => {
    if (c.path.endsWith('/configauditreports')) {
      return list([
        {
          metadata: { name: 'r1', namespace: 'shop', labels: { 'trivy-operator.resource.kind': 'Deployment', 'trivy-operator.resource.name': 'api' } },
          report: {
            summary: { criticalCount: 0, highCount: 1, mediumCount: 1, lowCount: 0 },
            checks: [
              { checkID: 'KSV017', title: 'Privileged container', severity: 'HIGH', success: false },
              { checkID: 'KSV011', title: 'CPU not limited', severity: 'MEDIUM', success: false },
              { checkID: 'KSV001', title: 'ok check', severity: 'LOW', success: true },
            ],
          },
        },
      ])
    }
    if (c.path.endsWith('/exposedsecretreports')) {
      return list([{
        metadata: { name: 's1', namespace: 'shop', labels: { 'trivy-operator.resource.name': 'api' } },
        report: {
          artifact: { repository: 'shop/api', tag: '1.0' },
          summary: { criticalCount: 1 },
          secrets: [{ ruleID: 'aws-access-key-id', title: 'AWS Access Key ID', severity: 'CRITICAL', category: 'AWS', target: '/app/.env', match: `AWS_ACCESS_KEY_ID=${leaked}` }],
        },
      }])
    }
  }, async () => {
    const out = await call('config_audit_summary', { namespace: 'shop' })
    const text = JSON.stringify(out)
    assertFalse(text.includes(leaked), 'secret value leaked')
    assertFalse(text.includes('AWS_ACCESS_KEY_ID='), 'match leaked')
    const mis = out.misconfigurations as { failingChecks: Array<{ checkID: string }> }
    assertEquals(mis.failingChecks.map((c) => c.checkID), ['KSV017', 'KSV011'])
    const sec = out.exposedSecrets as { rules: Array<{ ruleID: string; locations: string[] }> }
    assertEquals(sec.rules[0].ruleID, 'aws-access-key-id')
    assertStringIncludes(sec.rules[0].locations[0], '/app/.env')
  })
})

Deno.test('policy_violations: fail before warn, severity ranks, examples bounded', () => {
  const s = summarisePolicyReports([
    {
      metadata: { name: 'r1', namespace: 'shop' },
      scope: { kind: 'Deployment', name: 'api', namespace: 'shop' },
      summary: { pass: 4, fail: 2, warn: 1 },
      results: [
        { policy: 'require-limits', rule: 'limits', result: 'fail', severity: 'medium', message: 'limits required' },
        { policy: 'disallow-privileged', rule: 'priv', result: 'fail', severity: 'high', message: 'privileged is disallowed; password=hunter2' },
        { policy: 'latest-tag', rule: 'tag', result: 'warn', severity: 'critical' },
        { policy: 'ok', rule: 'x', result: 'pass' },
      ],
    },
  ], { includeWarn: true })
  assertEquals(s.violations.map((v) => v.policy), ['disallow-privileged', 'require-limits', 'latest-tag'])
  assertEquals(s.summary.fail, 2)
  assertFalse(JSON.stringify(s).includes('hunter2'))
  assertEquals(s.violations[0].examples, ['Deployment/shop/api'])
  assertEquals(summarisePolicyReports([{ results: [{ policy: 'p', result: 'warn' }] }]).violatedRules, 0)
})

/* ─────────────────────────── access ─────────────────────────── */

Deno.test('rbac_can_i sends a SelfSubjectAccessReview for the caller, shaped for the apiserver', async () => {
  await withApi((c) => {
    if (c.method === 'POST' && c.path === '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews') {
      return { status: { allowed: false, reason: 'no RBAC policy matched' } }
    }
  }, async (calls) => {
    const out = await call('rbac_can_i', { verb: 'patch', resource: 'deployments/scale', group: 'apps', namespace: 'payments' })
    assertEquals(calls.length, 1)
    const c = calls[0]
    assertEquals(c.method, 'POST')
    assertEquals(c.headers['content-type'], 'application/json')
    assertEquals(c.headers.authorization, 'Bearer test-token')
    assertEquals(JSON.parse(c.body!), {
      apiVersion: 'authorization.k8s.io/v1',
      kind: 'SelfSubjectAccessReview',
      spec: { resourceAttributes: { verb: 'patch', group: 'apps', resource: 'deployments', subresource: 'scale', namespace: 'payments' } },
    })
    assertEquals(out.allowed, false)
    assertEquals(out.reason, 'no RBAC policy matched')
    assertStringIncludes(String(out.question), 'in namespace payments')
  })
  await withApi(() => ({ status: { allowed: true } }), async (calls) => {
    const out = await call('rbac_can_i', { verb: 'get', resource: 'pods', group: 'core' })
    assertEquals(out.allowed, true)
    assertEquals(JSON.parse(calls[0].body!).spec.resourceAttributes, { verb: 'get', group: '', resource: 'pods' })
  })
  await withApi(() => ({}), async (calls) => {
    assertStringIncludes(String((await call('rbac_can_i', { verb: 'get; rm', resource: 'pods' })).error), 'invalid verb')
    assertStringIncludes(String((await call('rbac_can_i', { verb: 'get', resource: '../x' })).error), 'invalid resource')
    assertEquals(calls.length, 0)
  })
})

Deno.test('rbac_who_am_i falls back to v1beta1, lists rules, and never returns extra values', async () => {
  await withApi((c) => {
    if (c.path === '/apis/authentication.k8s.io/v1/selfsubjectreviews') return status(404)
    if (c.path === '/apis/authentication.k8s.io/v1beta1/selfsubjectreviews') {
      return { status: { userInfo: { username: 'oidc:alice', groups: ['oidc:team-a', 'system:authenticated'], extra: { 'authentication.kubernetes.io/credential-id': ['JTI=secret-jti'] } } } }
    }
    if (c.path === '/apis/authorization.k8s.io/v1/selfsubjectrulesreviews') {
      assertEquals(JSON.parse(c.body!).spec, { namespace: 'team-a' })
      return { status: { resourceRules: [{ verbs: ['get', 'list'], apiGroups: [''], resources: ['pods'] }, { verbs: ['*'], apiGroups: ['apps'], resources: ['*'] }] } }
    }
  }, async () => {
    const out = await call('rbac_who_am_i', { namespace: 'team-a' })
    assertEquals(out.username, 'oidc:alice')
    assertEquals(out.groups, ['oidc:team-a', 'system:authenticated'])
    assertFalse(JSON.stringify(out).includes('secret-jti'))
    const perms = out.permissions as { resourceRules: string[]; wildcardGrants: number }
    assertEquals(perms.wildcardGrants, 1)
    assertStringIncludes(perms.resourceRules[0], '*')
  })
})

/* ─────────────────────────── capacity ─────────────────────────── */

Deno.test('quantities parse the way Kubernetes writes them', () => {
  assertEquals(parseQuantity('250m'), 0.25)
  assertEquals(parseQuantity('2'), 2)
  assertEquals(parseQuantity('1Gi'), 2 ** 30)
  assertEquals(parseQuantity('512Mi'), 512 * 2 ** 20)
  assertEquals(parseQuantity('1G'), 1e9)
  assertEquals(parseQuantity('1e3'), 1000)
  assertEquals(parseQuantity('garbage'), 0)
})

Deno.test('pod requests follow the scheduler: max(app + sidecars, largest init) + overhead', () => {
  const r = podResources({
    spec: {
      containers: [{ resources: { requests: { cpu: '100m', memory: '64Mi' } } }, { resources: { requests: { cpu: '200m' } } }],
      initContainers: [{ resources: { requests: { cpu: '1' } } }, { restartPolicy: 'Always', resources: { requests: { cpu: '50m' } } }],
      overhead: { cpu: '10m' },
    },
  })
  // app 300m + sidecar 50m = 350m; init 1 + sidecar 50m = 1.05 → 1.05 + 10m overhead
  assertEquals(Math.round(r.cpu * 1000), 1060)
  assertEquals(r.memory, 64 * 2 ** 20)
})

const nodes = [
  { metadata: { name: 'n1', labels: { 'doks.digitalocean.com/node-pool': 'general' } }, status: { conditions: [{ type: 'Ready', status: 'True' }], allocatable: { cpu: '4', memory: '8Gi', pods: '110' } } },
  { metadata: { name: 'n2', labels: { 'doks.digitalocean.com/node-pool': 'general' } }, spec: { unschedulable: true, taints: [{ key: 'node.kubernetes.io/unschedulable', effect: 'NoSchedule' }] }, status: { conditions: [{ type: 'Ready', status: 'True' }], allocatable: { cpu: '4', memory: '8Gi', pods: '110' } } },
  { metadata: { name: 'n3' }, status: { conditions: [{ type: 'Ready', status: 'False' }, { type: 'MemoryPressure', status: 'True' }], allocatable: { cpu: '2', memory: '4Gi', pods: '110' } } },
]
const pods = [
  { spec: { nodeName: 'n1', containers: [{ resources: { requests: { cpu: '2', memory: '2Gi' }, limits: { cpu: '6' } } }] }, status: { phase: 'Running' } },
  { spec: { nodeName: 'n2', containers: [{ resources: { requests: { cpu: '1' } } }] }, status: { phase: 'Running' } },
  { spec: { containers: [{ resources: { requests: { cpu: '8' } } }] }, status: { phase: 'Pending' } },
]

Deno.test('headroom counts only Ready, schedulable nodes and reports the largest single-node fit', () => {
  const h = headroom(nodeViews(nodes, pods))
  assertEquals(h.nodes, { total: 3, usable: 1, notReady: 1, cordoned: 1 })
  assertEquals(h.cpu.allocatable, '4')
  assertEquals(h.cpu.requested, '2')
  assertEquals(h.cpu.requestedPct, 50)
  assertEquals(h.cpu.largestFitOnOneNode, '2')
  assertEquals(h.cpu.limitsPct, 150)
  assertEquals(h.memory.free, '6Gi')
})

Deno.test('nodes_summary lists problem nodes first; capacity_headroom counts unscheduled pods', async () => {
  await withApi((c) => {
    if (c.path === '/api/v1/nodes') return list(nodes)
    if (c.path === '/api/v1/pods') {
      assertEquals(c.search.get('fieldSelector'), 'status.phase!=Succeeded,status.phase!=Failed')
      return list(pods)
    }
  }, async () => {
    const out = await call('nodes_summary')
    const ns = out.nodes as Array<{ name: string; issues?: string[] }>
    assertEquals(ns[ns.length - 1].name, 'n1')
    assert(ns.find((n) => n.name === 'n3')!.issues!.includes('MemoryPressure'))
    assertEquals((out.totals as { notReady: number }).notReady, 1)
    const cap = await call('capacity_headroom')
    assertEquals(cap.pendingUnscheduledPods, 1)
  })
  // Nodes readable, pods not: say the requests are missing rather than "0% used".
  await withApi((c) => (c.path === '/api/v1/nodes' ? list(nodes) : status(403)), async () => {
    const out = await call('capacity_headroom')
    assertStringIncludes(String(out.warning), 'not visible')
  })
})

Deno.test('quota_usage: % used per resource, fullest first', async () => {
  const quotas: QuotaObj[] = [
    { metadata: { name: 'q1', namespace: 'a' }, status: { hard: { 'requests.cpu': '4', pods: '10' }, used: { 'requests.cpu': '1', pods: '10' } } },
    { metadata: { name: 'q2', namespace: 'b' }, status: { hard: { 'requests.memory': '8Gi' }, used: { 'requests.memory': '7Gi' } } },
    { metadata: { name: 'q3', namespace: 'c' }, status: { hard: { 'requests.cpu': '10' }, used: { 'requests.cpu': '500m' } } },
  ]
  const v = quotaViews(quotas)
  assertEquals(v.map((q) => q.name), ['q1', 'q2', 'q3'])
  assertEquals(v[0].resources[0], { resource: 'pods', used: '10', hard: '10', pct: 100 })
  await withApi((c) => (c.path.endsWith('/resourcequotas') ? list(quotas) : list([])), async () => {
    const out = await call('quota_usage', { namespace: 'a' })
    assertEquals(out.atLimit, 1)
    assertEquals(out.nearLimit, 1)
  })
})

Deno.test('pvc_status reports stuck claims with their latest event', async () => {
  await withApi((c) => {
    if (c.path === '/api/v1/namespaces/data/persistentvolumeclaims') {
      return list([
        { metadata: { name: 'ok', namespace: 'data' }, spec: { storageClassName: 'do-block-storage' }, status: { phase: 'Bound', capacity: { storage: '10Gi' } } },
        { metadata: { name: 'stuck', namespace: 'data' }, spec: { storageClassName: 'fast', resources: { requests: { storage: '5Gi' } } }, status: { phase: 'Pending' } },
      ])
    }
    if (c.path === '/api/v1/namespaces/data/events') {
      assertStringIncludes(c.search.get('fieldSelector')!, 'involvedObject.name=stuck')
      return list([{ type: 'Warning', reason: 'ProvisioningFailed', message: 'storageclass "fast" not found', lastTimestamp: '2026-12-01T00:00:00Z' }])
    }
  }, async () => {
    const out = await call('pvc_status', { namespace: 'data' })
    assertEquals(out.phases, { Bound: 1, Pending: 1 })
    const p = (out.problems as Array<{ name: string; latestEvent: string }>)[0]
    assertEquals(p.name, 'stuck')
    assertStringIncludes(p.latestEvent, 'ProvisioningFailed')
  })
})

Deno.test('certificates: expired, then not ready, then soonest expiry', () => {
  const now = Date.parse('2026-12-06T00:00:00Z')
  const day = 86_400_000
  const iso = (d: number) => new Date(now + d * day).toISOString()
  const ready = { conditions: [{ type: 'Ready', status: 'True' }] }
  const s = summariseCertificates([
    { metadata: { name: 'later', namespace: 'a' }, status: { notAfter: iso(60), ...ready } },
    { metadata: { name: 'soon', namespace: 'a' }, status: { notAfter: iso(10), ...ready } },
    { metadata: { name: 'sooner', namespace: 'a' }, status: { notAfter: iso(3), ...ready } },
    { metadata: { name: 'broken', namespace: 'a' }, status: { notAfter: iso(80), conditions: [{ type: 'Ready', status: 'False', reason: 'Failed', message: 'ACME error, private_key=abcdef' }] } },
    { metadata: { name: 'gone', namespace: 'a' }, status: { notAfter: iso(-1), ...ready } },
  ], 21, now)
  assertEquals(s.certificates.map((c) => c.name), ['gone', 'broken', 'sooner', 'soon'])
  assertEquals([s.expired, s.expiring, s.notReady], [1, 2, 1])
  assertFalse(JSON.stringify(s).includes('abcdef'))
})

/* ─────────────────────────── platform resources ─────────────────────────── */

Deno.test('crossplane_status lists not-Ready composites with the failing condition, secrets scrubbed', async () => {
  await withApi((c) => {
    if (c.path === '/apis/apiextensions.crossplane.io/v1/compositeresourcedefinitions') {
      return list([{ spec: { group: 'platform.adhar.io', names: { kind: 'Database', plural: 'databases' }, scope: 'Namespaced', versions: [{ name: 'v1alpha1', served: true, referenceable: true }] } }])
    }
    if (c.path === '/apis/platform.adhar.io/v1alpha1/databases') {
      return list([
        { metadata: { name: 'good', namespace: 'shop' }, status: { conditions: [{ type: 'Ready', status: 'True' }, { type: 'Synced', status: 'True' }] } },
        {
          metadata: { name: 'bad', namespace: 'shop', creationTimestamp: '2026-12-01T00:00:00Z' },
          status: { conditions: [{ type: 'Ready', status: 'False', reason: 'ReconcileError' }, { type: 'Synced', status: 'False', reason: 'ReconcileError', message: 'cannot connect: postgres://admin:s3cr3t@db:5432 password=s3cr3t' }] },
        },
      ])
    }
  }, async () => {
    const out = await call('crossplane_status')
    assertEquals(out.instances, 2)
    const nr = out.notReady as Array<{ name: string; health: string; synced: string; message: string }>
    assertEquals(nr.length, 1)
    assertEquals(nr[0].name, 'bad')
    assertEquals(nr[0].health, 'degraded')
    assertStringIncludes(nr[0].synced, 'Synced=False')
    assertFalse(JSON.stringify(out).includes('s3cr3t'))
  })
})

Deno.test('crossplane_status reads every kind the cluster defines — 44 XRDs, none dropped', async () => {
  // 44 is what the live platform defines (2026-12-07); a fixed cap of 40 dropped
  // topics, traces, vectors and webhooks off the alphabetical tail.
  const names = Array.from({ length: 44 }, (_, i) => `Kind${String(i).padStart(2, '0')}`)
  const listed: string[] = []
  await withApi((c) => {
    if (c.path === '/apis/apiextensions.crossplane.io/v1/compositeresourcedefinitions') {
      return list(names.map((k) => ({ spec: { group: 'platform.adhar.io', names: { kind: k, plural: k.toLowerCase() + 's' }, scope: 'Namespaced', versions: [{ name: 'v1alpha1', served: true, referenceable: true }] } })))
    }
    const m = c.path.match(/^\/apis\/platform\.adhar\.io\/v1alpha1\/(kind\d+s)$/)
    if (m) {
      listed.push(m[1])
      return list([{ metadata: { name: 'x', namespace: 'shop' }, status: { conditions: [{ type: 'Ready', status: 'True' }] } }])
    }
  }, async () => {
    const out = await call('crossplane_status')
    assertEquals(out.kinds, 44)
    assertEquals(listed.length, 44)
    assertEquals(out.instances, 44)
    assertFalse('kindsTruncated' in out)
  })
})

Deno.test('crossplane_status kinds: all up to the ceiling, then a stated truncation', () => {
  assertEquals(xrKindsToRead([1, 2, 3]), { read: [1, 2, 3], skipped: 0 })
  const many = Array.from({ length: XR_KINDS_CEILING + 7 }, (_, i) => i)
  const r = xrKindsToRead(many)
  assertEquals(r.read.length, XR_KINDS_CEILING)
  assertEquals(r.skipped, 7)
  assert(XR_KINDS_CEILING >= 44, 'the ceiling must cover what the platform defines today')
})

Deno.test('crossplane_status falls back to API discovery when XRDs are not visible to the caller', async () => {
  await withApi((c) => {
    if (c.path.endsWith('/compositeresourcedefinitions')) return status(403)
    if (c.path === '/apis') return { groups: [{ name: 'platform.adhar.io', preferredVersion: { groupVersion: 'platform.adhar.io/v1alpha1', version: 'v1alpha1' } }, { name: 'apps', preferredVersion: { groupVersion: 'apps/v1' } }] }
    if (c.path === '/apis/platform.adhar.io/v1alpha1') return { resources: [{ name: 'databases', kind: 'Database', namespaced: true, verbs: ['get', 'list'] }, { name: 'databases/status', kind: 'Database', verbs: ['get'] }] }
    if (c.path === '/apis/platform.adhar.io/v1alpha1/namespaces/team-a/databases') return list([{ metadata: { name: 'd', namespace: 'team-a' }, status: { conditions: [{ type: 'Ready', status: 'Unknown', reason: 'Creating' }] } }])
  }, async () => {
    const out = await call('crossplane_status', { namespace: 'team-a' })
    assertStringIncludes(String(out.kindsFrom), 'discovery')
    assertEquals((out.notReady as Array<{ health: string }>)[0].health, 'progressing')
  })
})

Deno.test('autoscaling_status: at-max HPA flagged, KEDA HPA folded into its ScaledObject, trigger metadata never read', async () => {
  await withApi((c) => {
    if (c.path.endsWith('/horizontalpodautoscalers')) {
      return list([
        { metadata: { name: 'web', namespace: 'shop' }, spec: { minReplicas: 2, maxReplicas: 5, scaleTargetRef: { kind: 'Deployment', name: 'web' }, metrics: [{ type: 'Resource', resource: { name: 'cpu', target: { type: 'Utilization', averageUtilization: 70 } } }] }, status: { currentReplicas: 5, desiredReplicas: 5, currentMetrics: [{ type: 'Resource', resource: { name: 'cpu', current: { averageUtilization: 140 } } }], conditions: [{ type: 'ScalingLimited', status: 'True', reason: 'TooManyReplicas', message: 'the desired replica count is more than the maximum replica count' }] } },
        { metadata: { name: 'keda-hpa-worker', namespace: 'shop', ownerReferences: [{ kind: 'ScaledObject', name: 'worker' }] }, spec: { minReplicas: 1, maxReplicas: 10 }, status: { currentReplicas: 3 } },
      ])
    }
    if (c.path.endsWith('/scaledobjects')) {
      return list([{ metadata: { name: 'worker', namespace: 'shop' }, spec: { scaleTargetRef: { name: 'worker' }, maxReplicaCount: 10, triggers: [{ type: 'rabbitmq', metadata: { host: 'amqp://guest:topsecret@rabbit' } }] }, status: { hpaName: 'keda-hpa-worker', conditions: [{ type: 'Ready', status: 'True' }, { type: 'Active', status: 'True' }] } }])
    }
  }, async () => {
    const out = await call('autoscaling_status', { namespace: 'shop' })
    const hpas = out.hpas as Array<{ name: string; atMax: boolean; metrics: string[]; problems?: string[] }>
    assertEquals(hpas.map((h) => h.name), ['web'])
    assert(hpas[0].atMax)
    assertEquals(hpas[0].metrics, ['cpu: 140% / target 70%'])
    const sos = out.scaledObjects as Array<{ name: string; replicas: { current: number }; triggers: string[] }>
    assertEquals(sos[0].replicas.current, 3)
    assertEquals(sos[0].triggers, ['rabbitmq'])
    assertFalse(JSON.stringify(out).includes('topsecret'))
  })
})

Deno.test('backups: per-schedule last success, failures, storage locations', () => {
  const now = Date.parse('2026-12-06T12:00:00Z')
  const b = (name: string, phase: string, start: string, extra: Record<string, unknown> = {}) => ({
    metadata: { name, labels: { 'velero.io/schedule-name': 'daily' } },
    status: { phase, startTimestamp: start, completionTimestamp: start, ...extra },
  })
  const s = summariseBackups(
    [
      b('daily-1', 'Completed', '2026-12-05T02:00:00Z'),
      b('daily-2', 'PartiallyFailed', '2026-12-06T02:00:00Z', { errors: 3, failureReason: 'upload failed: secret_access_key=XYZ123' }),
    ],
    [{ metadata: { name: 'daily', namespace: 'adhar-system' }, spec: { schedule: '0 2 * * *' }, status: { phase: 'Enabled' } }],
    [{ metadata: { name: 'default' }, spec: { default: true, provider: 'aws' }, status: { phase: 'Unavailable', message: 'access denied' } }],
    now,
  )
  assertEquals(s.schedules[0].latest?.phase, 'PartiallyFailed')
  assertEquals((s.schedules[0] as { hoursSinceLastSuccess?: number }).hoursSinceLastSuccess, 34)
  assertEquals(s.schedules[0].failuresLastSevenDays, 1)
  assertEquals(s.recentFailures[0].name, 'daily-2')
  assertEquals(s.storageLocations?.[0].phase, 'Unavailable')
  assertFalse(JSON.stringify(s).includes('XYZ123'))
})

Deno.test('chaos results: failures first, Litmus JSON error reason unwrapped', () => {
  const s = summariseChaos([
    { metadata: { name: 'pass', creationTimestamp: '2026-12-05T00:00:00Z' }, status: { experimentStatus: { verdict: 'Pass', probeSuccessPercentage: '100' } } },
    { metadata: { name: 'err' }, status: { experimentStatus: { verdict: 'Error', errorOutput: { reason: JSON.stringify({ reason: 'helper pod is in Pending state', phase: 'ChaosInject' }) } } } },
    { metadata: { name: 'fail' }, status: { experimentStatus: { verdict: 'Fail', failStep: 'probe failed' }, probeStatuses: [{ name: 'http', type: 'httpProbe', status: { verdict: 'Failed' } }] } },
  ])
  assertEquals(s.items.map((i) => i.name), ['fail', 'err', 'pass'])
  assertEquals(s.items[1].error, 'helper pod is in Pending state (ChaosInject)')
  assertEquals(s.verdicts, { Pass: 1, Error: 1, Fail: 1 })
})

Deno.test('supply_chain_status: lists signature policies and admission denials', async () => {
  await withApi((c) => {
    if (c.path === '/apis/policies.kyverno.io/v1/imagevalidatingpolicies') {
      return list([{ metadata: { name: 'verify-supply-chain-images' }, spec: { validationActions: ['Deny'], matchImageReferences: [{ glob: 'harbor.example/library/*' }], evaluation: { background: { enabled: false } } } }])
    }
    if (c.path === '/apis/kyverno.io/v1/clusterpolicies') return list([{ metadata: { name: 'require-labels' }, spec: { rules: [{ name: 'x' }] } }])
    if (c.path === '/api/v1/events') {
      return list([
        { involvedObject: { kind: 'ReplicaSet', name: 'api-1', namespace: 'shop' }, reason: 'FailedCreate', message: 'admission webhook denied: verify-supply-chain-images: no matching signatures', lastTimestamp: '2026-12-05T00:00:00Z' },
        { involvedObject: { kind: 'Pod', name: 'x' }, reason: 'BackOff', message: 'Back-off restarting failed container' },
      ])
    }
  }, async () => {
    const out = await call('supply_chain_status')
    const pols = out.policies as Array<{ name: string; mode: string; images: string[]; backgroundScan?: boolean }>
    assertEquals(pols.length, 1)
    assertEquals(pols[0].mode, 'Deny')
    assertEquals(pols[0].backgroundScan, false)
    const denials = out.recentDenials as Array<{ object: string }>
    assertEquals(denials.map((d) => d.object), ['ReplicaSet/shop/api-1'])
  })
})

/* ─────────────────────────── bounds ─────────────────────────── */

Deno.test('paging stops at the cap and the result says it is partial', async () => {
  let page = 0
  await withApi(() => {
    page++
    return list(Array.from({ length: 500 }, (_, i) => ({ metadata: { name: `r${page}-${i}` }, status: { experimentStatus: { verdict: 'Pass' } } })), `tok${page}`)
  }, async (calls) => {
    const out = await call('chaos_results', { limit: 500 })
    assertEquals(out.results, 2000)
    assertEquals((out.items as unknown[]).length, 80)
    assertEquals(out.truncated, true)
    assertEquals(calls.length, 4)
    assertEquals(calls[1].search.get('continue'), 'tok1')
  })
})

/* ─────────────────────────── scrub ─────────────────────────── */

Deno.test('scrub removes credential-shaped text and keeps digests and paths', () => {
  const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----'
  assertEquals(scrub(`key ${pem} end`), 'key <redacted:pem> end')
  assertStringIncludes(scrub('token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123')!, '<redacted:jwt>')
  assertEquals(scrub('db password=hunter2 failed'), 'db password=<redacted> failed')
  assertEquals(scrub('API_KEY: "abc"'), 'API_KEY: <redacted>')
  assertEquals(scrub('https://bob:pa55@host/x'), 'https://<redacted>@host/x')
  // A long base64 blob, encoded at runtime for the same reason.
  assertStringIncludes(scrub(`blob ${btoa('ABCDEFGHIJKLMNOPQRSTUVWXYZ78901234567890')} here`)!, '<redacted:blob>')
  const digest = 'sha256:' + 'a1b2c3d4'.repeat(8)
  assertEquals(scrub(digest), digest)
  assertEquals(scrub('/usr/lib/python3/dist-packages/some_module/thing.py'), '/usr/lib/python3/dist-packages/some_module/thing.py')
  assertEquals(scrub('token expired'), 'token expired')
  assertEquals(scrub('x'.repeat(500), 50)!.length, 50)
})
