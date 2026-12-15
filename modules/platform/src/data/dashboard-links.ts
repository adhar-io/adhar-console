/**
 * The Platform Dashboard's bottom row: where to go next, by area.
 *
 * Each link names a `?section=` id — a page of the Platform module — never a
 * hand-written href, and nav_test.ts checks every id against the registries
 * the sidebar and the module are built from (k8s-sections.ts, xr-sections.ts).
 * The ids are the pages themselves, not the retired combined ones
 * (`workloads`, `networking`, `config`, `rbac`, `storage`, `policy`).
 */
export interface QuickStartGroup {
  title: string
  description: string
  tone: 'brand' | 'amber' | 'emerald' | 'violet'
  links: readonly { label: string; section: string }[]
}

export const QUICK_START: readonly QuickStartGroup[] = [
  {
    title: 'Cluster',
    description: 'Cluster overview, nodes, API surface.',
    tone: 'brand',
    links: [
      { label: 'Clusters', section: 'clusters' },
      { label: 'Nodes', section: 'nodes' },
      { label: 'Events', section: 'events' },
    ],
  },
  {
    title: 'Workloads',
    description: 'Deployments, pods, with logs / shell / yaml.',
    tone: 'emerald',
    links: [
      { label: 'Workloads', section: 'deployments' },
      { label: 'Pods', section: 'pods' },
      { label: 'Networking', section: 'k8s-services' },
    ],
  },
  {
    title: 'Configuration',
    description: 'ConfigMaps, secrets, RBAC, storage, policy.',
    tone: 'amber',
    links: [
      { label: 'Config', section: 'configmaps' },
      { label: 'RBAC', section: 'service-accounts' },
      { label: 'Storage', section: 'pvcs' },
      { label: 'Policy', section: 'policies' },
    ],
  },
  {
    title: 'Adhar Resources',
    description: 'Crossplane composites — apps, databases, pipelines and the full catalog.',
    tone: 'violet',
    links: [
      { label: 'Applications', section: 'applications' },
      { label: 'Databases', section: 'databases' },
      { label: 'Pipelines', section: 'pipelines' },
      { label: 'Platform Catalog', section: 'catalog' },
    ],
  },
]
