import { assert, assertEquals, assertFalse, assertStringIncludes } from 'jsr:@std/assert@1'
import {
  apisixRouteFor,
  apisixTrafficQueries,
  basePathOf,
  gatewayHost,
  gatewayOrigin,
  gatewayPathFor,
  isSpringCloudGateway,
  KEYCLOAK_PLUGIN_CONFIG,
  labelValue,
  parseApisixRoute,
  pathCovers,
  PLATFORM_NAMESPACE,
  promScalar,
  readTraffic,
  type PublishInput,
  resolvePlaceholders,
  routeNameFor,
  routesForSpec,
  ruleUrl,
  scgPathCovers,
  scgRoutesForSpec,
  scgRoutesFromConfig,
  scgTrafficQueries,
  SPEC_LABEL,
} from './gateway.ts'
import type { OpenApiDoc } from './openapi.ts'
import type { KubeObject } from './gateway.ts'

const INPUT: PublishInput = {
  specId: 'spec_01HXYZ',
  specName: 'Orders API',
  namespace: 'shop-dev',
  service: 'orders',
  port: 8080,
  basePath: '/orders',
  host: 'api.adhar.localtest.me',
  auth: true,
  stripPrefix: true,
}

// deno-lint-ignore no-explicit-any
const rule0 = (o: KubeObject): any => (o as any).spec.http[0]

Deno.test('a published spec is an ApisixRoute the controller will pick up', () => {
  const o = apisixRouteFor(INPUT)
  assertEquals(o.apiVersion, 'apisix.apache.org/v2')
  assertEquals(o.kind, 'ApisixRoute')
  assertEquals(o.metadata.name, 'orders-api')
  assertEquals(o.metadata.namespace, 'shop-dev')
  assertEquals(o.metadata.labels?.[SPEC_LABEL], 'spec_01HXYZ')
  // deno-lint-ignore no-explicit-any
  assertEquals((o as any).spec.ingressClassName, 'apisix')
  const r = rule0(o)
  assertEquals(r.match.hosts, ['api.adhar.localtest.me'])
  assertEquals(r.match.paths, ['/shop-dev/orders', '/shop-dev/orders/*'])
  assertEquals(r.backends, [{ serviceName: 'orders', servicePort: 8080 }])
})

Deno.test('authentication uses the platform keycloak-jwt plugin config, never an inline secret', () => {
  const r = rule0(apisixRouteFor(INPUT))
  assertEquals(r.plugin_config_name, KEYCLOAK_PLUGIN_CONFIG)
  assertEquals(r.plugin_config_namespace, PLATFORM_NAMESPACE)
  assertFalse(JSON.stringify(r).includes('client_secret'))
  const open = rule0(apisixRouteFor({ ...INPUT, auth: false }))
  assertEquals(open.plugin_config_name, undefined)
})

Deno.test('strip prefix rewrites the path and records the prefix', () => {
  const r = rule0(apisixRouteFor(INPUT))
  assertEquals(r.plugins[0].name, 'proxy-rewrite')
  assertEquals(r.plugins[0].config.regex_uri, ['^/shop-dev/orders/?(.*)', '/$1'])
  assertEquals(r.plugins[0].config.headers.set['X-Forwarded-Prefix'], '/shop-dev/orders')
  const dotted = rule0(apisixRouteFor({ ...INPUT, basePath: '/v1.2' }))
  assertEquals(dotted.plugins[0].config.regex_uri[0], '^/shop-dev/v1\\.2/?(.*)')
})

Deno.test('without strip prefix only the namespace prefix is removed: the service keeps its base path', () => {
  const r = rule0(apisixRouteFor({ ...INPUT, stripPrefix: false }))
  assertEquals(r.match.paths, ['/shop-dev/orders', '/shop-dev/orders/*'])
  assertEquals(r.plugins[0].config.regex_uri, ['^/shop-dev/?(.*)', '/$1'])
  assertEquals(r.plugins[0].config.headers.set['X-Forwarded-Prefix'], '/shop-dev')
})

Deno.test('a root API is published under its namespace, never as the whole host', () => {
  const r = rule0(apisixRouteFor({ ...INPUT, basePath: '' }))
  assertEquals(r.match.paths, ['/shop-dev', '/shop-dev/*'])
  assertEquals(r.plugins[0].config.regex_uri, ['^/shop-dev/?(.*)', '/$1'])
})

Deno.test('every published path is one the platform admits: /<namespace> or below /<namespace>/', () => {
  for (const basePath of ['', '/', '/orders', 'orders', '/orders/', '/v1.2/items']) {
    for (const stripPrefix of [true, false]) {
      const r = rule0(apisixRouteFor({ ...INPUT, basePath, stripPrefix }))
      for (const p of r.match.paths as string[]) {
        assert(p === '/shop-dev' || p.startsWith('/shop-dev/'), `${basePath}: ${p}`)
        assertFalse(p.includes('//'), `${basePath}: ${p}`)
      }
    }
  }
  assertEquals(gatewayPathFor('shop-dev', 'orders'), '/shop-dev/orders')
  assertEquals(gatewayPathFor('shop-dev', '/'), '/shop-dev')
})

Deno.test('names are DNS labels and label values are valid', () => {
  assertEquals(routeNameFor('  My  Orders__API!! '), 'my-orders-api')
  assertEquals(routeNameFor('x'.repeat(80)).length, 63)
  assertEquals(routeNameFor('***'), 'api')
  assertEquals(labelValue('-a b/c-'), 'a-b-c')
  assert(labelValue('y'.repeat(90)).length <= 63)
})

Deno.test('base path comes from the server URL, else the common path prefix', () => {
  assertEquals(basePathOf({ servers: [{ url: 'https://x.example/orders/' }], paths: {} } as unknown as OpenApiDoc), '/orders')
  assertEquals(basePathOf({ servers: [{ url: '/api/v1' }] } as unknown as OpenApiDoc), '/api/v1')
  assertEquals(basePathOf({ paths: { '/shop/orders': {}, '/shop/orders/{id}': {}, '/shop/carts': {} } } as unknown as OpenApiDoc), '/shop')
  assertEquals(basePathOf({ paths: { '/orders/{id}': {} } } as unknown as OpenApiDoc), '/orders')
  assertEquals(basePathOf({ paths: { '/a': {}, '/b': {} } } as unknown as OpenApiDoc), '')
  assertEquals(basePathOf(null), '')
})

const LIVE = {
  apiVersion: 'apisix.apache.org/v2',
  kind: 'ApisixRoute',
  metadata: { name: 'orders-api', namespace: 'shop-dev', labels: { [SPEC_LABEL]: 'spec_01HXYZ' } },
  spec: {
    ingressClassName: 'apisix',
    http: [
      {
        name: 'api',
        match: { hosts: ['api.example'], paths: ['/orders/*'] },
        backends: [{ serviceName: 'orders', servicePort: 8080 }],
        plugin_config_name: 'keycloak-jwt',
        plugin_config_namespace: 'adhar-system',
        plugins: [{ name: 'proxy-rewrite', enable: true }, { name: 'limit-count', enable: false }],
      },
    ],
  },
  status: { conditions: [{ type: 'Accepted', status: 'True' }] },
} as unknown as KubeObject

Deno.test('reading a route: rules, auth, metric name and status', () => {
  const g = parseApisixRoute(LIVE)
  assertEquals(g.specId, 'spec_01HXYZ')
  assertEquals(g.state, 'accepted')
  const r = g.rules[0]
  assertEquals(r.auth, 'keycloak')
  assertEquals(r.plugins, ['proxy-rewrite'])
  assertEquals(r.backends, [{ service: 'orders', port: '8080' }])
  // aic ComposeRouteName: <namespace>_<name>_<rule>
  assertEquals(r.metricRoute, 'shop-dev_orders-api_api')
})

Deno.test('auth is classified from what the route actually enforces', () => {
  // deno-lint-ignore no-explicit-any
  const withRule = (patch: Record<string, unknown>) => parseApisixRoute({ ...LIVE, spec: { http: [{ name: 'r', ...patch }] } } as any).rules[0].auth
  assertEquals(withRule({}), 'none')
  assertEquals(withRule({ plugin_config_name: 'keycloak-jwt' }), 'none', 'a same-named config in the team namespace is not the platform one')
  assertEquals(withRule({ plugins: [{ name: 'openid-connect', enable: true }] }), 'oidc')
  assertEquals(withRule({ plugins: [{ name: 'openid-connect', enable: false }] }), 'none')
  assertEquals(withRule({ plugins: [{ name: 'key-auth', enable: true }] }), 'other-auth')
  assertEquals(withRule({ authentication: { enable: true, type: 'jwtAuth' } }), 'other-auth')
})

Deno.test('route status: refused and pending', () => {
  // deno-lint-ignore no-explicit-any
  const refused = parseApisixRoute({ ...LIVE, status: { conditions: [{ type: 'Accepted', status: 'False', message: 'no backend' }] } } as any)
  assertEquals(refused.state, 'refused')
  assertEquals(refused.message, 'no backend')
  // deno-lint-ignore no-explicit-any
  assertEquals(parseApisixRoute({ ...LIVE, status: undefined } as any).state, 'pending')
  // only the Accepted condition decides, wherever it sits
  // deno-lint-ignore no-explicit-any
  const ordered = parseApisixRoute({ ...LIVE, status: { conditions: [{ type: 'Synced', status: 'True' }, { type: 'Accepted', status: 'False' }] } } as any)
  assertEquals(ordered.state, 'refused')
  // deno-lint-ignore no-explicit-any
  assertEquals(parseApisixRoute({ ...LIVE, status: { conditions: [{ type: 'Synced', status: 'True' }] } } as any).state, 'pending')
})

Deno.test('routes for a spec: by label, else by path for hand-written routes', () => {
  const labelled = parseApisixRoute(LIVE)
  // deno-lint-ignore no-explicit-any
  const other = parseApisixRoute({ ...LIVE, metadata: { name: 'x', namespace: 'a', labels: { [SPEC_LABEL]: 'other' } } } as any)
  // deno-lint-ignore no-explicit-any
  const hand = parseApisixRoute({ ...LIVE, metadata: { name: 'kit', namespace: 'b' } } as any)
  const all = [labelled, other, hand]
  assertEquals(routesForSpec(all, 'spec_01HXYZ', '/orders').map((r) => r.name), ['orders-api', 'kit'])
  assertEquals(routesForSpec(all, 'spec_01HXYZ', '').map((r) => r.name), ['orders-api'])
  assertEquals(routesForSpec(all, 'nope', '/carts').map((r) => r.name), [])
  // a kit route under its namespace (/b/orders/*) serves the spec's /orders
  // deno-lint-ignore no-explicit-any
  const kit = parseApisixRoute({ ...LIVE, metadata: { name: 'kit-scoped', namespace: 'b' }, spec: { http: [{ name: 'r', match: { paths: ['/b/orders/*'] } }] } } as any)
  assertEquals(routesForSpec([kit], 'spec_01HXYZ', '/orders').map((r) => r.name), ['kit-scoped'])
  assertEquals(routesForSpec([kit], 'spec_01HXYZ', '/carts').map((r) => r.name), [])
})

Deno.test('APISIX path matching', () => {
  assert(pathCovers('/orders/*', '/orders'))
  assert(pathCovers('/orders/*', '/orders/v1'))
  assertFalse(pathCovers('/orders/*', '/ordersx'))
  assert(pathCovers('/*', '/anything'))
  assert(pathCovers('/orders', '/orders/'))
  assertFalse(pathCovers('/orders', '/carts'))
})

Deno.test('gateway origin follows the console host, port included', () => {
  assertEquals(gatewayOrigin({ protocol: 'https:', host: 'console.adhar.localtest.me:8443' }), 'https://api.adhar.localtest.me:8443')
  assertEquals(gatewayOrigin({ protocol: 'https:', host: 'console.x.io' }, 'platform.example.com'), 'https://api.platform.example.com')
  assertEquals(gatewayHost('https://api.adhar.localtest.me:8443'), 'api.adhar.localtest.me')
  assertEquals(ruleUrl('https://api.h', { paths: ['/orders/*'] }), 'https://api.h/orders')
})

Deno.test('APISIX traffic queries read only exported series, scoped to the route label', () => {
  const q = apisixTrafficQueries(['shop-dev_orders-api_api'])
  for (const v of Object.values(q)) {
    const names = [...v.matchAll(/\b([a-z_]+)\{/g)].map((m) => m[1])
    for (const n of names) assert(['apisix_http_status', 'apisix_http_latency_bucket'].includes(n), `${n} is not exported by APISIX`)
    assertStringIncludes(v, 'route=~"shop-dev_orders-api_api"')
  }
  assertStringIncludes(q.errorRatio, 'code=~"5.."')
  assertStringIncludes(q.p95, 'type="request"')
  assertStringIncludes(q.p99, 'histogram_quantile(0.99')
  // regex metacharacters in a route name cannot widen the match
  assertStringIncludes(apisixTrafficQueries(['a.b']).rps, 'route=~"a\\.b"')
})

const SCG_YAML = `spring:
  application:
    name: edge
  cloud:
    gateway:
      server:
        webflux:
          routes:
            - id: upstream
              uri: \${UPSTREAM_URL:http://orders.shop-dev.svc.cluster.local}
              predicates:
                - Path=/orders,/orders/**
              filters:
                - name: CircuitBreaker
                  args:
                    name: upstream
                - RewritePath=/orders/?(?<segment>.*), /$\\{segment}
            - id: carts
              uri: http://carts
              predicates:
                - name: Path
                  args:
                    patterns: /carts/**
                - Host=shop.example
management:
  endpoints:
    web:
      exposure:
        include: health,gateway
---
spring:
  config:
    activate:
      on-profile: local
  cloud:
    gateway:
      routes:
        - id: legacy
          uri: http://legacy
          predicates:
            - Path=/legacy/**
`

Deno.test('Spring Cloud Gateway routes are read from application.yaml, every document', () => {
  const routes = scgRoutesFromConfig(SCG_YAML)
  assertEquals(routes.map((r) => r.id), ['upstream', 'carts', 'legacy'])
  assertEquals(routes[0].uri, 'http://orders.shop-dev.svc.cluster.local')
  assertEquals(routes[0].paths, ['/orders', '/orders/**'])
  assertEquals(routes[0].filters, ['CircuitBreaker', 'RewritePath'])
  assertEquals(routes[1].paths, ['/carts/**'])
  assertEquals(routes[1].hosts, ['shop.example'])
  assertEquals(scgRoutesFromConfig('not: [valid'), [])
})

Deno.test('Spring placeholders resolve to their defaults', () => {
  assertEquals(resolvePlaceholders('${A:${B:http://x}}'), 'http://x')
  assertEquals(resolvePlaceholders('${A}'), '${A}')
})

Deno.test('Spring path patterns link a spec to its routes', () => {
  assert(scgPathCovers('/orders/**', '/orders'))
  assert(scgPathCovers('/orders/**', '/orders/v1'))
  assertFalse(scgPathCovers('/orders/**', '/ordersx'))
  assert(scgPathCovers('/**', '/x'))
  const routes = scgRoutesFromConfig(SCG_YAML)
  assertEquals(scgRoutesForSpec(routes, '/orders').map((r) => r.id), ['upstream'])
  assertEquals(scgRoutesForSpec(routes, ''), [])
})

Deno.test('Spring Cloud Gateway queries use its own timer and the PodMonitor job', () => {
  const q = scgTrafficQueries('edge', 'upstream')
  assertStringIncludes(q.rps, 'spring_cloud_gateway_requests_seconds_count{job=~"[^/]+/edge",routeId="upstream"}')
  assertStringIncludes(q.errorRatio, 'outcome="SERVER_ERROR"')
  assertStringIncludes(q.p95, 'spring_cloud_gateway_requests_seconds_bucket')
})

Deno.test('a Spring Cloud Gateway is a component tagged springboot + gateway', () => {
  assert(isSpringCloudGateway({ kind: 'Component', tags: ['java', 'springboot', 'gateway'] }))
  assertFalse(isSpringCloudGateway({ kind: 'Component', tags: ['springboot'] }))
  assertFalse(isSpringCloudGateway({ kind: 'API', tags: ['springboot', 'gateway'] }))
})

Deno.test('Prometheus reads go through the BFF tool proxy and degrade to null', async () => {
  const seen: string[] = []
  const fake = ((url: string) => {
    seen.push(url)
    const empty = url.includes('empty')
    return Promise.resolve(new Response(JSON.stringify({ status: 'success', data: { result: empty ? [] : [{ value: [0, '2.5'] }] } })))
  }) as unknown as typeof fetch
  assertEquals(await promScalar('up', fake), 2.5)
  assertEquals(await promScalar('empty', fake), null)
  assert(seen[0].startsWith('/api/svc/prometheus/api/v1/query?query=up'))
  const t = await readTraffic(apisixTrafficQueries(['a_b_c']), fake)
  assertEquals(t, { rps: 2.5, errorRatio: 2.5, p95: 2.5, p99: 2.5 })
  const down = (() => Promise.resolve(new Response('no', { status: 502 }))) as unknown as typeof fetch
  let threw = false
  try {
    await promScalar('up', down)
  } catch {
    threw = true
  }
  assert(threw)
})
