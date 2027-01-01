/**
 * API Specs → Gateway: how a spec is exposed through the platform's APISIX
 * gateway and through Spring Cloud Gateway services.
 *
 * Every read and write is the signed-in user's: ApisixRoutes and Services go
 * through `/api/k8s` (their Kubernetes RBAC), traffic through
 * `/api/svc/prometheus`, gateway configuration through Gitea. Publishing
 * writes an ApisixRoute custom resource, never the APISIX Admin API — the
 * ingress controller's sync would overwrite an Admin API write.
 */

import { useEffect, useMemo, useState } from 'react'
import { useQueries, useQuery } from '@tanstack/react-query'
import { Button, EmptyState, Modal, StatusBadge, ToolLogo, useGiteaOrg, useToast, Skeleton } from '@adhar/shell-ui'
import type { OpenApiDoc } from '../data/openapi.ts'
import { type PlatformCatalog, readRepoFile } from '../data/platform.ts'
import {
  APISIX_HEALTH_QUERIES,
  apisixRouteFor,
  apisixTrafficQueries,
  basePathOf,
  canPublish,
  gatewayHost,
  gatewayOrigin,
  gatewayPathFor,
  type GatewayRoute,
  type GatewayRule,
  GLOBAL_PLUGINS,
  isSpringCloudGateway,
  listApisixRoutes,
  listApisixUpstreams,
  listServices,
  promScalar,
  publishRoute,
  readTraffic,
  routeNameFor,
  routesForSpec,
  ruleUrl,
  SCG_CONFIG_PATH,
  scgRoutesForSpec,
  scgRoutesFromConfig,
  scgTrafficQueries,
  type Traffic,
  type TrafficQueries,
  unpublishRoute,
} from '../data/gateway.ts'
import { useConfirm } from './ui-bits.tsx'

const INPUT =
  'block w-full rounded-lg border border-edge-default bg-surface-raised px-3 py-1.5 text-sm text-content placeholder:text-content-subtle focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-400/20'

const READ = { staleTime: 30_000, refetchInterval: 60_000, retry: false } as const

function pageLocation() {
  return typeof location === 'undefined' ? { protocol: 'https:', host: 'console.adhar.localtest.me:8443' } : { protocol: location.protocol, host: location.host }
}

export function GatewayPanel({
  specId,
  specName,
  doc,
  project,
  catalog,
}: {
  specId: string
  specName: string
  doc: OpenApiDoc | null
  project?: string
  catalog: PlatformCatalog
}) {
  const origin = useMemo(() => gatewayOrigin(pageLocation()), [])
  const basePath = useMemo(() => basePathOf(doc), [doc])
  const [namespace, setNamespace] = useState(project ? `${project}-dev` : '')
  const [publishOpen, setPublishOpen] = useState(false)

  const routes = useQuery({
    queryKey: ['design', 'gateway', 'apisix-routes', namespace],
    queryFn: () => listApisixRoutes(namespace || undefined),
    ...READ,
  })
  const mine = useMemo(() => routesForSpec(routes.data ?? [], specId, basePath), [routes.data, specId, basePath])

  return (
    <div className="space-y-4 text-[12.5px]">
      <ApisixHealth origin={origin} />

      <section className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <ToolLogo tool="apisix" size={18} tile={false} />
          <h3 className="text-[13px] font-semibold text-content">APISIX routes</h3>
          <span className="text-content-muted">
            base path <code className="font-mono">{basePath || '/'}</code>
          </span>
          <label className="ml-auto flex items-center gap-1 text-content-muted">
            Namespace
            <input
              className={`${INPUT} w-44`}
              value={namespace}
              placeholder="all namespaces"
              onChange={(e) => setNamespace(e.target.value.trim())}
            />
          </label>
          <Button size="xs" variant="primary" onClick={() => setPublishOpen(true)} disabled={!doc}>Publish on APISIX</Button>
        </div>
        {routes.isLoading
          ? <div className="space-y-1.5" role="status" aria-busy="true" aria-label="Reading ApisixRoutes"><Skeleton height={14} width="60%" /><Skeleton height={14} width="40%" /></div>
          : routes.isError
          ? (
            <EmptyState
              compact
              title="Can't list ApisixRoutes"
              description={`${(routes.error as Error).message}. Your Kubernetes access decides which namespaces you can read — name one above.`}
            />
          )
          : !mine.length
          ? (
            <EmptyState
              compact
              title="Not published on the gateway"
              description={`No ApisixRoute ${namespace ? `in ${namespace} ` : ''}is labelled with this spec or serves ${basePath || 'its paths'}.`}
              action={doc ? <Button size="sm" onClick={() => setPublishOpen(true)}>Publish on APISIX</Button> : undefined}
            />
          )
          : mine.map((r) => <RouteCard key={`${r.namespace}/${r.name}`} route={r} origin={origin} onChanged={() => routes.refetch()} />)}
      </section>

      <SpringGateways catalog={catalog} basePath={basePath} />

      <PublishModal
        open={publishOpen}
        onClose={() => setPublishOpen(false)}
        specId={specId}
        specName={specName}
        basePath={basePath}
        origin={origin}
        defaultNamespace={namespace}
        onPublished={(ns) => {
          setNamespace(ns)
          routes.refetch()
        }}
      />
    </div>
  )
}

/* ───── health ───── */

function ApisixHealth({ origin }: { origin: string }) {
  const health = useQuery({
    queryKey: ['design', 'gateway', 'apisix-health'],
    queryFn: async () => {
      const [gw, ctl, etcd, sync] = await Promise.all([
        promScalar(APISIX_HEALTH_QUERIES.gatewayAvailable),
        promScalar(APISIX_HEALTH_QUERIES.controllerAvailable),
        promScalar(APISIX_HEALTH_QUERIES.etcdReachable),
        promScalar(APISIX_HEALTH_QUERIES.syncFailures),
      ])
      return { gw, ctl, etcd, sync }
    },
    ...READ,
  })
  const h = health.data
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-edge-default bg-surface-raised px-3 py-2">
      <span className="font-semibold text-content">APISIX</span>
      <a className="font-mono text-brand-600 hover:underline" href={origin} target="_blank" rel="noreferrer">{origin}</a>
      <span className="ml-auto flex flex-wrap gap-1.5">
        {health.isError
          ? <StatusBadge kind="unknown">Prometheus unavailable</StatusBadge>
          : !h
          ? <StatusBadge kind="progressing">Checking</StatusBadge>
          : (
            <>
              <StatusBadge kind={h.gw === null ? 'unknown' : h.gw > 0 ? 'healthy' : 'failed'}>Gateway {h.gw ?? '?'} up</StatusBadge>
              <StatusBadge kind={h.ctl === null ? 'unknown' : h.ctl > 0 ? 'healthy' : 'failed'}>Controller {h.ctl ?? '?'} up</StatusBadge>
              <StatusBadge kind={h.etcd === null ? 'unknown' : h.etcd > 0 ? 'healthy' : 'failed'}>etcd {h.etcd === null ? '?' : h.etcd > 0 ? 'reachable' : 'unreachable'}</StatusBadge>
              <StatusBadge kind={h.sync === null ? 'unknown' : h.sync > 0 ? 'degraded' : 'healthy'}>
                {h.sync ? `${Math.round(h.sync)} sync failures (15m)` : 'Route sync ok'}
              </StatusBadge>
            </>
          )}
      </span>
    </div>
  )
}

/* ───── one ApisixRoute ───── */

const AUTH_LABEL: Record<GatewayRule['auth'], [string, 'healthy' | 'info' | 'degraded']> = {
  keycloak: ['Keycloak (keycloak-jwt)', 'healthy'],
  oidc: ['openid-connect', 'healthy'],
  'other-auth': ['Own authentication', 'info'],
  none: ['Open — no authentication', 'degraded'],
}

function RouteCard({ route, origin, onChanged }: { route: GatewayRoute; origin: string; onChanged(): void }) {
  const toast = useToast()
  const [ask, dialog] = useConfirm()
  const upstreams = useQuery({
    queryKey: ['design', 'gateway', 'apisix-upstreams', route.namespace],
    queryFn: () => listApisixUpstreams(route.namespace),
    ...READ,
  })
  const ownedBySpec = !!route.specId
  return (
    <div className="space-y-2 rounded-lg border border-edge-default bg-surface-raised p-3">
      {dialog}
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono font-semibold text-content">{route.namespace}/{route.name}</span>
        <StatusBadge kind={route.state === 'accepted' ? 'healthy' : route.state === 'refused' ? 'failed' : 'progressing'}>
          {route.state === 'accepted' ? 'Accepted' : route.state === 'refused' ? 'Refused' : 'Waiting for the controller'}
        </StatusBadge>
        {route.managedBy ? <span className="text-content-muted">by {route.managedBy}</span> : null}
        {!ownedBySpec ? <span className="text-content-muted">(matched by path)</span> : null}
        {ownedBySpec
          ? (
            <Button
              size="xs"
              variant="danger"
              className="ml-auto"
              onClick={() =>
                ask({
                  title: `Unpublish ${route.name}?`,
                  description: `Deletes ApisixRoute ${route.namespace}/${route.name}. Callers of ${origin} get 404 for its paths once the controller syncs (within a minute).`,
                  confirmLabel: 'Unpublish',
                  danger: true,
                  onConfirm: async () => {
                    try {
                      await unpublishRoute(route.namespace, route.name)
                      toast.success(`Unpublished ${route.name}`)
                      onChanged()
                    } catch (e) {
                      toast.error(`Unpublish failed: ${(e as Error).message}`)
                    }
                  },
                })}
            >
              Unpublish
            </Button>
          )
          : null}
      </div>
      {route.message && route.state !== 'accepted' ? <div className="text-rose-600">{route.message}</div> : null}
      {route.rules.map((rule) => (
        <div key={rule.name} className="space-y-1.5 border-t border-edge-default pt-2">
          <div className="flex flex-wrap items-center gap-2">
            <a className="font-mono text-brand-600 hover:underline" href={ruleUrl(origin, rule)} target="_blank" rel="noreferrer">{ruleUrl(origin, rule)}</a>
            <StatusBadge kind={AUTH_LABEL[rule.auth][1]}>{AUTH_LABEL[rule.auth][0]}</StatusBadge>
          </div>
          <dl className="grid grid-cols-[7rem_1fr] gap-x-2 gap-y-1 text-content-muted">
            <dt>Match</dt>
            <dd className="font-mono">
              {rule.methods.length ? `${rule.methods.join(',')} ` : ''}
              {rule.hosts.join(', ') || '*'} {rule.paths.join(' ')}
            </dd>
            <dt>Upstream</dt>
            <dd className="font-mono">
              {rule.backends.map((b) => (
                <span key={b.service} className="mr-2">
                  {b.service}:{b.port}
                  {upstreams.data?.[b.service] ? <span className="ml-1 text-content-subtle">(ApisixUpstream: {upstreamSummary(upstreams.data[b.service])})</span> : null}
                </span>
              ))}
            </dd>
            <dt>Plugins</dt>
            <dd>
              {[
                ...GLOBAL_PLUGINS.map((p) => `${p} (global)`),
                ...(rule.pluginConfig ? [`${rule.pluginConfig.namespace}/${rule.pluginConfig.name}`] : []),
                ...rule.plugins,
              ].join(' · ')}
            </dd>
          </dl>
          <TrafficRow queries={apisixTrafficQueries([rule.metricRoute])} unit="ms" cacheKey={`apisix:${rule.metricRoute}`} />
        </div>
      ))}
    </div>
  )
}

// deno-lint-ignore no-explicit-any
function upstreamSummary(spec: any): string {
  const parts: string[] = []
  if (spec.loadbalancer?.type) parts.push(spec.loadbalancer.type)
  if (spec.healthCheck) parts.push('health checks')
  if (spec.retries !== undefined) parts.push(`${spec.retries} retries`)
  if (spec.scheme) parts.push(spec.scheme)
  return parts.join(', ') || 'defaults'
}

/* ───── traffic ───── */

function fmt(n: number | null, kind: 'rps' | 'pct' | 'ms' | 's'): string {
  if (n === null) return '—'
  if (kind === 'rps') return n < 10 ? n.toFixed(2) : n.toFixed(0)
  if (kind === 'pct') return `${(n * 100).toFixed(n < 0.01 ? 2 : 1)}%`
  if (kind === 's') return `${(n * 1000).toFixed(0)} ms`
  return `${n.toFixed(0)} ms`
}

function TrafficRow({ queries, unit, cacheKey }: { queries: TrafficQueries; unit: 'ms' | 's'; cacheKey: string }) {
  const t = useQuery<Traffic>({
    queryKey: ['design', 'gateway', 'traffic', cacheKey],
    queryFn: () => readTraffic(queries),
    ...READ,
  })
  if (t.isError) return <div className="text-content-subtle">Traffic unavailable (Prometheus)</div>
  const d = t.data
  return (
    <div className="flex flex-wrap gap-4 text-content-muted">
      <span>Requests/s <b className="text-content">{fmt(d?.rps ?? null, 'rps')}</b></span>
      <span>5xx <b className={(d?.errorRatio ?? 0) > 0.05 ? 'text-rose-600' : 'text-content'}>{fmt(d?.errorRatio ?? null, 'pct')}</b></span>
      <span>p95 <b className="text-content">{fmt(d?.p95 ?? null, unit)}</b></span>
      <span>p99 <b className="text-content">{fmt(d?.p99 ?? null, unit)}</b></span>
      <span className="text-content-subtle">last 5m</span>
    </div>
  )
}

/* ───── publish ───── */

function PublishModal({
  open,
  onClose,
  specId,
  specName,
  basePath: initialBase,
  origin,
  defaultNamespace,
  onPublished,
}: {
  open: boolean
  onClose(): void
  specId: string
  specName: string
  basePath: string
  origin: string
  defaultNamespace: string
  onPublished(namespace: string): void
}) {
  const toast = useToast()
  const [namespace, setNamespace] = useState(defaultNamespace)
  const [service, setService] = useState('')
  const [port, setPort] = useState<number>(0)
  const [basePath, setBasePath] = useState(initialBase)
  const [auth, setAuth] = useState(true)
  const [stripPrefix, setStripPrefix] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (open) {
      setNamespace(defaultNamespace)
      setBasePath(initialBase)
    }
  }, [open, defaultNamespace, initialBase])

  const services = useQuery({
    queryKey: ['design', 'gateway', 'services', namespace],
    enabled: open && !!namespace,
    queryFn: () => listServices(namespace),
    retry: false,
  })
  const allowed = useQuery({
    queryKey: ['design', 'gateway', 'can-publish', namespace],
    enabled: open && !!namespace,
    queryFn: () => canPublish(namespace),
    retry: false,
  })
  const ports = services.data?.find((s) => s.name === service)?.ports ?? []
  useEffect(() => {
    if (ports.length && !ports.some((p) => p.port === port)) setPort(ports[0].port)
  }, [service, ports, port])

  const input = { specId, specName, namespace, service, port, basePath, host: gatewayHost(origin), auth, stripPrefix }
  const ready = !!namespace && !!service && port > 0 && allowed.data === true
  const preview = useMemo(() => JSON.stringify(apisixRouteFor(input), null, 2), [JSON.stringify(input)])

  return (
    <Modal
      open={open}
      onClose={onClose}
      width="lg"
      title="Publish on APISIX"
      description={`Writes ApisixRoute ${routeNameFor(specName)} with your Kubernetes access; the ingress controller syncs it to the gateway within a minute.`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            disabled={!ready || busy}
            onClick={async () => {
              setBusy(true)
              try {
                await publishRoute(input)
                toast.success(`Published at ${origin}${gatewayPathFor(namespace, basePath)}`)
                onPublished(namespace)
                onClose()
              } catch (e) {
                toast.error(`Publish failed: ${(e as Error).message}`)
              } finally {
                setBusy(false)
              }
            }}
          >
            {busy ? 'Publishing…' : 'Publish'}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-[12.5px]">
        <div className="grid grid-cols-2 gap-2">
          <label className="space-y-1">
            <span className="text-content-muted">Namespace (route and Service)</span>
            <input className={INPUT} value={namespace} onChange={(e) => setNamespace(e.target.value.trim())} placeholder="shop-dev" />
          </label>
          <label className="space-y-1">
            <span className="text-content-muted">Service</span>
            {services.data?.length
              ? (
                <select className={INPUT} value={service} onChange={(e) => setService(e.target.value)}>
                  <option value="">Choose…</option>
                  {services.data.map((s) => <option key={s.name} value={s.name}>{s.name}</option>)}
                </select>
              )
              : <input className={INPUT} value={service} onChange={(e) => setService(e.target.value.trim())} placeholder="orders" />}
          </label>
          <label className="space-y-1">
            <span className="text-content-muted">Port</span>
            {ports.length
              ? (
                <select className={INPUT} value={port} onChange={(e) => setPort(Number(e.target.value))}>
                  {ports.map((p) => <option key={p.port} value={p.port}>{p.port}{p.name ? ` (${p.name})` : ''}</option>)}
                </select>
              )
              : <input className={INPUT} type="number" value={port || ''} onChange={(e) => setPort(Number(e.target.value))} />}
          </label>
          <label className="space-y-1">
            <span className="text-content-muted">Base path</span>
            <input className={INPUT} value={basePath} onChange={(e) => setBasePath(e.target.value.trim())} placeholder="/orders" />
          </label>
        </div>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={auth} onChange={(e) => setAuth(e.target.checked)} />
          Require a Keycloak bearer token (platform plugin config <code className="font-mono">adhar-system/keycloak-jwt</code>)
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={stripPrefix} onChange={(e) => setStripPrefix(e.target.checked)} disabled={!basePath} />
          Strip the base path too before the request reaches the service
        </label>
        <div className="text-content-muted">
          Served at <code className="font-mono">{origin}{namespace ? gatewayPathFor(namespace, basePath) : '/<namespace>'}</code>:
          on the shared gateway every API lives under its namespace, and the <code className="font-mono">/{namespace || '<namespace>'}</code> prefix
          is removed before the request reaches the service.
        </div>
        {!auth ? <div className="text-amber-700">Anyone on the internet can call this API without a token.</div> : null}
        {namespace && allowed.data === false
          ? <div className="text-rose-600">You may not create ApisixRoutes in {namespace}. A project admin or editor can.</div>
          : null}
        <pre className="max-h-64 overflow-auto rounded-lg bg-code p-2 font-mono text-[11px] text-code-fg">{preview}</pre>
      </div>
    </Modal>
  )
}

/* ───── Spring Cloud Gateway ───── */

function SpringGateways({ catalog, basePath }: { catalog: PlatformCatalog; basePath: string }) {
  const org = useGiteaOrg()
  const gateways = useMemo(() => catalog.entities.filter((e) => isSpringCloudGateway(e) && e.location), [catalog.entities])
  const configs = useQueries({
    queries: gateways.map((g) => ({
      queryKey: ['design', 'gateway', 'scg-config', org, g.location!.repo, g.location!.branch],
      queryFn: async () => {
        const f = await readRepoFile(org, g.location!.repo, g.location!.branch, SCG_CONFIG_PATH)
        return f ? scgRoutesFromConfig(f.text) : null
      },
      staleTime: 60_000,
      retry: false,
    })),
  })
  return (
    <section className="space-y-2">
      <h3 className="text-[13px] font-semibold text-content">Spring Cloud Gateway services</h3>
      {!gateways.length
        ? (
          <div className="text-content-muted">
            {catalog.settled ? 'No catalog component built from the Spring Cloud Gateway template.' : 'Reading the catalog…'}
          </div>
        )
        : gateways.map((g, i) => {
          const q = configs[i]
          const routes = q.data ?? []
          const serving = new Set(scgRoutesForSpec(routes, basePath).map((r) => r.id))
          return (
            <div key={`${g.location!.repo}/${g.name}`} className="space-y-1.5 rounded-lg border border-edge-default bg-surface-raised p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono font-semibold text-content">{g.name}</span>
                <span className="text-content-muted">{g.location!.repo}/{SCG_CONFIG_PATH}</span>
                {serving.size ? <StatusBadge kind="healthy">Serves this spec</StatusBadge> : null}
              </div>
              <TrafficRow queries={scgTrafficQueries(g.name)} unit="s" cacheKey={`scg:${g.name}`} />
              {q.isLoading
                ? <div className="space-y-1.5" role="status" aria-busy="true" aria-label="Reading routes"><Skeleton height={14} width="60%" /><Skeleton height={14} width="40%" /></div>
                : q.isError
                ? <div className="text-rose-600">Can't read {SCG_CONFIG_PATH}: {(q.error as Error).message}</div>
                : q.data === null
                ? <div className="text-content-muted">No {SCG_CONFIG_PATH} in the repository.</div>
                : !routes.length
                ? <div className="text-content-muted">No routes declared under spring.cloud.gateway.</div>
                : (
                  <table className="w-full text-left">
                    <thead className="text-content-subtle">
                      <tr>
                        <th className="py-1 font-medium">Route</th>
                        <th className="font-medium">Paths</th>
                        <th className="font-medium">Upstream</th>
                        <th className="font-medium">Filters</th>
                      </tr>
                    </thead>
                    <tbody>
                      {routes.map((r) => (
                        <tr key={r.id} className={serving.has(r.id) ? 'bg-emerald-50/60 dark:bg-emerald-500/10' : ''}>
                          <td className="py-1 font-mono">{r.id}</td>
                          <td className="font-mono">{[...r.hosts, ...r.paths].join(' ')}</td>
                          <td className="font-mono">{r.uri}</td>
                          <td>{r.filters.join(', ')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              {[...serving].map((id) => (
                <div key={id}>
                  <span className="font-mono text-content-muted">{id}</span>
                  <TrafficRow queries={scgTrafficQueries(g.name, id)} unit="s" cacheKey={`scg:${g.name}:${id}`} />
                </div>
              ))}
            </div>
          )
        })}
    </section>
  )
}
