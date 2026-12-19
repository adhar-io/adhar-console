import { assert, assertEquals, assertFalse } from 'jsr:@std/assert@^1.0.0'
import {
  OBSERVABILITY_PLATFORM_TENANT,
  observabilityTenant,
  queryScoped,
  type ScopeContext,
  type ScopeDecision,
  scopeToolRequest,
} from './tool-scope.ts'

// The tool proxy called every tool with the console's own credential for ANY
// signed-in user (2026-11-29). These pin what a caller who is not platform
// staff may still do, tool by tool.

const MINE = new Set(['acme-dev', 'acme-prod'])

function ctx(over: Partial<ScopeContext> = {}): ScopeContext {
  return {
    org: 'acme',
    namespaces: () => Promise.resolve(MINE),
    argoProjects: () => Promise.resolve(new Set(['acme', 'acme-web'])),
    argoAppProject: (name) =>
      Promise.resolve(name.startsWith('acme-') ? 'acme' : name === 'ghost' ? null : 'globex'),
    harborProjects: new Set(['acme']),
    harborProjectName: (id) => Promise.resolve(id === '7' ? 'acme' : 'globex'),
    planeWorkspaces: new Set(['acme']),
    coderOwner: () => Promise.resolve('jane'),
    coderOwnerOf: (_kind, id) => Promise.resolve(id === 'mine' ? 'jane' : 'bob'),
    ...over,
  }
}

const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer

function req(method: string, url: string, body?: string, contentType?: string) {
  const u = new URL(url, 'http://x')
  return {
    method,
    path: u.pathname,
    params: u.searchParams,
    body: body === undefined ? undefined : enc(body),
    contentType: contentType ?? null,
  }
}

async function decide(
  tool: string,
  method: string,
  url: string,
  body?: string,
  contentType?: string,
  c = ctx(),
): Promise<ScopeDecision> {
  return await scopeToolRequest(tool, req(method, url, body, contentType), c)
}

const allowed = (d: ScopeDecision) => d.allow
const status = (d: ScopeDecision) => (d.allow ? 200 : d.status)

/* ── PromQL / LogQL ── */

Deno.test('scope: a query is scoped only when every selector names namespaces the caller can see', () => {
  const ok = (q: string, lang: 'promql' | 'logql' = 'promql') => queryScoped(q, MINE, lang).ok
  assert(ok('sum(rate(http_requests_total{namespace="acme-dev"}[5m])) by (pod)'))
  assert(ok('up{job="api", namespace=~"acme-dev|acme-prod"}'))
  assert(ok('rate(a{namespace="acme-dev"}[5m]) / on(pod) group_left b{namespace="acme-prod"}'))
  assert(ok('label_replace(up{namespace="acme-dev"}, "x", "$1", "pod", "(.*)")'))
  assert(ok('{namespace="acme-dev"} |= "error" | json | line_format "{{.msg}}"', 'logql'))
  assert(ok('sum by (level) (count_over_time({namespace="acme-dev", app="api"}[5m]))', 'logql'))
  assert(ok('vector(1)'))

  assertFalse(ok('up'), 'a bare metric spans every namespace')
  assertFalse(ok('sum(rate(http_requests_total[5m]))'))
  assertFalse(ok('up{namespace="globex-prod"}'))
  assertFalse(ok('up{namespace=~".+"}'))
  assertFalse(ok('up{namespace=~"acme-dev|globex-prod"}'))
  assertFalse(ok('up{namespace!="kube-system"}'), 'a negative matcher does not scope')
  assertFalse(ok('up{namespace="acme-dev"} or up'), 'the second operand is unscoped')
  assertFalse(ok('up{namespace="acme-dev"} or {__name__="up"}'))
  assertFalse(ok('{app="api"}', 'logql'))
  assertFalse(ok('{namespace="acme-dev"} or {namespace="globex"}', 'logql'))
  assertFalse(ok('up{namespace="acme-dev"'), 'unbalanced')
  assertFalse(ok('up{namespace="acme-dev", "x"}'), 'unreadable matcher')
})

Deno.test('scope: Prometheus queries, series and label values are validated; alerts are filtered', async () => {
  assert(
    allowed(
      await decide(
        'prometheus',
        'GET',
        '/api/v1/query_range?query=' + encodeURIComponent('up{namespace="acme-dev"}'),
      ),
    ),
  )
  assertEquals(status(await decide('prometheus', 'GET', '/api/v1/query?query=up')), 403)
  // A form POST is validated too, URL and body both.
  assertEquals(
    status(
      await decide(
        'prometheus',
        'POST',
        '/api/v1/query?query=' + encodeURIComponent('up{namespace="acme-dev"}'),
        'query=up',
        'application/x-www-form-urlencoded',
      ),
    ),
    403,
  )
  assertEquals(
    status(
      await decide('prometheus', 'POST', '/api/v1/query', '{"query":"up"}', 'application/json'),
    ),
    403,
  )
  assertEquals(status(await decide('prometheus', 'GET', '/api/v1/series')), 403)
  assertEquals(status(await decide('prometheus', 'GET', '/api/v1/label/pod/values')), 403)
  assert(allowed(await decide('prometheus', 'GET', '/api/v1/label/__name__/values')))
  assertEquals(status(await decide('prometheus', 'GET', '/api/v1/rules')), 403)
  assertEquals(status(await decide('prometheus', 'GET', '/api/v1/targets')), 403)
  // Mimir's Prometheus API is the same API under /prometheus.
  assertEquals(status(await decide('mimir', 'GET', '/prometheus/api/v1/query?query=up')), 403)
  assertEquals(status(await decide('mimir', 'POST', '/api/v1/push', 'x')), 403)

  const d = await decide('prometheus', 'GET', '/api/v1/alerts')
  assert(d.allow && d.filter)
  const out = d.filter({
    status: 'success',
    data: {
      alerts: [{ labels: { namespace: 'acme-dev' } }, { labels: { namespace: 'globex' } }, {
        labels: {},
      }],
    },
  }) as {
    data: { alerts: unknown[] }
  }
  assertEquals(out.data.alerts, [{ labels: { namespace: 'acme-dev' } }])
})

Deno.test('scope: Loki needs a scoped stream selector; Tempo is refused', async () => {
  assert(
    allowed(
      await decide(
        'loki',
        'GET',
        '/loki/api/v1/query_range?query=' + encodeURIComponent('{namespace="acme-dev"}'),
      ),
    ),
  )
  assertEquals(
    status(
      await decide(
        'loki',
        'GET',
        '/loki/api/v1/query_range?query=' + encodeURIComponent('{app="x"}'),
      ),
    ),
    403,
  )
  assertEquals(status(await decide('loki', 'GET', '/loki/api/v1/label/pod/values')), 403)
  assertEquals(
    status(await decide('loki', 'POST', '/loki/api/v1/push', '{}', 'application/json')),
    403,
  )
  assertEquals(status(await decide('tempo', 'GET', '/api/search')), 403)
  assertEquals(status(await decide('tempo', 'GET', '/api/traces/abc')), 403)
})

/* ── Argo CD ── */

Deno.test("scope: Argo CD shows and syncs only the organisation's applications", async () => {
  const list = await decide('argocd', 'GET', '/api/v1/applications')
  assert(list.allow && list.filter)
  const items = (list.filter({
    items: [{ spec: { project: 'acme' } }, { spec: { project: 'globex' } }, { spec: {} }],
  }) as { items: unknown[] }).items
  assertEquals(items, [{ spec: { project: 'acme' } }])

  assert(allowed(await decide('argocd', 'GET', '/api/v1/applications/acme-api/resource-tree')))
  assertEquals(status(await decide('argocd', 'GET', '/api/v1/applications/globex-billing')), 404)
  assertEquals(status(await decide('argocd', 'GET', '/api/v1/applications/ghost')), 404)
  assert(allowed(await decide('argocd', 'POST', '/api/v1/applications/acme-api/sync', '{}')))
  assertEquals(
    status(await decide('argocd', 'POST', '/api/v1/applications/globex-billing/sync', '{}')),
    404,
  )
  assertEquals(
    status(
      await decide(
        'argocd',
        'POST',
        '/api/v1/applications/acme-api/sync',
        '{"manifests":["kind: ClusterRole"]}',
      ),
    ),
    403,
  )
  assert(allowed(await decide('argocd', 'DELETE', '/api/v1/applications/acme-api/operation')))
  assertEquals(status(await decide('argocd', 'DELETE', '/api/v1/applications/acme-api')), 403)
  assertEquals(status(await decide('argocd', 'PUT', '/api/v1/applications/acme-api', '{}')), 403)
  assertEquals(
    status(await decide('argocd', 'POST', '/api/v1/applications/acme-api/resource/actions', '{}')),
    403,
  )
  assertEquals(status(await decide('argocd', 'GET', '/api/v1/repositories')), 403)
  assertEquals(status(await decide('argocd', 'GET', '/api/v1/stream/applications')), 403)
  assertEquals(status(await decide('argocd', 'POST', '/api/v1/session', '{}')), 403)
  assertEquals(status(await decide('argocd', 'GET', '/api/v1/projects/globex')), 404)
  // Projects that cannot be read are not "none": the request waits, it is not widened.
  assertEquals(
    status(
      await decide(
        'argocd',
        'GET',
        '/api/v1/applications',
        undefined,
        undefined,
        ctx({ argoProjects: () => Promise.resolve(null) }),
      ),
    ),
    503,
  )
})

/* ── Harbor / Nexus / Grafana / Plane / Strapi / OpenCost / Coder / the rest ── */

Deno.test("scope: Harbor is read-only and limited to the organisation's project", async () => {
  const projects = await decide('harbor', 'GET', '/api/v2.0/projects?page_size=100')
  assert(projects.allow && projects.filter)
  assertEquals(projects.filter([{ name: 'acme' }, { name: 'globex' }]), [{ name: 'acme' }])
  const repos = await decide('harbor', 'GET', '/api/v2.0/repositories')
  assert(repos.allow && repos.filter)
  assertEquals(
    repos.filter([{ name: 'acme/api' }, { name: 'globex/billing' }, { name: 'acmex/x' }]),
    [{ name: 'acme/api' }],
  )
  assert(allowed(await decide('harbor', 'GET', '/api/v2.0/projects/acme/repositories')))
  assert(allowed(await decide('harbor', 'GET', '/api/v2.0/projects/7/summary')))
  assertEquals(
    status(await decide('harbor', 'GET', '/api/v2.0/projects/globex/repositories')),
    404,
  )
  assertEquals(status(await decide('harbor', 'GET', '/api/v2.0/projects/9/summary')), 404)
  assertEquals(
    status(await decide('harbor', 'DELETE', '/api/v2.0/projects/acme/repositories/api')),
    403,
  )
  assertEquals(status(await decide('harbor', 'POST', '/api/v2.0/users', '{}')), 403)
  assertEquals(status(await decide('harbor', 'GET', '/api/v2.0/users')), 403)
})

Deno.test('scope: Nexus and Strapi are read-only; Grafana offers dashboards, never data sources', async () => {
  assert(allowed(await decide('nexus', 'GET', '/service/rest/v1/status/check')))
  assertEquals(status(await decide('nexus', 'GET', '/service/rest/v1/security/users')), 403)
  assertEquals(status(await decide('nexus', 'DELETE', '/service/rest/v1/components/x')), 403)
  assert(allowed(await decide('strapi', 'GET', '/api/articles')))
  assertEquals(status(await decide('strapi', 'GET', '/api/users')), 403)
  assertEquals(status(await decide('strapi', 'PUT', '/api/articles/1', '{}')), 403)
  assert(allowed(await decide('grafana', 'GET', '/api/search')))
  assert(allowed(await decide('lgtm', 'GET', '/api/dashboards/uid/abc')))
  assertEquals(
    status(await decide('lgtm', 'GET', '/api/datasources/proxy/uid/mimir/api/v1/query')),
    403,
  )
  assertEquals(status(await decide('grafana', 'POST', '/api/ds/query', '{}')), 403)
  assertEquals(status(await decide('grafana', 'GET', '/api/users')), 403)
})

Deno.test("scope: Nexus shows the shared repositories and the organisation's own, by name and in every answer", async () => {
  const v1 = '/service/rest/v1'
  for (const p of ['components?repository=acme.npm-hosted', 'search?repository=maven-hosted', 'search/assets?q=x', 'repositories', 'repositories/nuget.org-proxy', 'assets?repository=']) {
    assert(allowed(await decide('nexus', 'GET', `${v1}/${p}`)), p)
  }
  for (
    const p of [
      'components?repository=globex.npm-hosted',
      'components?repository=acme.npm-hosted&repository=globex.npm-hosted',
      'search?repository=acme-corp.npm-hosted',
      'repositories/globex.npm-hosted',
      'repositories/globex%2Enpm-hosted',
    ]
  ) assertEquals(status(await decide('nexus', 'GET', `${v1}/${p}`)), 404, p)
  for (const p of ['search/assets/download?repository=acme.npm-hosted', 'repositories/npm/hosted/globex.npm-hosted', 'repositorySettings', 'componentsx']) {
    assertEquals(status(await decide('nexus', 'GET', `${v1}/${p}`)), 403, p)
  }

  const answer = async (p: string, body: unknown, over: Partial<ScopeContext> = {}) => {
    const d = await decide('nexus', 'GET', `${v1}/${p}`, undefined, undefined, ctx(over))
    assert(d.allow && d.filter, `${p} must be narrowed`)
    return d.filter(body)
  }
  const named = (...n: string[]) => n.map((name) => ({ name }))
  assertEquals(await answer('repositories', named('npm-hosted', 'acme.npm-hosted', 'globex.npm-hosted', 'nuget.org-proxy', 'acme-corp.x')), named('npm-hosted', 'acme.npm-hosted', 'nuget.org-proxy'))
  assertEquals(await answer('repositories', named('npm-hosted', 'acme.npm-hosted'), { org: null }), named('npm-hosted'))
  assertEquals(await answer('search?q=x', { items: [{ repository: 'globex.npm-hosted' }, { repository: 'acme.npm-hosted' }, {}], continuationToken: 't' }), {
    items: [{ repository: 'acme.npm-hosted' }],
    continuationToken: 't',
  })
  assertEquals(await answer('components/abc', { id: 'abc', repository: 'globex.npm-hosted' }), {})
  assertEquals(await answer('components/abc', { id: 'abc', repository: 'acme.npm-hosted' }), { id: 'abc', repository: 'acme.npm-hosted' })
  assertEquals(await answer('repositories/npm-hosted', { name: 'npm-hosted' }), { name: 'npm-hosted' })
})

Deno.test("scope: Plane is the organisation's workspace; OpenCost is costs by the caller's namespaces", async () => {
  assert(allowed(await decide('plane', 'GET', '/api/v1/workspaces/acme/projects/')))
  assertEquals(status(await decide('plane', 'GET', '/api/v1/workspaces/globex/projects/')), 404)
  assertEquals(status(await decide('plane', 'GET', '/api/v1/workspaces//globex/projects/')), 404)
  assertEquals(status(await decide('plane', 'GET', '/api/instances/')), 403)

  assertEquals(
    status(await decide('opencost', 'GET', '/allocation/compute?window=7d&aggregate=pod')),
    403,
  )
  const cost = await decide('opencost', 'GET', '/allocation/compute?window=7d&aggregate=namespace')
  assert(cost.allow && cost.filter)
  assertEquals(
    cost.filter({
      code: 200,
      data: [{ 'acme-dev': { totalCost: 1 }, 'globex': { totalCost: 9 }, __idle__: {} }],
    }),
    {
      code: 200,
      data: [{ 'acme-dev': { totalCost: 1 } }],
    },
  )
})

Deno.test("scope: Coder is the caller's own workspaces", async () => {
  const list = await decide('coder', 'GET', '/api/v2/workspaces?limit=200')
  assert(list.allow && list.filter)
  assertEquals(
    list.filter({ workspaces: [{ owner_name: 'jane' }, { owner_name: 'bob' }], count: 2 }),
    { workspaces: [{ owner_name: 'jane' }], count: 1 },
  )
  assert(allowed(await decide('coder', 'PUT', '/api/v2/workspaces/mine/ttl', '{}')))
  assertEquals(
    status(await decide('coder', 'POST', '/api/v2/workspaces/theirs/builds', '{}')),
    404,
  )
  assert(
    allowed(
      await decide('coder', 'POST', '/api/v2/organizations/o1/members/jane/workspaces', '{}'),
    ),
  )
  assertEquals(
    status(await decide('coder', 'POST', '/api/v2/organizations/o1/members/bob/workspaces', '{}')),
    403,
  )
  assertEquals(status(await decide('coder', 'GET', '/api/v2/users')), 403)
  assertEquals(status(await decide('coder', 'GET', '/api/v2/users/me')), 403)
  assert(allowed(await decide('coder', 'GET', '/api/v2/templates')))
})

Deno.test('scope: tools with an install-wide credential and no per-organisation view are refused', async () => {
  for (
    const tool of [
      'metabase',
      'posthog',
      'airbyte',
      'tekton',
      'falco',
      'trivy',
      'vault',
      'minio',
      'iceberg',
      'argo-rollouts',
      'kafka-ui',
      'opensearch',
    ]
  ) {
    const d = await decide(tool, 'GET', '/api/anything')
    assertEquals(status(d), 403, tool)
    assert(!d.allow && d.error === 'requires_platform_staff', tool)
  }
})

/* ── the proxy applies the decision ── */

Deno.test('proxy: a non-staff caller is held to the scope and filtered answers are narrowed on the wire', async () => {
  const { withProxyHarness } = await import('./proxy_harness_test_util.ts')
  await withProxyHarness(async (h) => {
    // Refused outright: never reaches the upstream.
    const mb = await h.call('metabase', 'api/card', { groups: ['org-acme'] })
    assertEquals(mb.status, 403)
    assertEquals(h.upstreamCalls('metabase.test').length, 0)

    // Argo CD list: the upstream answers with everyone's, the caller gets theirs.
    h.answer('argocd.test/api/v1/applications', {
      items: [{ metadata: { name: 'acme-api' }, spec: { project: 'acme' } }, {
        metadata: { name: 'globex-billing' },
        spec: { project: 'globex' },
      }],
    })
    const apps = await h.call('argocd', 'api/v1/applications', { groups: ['org-acme'] }, ctx())
    assertEquals(apps.status, 200)
    assertEquals(
      ((await apps.json()) as { items: Array<{ metadata: { name: string } }> }).items.map((a) =>
        a.metadata.name
      ),
      ['acme-api'],
    )

    // Platform staff keep the whole answer.
    const all = await h.call(
      'argocd',
      'api/v1/applications',
      { groups: ['platform-admin'] },
      ctx(),
    )
    assertEquals(((await all.json()) as { items: unknown[] }).items.length, 2)
    const mbStaff = await h.call('metabase', 'api/card', { groups: ['platform-engineer'] })
    assertEquals(mbStaff.status, 200)
  })
})

Deno.test("proxy: a member's Gitea read goes out as the member (Sudo); platform staff read as the console", async () => {
  const { withProxyHarness } = await import('./proxy_harness_test_util.ts')
  const { invalidateGiteaIdentity } = await import('./gitea-sudo.ts')
  await withProxyHarness(async (h) => {
    invalidateGiteaIdentity()
    const member = await h.call('gitea', 'api/v1/repos/globex/private/contents/README.md', {
      groups: ['org-acme'],
      email: 'jane@acme.io',
    })
    assertEquals(member.status, 200)
    const sent = h.upstreamCalls('gitea.test').filter((c) =>
      c.url.includes('/repos/globex/private')
    )
    assertEquals(sent.length, 1)
    assertEquals(sent[0].headers.get('sudo'), 'jane')

    await h.call('gitea', 'api/v1/repos/globex/private/contents/README.md', {
      groups: ['platform-admin'],
      email: 'ops@adhar.io',
    })
    const staff = h.upstreamCalls('gitea.test').filter((c) =>
      c.url.includes('/repos/globex/private')
    )
    assertEquals(staff.length, 2)
    assertEquals(staff[1].headers.get('sudo'), null)
  })
})

/* ── observability tenants (adhar design 0030) ── */

Deno.test('tenants: a member reads their organisation\'s tenant; staff read every tenant and the legacy one', () => {
  const orgs = ['globex', 'acme', 'acme', 'adhar', 'anonymous', 'evil|globex', 'Bad']
  assertEquals(observabilityTenant({ staff: false, org: 'acme' }, orgs, 'anonymous'), 'acme')
  // No organisation, or one that could smuggle a federated id: no tenant.
  assertEquals(observabilityTenant({ staff: false, org: null }, orgs, 'anonymous'), null)
  assertEquals(observabilityTenant({ staff: false, org: 'acme|globex' }, orgs, 'anonymous'), null)
  assertEquals(
    observabilityTenant({ staff: true, org: null }, orgs, 'anonymous'),
    `${OBSERVABILITY_PLATFORM_TENANT}|anonymous|acme|globex`,
  )
  assertEquals(observabilityTenant({ staff: true, org: 'acme' }, [], 'fake'), 'adhar|fake')
})

Deno.test('tenants: Mimir also scopes by k8s_namespace_name (OTLP series); Prometheus and Loki do not', async () => {
  const otlp = encodeURIComponent('sum(rate(http_server_requests_total{k8s_namespace_name="acme-dev"}[5m]))')
  assert(allowed(await decide('mimir', 'GET', `/prometheus/api/v1/query?query=${otlp}`)))
  // Still only the caller's namespaces.
  const other = encodeURIComponent('up{k8s_namespace_name="globex-dev"}')
  assertEquals(status(await decide('mimir', 'GET', `/prometheus/api/v1/query?query=${other}`)), 403)
  // Prometheus has no tenants: there only `namespace` scopes.
  assertEquals(status(await decide('prometheus', 'GET', `/api/v1/query?query=${otlp}`)), 403)
  assertFalse(
    queryScoped('{k8s_namespace_name="acme-dev"}', MINE, 'logql').ok,
    'a Loki stream selector must name `namespace`',
  )
  const d = await decide('mimir', 'GET', '/prometheus/api/v1/alerts')
  assert(d.allow && d.filter)
  const out = d.filter({
    data: {
      alerts: [
        { labels: { k8s_namespace_name: 'acme-dev' } },
        { labels: { k8s_namespace_name: 'globex-dev' } },
        { labels: { namespace: 'acme-prod' } },
      ],
    },
  }) as { data: { alerts: unknown[] } }
  assertEquals(out.data.alerts, [{ labels: { k8s_namespace_name: 'acme-dev' } }, { labels: { namespace: 'acme-prod' } }])
})
