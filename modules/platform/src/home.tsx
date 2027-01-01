import { lazy, Suspense } from 'react'
import { dynamicXrPlural, k8sCategoryOf, k8sPageOf, PageHeader, Spinner, XR_SECTION_BY_ID } from '@adhar/shell-ui'
import { CategoryPage } from './components/category-page.tsx'
import { categoryTabIcon } from './views/category-tab-icons.tsx'
import { ConnectionGate } from './components/connection-banner.tsx'
import { ChaosView } from './views/chaos.tsx'
import { PlatformDashboard } from './views/dashboard.tsx'
import { ClusterView } from './views/cluster-list.tsx'
import { NodesView } from './views/nodes-list.tsx'
import { WorkloadView } from './views/workload-list.tsx'
import { PodsView } from './views/pod-list.tsx'
import { NetworkingView } from './views/networking-list.tsx'
import { StorageView } from './views/storage-list.tsx'
import { ConfigView } from './views/config-list.tsx'
import { RbacView } from './views/rbac-list.tsx'
import { EventsView } from './views/events-list.tsx'
import { CrdBrowser } from './views/crd-browser.tsx'
import { ResourceBrowser } from './views/resource-browser.tsx'
import { CloudShell } from './views/cloud-shell.tsx'
import { LogsViewer } from './views/logs-viewer.tsx'
import { MetricsView } from './views/metrics-view.tsx'
import { CiRunsView } from './views/ci-runs.tsx'
import { PolicyView } from './views/policy-list.tsx'
import { ObservabilityView } from './views/observability-list.tsx'
import { MarketplaceView } from './views/marketplace.tsx'
import {
  ApiContractsView,
  ApplicationsView,
  BucketsView,
  CachesView,
  CertificatesView,
  DatabasesView,
  DataPipelinesView,
  DomainsView,
  EnvironmentsView,
  LoadBalancersView,
  PipelinesView,
  QueuesView,
  RoutesView,
  SecretStoresView,
  TopicsView,
} from './views/xr-kinds.tsx'
import { XrDynamicPage, XrFamilyPage } from './views/xr-family.tsx'
import { PlatformCatalog } from './views/catalog.tsx'
import { NamespacesView } from './views/namespaces-list.tsx'
import { AutoscalingView } from './views/autoscaling-list.tsx'
import { QuotasView } from './views/quotas-view.tsx'
import { ReleasesView } from './views/releases-list.tsx'
import { ClusterProvider } from './components/cluster-picker.tsx'
import { useActiveNamespace } from './data/client.ts'

// The knowledge graph pulls in @xyflow (+ its stylesheet) — the heaviest
// dependency in Home that only one section uses — so it loads on demand.
const KnowledgeGraph = lazy(() => import('./views/knowledge-graph.tsx').then((m) => ({ default: m.KnowledgeGraph })))

// Workflows (Argo, design 0026 §6.1) is a module of its own: every `workflows`
// / `workflow-*` section loads it on demand, which keeps its canvas (@xyflow),
// its data layer and its views out of Home's chunk (workflows/chunks_test.ts).
const WorkflowsArea = lazy(() => import('./workflows/area.tsx').then((m) => ({ default: m.WorkflowsArea })))

/** `workflows` and every `workflow-*` section belong to the Workflows area. */
function isWorkflowSection(section: string | undefined): boolean {
  return section === 'workflows' || Boolean(section?.startsWith('workflow-'))
}

type Section =
  | 'dashboard'
  | 'catalog'
  | 'clusters'
  | 'namespaces'
  | 'nodes'
  | 'deployments'
  | 'statefulsets'
  | 'daemonsets'
  | 'replicasets'
  | 'jobs'
  | 'cronjobs'
  | 'autoscaling'
  | 'quotas'
  | 'releases'
  | 'pods'
  | 'k8s-services'
  | 'endpoints'
  | 'ingresses'
  | 'gateways'
  | 'gateway-routes'
  | 'gateway-classes'
  | 'network-policies'
  | 'pvcs'
  | 'pvs'
  | 'storage-classes'
  | 'configmaps'
  | 'secrets'
  | 'service-accounts'
  | 'roles'
  | 'role-bindings'
  | 'cluster-roles'
  | 'cluster-role-bindings'
  | 'events'
  | 'crds'
  | 'explore'
  | 'shell'
  | 'logs'
  | 'metrics'
  | 'ci'
  | 'chaos'
  | 'graph'
  | 'policies'
  | 'policy-violations'
  | 'policy-exceptions'
  | 'observability'
  | 'marketplace'
  | 'applications'
  | 'databases'
  | 'data-pipelines'
  | 'pipelines'
  | 'routes'
  | 'caches'
  | 'buckets'
  | 'topics'
  | 'environments'
  | 'domains'
  | 'api-contracts'
  | 'queues'
  | 'certificates'
  | 'secret-stores'
  | 'load-balancers'

interface SectionDef {
  id: Section
  label: string
  description: string
  kind: 'k8s' | 'xr' | 'marketplace'
}

const SECTIONS: Record<Section, SectionDef> = {
  dashboard: {
    id: 'dashboard',
    label: 'Platform Dashboard',
    description: 'Cluster pulse — capacity, pod phases, node health, recent events at a glance.',
    kind: 'k8s',
  },
  clusters: {
    id: 'clusters',
    label: 'Clusters',
    description: 'Cluster capacity, version, and API surface.',
    kind: 'k8s',
  },
  namespaces: {
    id: 'namespaces',
    label: 'Namespaces',
    description: 'Namespaces with quota usage, limit ranges, labels — create, inspect, delete.',
    kind: 'k8s',
  },
  nodes: {
    id: 'nodes',
    label: 'Nodes',
    description: 'Every worker — capacity, conditions, taints, drain, system info.',
    kind: 'k8s',
  },
  // One page per workload kind (tabs of the Workloads category); the old
  // combined `workloads` id is an alias for Deployments (k8s-sections.ts).
  deployments: { id: 'deployments', label: 'Deployments', description: 'Deployments with rollout status.', kind: 'k8s' },
  statefulsets: { id: 'statefulsets', label: 'StatefulSets', description: 'StatefulSets.', kind: 'k8s' },
  daemonsets: { id: 'daemonsets', label: 'DaemonSets', description: 'DaemonSets.', kind: 'k8s' },
  replicasets: { id: 'replicasets', label: 'ReplicaSets', description: 'ReplicaSets.', kind: 'k8s' },
  jobs: { id: 'jobs', label: 'Jobs', description: 'Jobs.', kind: 'k8s' },
  cronjobs: { id: 'cronjobs', label: 'CronJobs', description: 'CronJobs.', kind: 'k8s' },
  quotas: {
    id: 'quotas',
    label: 'Quota & Limits',
    description: 'ResourceQuotas and LimitRanges — live usage, namespace coverage, create, edit, delete.',
    kind: 'k8s',
  },
  autoscaling: {
    id: 'autoscaling',
    label: 'Autoscaling',
    description: 'HorizontalPodAutoscalers — current vs target metrics, min/max, scaling activity.',
    kind: 'k8s',
  },
  releases: {
    id: 'releases',
    label: 'Helm Releases',
    description: 'Installed Helm releases — revisions, status, values, uninstall.',
    kind: 'k8s',
  },
  pods: {
    id: 'pods',
    label: 'Pods',
    description: 'Live pods with logs, shell, metrics, and YAML edit.',
    kind: 'k8s',
  },
  // One page per networking / storage / config kind (tabs of their
  // categories); the old combined ids are aliases (k8s-sections.ts).
  'k8s-services': { id: 'k8s-services', label: 'Services', description: 'Services.', kind: 'k8s' },
  endpoints: { id: 'endpoints', label: 'Endpoints', description: 'Endpoints.', kind: 'k8s' },
  ingresses: { id: 'ingresses', label: 'Ingresses', description: 'Ingresses.', kind: 'k8s' },
  gateways: { id: 'gateways', label: 'Gateways', description: 'Gateways.', kind: 'k8s' },
  'gateway-routes': { id: 'gateway-routes', label: 'Routes', description: 'Routes.', kind: 'k8s' },
  'gateway-classes': { id: 'gateway-classes', label: 'Gateway Classes', description: 'Gateway Classes.', kind: 'k8s' },
  'network-policies': { id: 'network-policies', label: 'Network Policies', description: 'Network Policies.', kind: 'k8s' },
  pvcs: { id: 'pvcs', label: 'PersistentVolumeClaims', description: 'PersistentVolumeClaims.', kind: 'k8s' },
  pvs: { id: 'pvs', label: 'PersistentVolumes', description: 'PersistentVolumes.', kind: 'k8s' },
  'storage-classes': { id: 'storage-classes', label: 'StorageClasses', description: 'StorageClasses.', kind: 'k8s' },
  configmaps: { id: 'configmaps', label: 'ConfigMaps', description: 'ConfigMaps.', kind: 'k8s' },
  secrets: { id: 'secrets', label: 'Secrets', description: 'Secrets.', kind: 'k8s' },
  'service-accounts': { id: 'service-accounts', label: 'ServiceAccounts', description: 'ServiceAccounts.', kind: 'k8s' },
  roles: { id: 'roles', label: 'Roles', description: 'Roles.', kind: 'k8s' },
  'role-bindings': { id: 'role-bindings', label: 'RoleBindings', description: 'RoleBindings.', kind: 'k8s' },
  'cluster-roles': { id: 'cluster-roles', label: 'ClusterRoles', description: 'ClusterRoles.', kind: 'k8s' },
  'cluster-role-bindings': { id: 'cluster-role-bindings', label: 'ClusterRoleBindings', description: 'ClusterRoleBindings.', kind: 'k8s' },
  events: {
    id: 'events',
    label: 'Events',
    description: 'Warning + normal events, newest first, auto-refreshed.',
    kind: 'k8s',
  },
  crds: {
    id: 'crds',
    label: 'Custom Resources',
    description: 'Browse CRDs from Argo, Kargo, Crossplane, Kyverno, and more.',
    kind: 'k8s',
  },
  explore: {
    id: 'explore',
    label: 'Explore',
    description: 'Discovery-driven browser for every Kubernetes kind — live tables with kubectl columns, a detail drawer and YAML editing.',
    kind: 'k8s',
  },
  graph: {
    id: 'graph',
    label: 'Knowledge Graph',
    description:
      'Everything the platform runs and how it connects — workloads, pods, images, services, Argo CD applications and the namespaces that own them, live from the cluster. Adhar AI reads the same graph.',
    kind: 'k8s',
  },
  chaos: {
    id: 'chaos',
    label: 'Chaos Engineering',
    description:
      'LitmusChaos experiments — inject pod, network, resource, DNS and node faults on purpose, with the hypothesis stated, a probe judging it, and a way back.',
    kind: 'k8s',
  },
  shell: {
    id: 'shell',
    label: 'Cloud Shell',
    description: 'An in-browser terminal into any pod — runs as you, with your Kubernetes RBAC.',
    kind: 'k8s',
  },
  logs: {
    id: 'logs',
    label: 'Logs',
    description: 'Live, streaming pod logs with follow, filter, and download.',
    kind: 'k8s',
  },
  metrics: {
    id: 'metrics',
    label: 'Metrics',
    description: 'Cluster CPU + memory — node capacity, usage, and the heaviest pods.',
    kind: 'k8s',
  },
  ci: {
    id: 'ci',
    label: 'Builds',
    description: 'Live Tekton PipelineRuns with a task DAG, step logs, and re-run / cancel / delete — plus Pipelines, Tasks and Triggers.',
    kind: 'k8s',
  },
  policies: { id: 'policies', label: 'Policies', description: 'Kyverno policies.', kind: 'k8s' },
  'policy-violations': { id: 'policy-violations', label: 'Violations', description: 'Kyverno violations.', kind: 'k8s' },
  'policy-exceptions': { id: 'policy-exceptions', label: 'Exceptions', description: 'Kyverno exceptions.', kind: 'k8s' },
  observability: {
    id: 'observability',
    label: 'Observability',
    description: 'Prometheus Operator health + ServiceMonitors installed here.',
    kind: 'k8s',
  },
  marketplace: {
    id: 'marketplace',
    label: 'Marketplace',
    description:
      'Curated Helm charts — install in one click with full integration into the platform.',
    kind: 'marketplace',
  },
  applications: {
    id: 'applications',
    label: 'Applications',
    description:
      'End-to-end service claims — repo, image, runtime target, observability wiring.',
    kind: 'xr',
  },
  databases: {
    id: 'databases',
    label: 'Databases',
    description: 'Managed PostgreSQL / MySQL / Mongo claims provisioned via Crossplane.',
    kind: 'xr',
  },
  'data-pipelines': {
    id: 'data-pipelines',
    label: 'Data Pipelines',
    description:
      'ELT & streaming flows — Airbyte connectors, Iceberg tables, MinIO sinks composed end-to-end.',
    kind: 'xr',
  },
  pipelines: {
    id: 'pipelines',
    label: 'Pipelines',
    description: 'CI/CD pipelines — Tekton tasks composed into reusable pipelines.',
    kind: 'xr',
  },
  routes: {
    id: 'routes',
    label: 'Routes',
    description: 'Ingress + TLS + rate-limit composition fronting applications.',
    kind: 'xr',
  },
  caches: {
    id: 'caches',
    label: 'Caches',
    description: 'Redis / Memcached / Dragonfly claims with HA, persistence, and TLS.',
    kind: 'xr',
  },
  buckets: {
    id: 'buckets',
    label: 'Buckets',
    description: 'Object-storage claims fronting S3 / MinIO / GCS — versioning, lifecycle, encryption.',
    kind: 'xr',
  },
  topics: {
    id: 'topics',
    label: 'Topics',
    description: 'Kafka / NATS / RabbitMQ subjects with retention, partitions, and ACL bindings.',
    kind: 'xr',
  },
  // Functions (`/platform?section=functions`) is served by the generic XR view
  // from the shared registry (XR_SECTION_BY_ID, above PlatformSection); they
  // are managed under Develop → Functions. `workflows` is the Workflows area
  // (Argo), dispatched in PlatformHome before this table is consulted.
  environments: {
    id: 'environments',
    label: 'Environments',
    description: 'Namespace blueprints — RBAC, ResourceQuota, NetworkPolicy, observability composed as one.',
    kind: 'xr',
  },
  domains: {
    id: 'domains',
    label: 'Domains',
    description: 'Managed DNS + automatic TLS issuance, alias chains, and geo policies.',
    kind: 'xr',
  },
  'api-contracts': {
    id: 'api-contracts',
    label: 'API Contracts',
    description: 'Published OpenAPI / AsyncAPI / GraphQL surfaces with version, owner, and consumer SLOs.',
    kind: 'xr',
  },
  queues: {
    id: 'queues',
    label: 'Queues',
    description: 'Message queue claims — durability, dead-letter, retries — provisioned via Crossplane.',
    kind: 'xr',
  },
  certificates: {
    id: 'certificates',
    label: 'Certificates',
    description: 'TLS certificate claims — DNS names, issuer, duration, auto-renewal.',
    kind: 'xr',
  },
  'secret-stores': {
    id: 'secret-stores',
    label: 'Secret Stores',
    description: 'External secret store claims — Vault / ESO backends, auth, and sync paths.',
    kind: 'xr',
  },
  'load-balancers': {
    id: 'load-balancers',
    label: 'Load Balancers',
    description: 'Load balancer claims — internal/external, protocol, ports, health checks.',
    kind: 'xr',
  },
  catalog: {
    id: 'catalog',
    label: 'Platform Catalog',
    description: 'Every Adhar Platform abstraction at a glance — claim resources without hand-rolling YAML.',
    kind: 'xr',
  },
}

export default function PlatformHome({ section }: { section?: string } = {}) {
  // An Adhar Resource kind — shown as a tab of its category's page; both come
  // from the registry the sidebar is built from (shell-ui xr-sections.ts).
  const xr = section ? XR_SECTION_BY_ID[section] : undefined
  const { namespace: xrNamespace } = useActiveNamespace()
  if (isWorkflowSection(section)) {
    return (
      <ClusterProvider>
        <Suspense fallback={<div className="flex justify-center py-16 text-content-subtle" aria-busy="true"><Spinner size={16} /></div>}>
          <WorkflowsArea section={section!} />
        </Suspense>
      </ClusterProvider>
    )
  }
  if (xr) {
    return (
      <ClusterProvider>
        <XrFamilyPage section={xr} namespace={xrNamespace} />
      </ClusterProvider>
    )
  }
  // A kind the cluster defines and the registry does not name (`xrd-<plural>`).
  const dynamicPlural = dynamicXrPlural(section)
  if (dynamicPlural) {
    return (
      <ClusterProvider>
        <XrDynamicPage plural={dynamicPlural} namespace={xrNamespace} />
      </ClusterProvider>
    )
  }
  return <PlatformSection section={section} />
}

function PlatformSection({ section }: { section?: string }) {
  // A retired id (`workloads`) opens the page that replaced it.
  const canonical = k8sPageOf(section)?.id ?? section
  const active = (SECTIONS[canonical as Section]?.id ?? 'dashboard') as Section
  const def = SECTIONS[active]
  // Cluster + Namespace selection now live in the top bar (rendered by the host
  // via the shell's shared selection store). Views read the active namespace
  // through the data hooks; drill-down views seed their own picker from it.
  const { namespace } = useActiveNamespace()
  // A Kubernetes page is a tab of its category's page; both come from the
  // registry the sidebar is built from (shell-ui k8s-sections.ts). Pages that
  // belong to another rail (Builds, Chaos) keep a page of their own.
  const category = k8sCategoryOf(active)

  return (
    <ClusterProvider>
      {category ? (
        <CategoryPage
          title={category.label}
          tabs={category.pages.map((p) => ({ id: p.id, label: p.label, description: p.description, icon: categoryTabIcon(p.id, p.label) }))}
          active={active}
        >
          <SectionBody active={active} namespace={namespace} />
        </CategoryPage>
      ) : (
        <div className="space-y-6">
          <PageHeader title={def.label} />
          <ConnectionGate>
            <SectionBody active={active} namespace={namespace} />
          </ConnectionGate>
        </div>
      )}
    </ClusterProvider>
  )
}

function SectionBody({
  active,
  namespace,
}: {
  active: Section
  namespace?: string
}) {
  switch (active) {
    case 'dashboard':
      return <PlatformDashboard />
    case 'clusters':
      return <ClusterView />
    case 'namespaces':
      return <NamespacesView />
    case 'nodes':
      return <NodesView />
    case 'deployments':
    case 'statefulsets':
    case 'daemonsets':
    case 'replicasets':
    case 'jobs':
    case 'cronjobs':
      return <WorkloadView kind={active} namespace={namespace} />
    case 'autoscaling':
      return <AutoscalingView namespace={namespace} />
    case 'quotas':
      return <QuotasView namespace={namespace} />
    case 'releases':
      return <ReleasesView namespace={namespace} />
    case 'pods':
      return <PodsView namespace={namespace} />
    case 'k8s-services':
    case 'endpoints':
    case 'ingresses':
    case 'gateways':
    case 'gateway-routes':
    case 'gateway-classes':
    case 'network-policies':
      return <NetworkingView kind={active} namespace={namespace} />
    case 'pvcs':
    case 'pvs':
    case 'storage-classes':
      return <StorageView kind={active} namespace={namespace} />
    case 'configmaps':
    case 'secrets':
      return <ConfigView kind={active} namespace={namespace} />
    case 'service-accounts':
    case 'roles':
    case 'role-bindings':
    case 'cluster-roles':
    case 'cluster-role-bindings':
      return <RbacView kind={active} namespace={namespace} />
    case 'events':
      return <EventsView namespace={namespace} />
    case 'crds':
      return <CrdBrowser namespace={namespace} />
    case 'explore':
      return <ResourceBrowser namespace={namespace} />
    case 'graph':
      return (
        <Suspense fallback={<div className="flex justify-center py-16 text-content-subtle" aria-busy="true"><Spinner size={16} /></div>}>
          <KnowledgeGraph namespace={namespace} />
        </Suspense>
      )
    case 'chaos':
      return <ChaosView namespace={namespace} />
    case 'shell':
      return <CloudShell namespace={namespace} />
    case 'logs':
      return <LogsViewer namespace={namespace} />
    case 'metrics':
      return <MetricsView />
    case 'ci':
      return <CiRunsView namespace={namespace} />
    case 'policies':
      return <PolicyView view="policies" />
    case 'policy-violations':
      return <PolicyView view="violations" />
    case 'policy-exceptions':
      return <PolicyView view="exceptions" />
    case 'observability':
      return <ObservabilityView />
    case 'marketplace':
      return <MarketplaceView />
    case 'applications':
      return <ApplicationsView namespace={namespace} />
    case 'databases':
      return <DatabasesView namespace={namespace} />
    case 'data-pipelines':
      return <DataPipelinesView namespace={namespace} />
    case 'pipelines':
      return <PipelinesView namespace={namespace} />
    case 'routes':
      return <RoutesView namespace={namespace} />
    case 'caches':
      return <CachesView namespace={namespace} />
    case 'buckets':
      return <BucketsView namespace={namespace} />
    case 'topics':
      return <TopicsView namespace={namespace} />
    case 'environments':
      return <EnvironmentsView />
    case 'domains':
      return <DomainsView namespace={namespace} />
    case 'api-contracts':
      return <ApiContractsView namespace={namespace} />
    case 'queues':
      return <QueuesView namespace={namespace} />
    case 'certificates':
      return <CertificatesView namespace={namespace} />
    case 'secret-stores':
      return <SecretStoresView namespace={namespace} />
    case 'load-balancers':
      return <LoadBalancersView namespace={namespace} />
    case 'catalog':
      return <PlatformCatalog />
  }
}

