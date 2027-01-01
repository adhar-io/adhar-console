/**
 * Which icon each category tab carries — Kubernetes pages (shell-ui
 * `k8s-sections.ts`) and Adhar Resource kinds (`xr-sections.ts`), by their
 * `?section=` id.
 *
 * The registries the sidebar is built from carry no icons (a sidebar row is a
 * category, not a page), so the tab rows had none. This is the lookup; the
 * drawings are in `category-tab-icons.tsx`. Kept JSX-free so
 * `category-tab-icons_test.ts` can walk every row: each tab must resolve to an
 * icon, and no two tabs of one row may share one.
 */

export const ICON_NAMES = [
  'hexagon', 'server', 'namespace', 'gauge', 'rocket', 'cylinder', 'gridDots', 'copies', 'playSquare', 'clock',
  'cube', 'scale', 'wheel', 'network', 'target', 'ingress', 'gate', 'route', 'shapes', 'shield',
  'drive', 'layers', 'doc', 'key', 'badge', 'user', 'link', 'users', 'globe', 'fileCheck',
  'alert', 'slash', 'pulse', 'lines', 'chart', 'graph', 'compass', 'braces', 'window', 'pipeline',
  'branch', 'stages', 'repo', 'bolt', 'plug', 'gear', 'hourglass', 'chip', 'bot', 'vector',
  'search', 'table', 'bucket', 'hash', 'queue', 'mail', 'spans', 'heart', 'coin', 'lock',
  'rotate', 'archive', 'flask', 'history', 'building', 'folder', 'sliders',
] as const

export type IconName = (typeof ICON_NAMES)[number]

export const CATEGORY_TAB_ICON: Readonly<Record<string, IconName>> = {
  /* ── Kubernetes ── */
  // Cluster
  clusters: 'hexagon',
  nodes: 'server',
  namespaces: 'namespace',
  quotas: 'gauge',
  // Workloads
  deployments: 'rocket',
  statefulsets: 'cylinder',
  daemonsets: 'gridDots',
  replicasets: 'copies',
  jobs: 'playSquare',
  cronjobs: 'clock',
  pods: 'cube',
  autoscaling: 'scale',
  releases: 'wheel',
  // Networking
  'k8s-services': 'network',
  endpoints: 'target',
  ingresses: 'ingress',
  gateways: 'gate',
  'gateway-routes': 'route',
  'gateway-classes': 'shapes',
  'network-policies': 'shield',
  // Storage
  pvcs: 'drive',
  pvs: 'cylinder',
  'storage-classes': 'layers',
  // Config & Secrets
  configmaps: 'doc',
  secrets: 'key',
  // Access & policy
  'service-accounts': 'badge',
  roles: 'user',
  'role-bindings': 'link',
  'cluster-roles': 'users',
  'cluster-role-bindings': 'globe',
  policies: 'fileCheck',
  'policy-violations': 'alert',
  'policy-exceptions': 'slash',
  // Observability
  events: 'pulse',
  logs: 'lines',
  metrics: 'chart',
  graph: 'graph',
  explore: 'compass',
  crds: 'braces',

  /* ── Adhar Resources ── */
  // Compute & delivery
  applications: 'window',
  services: 'server',
  pipelines: 'pipeline',
  gitops: 'branch',
  'release-flows': 'stages',
  repositories: 'repo',
  scaling: 'scale',
  functions: 'bolt',
  webhooks: 'plug',
  'batch-jobs': 'playSquare',
  'durable-workers': 'gear',
  'temporal-namespaces': 'hourglass',
  // AI
  models: 'chip',
  'agent-workloads': 'bot',
  // Data
  databases: 'cylinder',
  'nosql-databases': 'braces',
  'graph-databases': 'graph',
  'vector-stores': 'vector',
  search: 'search',
  caches: 'bolt',
  tables: 'table',
  buckets: 'bucket',
  'storage-volumes': 'drive',
  // Messaging
  topics: 'hash',
  queues: 'queue',
  messaging: 'mail',
  // Infrastructure
  'xr-clusters': 'hexagon',
  networks: 'network',
  environments: 'layers',
  // Observability
  'metrics-stacks': 'chart',
  logging: 'lines',
  traces: 'spans',
  'health-checks': 'heart',
  'cost-trackers': 'coin',
  // Security & resilience
  'auth-stacks': 'lock',
  'secret-stores': 'key',
  'secret-rotations': 'rotate',
  'compliance-policies': 'fileCheck',
  'backup-policies': 'archive',
  'game-days': 'flask',
  restores: 'history',
  // Tenancy
  organisations: 'building',
  teams: 'users',
  projects: 'folder',
  'platform-configs': 'sliders',
}

/** The icon of a curated tab; `undefined` for a kind no registry names (drawn as its initial). */
export function categoryTabIconName(id: string): IconName | undefined {
  return Object.hasOwn(CATEGORY_TAB_ICON, id) ? CATEGORY_TAB_ICON[id] : undefined
}

/** The letter a kind without a curated icon is drawn with: the first letter or digit of its label. */
export function tabInitial(label: string | undefined): string {
  return (/[a-z0-9]/i.exec(label ?? '')?.[0] ?? '?').toUpperCase()
}
