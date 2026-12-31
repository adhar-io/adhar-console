import { useState, type ReactNode } from 'react'
import { Card, CardBody, CardHeader, EmptyState, segmentClass, segmentedTrackClass, Spinner, StatusBadge } from '@adhar/shell-ui'
import { cn } from '@adhar/utils'
import {
  useApiSurface,
  useClusters,
  useConnection,
  useCronJobs,
  useDaemonSets,
  useDeployments,
  useEvents,
  useJobs,
  useNamespaces,
  useNodeMetrics,
  useNodes,
  usePersistentVolumeClaims,
  usePodMetrics,
  usePods,
  useStatefulSets,
} from '../data/hooks.ts'
import { age, formatBytes, formatCpu, parseQuantity } from '../data/format.ts'
import { QUICK_START } from '../data/dashboard-links.ts'
import { exploreHref, inAppLink, platformHref } from '../data/nav.ts'
import { type GatewayCluster, LOCAL_CLUSTER, useActiveCluster, useActiveNamespace } from '../data/client.ts'
import {
  capacityOf,
  clusterCreated,
  type HealthCheck,
  healthChecks,
  isNodeReady,
  type Meter,
  type NamespaceRow,
  namespaceRows,
  type NodeRow,
  nodeRows,
  type ObjectRef,
  pct,
  type PodPhase,
  podPhases,
  type PulseNode,
  type PulsePod,
  type PulsePvc,
  type PulseWorkload,
  type RestartRow,
  restartLeaders,
  type UsageSample,
  type WorkloadRow,
  workloadRows,
} from '../data/cluster-pulse.ts'

/**
 * Platform Dashboard — the active cluster at a glance.
 *
 * Every panel reads the live lists the dashboard already holds; the
 * arithmetic lives in `cluster-pulse.ts` (tested). Order is by what a reader
 * acts on: identity and headline counts, then what is broken, how full the
 * cluster is, the nodes, workloads and pods, where the load sits, what just
 * happened. Every object named on the page links to it in Explore.
 */
export function PlatformDashboard() {
  const { cluster } = useActiveCluster()
  const { namespace } = useActiveNamespace()
  const version = useConnection()
  const surface = useApiSurface()
  const nodes = useNodes()
  const namespaces = useNamespaces()
  const pods = usePods()
  const nodeMetrics = useNodeMetrics()
  const podMetrics = usePodMetrics()
  const deployments = useDeployments()
  const statefulSets = useStatefulSets()
  const daemonSets = useDaemonSets()
  const jobs = useJobs()
  const cronJobs = useCronJobs()
  const events = useEvents()
  const pvcs = usePersistentVolumeClaims()

  // The gateway resolves the real cluster name for every entry; the routing
  // key (`local`/`default`) is never shown.
  const clusters = useClusters()
  const activeEntry = (clusters.data as GatewayCluster[] | undefined)?.find((c) =>
    cluster === LOCAL_CLUSTER ? c.isDefault : c.name === cluster
  )
  const clusterLabel = activeEntry?.displayName || activeEntry?.name || (cluster === LOCAL_CLUSTER ? 'cluster' : cluster)

  if (version.isLoading || nodes.isLoading) {
    return (
      <div className="flex items-center justify-center gap-2 py-20 text-sm text-content-muted" aria-busy="true">
        <Spinner size={14} /> Loading {clusterLabel}…
      </div>
    )
  }

  // The cheap `/version` probe failed → the cluster is unreachable (or the
  // gateway rejected it). No fabricated zeros.
  if (version.isError) {
    return (
      <Card>
        <CardBody>
          <EmptyState
            title={`Not connected to ${clusterLabel}`}
            description={version.error instanceof Error
              ? version.error.message
              : 'The Kubernetes gateway could not reach this cluster. Check the K8S_CLUSTERS configuration or pick another cluster.'}
          />
        </CardBody>
      </Card>
    )
  }

  const nodeList = (nodes.data ?? []) as unknown as PulseNode[]
  const podList = pods.data as unknown as PulsePod[] | undefined
  const nodeUsage = nodeMetrics.data as UsageSample[] | undefined
  const hasNodeMetrics = Array.isArray(nodeUsage) && nodeUsage.length > 0
  const podUsage = podMetrics.data as UsageSample[] | undefined
  const hasPodMetrics = Array.isArray(podUsage) && podUsage.length > 0

  const checks = healthChecks({
    nodes: nodeList,
    pods: podList,
    deployments: deployments.data as unknown as PulseWorkload[] | undefined,
    statefulSets: statefulSets.data as unknown as PulseWorkload[] | undefined,
    jobs: jobs.data as unknown as PulseWorkload[] | undefined,
    pvcs: pvcs.data as unknown as PulsePvc[] | undefined,
    serverVersion: version.data?.gitVersion,
  })
  const critical = checks.filter((c) => c.severity === 'critical' && c.items.length).length
  const warning = checks.filter((c) => c.severity === 'warning' && c.items.length).length
  const overall: 'healthy' | 'degraded' | 'failed' = critical ? 'failed' : warning ? 'degraded' : 'healthy'

  const workloads = workloadRows({
    deployments: deployments.data as unknown as PulseWorkload[] | undefined,
    statefulSets: statefulSets.data as unknown as PulseWorkload[] | undefined,
    daemonSets: daemonSets.data as unknown as PulseWorkload[] | undefined,
    jobs: jobs.data as unknown as PulseWorkload[] | undefined,
    cronJobs: cronJobs.data as unknown as PulseWorkload[] | undefined,
  })
  const workloadTotal = workloads.reduce((n, w) => n + w.total, 0)
  const workloadHealthy = workloads.reduce((n, w) => n + w.healthy, 0)

  const readyNodes = nodeList.filter(isNodeReady).length
  const phases = podList ? podPhases(podList) : undefined
  const podAttention = podList ? namespaceRows(podList).reduce((n, r) => n + r.attention, 0) : 0
  const pvcList = pvcs.data as unknown as PulsePvc[] | undefined
  const pvcBound = (pvcList ?? []).filter((p) => p.status?.phase === 'Bound').length
  const warnEvents = (events.data ?? []).filter((e) => e.type === 'Warning').length
  const nsActive = namespaces.data?.filter((n) => n.status?.phase === 'Active').length ?? 0

  return (
    <div className="space-y-6">
      <ClusterHeader
        clusterLabel={clusterLabel}
        status={podList ? overall : undefined}
        version={version.data}
        node={nodeList[0]}
        created={clusterCreated(namespaces.data as unknown as Array<{ metadata: { name: string; creationTimestamp?: string } }>)}
        apiGroups={surface.data?.apiGroups.length}
      >
        <Kpi
          label="Nodes"
          section="nodes"
          value={`${readyNodes}/${nodeList.length}`}
          hint={readyNodes === nodeList.length ? 'all ready' : `${nodeList.length - readyNodes} not ready`}
          alert={readyNodes < nodeList.length}
        />
        <Kpi
          label="Pods"
          section="pods"
          value={podList ? String(podList.length) : '—'}
          hint={phases ? (podAttention ? `${podAttention} need attention` : `${phases.Running} running`) : unread(pods)}
          alert={podAttention > 0}
        />
        <Kpi
          label="Workloads"
          section="deployments"
          value={workloads.length ? String(workloadTotal) : '—'}
          hint={workloads.length ? `${workloadHealthy} healthy` : unread(deployments)}
          alert={workloadHealthy < workloadTotal}
        />
        <Kpi
          label="Namespaces"
          section="namespaces"
          value={namespaces.data ? String(namespaces.data.length) : '—'}
          hint={namespaces.data ? `${nsActive} active` : unread(namespaces)}
        />
        <Kpi
          label="Volume claims"
          section="pvcs"
          value={pvcList ? String(pvcList.length) : '—'}
          hint={pvcList ? `${pvcBound} bound` : unread(pvcs)}
          alert={!!pvcList && pvcBound < pvcList.length}
        />
        <Kpi
          label="Warning events"
          section="events"
          value={events.data ? String(warnEvents) : '—'}
          hint={events.data ? `of ${events.data.length} recent` : unread(events)}
          alert={warnEvents > 0}
        />
      </ClusterHeader>

      <HealthPanel checks={checks} loading={!podList} critical={critical} warning={warning} />

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2 xl:grid-cols-3">
        <CapacityPanel
          capacity={podList ? capacityOf(nodeList, podList, nodeUsage) : undefined}
          hasMetrics={hasNodeMetrics}
          scopedTo={namespace}
        />
        <WorkloadsPanel rows={workloads} loading={deployments.isLoading || statefulSets.isLoading} />
        <PodsPanel
          className="lg:col-span-2 xl:col-span-1"
          phases={phases}
          restarts={podList ? restartLeaders(podList, 5) : []}
        />
      </div>

      <NodesPanel rows={nodeRows(nodeList, podList ?? [], nodeUsage)} hasMetrics={hasNodeMetrics} />

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
        <NamespacesPanel className="xl:col-span-2" rows={podList ? namespaceRows(podList) : undefined} />
        <EventsPanel events={events.data as EventLike[] | undefined} loading={events.isLoading} />
      </div>

      {hasPodMetrics ? <TopConsumers samples={podUsage!} /> : null}

      <section aria-label="Go to" className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {QUICK_START.map((g) => <QuickStartCard key={g.title} title={g.title} description={g.description} links={g.links} />)}
      </section>
    </div>
  )
}

/* ─────────── shared atoms ─────────── */

function unread(q: { isError?: boolean; isLoading?: boolean }): string {
  return q.isError ? 'could not read' : q.isLoading ? 'loading…' : 'unavailable'
}

function PanelHeader({ title, subtitle, right }: { title: string; subtitle?: ReactNode; right?: ReactNode }) {
  return (
    <CardHeader className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <h3 className="text-sm font-semibold text-content">{title}</h3>
        {subtitle ? <p className="mt-0.5 truncate text-xs text-content-subtle">{subtitle}</p> : null}
      </div>
      {right ? <div className="flex shrink-0 items-center gap-2">{right}</div> : null}
    </CardHeader>
  )
}

function ViewAll({ section, label = 'View all' }: { section: string; label?: string }) {
  return (
    <a
      {...inAppLink(platformHref(section))}
      className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium text-brand-700 hover:bg-surface-hover hover:text-brand-800 dark:text-brand-300 dark:hover:text-brand-200"
    >
      {label} <IconArrow />
    </a>
  )
}

/** A named object, linked to its page in Explore. */
function ObjLink({ obj, showNamespace = true, className }: { obj: ObjectRef; showNamespace?: boolean; className?: string }) {
  return (
    <a
      {...inAppLink(exploreHref(obj.kind, { namespace: obj.namespace, name: obj.name }))}
      title={`${obj.namespace ? `${obj.namespace}/` : ''}${obj.name}${obj.note ? ` · ${obj.note}` : ''}`}
      className={cn('min-w-0 truncate font-mono text-content hover:text-brand-700 hover:underline dark:hover:text-brand-300', className)}
    >
      {showNamespace && obj.namespace ? <span className="text-content-subtle">{obj.namespace}/</span> : null}
      {obj.name}
    </a>
  )
}

/** Fill colour for a "fuller is worse" meter. */
function loadColor(p: number): string {
  return p >= 90 ? 'var(--color-rose-500)' : p >= 75 ? 'var(--color-amber-500)' : 'var(--color-brand-500)'
}

function Bar({ value, color, label, className }: { value: number; color: string; label: string; className?: string }) {
  return (
    <div
      className={cn('h-1.5 w-full overflow-hidden rounded-full bg-surface-sunken', className)}
      role="meter"
      aria-label={label}
      aria-valuenow={Math.round(value)}
      aria-valuemin={0}
      aria-valuemax={100}
      title={label}
    >
      <div
        className="h-full rounded-full transition-[width] duration-500"
        style={{ width: `${Math.max(value > 0 ? 2 : 0, Math.min(100, value))}%`, backgroundColor: color }}
      />
    </div>
  )
}

/* ─────────── cluster header ─────────── */

function ClusterHeader({
  clusterLabel,
  status,
  version,
  node,
  created,
  apiGroups,
  children,
}: {
  clusterLabel: string
  status?: 'healthy' | 'degraded' | 'failed'
  version?: { gitVersion?: string; platform?: string }
  node?: PulseNode
  created?: string
  apiGroups?: number
  children: ReactNode
}) {
  const info = node?.status?.nodeInfo
  const facts = [
    version?.gitVersion ? { k: 'Kubernetes', v: version.gitVersion } : null,
    info?.containerRuntimeVersion ? { k: 'Runtime', v: info.containerRuntimeVersion } : null,
    info?.osImage ? { k: 'OS', v: `${info.osImage}${info.architecture ? ` · ${info.architecture}` : ''}` } : null,
    created ? { k: 'Age', v: age(created) } : null,
    apiGroups !== undefined ? { k: 'API groups', v: String(apiGroups) } : null,
  ].filter((f): f is { k: string; v: string } => f !== null)
  return (
    <Card>
      <div className="flex flex-wrap items-center gap-4 px-5 py-4">
        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-brand-500/10 text-brand-700 dark:text-brand-300">
          <IconK8s />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="truncate text-base font-semibold text-content">{clusterLabel}</h2>
            {status
              ? (
                <StatusBadge kind={status}>
                  {status === 'healthy' ? 'Healthy' : status === 'degraded' ? 'Degraded' : 'Needs attention'}
                </StatusBadge>
              )
              : <Spinner size={12} />}
          </div>
          <dl className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
            {facts.map((f) => (
              <div key={f.k} className="flex min-w-0 items-center gap-1.5">
                <dt className="text-content-subtle">{f.k}</dt>
                <dd className="truncate font-mono text-content-muted">{f.v}</dd>
              </div>
            ))}
          </dl>
        </div>
      </div>
      <div className="grid grid-cols-2 border-t border-edge-subtle sm:grid-cols-3 xl:grid-cols-6">{children}</div>
    </Card>
  )
}

function Kpi({ label, value, hint, section, alert = false }: { label: string; value: string; hint: string; section: string; alert?: boolean }) {
  return (
    <a
      {...inAppLink(platformHref(section))}
      className="group flex min-w-0 flex-col gap-0.5 px-5 py-3.5 outline-none transition-colors hover:bg-surface-hover/50 focus-visible:bg-surface-hover/50"
    >
      <span className="flex items-center gap-1.5 text-xs font-medium text-content-subtle">
        {label}
        <span className="opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
          <IconArrow />
        </span>
      </span>
      <span className="text-2xl font-semibold tabular-nums tracking-tight text-content">{value}</span>
      <span className="flex min-w-0 items-center gap-1.5 truncate text-xs text-content-muted">
        {alert ? <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" aria-hidden /> : null}
        {hint}
      </span>
    </a>
  )
}

/* ─────────── health ─────────── */

function HealthPanel({
  checks,
  loading,
  critical,
  warning,
  className,
}: {
  checks: HealthCheck[]
  loading: boolean
  critical: number
  warning: number
  className?: string
}) {
  const failing = checks.filter((c) => c.items.length > 0)
    .sort((a, b) => Number(a.severity === 'warning') - Number(b.severity === 'warning'))
  const passing = checks.filter((c) => c.items.length === 0)
  return (
    <Card className={cn('flex flex-col', className)}>
      <PanelHeader
        title="Health checks"
        subtitle={`${checks.length} checks across nodes, pods, workloads and volumes`}
        right={loading ? <Spinner size={12} /> : (
          <>
            {critical ? <StatusBadge kind="failed">{critical} critical</StatusBadge> : null}
            {warning ? <StatusBadge kind="degraded">{warning} warning</StatusBadge> : null}
            {!critical && !warning ? <StatusBadge kind="healthy">all passing</StatusBadge> : null}
          </>
        )}
      />
      {loading
        ? (
          <div className="flex flex-1 items-center justify-center gap-2 p-8 text-sm text-content-muted">
            <Spinner size={14} /> Reading pods…
          </div>
        )
        : (
          <>
            {failing.length === 0
              ? (
                <div className="flex flex-1 items-center gap-3 px-5 py-6">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
                    <IconCheck size={16} />
                  </span>
                  <div>
                    <div className="text-sm font-medium text-content">No issues found</div>
                    <div className="text-xs text-content-muted">Every check below passed on the latest read.</div>
                  </div>
                </div>
              )
              : (
                // Two columns on wide screens; the 1px gap over the edge colour
                // draws the dividers, and an odd last check spans both columns
                // so no empty cell shows.
                <ul className="grid flex-1 grid-cols-1 gap-px bg-edge-subtle lg:grid-cols-2">
                  {failing.map((c, i) => (
                    <CheckRow
                      key={c.id}
                      check={c}
                      className={i === failing.length - 1 && failing.length % 2 === 1 ? 'lg:col-span-2' : undefined}
                    />
                  ))}
                </ul>
              )}
            {passing.length
              ? (
                <div className="border-t border-edge-subtle px-5 py-3">
                  <div className="mb-2 text-xs font-medium text-content-subtle">Passing · {passing.length}</div>
                  <ul className="flex flex-wrap gap-1.5">
                    {passing.map((c) => (
                      <li
                        key={c.id}
                        title={c.hint}
                        className="inline-flex items-center gap-1 rounded-md bg-surface-sunken px-2 py-0.5 text-[11px] text-content-muted"
                      >
                        <span className="text-emerald-600 dark:text-emerald-400"><IconCheck size={11} /></span>
                        {c.label}
                      </li>
                    ))}
                  </ul>
                </div>
              )
              : null}
          </>
        )}
    </Card>
  )
}

const CHECK_PREVIEW = 4

function CheckRow({ check, className }: { check: HealthCheck; className?: string }) {
  const [open, setOpen] = useState(false)
  const shown = open ? check.items : check.items.slice(0, CHECK_PREVIEW)
  const rest = check.items.length - shown.length
  const critical = check.severity === 'critical'
  return (
    <li className={cn('flex gap-3 bg-surface-raised px-5 py-3', className)}>
      <span
        className={cn(
          'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full',
          critical
            ? 'bg-rose-500/10 text-rose-600 dark:text-rose-400'
            : 'bg-amber-500/10 text-amber-600 dark:text-amber-400',
        )}
        aria-label={critical ? 'Critical' : 'Warning'}
      >
        {critical ? <IconAlert /> : <IconWarn />}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="text-[13px] font-medium text-content">{check.label}</span>
          <span className="rounded bg-surface-sunken px-1.5 text-[11px] font-semibold tabular-nums text-content-muted">
            {check.items.length}
          </span>
        </div>
        <p className="mt-0.5 text-xs leading-relaxed text-content-muted">{check.hint}</p>
        <ul className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[11px]">
          {shown.map((o) => (
            <li key={`${o.namespace ?? ''}/${o.name}`} className="flex min-w-0 max-w-full items-center gap-1">
              <ObjLink obj={o} className="max-w-[22rem]" />
              {o.note ? <span className="shrink-0 text-content-subtle">· {o.note}</span> : null}
            </li>
          ))}
          {rest > 0 || open
            ? (
              <li>
                <button
                  type="button"
                  onClick={() => setOpen((v) => !v)}
                  className="font-medium text-brand-700 hover:underline dark:text-brand-300"
                >
                  {open ? 'Show less' : `+${rest} more`}
                </button>
              </li>
            )
            : null}
        </ul>
      </div>
    </li>
  )
}

/* ─────────── capacity ─────────── */

function CapacityPanel({
  capacity,
  hasMetrics,
  scopedTo,
}: {
  capacity?: ReturnType<typeof capacityOf>
  hasMetrics: boolean
  scopedTo?: string
}) {
  return (
    <Card className="flex flex-col">
      <PanelHeader
        title="Capacity"
        subtitle="Requested by running pods vs allocatable"
        right={<StatusBadge kind={hasMetrics ? 'healthy' : 'unknown'}>{hasMetrics ? 'usage live' : 'no usage data'}</StatusBadge>}
      />
      {!capacity
        ? (
          <div className="flex flex-1 items-center justify-center gap-2 p-8 text-sm text-content-muted">
            <Spinner size={14} /> Reading pods…
          </div>
        )
        : (
          <CardBody className="flex flex-1 flex-col gap-5">
            <MeterBlock title="CPU" meter={capacity.cpu} format={(v) => formatCpu(v)} unit="cores" />
            <MeterBlock title="Memory" meter={capacity.memory} format={(v) => formatBytes(v)} />
            <div>
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-[13px] font-medium text-content">Pod slots</span>
                <span className="font-mono text-xs tabular-nums text-content-muted">
                  {capacity.pods.count} / {capacity.pods.allocatable}
                </span>
              </div>
              <Bar
                className="mt-2"
                value={pct(capacity.pods.count, capacity.pods.allocatable)}
                color={loadColor(pct(capacity.pods.count, capacity.pods.allocatable))}
                label={`Pod slots ${pct(capacity.pods.count, capacity.pods.allocatable)}% used`}
              />
              <div className="mt-1.5 text-xs text-content-subtle">
                {Math.max(0, capacity.pods.allocatable - capacity.pods.count)} free across all nodes
              </div>
            </div>
            {!hasMetrics || scopedTo
              ? (
                <div className="mt-auto space-y-1 text-xs leading-relaxed text-content-subtle">
                  {scopedTo ? <p>Requests count pods in {scopedTo} only; allocatable is the whole cluster.</p> : null}
                  {!hasMetrics ? <p>Live usage appears when metrics-server is serving metrics.k8s.io.</p> : null}
                </div>
              )
              : null}
          </CardBody>
        )}
    </Card>
  )
}

function MeterBlock({ title, meter, format, unit }: { title: string; meter: Meter; format(v: number): string; unit?: string }) {
  const req = pct(meter.requested, meter.allocatable)
  const lim = pct(meter.limits, meter.allocatable)
  const used = meter.used === undefined ? undefined : pct(meter.used, meter.allocatable)
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[13px] font-medium text-content">{title}</span>
        <span className="font-mono text-xs tabular-nums text-content-muted">
          {format(meter.requested)} / {format(meter.allocatable)}{unit ? ` ${unit}` : ''}
        </span>
      </div>
      <div className="mt-2 space-y-1">
        <Bar value={req} color={loadColor(req)} label={`${title} requested ${req}%`} />
        {used !== undefined
          ? <Bar value={used} color="var(--color-violet-500)" label={`${title} used ${used}%`} className="h-1" />
          : null}
      </div>
      <div className="mt-1.5 flex flex-wrap gap-x-3 text-xs text-content-subtle">
        <span><span className="tabular-nums text-content-muted">{req}%</span> requested</span>
        {used !== undefined ? <span><span className="tabular-nums text-content-muted">{used}%</span> used</span> : null}
        <span title="Sum of container limits. Above 100% the node can be overcommitted if every pod bursts at once.">
          <span className="tabular-nums text-content-muted">{lim}%</span> limits{lim > 100 ? ' · overcommitted' : ''}
        </span>
      </div>
    </div>
  )
}

/* ─────────── nodes ─────────── */

const NODE_PREVIEW = 8

function NodesPanel({ rows, hasMetrics }: { rows: NodeRow[]; hasMetrics: boolean }) {
  const [all, setAll] = useState(false)
  const shown = all ? rows : rows.slice(0, NODE_PREVIEW)
  return (
    <Card>
      <PanelHeader
        title="Nodes"
        subtitle={`${rows.length} node${rows.length === 1 ? '' : 's'} · problems first, then by CPU requested`}
        right={<ViewAll section="nodes" label="All nodes" />}
      />
      {rows.length === 0 ? <EmptyState compact title="No nodes reported" /> : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-left text-[13px]">
            <thead>
              <tr className="border-b border-edge-subtle text-xs text-content-subtle">
                <th className="px-5 py-2 font-medium">Node</th>
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="w-[16%] px-3 py-2 font-medium">CPU requested</th>
                <th className="w-[16%] px-3 py-2 font-medium">Memory requested</th>
                <th className="px-3 py-2 font-medium">Pods</th>
                <th className="px-3 py-2 font-medium">Kubelet</th>
                <th className="px-5 py-2 text-right font-medium">Age</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-edge-subtle">
              {shown.map((n) => <NodeTableRow key={n.name} row={n} hasMetrics={hasMetrics} />)}
            </tbody>
          </table>
        </div>
      )}
      {rows.length > NODE_PREVIEW
        ? (
          <div className="border-t border-edge-subtle px-5 py-2">
            <button type="button" onClick={() => setAll((v) => !v)} className="text-xs font-medium text-brand-700 hover:underline dark:text-brand-300">
              {all ? 'Show fewer' : `Show all ${rows.length} nodes`}
            </button>
          </div>
        )
        : null}
    </Card>
  )
}

function NodeTableRow({ row, hasMetrics }: { row: NodeRow; hasMetrics: boolean }) {
  const status: { kind: 'healthy' | 'failed' | 'paused' | 'degraded'; text: string } = !row.ready
    ? { kind: 'failed', text: 'Not ready' }
    : row.cordoned
    ? { kind: 'paused', text: 'Cordoned' }
    : row.pressure.length
    ? { kind: 'degraded', text: row.pressure[0].replace('Pressure', ' pressure') }
    : { kind: 'healthy', text: 'Ready' }
  return (
    <tr className="hover:bg-surface-hover/40">
      <td className="max-w-[18rem] px-5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <ObjLink obj={{ kind: 'nodes', name: row.name }} className="text-[13px] font-medium" />
          {row.roles.map((r) => (
            <span key={r} className="shrink-0 rounded bg-surface-sunken px-1.5 py-px text-[10px] font-medium text-content-muted">{r}</span>
          ))}
        </div>
      </td>
      <td className="px-3 py-2.5" title={row.pressure.join(', ') || undefined}>
        <StatusBadge kind={status.kind}>{status.text}</StatusBadge>
      </td>
      <td className="px-3 py-2.5"><NodeMeter meter={row.cpu} format={formatCpu} hasMetrics={hasMetrics} /></td>
      <td className="px-3 py-2.5"><NodeMeter meter={row.memory} format={formatBytes} hasMetrics={hasMetrics} /></td>
      <td className="px-3 py-2.5 font-mono text-xs tabular-nums text-content-muted">{row.pods.count} / {row.pods.allocatable}</td>
      <td className="px-3 py-2.5 font-mono text-xs text-content-muted">{row.kubelet ?? '—'}</td>
      <td className="px-5 py-2.5 text-right text-xs tabular-nums text-content-muted">{age(row.created)}</td>
    </tr>
  )
}

function NodeMeter({ meter, format, hasMetrics }: { meter: Meter; format(v: number): string; hasMetrics: boolean }) {
  const req = pct(meter.requested, meter.allocatable)
  const used = meter.used === undefined ? undefined : pct(meter.used, meter.allocatable)
  const label = `${format(meter.requested)} of ${format(meter.allocatable)} requested` +
    (used !== undefined ? ` · ${format(meter.used!)} used (${used}%)` : '')
  return (
    <div className="min-w-[7rem]" title={label}>
      <div className="flex items-baseline justify-between text-xs">
        <span className="tabular-nums text-content">{req}%</span>
        {hasMetrics && used !== undefined ? <span className="tabular-nums text-content-subtle">{used}% used</span> : null}
      </div>
      <Bar className="mt-1" value={req} color={loadColor(req)} label={label} />
    </div>
  )
}

/* ─────────── workloads ─────────── */

function WorkloadsPanel({ rows, loading }: { rows: WorkloadRow[]; loading: boolean }) {
  const total = rows.reduce((n, r) => n + r.total, 0)
  return (
    <Card className="flex flex-col">
      <PanelHeader title="Workloads" subtitle="Healthy out of total, by kind" right={<ViewAll section="deployments" />} />
      {loading && rows.length === 0
        ? (
          <div className="flex flex-1 items-center justify-center gap-2 p-8 text-sm text-content-muted">
            <Spinner size={14} /> Loading…
          </div>
        )
        : total === 0
        ? <EmptyState compact title="No workloads" description="Deployments, StatefulSets, DaemonSets and Jobs appear here." />
        : (
          <ul className="flex-1 divide-y divide-edge-subtle">
            {rows.map((r) => <WorkloadKindRow key={r.section} row={r} />)}
          </ul>
        )}
    </Card>
  )
}

function WorkloadKindRow({ row }: { row: WorkloadRow }) {
  const bad = row.total - row.healthy
  return (
    <li className="px-5 py-3">
      <div className="flex items-baseline justify-between gap-3">
        <a
          {...inAppLink(platformHref(row.section))}
          className="text-[13px] font-medium text-content hover:text-brand-700 hover:underline dark:hover:text-brand-300"
        >
          {row.label}
        </a>
        <span className="text-xs text-content-muted">
          <span className="font-semibold tabular-nums text-content">{row.healthy}</span>
          <span className="tabular-nums"> / {row.total}</span> {row.healthyLabel}
        </span>
      </div>
      {row.total > 0
        ? (
          <div className="mt-2 flex h-1.5 gap-0.5 overflow-hidden rounded-full" title={`${row.healthy} healthy · ${bad} not`}>
            {row.healthy > 0 ? <div className="h-full bg-emerald-500" style={{ flexGrow: row.healthy }} /> : null}
            {bad > 0 ? <div className="h-full bg-amber-500" style={{ flexGrow: bad }} /> : null}
          </div>
        )
        : <div className="mt-2 h-1.5 rounded-full bg-surface-sunken" />}
      {row.unhealthy.length
        ? (
          <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px]">
            {row.unhealthy.slice(0, 3).map((o) => (
              <span key={`${o.namespace}/${o.name}`} className="flex min-w-0 items-center gap-1">
                <ObjLink obj={o} className="max-w-[16rem]" />
                {o.note ? <span className="shrink-0 text-content-subtle">· {o.note}</span> : null}
              </span>
            ))}
            {row.unhealthy.length > 3
              ? <span className="text-content-subtle">+{row.unhealthy.length - 3} more</span>
              : null}
          </div>
        )
        : null}
    </li>
  )
}

/* ─────────── pods ─────────── */

const PHASES: Array<{ phase: PodPhase; color: string; dot: string }> = [
  { phase: 'Running', color: 'var(--color-emerald-500)', dot: 'bg-emerald-500' },
  { phase: 'Pending', color: 'var(--color-amber-500)', dot: 'bg-amber-500' },
  { phase: 'Failed', color: 'var(--color-rose-500)', dot: 'bg-rose-500' },
  { phase: 'Succeeded', color: 'var(--color-brand-500)', dot: 'bg-brand-500' },
  { phase: 'Unknown', color: 'var(--color-slate-400)', dot: 'bg-slate-400' },
]

function PodsPanel({ phases, restarts, className }: { phases?: Record<PodPhase, number>; restarts: RestartRow[]; className?: string }) {
  const total = phases ? Object.values(phases).reduce((a, b) => a + b, 0) : 0
  return (
    <Card className={cn('flex flex-col', className)}>
      <PanelHeader title="Pods" subtitle={phases ? `${total} pods by phase` : 'Loading…'} right={<ViewAll section="pods" />} />
      {!phases
        ? (
          <div className="flex flex-1 items-center justify-center gap-2 p-8 text-sm text-content-muted">
            <Spinner size={14} /> Loading…
          </div>
        )
        : (
          <>
            <CardBody className="space-y-3">
              {total > 0
                ? (
                  <div className="flex h-2.5 w-full gap-0.5 overflow-hidden rounded-full" role="img" aria-label="Pods by phase">
                    {PHASES.filter((p) => phases[p.phase] > 0).map((p) => (
                      <div
                        key={p.phase}
                        className="h-full transition-[flex-grow] duration-500"
                        style={{ flexGrow: phases[p.phase], backgroundColor: p.color }}
                        title={`${p.phase}: ${phases[p.phase]}`}
                      />
                    ))}
                  </div>
                )
                : <div className="h-2.5 rounded-full bg-surface-sunken" />}
              <ul className="grid grid-cols-3 gap-x-4 gap-y-3">
                {PHASES.map((p) => (
                  <li key={p.phase} className="min-w-0">
                    <div className="flex items-center gap-1.5 text-xs text-content-subtle">
                      <span className={cn('h-2 w-2 shrink-0 rounded-full', p.dot)} aria-hidden />
                      {p.phase}
                    </div>
                    <div className="mt-0.5 text-base font-semibold tabular-nums text-content">
                      {phases[p.phase]}
                      <span className="ml-1 text-xs font-normal text-content-subtle">{pct(phases[p.phase], total)}%</span>
                    </div>
                  </li>
                ))}
              </ul>
            </CardBody>
            <div className="flex-1 border-t border-edge-subtle">
              <div className="px-5 pb-1 pt-3 text-xs font-medium text-content-subtle">Most restarted containers</div>
              {restarts.length === 0
                ? <p className="px-5 pb-4 text-xs text-content-muted">No container has restarted.</p>
                : (
                  <ul className="pb-2">
                    {restarts.map((r) => (
                      <li key={`${r.namespace}/${r.pod}/${r.container}`} className="flex items-center gap-3 px-5 py-1.5 text-xs">
                        <div className="min-w-0 flex-1">
                          <ObjLink obj={{ kind: 'pods', name: r.pod, namespace: r.namespace }} className="block" />
                          <div className="truncate text-[11px] text-content-subtle">
                            {r.container}
                            {r.since ? ` · last exit ${age(r.since)} ago` : ''}
                          </div>
                        </div>
                        {r.reason
                          ? <code className="shrink-0 rounded bg-surface-sunken px-1.5 py-0.5 font-mono text-[10px] text-content-muted">{r.reason}</code>
                          : null}
                        <span className="w-10 shrink-0 text-right font-semibold tabular-nums text-content">{r.restarts}×</span>
                      </li>
                    ))}
                  </ul>
                )}
            </div>
          </>
        )}
    </Card>
  )
}

/* ─────────── namespaces ─────────── */

const NS_PREVIEW = 8

function NamespacesPanel({ rows, className }: { rows?: NamespaceRow[]; className?: string }) {
  const [all, setAll] = useState(false)
  const shown = rows ? (all ? rows : rows.slice(0, NS_PREVIEW)) : []
  return (
    <Card className={cn('flex flex-col', className)}>
      <PanelHeader
        title="Namespaces"
        subtitle="Where the pods and their requests sit · attention first"
        right={<ViewAll section="namespaces" />}
      />
      {!rows
        ? (
          <div className="flex flex-1 items-center justify-center gap-2 p-8 text-sm text-content-muted">
            <Spinner size={14} /> Loading…
          </div>
        )
        : rows.length === 0
        ? <EmptyState compact title="No pods yet" />
        : (
          <div className="flex-1 overflow-x-auto">
            <table className="w-full min-w-[560px] text-left text-[13px]">
              <thead>
                <tr className="border-b border-edge-subtle text-xs text-content-subtle">
                  <th className="px-5 py-2 font-medium">Namespace</th>
                  <th className="px-3 py-2 text-right font-medium">Pods</th>
                  <th className="px-3 py-2 text-right font-medium">Attention</th>
                  <th className="px-3 py-2 text-right font-medium">Restarts</th>
                  <th className="px-3 py-2 text-right font-medium">CPU req.</th>
                  <th className="px-5 py-2 text-right font-medium">Memory req.</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-edge-subtle">
                {shown.map((r) => (
                  <tr key={r.namespace} className="hover:bg-surface-hover/40">
                    <td className="max-w-[16rem] px-5 py-2">
                      <ObjLink obj={{ kind: 'namespaces', name: r.namespace }} className="block" />
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-content">
                      {r.pods}
                      <span className="ml-1 text-xs text-content-subtle">({r.running} running)</span>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">
                      {r.attention
                        ? (
                          <span className="inline-flex items-center gap-1 font-semibold text-content">
                            <span className="h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden />
                            {r.attention}
                          </span>
                        )
                        : <span className="text-content-subtle">0</span>}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-content-muted">{r.restarts}</td>
                    <td className="px-3 py-2 text-right font-mono text-xs tabular-nums text-content-muted">{formatCpu(r.cpuReq)}</td>
                    <td className="px-5 py-2 text-right font-mono text-xs tabular-nums text-content-muted">{formatBytes(r.memReq)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      {rows && rows.length > NS_PREVIEW
        ? (
          <div className="border-t border-edge-subtle px-5 py-2">
            <button type="button" onClick={() => setAll((v) => !v)} className="text-xs font-medium text-brand-700 hover:underline dark:text-brand-300">
              {all ? 'Show fewer' : `Show all ${rows.length} namespaces`}
            </button>
          </div>
        )
        : null}
    </Card>
  )
}

/* ─────────── events ─────────── */

interface EventLike {
  type?: string
  reason?: string
  message?: string
  count?: number
  lastTimestamp?: string
  eventTime?: string
  metadata?: { creationTimestamp?: string }
  involvedObject?: { kind?: string; name?: string; namespace?: string }
}

const EVENT_LIMIT = 8

function eventTime(e: EventLike): string | undefined {
  return e.lastTimestamp ?? e.eventTime ?? e.metadata?.creationTimestamp
}

function EventsPanel({ events, loading }: { events?: EventLike[]; loading: boolean }) {
  const warnings = (events ?? []).filter((e) => e.type === 'Warning')
  const [choice, setChoice] = useState<'warnings' | 'all' | null>(null)
  // Warnings first when there are any; the reader can always switch.
  const mode = choice ?? (warnings.length ? 'warnings' : 'all')
  const list = (mode === 'warnings' ? warnings : events ?? [])
    .slice()
    .sort((a, b) => new Date(eventTime(b) ?? 0).getTime() - new Date(eventTime(a) ?? 0).getTime())
    .slice(0, EVENT_LIMIT)
  return (
    <Card className="flex flex-col">
      <PanelHeader
        title="Events"
        subtitle="Newest first"
        right={events
          ? (
            <div className={segmentedTrackClass} role="group" aria-label="Event filter">
              <button type="button" aria-pressed={mode === 'warnings'} onClick={() => setChoice('warnings')} className={segmentClass(mode === 'warnings', { size: 'xs' })}>
                Warnings <span className="tabular-nums text-content-subtle">{warnings.length}</span>
              </button>
              <button type="button" aria-pressed={mode === 'all'} onClick={() => setChoice('all')} className={segmentClass(mode === 'all', { size: 'xs' })}>
                All <span className="tabular-nums text-content-subtle">{events.length}</span>
              </button>
            </div>
          )
          : null}
      />
      {loading && !events
        ? (
          <div className="flex flex-1 items-center justify-center gap-2 p-8 text-sm text-content-muted">
            <Spinner size={14} /> Loading…
          </div>
        )
        : list.length === 0
        ? (
          <EmptyState
            compact
            className="flex-1"
            title={mode === 'warnings' ? 'No warning events' : 'No recent events'}
            description="Kubernetes keeps events for about an hour."
          />
        )
        : (
          <ul className="flex-1 divide-y divide-edge-subtle">
            {list.map((e, i) => <EventRow key={i} ev={e} />)}
          </ul>
        )}
      <div className="border-t border-edge-subtle px-5 py-2">
        <ViewAll section="events" label="All events" />
      </div>
    </Card>
  )
}

function EventRow({ ev }: { ev: EventLike }) {
  const warn = ev.type === 'Warning'
  const obj = ev.involvedObject
  return (
    <li className="px-5 py-2.5">
      <div className="flex items-center gap-2">
        <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', warn ? 'bg-amber-500' : 'bg-slate-400')} aria-label={ev.type ?? 'Normal'} />
        <span className="truncate text-xs font-semibold text-content">{ev.reason ?? '—'}</span>
        {ev.count && ev.count > 1 ? <span className="shrink-0 text-[11px] tabular-nums text-content-subtle">×{ev.count}</span> : null}
        <span className="ml-auto shrink-0 text-[11px] tabular-nums text-content-subtle">{age(eventTime(ev))}</span>
      </div>
      {ev.message ? <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-content-muted">{ev.message}</p> : null}
      {obj?.name && obj.kind
        ? (
          <div className="mt-0.5 flex min-w-0 text-[11px]">
            <span className="mr-1 shrink-0 text-content-subtle">{obj.kind}</span>
            <ObjLink obj={{ kind: obj.kind, name: obj.name, namespace: obj.namespace }} />
          </div>
        )
        : null}
    </li>
  )
}

/* ─────────── top consumers (metrics-server only) ─────────── */

interface TopRow {
  name: string
  namespace?: string
  cpu: number
  mem: number
}

function TopConsumers({ samples }: { samples: UsageSample[] }) {
  const rows: TopRow[] = samples.map((p) => {
    let cpu = 0
    let mem = 0
    for (const c of p.containers ?? []) {
      cpu += parseQuantity(c.usage?.cpu)
      mem += parseQuantity(c.usage?.memory)
    }
    return { name: p.metadata.name, namespace: p.metadata.namespace, cpu, mem }
  })
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
      <TopList title="Top pods by CPU" rows={rows.slice().sort((a, b) => b.cpu - a.cpu)} unit="cpu" />
      <TopList title="Top pods by memory" rows={rows.slice().sort((a, b) => b.mem - a.mem)} unit="mem" />
    </div>
  )
}

function TopList({ title, rows, unit }: { title: string; rows: TopRow[]; unit: 'cpu' | 'mem' }) {
  const top = rows.slice(0, 5)
  const max = Math.max(...top.map((r) => (unit === 'cpu' ? r.cpu : r.mem)), unit === 'cpu' ? 0.001 : 1)
  return (
    <Card>
      <PanelHeader title={title} subtitle="Live usage from metrics-server" />
      <ul className="divide-y divide-edge-subtle">
        {top.map((p) => {
          const v = unit === 'cpu' ? p.cpu : p.mem
          return (
            <li key={`${p.namespace}/${p.name}`} className="px-5 py-2.5">
              <div className="flex items-baseline justify-between gap-3 text-xs">
                <ObjLink obj={{ kind: 'pods', name: p.name, namespace: p.namespace }} />
                <span className="shrink-0 font-mono tabular-nums text-content">{unit === 'cpu' ? formatCpu(v) : formatBytes(v)}</span>
              </div>
              <Bar
                className="mt-1.5"
                value={(v / max) * 100}
                color={unit === 'cpu' ? 'var(--color-brand-500)' : 'var(--color-violet-500)'}
                label={`${p.name} ${unit === 'cpu' ? formatCpu(v) : formatBytes(v)}`}
              />
            </li>
          )
        })}
      </ul>
    </Card>
  )
}

/* ─────────── go to ─────────── */

function QuickStartCard({
  title,
  description,
  links,
}: {
  title: string
  description: string
  links: readonly { label: string; section: string }[]
}) {
  return (
    <Card className="h-full">
      <CardBody className="space-y-3">
        <div>
          <div className="text-sm font-semibold text-content">{title}</div>
          <p className="mt-1 text-xs leading-relaxed text-content-muted">{description}</p>
        </div>
        <ul className="flex flex-wrap gap-1.5">
          {links.map((l) => (
            <li key={l.section}>
              <a
                {...inAppLink(platformHref(l.section))}
                className="inline-flex items-center gap-1 rounded-md bg-surface-sunken px-2 py-1 text-xs font-medium text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
              >
                {l.label}
              </a>
            </li>
          ))}
        </ul>
      </CardBody>
    </Card>
  )
}

/* ─────────── icons ─────────── */

function IconK8s() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 2 4 6v12l8 4 8-4V6z" />
      <path d="M12 2v20" />
      <path d="m4 6 16 12" />
      <path d="m20 6-16 12" />
    </svg>
  )
}
function IconArrow() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M5 12h14" />
      <path d="m12 5 7 7-7 7" />
    </svg>
  )
}
function IconCheck({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M20 6 9 17l-5-5" />
    </svg>
  )
}
function IconAlert() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  )
}
function IconWarn() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 8v5" />
      <path d="M12 17h.01" />
    </svg>
  )
}
