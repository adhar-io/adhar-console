/**
 * How an API spec is exposed through a gateway — APISIX (the platform's API
 * gateway at `api.<host>`) and Spring Cloud Gateway services (the
 * `springboot-gateway-service` template).
 *
 * APISIX: the platform runs the APISIX Ingress Controller, and its full sync
 * OVERWRITES anything written to the Admin API directly. So a spec is
 * published as an `ApisixRoute` custom resource through the console's
 * Kubernetes gateway (`/api/k8s`), as the signed-in user — their RBAC decides
 * (the `adhar-apisix-route-publisher` role aggregates to admin/edit). Never
 * through the Admin API.
 *
 * Metrics are the series APISIX 3.21 and Spring Cloud Gateway actually export
 * (checked against their source, see the apisix package README):
 *   apisix_http_status{route,service,consumer,code,…}
 *   apisix_http_latency_bucket{type="request",route,…}       (milliseconds)
 *   spring_cloud_gateway_requests_seconds_{count,bucket}{routeId,outcome,httpStatusCode,…}
 * The controller names an APISIX route `<namespace>_<ApisixRoute>_<rule>`
 * (aic api/adc/types.go ComposeRouteName), and the gateway's prometheus
 * plugin runs with prefer_name, so that is the `route` label.
 *
 * Pure functions here; the panel in components/api-gateway.tsx does the I/O.
 */

import { k8s } from '@adhar/api-clients'
import { parseYaml, type OpenApiDoc, serversOf } from './openapi.ts'

const kube = k8s.kube
export type KubeObject = k8s.KubeObject

export const APISIX_ROUTE_GVR = { group: 'apisix.apache.org', version: 'v2', resource: 'apisixroutes', namespaced: true }
export const APISIX_UPSTREAM_GVR = { group: 'apisix.apache.org', version: 'v2', resource: 'apisixupstreams', namespaced: true }
export const SERVICE_GVR = { group: '', version: 'v1', resource: 'services', namespaced: true }

/** Label tying an ApisixRoute to the console spec it was published from. */
export const SPEC_LABEL = 'adhar.io/api-spec'
export const INGRESS_CLASS = 'apisix'
/** The platform's Keycloak bearer-token plugin config (apisix package, plugin-config.yaml). */
export const KEYCLOAK_PLUGIN_CONFIG = 'keycloak-jwt'
export const PLATFORM_NAMESPACE = 'adhar-system'
/** Rule name the console gives the one http rule it writes. */
export const RULE_NAME = 'api'
/** Plugins the gateway applies to every route (GatewayProxy global rules). */
export const GLOBAL_PLUGINS = ['prometheus', 'opentelemetry', 'request-id'] as const

/* ───── names ───── */

/** A Kubernetes name (DNS label): lower-case, digits and '-', at most 63. */
export function routeNameFor(name: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '')
  return (s || 'api').slice(0, 63).replace(/-+$/, '')
}

/** Label values: at most 63 of [A-Za-z0-9-_.], alphanumeric at both ends. */
export function labelValue(v: string): string {
  const s = v.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 63)
  return s.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')
}

/** APISIX's `route` metric label for one rule of an ApisixRoute. */
export function metricRouteName(namespace: string, name: string, rule: string): string {
  return `${namespace}_${name}_${rule}`
}

/* ───── base path ───── */

/**
 * The path prefix the spec lives under: the path of its first server URL when
 * that has one, otherwise the longest common static prefix of its paths.
 * `''` when the API sits at the root.
 */
export function basePathOf(doc: OpenApiDoc | null): string {
  for (const url of serversOf(doc)) {
    let path = url
    try {
      path = new URL(url, 'http://x').pathname
    } catch {
      /* relative or malformed: use as is */
    }
    path = path.replace(/\/+$/, '')
    if (path && path !== '/') return path.startsWith('/') ? path : `/${path}`
  }
  const paths = Object.keys(doc?.paths ?? {})
  if (!paths.length) return ''
  const split = paths.map((p) => p.split('/').filter(Boolean))
  const common: string[] = []
  for (let i = 0; ; i++) {
    const seg = split[0][i]
    if (seg === undefined || seg.includes('{')) break
    if (!split.every((s) => s[i] === seg && s.length > i + 1)) break
    common.push(seg)
  }
  return common.length ? `/${common.join('/')}` : ''
}

function escapeRegex(s: string): string {
  return s.replace(/[.\\+*?[\]^$(){}|]/g, '\\$&')
}

/* ───── ApisixRoute for a spec ───── */

export interface PublishInput {
  specId: string
  specName: string
  /** Namespace the route and its backend Service live in (an ApisixRoute's backends are same-namespace). */
  namespace: string
  service: string
  port: number
  /** Path prefix; `''` publishes the whole host. */
  basePath: string
  /** e.g. `api.adhar.localtest.me` (no scheme, no port). */
  host: string
  /** Require a Keycloak bearer token (the platform's keycloak-jwt plugin config). */
  auth: boolean
  /** Remove basePath before proxying (sets X-Forwarded-Prefix). */
  stripPrefix: boolean
  /** Route name; defaults to the spec name. */
  name?: string
}

/**
 * Where a namespace's API is served on the shared gateway: `/<namespace><basePath>`.
 * The platform refuses an ApisixRoute outside adhar-system whose paths are not
 * under `/<namespace>/` (Kyverno ValidatingPolicy adhar-tenant-api-routes, apisix
 * package), so no team can take another team's path.
 */
export function gatewayPathFor(namespace: string, basePath: string): string {
  const base = basePath.trim().replace(/\/+$/, '')
  return `/${namespace}${base && !base.startsWith('/') ? '/' : ''}${base}`
}

export function apisixRouteFor(i: PublishInput): KubeObject {
  const name = routeNameFor(i.name || i.specName)
  const prefix = gatewayPathFor(i.namespace, i.basePath)
  const paths = [prefix, `${prefix}/*`]
  // The namespace prefix exists only on the gateway, so it is always removed before
  // the request reaches the service; with stripPrefix the base path goes too.
  const strip = i.stripPrefix && i.basePath.replace(/\/+$/, '') ? prefix : `/${i.namespace}`
  const plugins: Array<{ name: string; enable: boolean; config: Record<string, unknown> }> = [{
    name: 'proxy-rewrite',
    enable: true,
    config: { regex_uri: [`^${escapeRegex(strip)}/?(.*)`, '/$1'], headers: { set: { 'X-Forwarded-Prefix': strip } } },
  }]
  const rule: Record<string, unknown> = {
    name: RULE_NAME,
    match: { hosts: [i.host], paths },
    backends: [{ serviceName: i.service, servicePort: i.port }],
  }
  if (i.auth) {
    rule.plugin_config_name = KEYCLOAK_PLUGIN_CONFIG
    rule.plugin_config_namespace = PLATFORM_NAMESPACE
  }
  rule.plugins = plugins
  return {
    apiVersion: 'apisix.apache.org/v2',
    kind: 'ApisixRoute',
    metadata: {
      name,
      namespace: i.namespace,
      labels: { [SPEC_LABEL]: labelValue(i.specId), 'app.kubernetes.io/managed-by': 'adhar-console' },
      annotations: { 'adhar.io/api-spec-name': i.specName },
    },
    spec: { ingressClassName: INGRESS_CLASS, http: [rule] },
  } as KubeObject
}

/* ───── reading ApisixRoutes ───── */

export type RouteAuth = 'keycloak' | 'oidc' | 'other-auth' | 'none'

export interface GatewayRule {
  name: string
  hosts: string[]
  paths: string[]
  methods: string[]
  backends: Array<{ service: string; port: string }>
  pluginConfig?: { name: string; namespace: string }
  plugins: string[]
  auth: RouteAuth
  /** The `route` label of this rule in apisix_* metrics. */
  metricRoute: string
}

export interface GatewayRoute {
  name: string
  namespace: string
  specId?: string
  managedBy?: string
  rules: GatewayRule[]
  /** From status.conditions: accepted by the controller, refused, or not yet reported. */
  state: 'accepted' | 'refused' | 'pending'
  message?: string
}

const AUTH_PLUGINS = ['key-auth', 'jwt-auth', 'basic-auth', 'hmac-auth', 'ldap-auth', 'forward-auth', 'authz-keycloak', 'wolf-rbac', 'cas-auth']

// deno-lint-ignore no-explicit-any
type Any = any

export function parseApisixRoute(obj: KubeObject): GatewayRoute {
  const o = obj as Any
  const ns = String(o.metadata?.namespace ?? '')
  const name = String(o.metadata?.name ?? '')
  const rules: GatewayRule[] = (Array.isArray(o.spec?.http) ? o.spec.http : []).map((r: Any, idx: number) => {
    const plugins: string[] = (Array.isArray(r.plugins) ? r.plugins : [])
      .filter((p: Any) => p && p.enable !== false)
      .map((p: Any) => String(p.name))
    const pc = r.plugin_config_name
      ? { name: String(r.plugin_config_name), namespace: String(r.plugin_config_namespace || ns) }
      : undefined
    const auth: RouteAuth =
      pc && pc.name === KEYCLOAK_PLUGIN_CONFIG && pc.namespace === PLATFORM_NAMESPACE
        ? 'keycloak'
        : plugins.includes('openid-connect')
        ? 'oidc'
        : plugins.some((p) => AUTH_PLUGINS.includes(p)) || r.authentication?.enable === true
        ? 'other-auth'
        : 'none'
    const ruleName = String(r.name ?? idx)
    return {
      name: ruleName,
      hosts: arr(r.match?.hosts),
      paths: arr(r.match?.paths),
      methods: arr(r.match?.methods),
      backends: (Array.isArray(r.backends) ? r.backends : []).map((b: Any) => ({ service: String(b.serviceName ?? ''), port: String(b.servicePort ?? '') })),
      pluginConfig: pc,
      plugins,
      auth,
      metricRoute: metricRouteName(ns, name, ruleName),
    }
  })
  const conds: Any[] = Array.isArray(o.status?.conditions) ? o.status.conditions : []
  const accepted = conds.find((c) => c.type === 'Accepted')
  const state: GatewayRoute['state'] = !accepted ? 'pending' : accepted.status === 'True' ? 'accepted' : 'refused'
  return {
    name,
    namespace: ns,
    specId: o.metadata?.labels?.[SPEC_LABEL],
    managedBy: o.metadata?.labels?.['app.kubernetes.io/managed-by'] ?? o.metadata?.labels?.['managed-by'],
    rules,
    state,
    message: accepted?.message,
  }
}

function arr(v: unknown): string[] {
  return Array.isArray(v) ? v.map(String) : []
}

/**
 * Routes that serve this spec: the ones labelled with it, and — for routes
 * written by hand or by adhar-kit — any rule whose path prefix covers the
 * spec's base path under the route's namespace (`/<namespace><basePath>`, where
 * the platform publishes it) or, for a route written before that rule, the
 * bare base path.
 */
export function routesForSpec(routes: readonly GatewayRoute[], specId: string, basePath: string): GatewayRoute[] {
  const label = labelValue(specId)
  return routes.filter((r) => {
    if (r.specId) return r.specId === label
    if (!basePath) return false
    const scoped = gatewayPathFor(r.namespace, basePath)
    return r.rules.some((rule) => rule.paths.some((p) => pathCovers(p, scoped) || pathCovers(p, basePath)))
  })
}

/** Does an APISIX path (`/orders/*`, `/orders`) match requests under `base`? */
export function pathCovers(pattern: string, base: string): boolean {
  const b = base.replace(/\/+$/, '')
  if (pattern === '/*') return true
  if (pattern.endsWith('/*')) {
    const pre = pattern.slice(0, -2)
    return b === pre || b.startsWith(`${pre}/`)
  }
  if (pattern.endsWith('*')) return b.startsWith(pattern.slice(0, -1))
  return pattern === b
}

/* ───── gateway URL ───── */

/**
 * `https://api.<platform host>` from where the console is served
 * (`console.<host>` → `api.<host>`, port kept), or from the configured
 * public base domain when the BFF reports one.
 */
export function gatewayOrigin(page: { protocol: string; host: string }, publicBaseDomain?: string): string {
  const base = publicBaseDomain?.trim() || page.host.split('.').slice(1).join('.')
  return `${page.protocol || 'https:'}//api.${base}`
}

/** The host an ApisixRoute matches: the origin's host without its port. */
export function gatewayHost(origin: string): string {
  try {
    return new URL(origin).hostname
  } catch {
    return origin.replace(/^[a-z]+:\/\//, '').replace(/:\d+$/, '')
  }
}

/** Where callers reach one rule: the origin plus the rule's first path, wildcard dropped. */
export function ruleUrl(origin: string, rule: Pick<GatewayRule, 'paths'>): string {
  const p = (rule.paths[0] ?? '/').replace(/\/?\*$/, '')
  return `${origin}${p || ''}`
}

/* ───── metrics (PromQL) ───── */

function q(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

export interface TrafficQueries {
  rps: string
  errorRatio: string
  p95: string
  p99: string
}

/** Per-route traffic on APISIX, over `window` (default 5m). Latencies in ms. */
export function apisixTrafficQueries(metricRoutes: readonly string[], window = '5m'): TrafficQueries {
  const sel = `route=~"${metricRoutes.map((r) => escapeRegex(q(r))).join('|')}"`
  return {
    rps: `sum(rate(apisix_http_status{${sel}}[${window}]))`,
    errorRatio: `sum(rate(apisix_http_status{${sel},code=~"5.."}[${window}])) / clamp_min(sum(rate(apisix_http_status{${sel}}[${window}])), 1e-9)`,
    p95: `histogram_quantile(0.95, sum by (le) (rate(apisix_http_latency_bucket{type="request",${sel}}[${window}])))`,
    p99: `histogram_quantile(0.99, sum by (le) (rate(apisix_http_latency_bucket{type="request",${sel}}[${window}])))`,
  }
}

/** Gateway health: data plane available, etcd reachable, controller sync failures. */
export const APISIX_HEALTH_QUERIES = {
  gatewayAvailable: `sum(kube_deployment_status_replicas_available{namespace="${PLATFORM_NAMESPACE}",deployment="apisix"})`,
  controllerAvailable: `sum(kube_deployment_status_replicas_available{namespace="${PLATFORM_NAMESPACE}",deployment="apisix-ingress-controller"})`,
  etcdReachable: `min(apisix_etcd_reachable)`,
  syncFailures: `sum(increase(apisix_ingress_adc_sync_total{status="failure"}[15m]))`,
} as const

/**
 * Spring Cloud Gateway per-route traffic. The template's PodMonitor is named
 * after the app, and the Prometheus Operator sets `job` to
 * `<namespace>/<PodMonitor>`. Latencies in seconds.
 */
export function scgTrafficQueries(app: string, routeId?: string, window = '5m'): TrafficQueries {
  const sel = `job=~"[^/]+/${escapeRegex(q(app))}"${routeId ? `,routeId="${q(routeId)}"` : ''}`
  const m = 'spring_cloud_gateway_requests_seconds'
  return {
    rps: `sum(rate(${m}_count{${sel}}[${window}]))`,
    errorRatio: `sum(rate(${m}_count{${sel},outcome="SERVER_ERROR"}[${window}])) / clamp_min(sum(rate(${m}_count{${sel}}[${window}])), 1e-9)`,
    p95: `histogram_quantile(0.95, sum by (le) (rate(${m}_bucket{${sel}}[${window}])))`,
    p99: `histogram_quantile(0.99, sum by (le) (rate(${m}_bucket{${sel}}[${window}])))`,
  }
}

/* ───── Spring Cloud Gateway routes from configuration ───── */

export interface ScgRoute {
  id: string
  /** `${UPSTREAM_URL:http://orders}` resolves to its default. */
  uri: string
  paths: string[]
  hosts: string[]
  filters: string[]
}

/** `${A:${B:x}}` → `x`; `${A}` stays as written (it has no default). */
export function resolvePlaceholders(v: string): string {
  let s = v
  for (let n = 0; n < 8; n++) {
    const next = s.replace(/\$\{([A-Za-z0-9_.-]+):((?:[^${}]|\$(?!\{))*)\}/g, '$2')
    if (next === s) break
    s = next
  }
  return s
}

function predicateArgs(p: Any, kind: string): string[] {
  if (typeof p === 'string') {
    const m = new RegExp(`^${kind}=(.*)$`).exec(p.trim())
    return m ? m[1].split(',').map((x) => resolvePlaceholders(x.trim())).filter(Boolean) : []
  }
  if (p && typeof p === 'object' && String(p.name) === kind) {
    const a = p.args ?? {}
    const vals = Object.values(a).flatMap((x) => (Array.isArray(x) ? x : [x]))
    return vals.map((x) => resolvePlaceholders(String(x))).filter(Boolean)
  }
  return []
}

/**
 * Routes declared in a Spring Boot `application.yaml`, under
 * `spring.cloud.gateway.server.webflux.routes` (Spring Cloud Gateway 4.3+/5)
 * or the older `spring.cloud.gateway.routes`. Every YAML document is read
 * (profile documents included); a document that does not parse is skipped.
 */
export function scgRoutesFromConfig(text: string): ScgRoute[] {
  const out: ScgRoute[] = []
  const seen = new Set<string>()
  // Jinja leftovers (`{%- if %}`) never reach a scaffolded repo, but skip them if present.
  const docs = text.replace(/\r\n?/g, '\n').split(/^---\s*$/m)
  for (const d of docs) {
    let root: Any
    try {
      root = parseYaml(d.split('\n').filter((l) => !/^\s*\{%/.test(l)).join('\n'))
    } catch {
      continue
    }
    const gw = root?.spring?.cloud?.gateway
    const routes: Any[] = gw?.server?.webflux?.routes ?? gw?.routes ?? []
    if (!Array.isArray(routes)) continue
    for (const r of routes) {
      if (!r || typeof r !== 'object') continue
      const id = String(r.id ?? '')
      if (!id || seen.has(id)) continue
      seen.add(id)
      const preds: Any[] = Array.isArray(r.predicates) ? r.predicates : []
      out.push({
        id,
        uri: resolvePlaceholders(String(r.uri ?? '')),
        paths: preds.flatMap((p) => predicateArgs(p, 'Path')),
        hosts: preds.flatMap((p) => predicateArgs(p, 'Host')),
        filters: (Array.isArray(r.filters) ? r.filters : []).map((f: Any) =>
          typeof f === 'string' ? f.split('=')[0].trim() : String(f?.name ?? '')
        ).filter(Boolean),
      })
    }
  }
  return out
}

/** Does a Spring path pattern (`/orders`, `/orders/**`) serve requests under `base`? */
export function scgPathCovers(pattern: string, base: string): boolean {
  const b = base.replace(/\/+$/, '') || '/'
  if (pattern === '/**') return true
  if (pattern.endsWith('/**')) {
    const pre = pattern.slice(0, -3)
    return b === pre || b.startsWith(`${pre}/`)
  }
  return pattern === b
}

/** The Spring Cloud Gateway routes that serve a spec at `basePath`. */
export function scgRoutesForSpec(routes: readonly ScgRoute[], basePath: string): ScgRoute[] {
  if (!basePath) return []
  return routes.filter((r) => r.paths.some((p) => scgPathCovers(p, basePath)))
}

/** A catalog component built from the springboot-gateway-service template. */
export function isSpringCloudGateway(e: { kind?: string; tags?: readonly string[] }): boolean {
  const tags = e.tags ?? []
  return (e.kind ?? 'Component').toLowerCase() === 'component' && tags.includes('gateway') && tags.includes('springboot')
}

export const SCG_CONFIG_PATH = 'src/main/resources/application.yaml'

/* ───── I/O, as the signed-in user ───── */

export async function listApisixRoutes(namespace?: string): Promise<GatewayRoute[]> {
  const list = await kube.list(APISIX_ROUTE_GVR, namespace ? { namespace } : {})
  return (list.items ?? []).map((o: unknown) => parseApisixRoute(o as KubeObject))
}

export function publishRoute(i: PublishInput) {
  return kube.apply(apisixRouteFor(i), { force: true })
}

export function unpublishRoute(namespace: string, name: string) {
  return kube.delete(APISIX_ROUTE_GVR, namespace, name)
}

export async function canPublish(namespace: string): Promise<boolean> {
  try {
    const r = await kube.access({ verb: 'create', group: APISIX_ROUTE_GVR.group, resource: APISIX_ROUTE_GVR.resource, namespace })
    return r.allowed
  } catch {
    return false
  }
}

export interface ServiceChoice {
  name: string
  ports: Array<{ name?: string; port: number }>
}

export async function listServices(namespace: string): Promise<ServiceChoice[]> {
  const list = await kube.list(SERVICE_GVR, { namespace })
  return (list.items ?? []).map((s: unknown): ServiceChoice => {
    const o = s as Any
    return {
      name: String(o.metadata?.name ?? ''),
      ports: (Array.isArray(o.spec?.ports) ? o.spec.ports : []).map((p: Any) => ({ name: p.name, port: Number(p.port) })),
    }
  }).filter((s: ServiceChoice) => s.name && s.ports.length)
}

/** ApisixUpstream objects carry load-balancing/health-check settings for a Service of the same name. */
export async function listApisixUpstreams(namespace: string): Promise<Record<string, Any>> {
  try {
    const list = await kube.list(APISIX_UPSTREAM_GVR, { namespace })
    return Object.fromEntries((list.items ?? []).map((u: unknown) => [String((u as Any).metadata?.name), (u as Any).spec ?? {}]))
  } catch {
    return {}
  }
}

/* ───── Prometheus, through the BFF tool proxy ───── */

export const PROM_BASE = '/api/svc/prometheus'

/** One instant value; `null` for an empty result or NaN. Throws when Prometheus cannot answer. */
export async function promScalar(query: string, fetcher: typeof fetch = fetch): Promise<number | null> {
  const res = await fetcher(`${PROM_BASE}/api/v1/query?${new URLSearchParams({ query })}`, {
    credentials: 'include',
    headers: { accept: 'application/json' },
  })
  if (!res.ok) throw new Error(`Prometheus request failed (${res.status})`)
  const json = await res.json() as { status?: string; error?: string; data?: { result?: Array<{ value?: [number, string] }> } }
  if (json.status !== 'success') throw new Error(json.error ?? 'Prometheus query failed')
  const v = Number(json.data?.result?.[0]?.value?.[1])
  return json.data?.result?.length && Number.isFinite(v) ? v : null
}

export interface Traffic {
  rps: number | null
  errorRatio: number | null
  p95: number | null
  p99: number | null
}

export async function readTraffic(q: TrafficQueries, fetcher: typeof fetch = fetch): Promise<Traffic> {
  const [rps, errorRatio, p95, p99] = await Promise.all([q.rps, q.errorRatio, q.p95, q.p99].map((x) => promScalar(x, fetcher)))
  return { rps, errorRatio, p95, p99 }
}
