import { apiServerFetch } from '../k8s/gateway.ts'
import type { K8sIdentity } from '../k8s/gateway.ts'
import type { ToolDef } from './provider.ts'
import { KYVERNO_POLICY_GVRS, LEGACY_KYVERNO_POLICY_GVRS } from '@adhar/api-clients/kyverno'
import {
  type BackupObj,
  type BslObj,
  type CertObj,
  type ChaosResultObj,
  type HpaObj,
  headroom,
  imagePolicyView,
  type ImagePolicy,
  type LimitRangeObj,
  limitRangeViews,
  nodeHasIssue,
  type NodeObj,
  nodeViews,
  type NodeView,
  pct,
  type PodObj,
  type PolicyReport,
  type PvcObj,
  type QuotaObj,
  quotaViews,
  renderNode,
  type RulesReview,
  type ScaledObjectObj,
  scaledObjectView,
  type ScheduleObj,
  scrub,
  summariseBackups,
  summariseCertificates,
  summariseChaos,
  summariseConfigAudit,
  summariseExposedSecrets,
  summarisePolicyReports,
  summarisePvcs,
  summariseRules,
  summariseVulnRows,
  topFixable,
  type TrivyReport,
  filterVulnRows,
  hpaView,
  vulnRows,
  type XrdObj,
  xrKindOf,
  type XrKind,
  type XrObj,
  xrView,
} from './tools-platform-model.ts'

/**
 * Platform tools — security posture, access, capacity and the platform's own
 * operators, as bounded summaries.
 *
 * ---------------------------------------------------------------------------
 * WHY NOT JUST k8s_list
 * ---------------------------------------------------------------------------
 * Every answer here COULD be assembled from `k8s_list`, and that is the
 * problem: trivy's VulnerabilityReports are tens of megabytes on a modest
 * cluster, a Kyverno 1.20 install writes one PolicyReport per resource, and
 * "how much headroom is there" needs every node and every running pod's
 * requests added up the way the scheduler adds them. A model doing that from
 * raw lists spends its whole context on the arithmetic and gets it wrong. Each
 * tool reads what it needs (a Table instead of the full list where the counts
 * are printer columns), does the arithmetic once, and hands back a ranked
 * summary that states what it left out.
 *
 * ---------------------------------------------------------------------------
 * ACCESS
 * ---------------------------------------------------------------------------
 * Everything is READ-ONLY and runs AS THE CALLER (`apiServerFetch(identity)`):
 * the apiserver applies their RBAC, so nothing here can widen what they see.
 * The only POSTs are SelfSubjectAccessReview / SelfSubjectReview /
 * SelfSubjectRulesReview — questions the apiserver answers about the caller
 * and that persist nothing.
 *
 *   • 401/403 → `{error, denied: true, hint}`: "you cannot see this" is never
 *     reported as "there is nothing". A tenant who cannot list cluster-wide is
 *     told to name one of their namespaces.
 *   • the CRD is not served (404 on a list) → `{error, unavailable: true}`:
 *     "trivy is not installed" is never reported as "no vulnerabilities".
 *   • Secrets are never read. Fields that carry secret material — trivy's
 *     exposed-secret `match`, KEDA trigger metadata — are never read either,
 *     and free text from statuses goes through `scrub`.
 */

/* ─────────────────────────── definitions ─────────────────────────── */

const NAMESPACE = { type: 'string', description: 'Namespace to scope to. Omit for cluster-wide (needs cluster-wide read access).' }

export const PLATFORM_TOOL_DEFS: ToolDef[] = [
  /* ── security ── */
  {
    type: 'function',
    function: {
      name: 'vulnerabilities_summary',
      description:
        'Image vulnerabilities from trivy-operator VulnerabilityReports: totals by severity, the worst namespaces and workloads, and the top FIXABLE CVEs (those with a fixed version) with how many workloads carry each. Use for "how exposed are we", "what should we patch first", or one workload/image.',
      parameters: {
        type: 'object',
        properties: {
          namespace: NAMESPACE,
          workload: { type: 'string', description: 'Only workloads whose name contains this' },
          image: { type: 'string', description: 'Only images whose repository contains this' },
          limit: { type: 'number', description: 'Rows per list, default 15, cap 40' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'config_audit_summary',
      description:
        'Workload misconfigurations (trivy ConfigAuditReports: failing checks such as privileged containers, missing limits, root users — grouped by check, worst first) and secrets found baked into images (ExposedSecretReports: rule, severity and file only; the secret itself is never returned).',
      parameters: {
        type: 'object',
        properties: {
          namespace: NAMESPACE,
          include: { type: 'string', enum: ['all', 'config', 'secrets'], description: "Default 'all'" },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'policy_violations',
      description:
        'Kyverno policy results from PolicyReports/ClusterPolicyReports: failing rules grouped by policy and rule with severity, how many resources fail and examples, plus pass/fail totals and the namespaces with the most failures. Use to explain admission/audit failures or compliance posture.',
      parameters: {
        type: 'object',
        properties: {
          namespace: NAMESPACE,
          policy: { type: 'string', description: 'Only policies whose name contains this' },
          includeWarn: { type: 'boolean', description: 'Also list warn results (default false)' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'supply_chain_status',
      description:
        'Image-signature enforcement: which signature-verification policies exist (Kyverno ImageValidatingPolicies / verifyImages rules, Sigstore ClusterImagePolicies), what images they cover and whether they deny or audit, plus recent admission denials caused by unsigned or unverifiable images.',
      parameters: { type: 'object', properties: { namespace: NAMESPACE } },
    },
  },
  /* ── access ── */
  {
    type: 'function',
    function: {
      name: 'rbac_can_i',
      description:
        'Ask the apiserver whether the CURRENT USER may perform an action (SelfSubjectAccessReview) — e.g. can I patch deployments in payments. Use before proposing a change, so the proposal names who can apply it.',
      parameters: {
        type: 'object',
        properties: {
          verb: { type: 'string', description: 'get, list, watch, create, update, patch, delete, deletecollection, …' },
          resource: { type: 'string', description: "Plural resource, optionally with subresource: 'deployments', 'pods/exec', 'deployments/scale'" },
          group: { type: 'string', description: "API group; '' or 'core' for core resources (default '')" },
          namespace: { type: 'string', description: 'Omit for a cluster-wide question' },
          name: { type: 'string', description: 'A specific object name, when it matters' },
        },
        required: ['verb', 'resource'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'rbac_who_am_i',
      description:
        "The current user's effective Kubernetes identity (SelfSubjectReview: username and groups as the apiserver sees them). With a namespace, also what they may do there (SelfSubjectRulesReview), broad grants first.",
      parameters: { type: 'object', properties: { namespace: { type: 'string', description: 'Also list your permissions in this namespace' } } },
    },
  },
  /* ── capacity & health ── */
  {
    type: 'function',
    function: {
      name: 'nodes_summary',
      description:
        'Every node at a glance: Ready, cordoned, Memory/Disk/PID pressure, taints, pool, and CPU/memory/pods requested against allocatable (summed the way the scheduler does). Problem nodes first.',
      parameters: {
        type: 'object',
        properties: {
          pool: { type: 'string', description: 'Only nodes in this node pool' },
          limit: { type: 'number', description: 'Max nodes listed, default 30, cap 100' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'capacity_headroom',
      description:
        'Cluster capacity vs reservations: allocatable, requested, free and limits (overcommit) for CPU, memory, pods and GPUs across Ready schedulable nodes, the largest pod that would still fit on one node, per-pool utilisation, and pods Pending without a node.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'quota_usage',
      description:
        'ResourceQuotas with used vs hard and % used per resource (fullest first, flagging near/at limit), and the LimitRange defaults/max that shape new pods. Explains "exceeded quota" and "forbidden: maximum" failures.',
      parameters: { type: 'object', properties: { namespace: NAMESPACE } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'pvc_status',
      description:
        'PersistentVolumeClaims: counts by phase and storage class, and every Pending/Lost/resizing claim with its latest event. Cluster-wide it also reports Released/Failed PersistentVolumes (orphaned disks).',
      parameters: { type: 'object', properties: { namespace: NAMESPACE } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'certificates_expiring',
      description:
        'cert-manager Certificates that are expired, expiring within N days, or not Ready (with the reason), soonest first, plus Issuers/ClusterIssuers that are not Ready. Reads Certificate status only — never the TLS Secret.',
      parameters: {
        type: 'object',
        properties: {
          namespace: NAMESPACE,
          days: { type: 'number', description: 'Expiry horizon in days, default 21, cap 365' },
        },
      },
    },
  },
  /* ── platform resources ── */
  {
    type: 'function',
    function: {
      name: 'crossplane_status',
      description:
        'Adhar Resources (Crossplane composites and claims — databases, environments, buckets…): per-kind counts and every instance that is not Ready, with the failing condition and message. Use for "why is my database not provisioning".',
      parameters: {
        type: 'object',
        properties: {
          namespace: NAMESPACE,
          kind: { type: 'string', description: 'Only this kind (e.g. Database), by kind, plural or claim kind' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'autoscaling_status',
      description:
        'HorizontalPodAutoscalers and KEDA ScaledObjects: current/desired/min/max replicas, metric values vs targets, trigger types, and problems — pinned at max, ScalingActive=False (metrics missing), KEDA fallback or not Ready. Problems first.',
      parameters: { type: 'object', properties: { namespace: NAMESPACE } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'backups_status',
      description:
        'Velero backups: each Schedule with its last success and hours since, failures in the last 7 days, recent failed/partially-failed backups with the reason, and whether the backup storage locations are Available.',
      parameters: { type: 'object', properties: { namespace: { type: 'string', description: "Velero's namespace, if you cannot list cluster-wide" } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'chaos_results',
      description:
        'Litmus ChaosResults: verdict tally and each experiment\'s verdict, probe success %, failed step/probes and run history, failures first. Use for "did our resilience tests pass".',
      parameters: {
        type: 'object',
        properties: {
          namespace: NAMESPACE,
          limit: { type: 'number', description: 'Max results listed, default 30, cap 80' },
        },
      },
    },
  },
]

export const PLATFORM_TOOL_NAMES: string[] = PLATFORM_TOOL_DEFS.map((d) => d.function.name)

export const PLATFORM_TOOL_TITLES: Record<string, string> = {
  vulnerabilities_summary: 'Image vulnerabilities',
  config_audit_summary: 'Misconfigurations and exposed secrets',
  policy_violations: 'Policy violations',
  supply_chain_status: 'Image signature enforcement',
  rbac_can_i: 'Can I…? (access check)',
  rbac_who_am_i: 'Who am I? (effective identity)',
  nodes_summary: 'Nodes summary',
  capacity_headroom: 'Capacity headroom',
  quota_usage: 'Quota usage',
  pvc_status: 'Volume claims status',
  certificates_expiring: 'Expiring certificates',
  crossplane_status: 'Adhar Resources status',
  autoscaling_status: 'Autoscaling status',
  backups_status: 'Backups status',
  chaos_results: 'Chaos experiment results',
}

/** Which console agents (agui/agents.ts ids) each tool belongs to. */
export const PLATFORM_TOOL_AGENTS: Record<string, string[]> = {
  vulnerabilities_summary: ['security', 'delivery'],
  config_audit_summary: ['security'],
  policy_violations: ['security', 'delivery', 'sre'],
  supply_chain_status: ['security', 'delivery'],
  rbac_can_i: ['sre', 'delivery', 'security', 'finops', 'platform', 'design'],
  rbac_who_am_i: ['security', 'platform', 'sre'],
  nodes_summary: ['sre', 'finops', 'platform'],
  capacity_headroom: ['finops', 'sre', 'platform'],
  quota_usage: ['finops', 'sre', 'platform'],
  pvc_status: ['sre', 'platform'],
  certificates_expiring: ['security', 'sre', 'platform'],
  crossplane_status: ['platform', 'sre', 'design'],
  autoscaling_status: ['sre', 'finops', 'delivery'],
  backups_status: ['sre', 'platform'],
  chaos_results: ['sre'],
}

/**
 * Input hardening for the MCP catalog (same shape as `PATTERNS` in
 * mcp/catalog.ts). The executor validates these itself too, so a console
 * agent's call is held to the same rule.
 */
const K8S_NAME = '^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$'
export const PLATFORM_TOOL_PATTERNS: Record<string, Record<string, string>> = Object.fromEntries(
  PLATFORM_TOOL_DEFS
    .filter((d) => 'namespace' in ((d.function.parameters as { properties?: object }).properties ?? {}))
    .map((d) => [d.function.name, { namespace: K8S_NAME }]),
)

/* ─────────────────────────── apiserver reads ─────────────────────────── */

const NAME_RE = new RegExp(K8S_NAME)
const enc = encodeURIComponent
const TABLE_ACCEPT = 'application/json;as=Table;g=meta.k8s.io;v=v1,application/json'

type Json = Record<string, unknown>

interface TableHead {
  kind: 'Table'
  columnDefinitions?: Array<{ name: string }>
}

interface Listed<T> {
  ok: true
  items: T[]
  table: TableHead | null
  truncated: boolean
}
interface Fail {
  ok: false
  status: number
  message: string
}

async function reasonOf(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { message?: unknown; reason?: unknown }
    const r = typeof body.message === 'string' ? body.message : typeof body.reason === 'string' ? body.reason : ''
    return r.slice(0, 300)
  } catch {
    return ''
  }
}

/** `<base>/namespaces/<ns>/<resource>`, or the cluster-wide list. */
function nsPath(base: string, resource: string, namespace?: string): string {
  return namespace ? `${base}/namespaces/${enc(namespace)}/${resource}` : `${base}/${resource}`
}

/**
 * List as the caller, paging until `max`. A later page failing (an expired
 * continue token) keeps what was read and marks it truncated; only the FIRST
 * page's failure is a failure.
 */
async function listAll<T = unknown>(
  id: K8sIdentity | string,
  path: string,
  opts: { search?: Record<string, string>; max?: number; accept?: string } = {},
): Promise<Listed<T> | Fail> {
  const max = opts.max ?? 500
  const items: T[] = []
  let table: TableHead | null = null
  let cont = ''
  for (let page = 0; page < 20; page++) {
    const q = new URLSearchParams(opts.search ?? {})
    q.set('limit', String(Math.min(500, Math.max(1, max - items.length))))
    if (cont) q.set('continue', cont)
    const res = await apiServerFetch(id, path, { search: `?${q}`, ...(opts.accept ? { headers: { accept: opts.accept } } : {}) })
    if (!res.ok) {
      if (page === 0) return { ok: false, status: res.status, message: await reasonOf(res) }
      await res.body?.cancel()
      return { ok: true, items, table, truncated: true }
    }
    const body = (await res.json()) as { kind?: string; items?: T[]; rows?: T[]; columnDefinitions?: TableHead['columnDefinitions']; metadata?: { continue?: string } }
    if (body.kind === 'Table') {
      table ??= { kind: 'Table', columnDefinitions: body.columnDefinitions }
      items.push(...(body.rows ?? []))
    } else {
      items.push(...(body.items ?? []))
    }
    cont = body.metadata?.continue ?? ''
    if (!cont || items.length >= max) break
  }
  return { ok: true, items: items.slice(0, max), table, truncated: !!cont || items.length > max }
}

async function getJson<T>(id: K8sIdentity | string, path: string): Promise<T | null> {
  try {
    const res = await apiServerFetch(id, path)
    if (!res.ok) {
      await res.body?.cancel()
      return null
    }
    return (await res.json()) as T
  } catch {
    return null
  }
}

/**
 * A failed read as the result the agent must act on. The three cases are
 * worded so the model cannot turn any of them into "there are none".
 */
function failure(f: Fail, what: string, ctx: { component: string; namespace?: string }): Json {
  if (f.status === 404) {
    return {
      error: `${ctx.component} is not installed on this cluster (${what} is not served).`,
      unavailable: true,
      hint: `Say ${ctx.component} is not installed rather than reporting zero results.`,
    }
  }
  if (f.status === 401 || f.status === 403) {
    return {
      error: `${what} failed (HTTP ${f.status})${f.message ? `: ${f.message}` : ''}`,
      denied: true,
      hint: ctx.namespace
        ? 'The caller lacks permission for this; say so rather than reporting it as empty.'
        : 'The caller cannot read this across the whole cluster. Ask again with `namespace` set to one of their namespaces, and say so rather than reporting it as empty.',
    }
  }
  return { error: `${what} failed (HTTP ${f.status})${f.message ? `: ${f.message}` : ''}` }
}

/** A secondary source's failure, folded into a larger answer. */
function sectionNote(f: Fail): string {
  if (f.status === 404) return 'not installed'
  if (f.status === 401 || f.status === 403) return 'not visible to you (permission denied)'
  return `read failed (HTTP ${f.status})`
}

const clampInt = (v: unknown, dflt: number, min: number, max: number) => Math.min(Math.max(Math.trunc(Number(v ?? dflt)) || dflt, min), max)

const scopeOf = (ns?: string) => (ns ? `namespace ${ns}` : 'cluster-wide')

const truncNote = (truncated: boolean, what: string) =>
  truncated ? { truncated: true, warning: `Read stopped at the cap — this covers part of the ${what}, not all of it. Say so.` } : {}

/** Run tasks with bounded concurrency (an XRD-per-kind fan-out must not open 40 sockets at once). */
async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let i = 0
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const k = i++
      out[k] = await fn(items[k])
    }
  }))
  return out
}

/* ─────────────────────────── execution ─────────────────────────── */

/**
 * Run one platform tool. Returns null for anything it does not own, so the
 * caller can fall through without a second dispatch table. Never throws.
 */
export async function executePlatformTool(
  name: string,
  args: Record<string, unknown>,
  identity: K8sIdentity | string,
): Promise<string | null> {
  if (!PLATFORM_TOOL_NAMES.includes(name)) return null
  // Every namespace reaches a URL path; refuse anything that is not a name.
  const namespace = args.namespace === undefined || args.namespace === null || args.namespace === '' ? undefined : String(args.namespace)
  if (namespace !== undefined && !NAME_RE.test(namespace)) {
    return JSON.stringify({ error: `invalid namespace: ${namespace.slice(0, 80)}` })
  }
  try {
    const out = await run(name, args, identity, namespace)
    return JSON.stringify(out)
  } catch (e) {
    return JSON.stringify({ error: e instanceof Error ? e.message : String(e) })
  }
}

function run(name: string, args: Record<string, unknown>, id: K8sIdentity | string, ns: string | undefined): Promise<Json> {
  switch (name) {
    case 'vulnerabilities_summary':
      return vulnerabilities(id, ns, args)
    case 'config_audit_summary':
      return configAudit(id, ns, args)
    case 'policy_violations':
      return policyViolations(id, ns, args)
    case 'supply_chain_status':
      return supplyChain(id, ns)
    case 'rbac_can_i':
      return canI(id, args)
    case 'rbac_who_am_i':
      return whoAmI(id, ns)
    case 'nodes_summary':
      return nodesSummary(id, args)
    case 'capacity_headroom':
      return capacity(id)
    case 'quota_usage':
      return quotas(id, ns)
    case 'pvc_status':
      return pvcs(id, ns)
    case 'certificates_expiring':
      return certificates(id, ns, args)
    case 'crossplane_status':
      return crossplane(id, ns, args)
    case 'autoscaling_status':
      return autoscaling(id, ns)
    case 'backups_status':
      return backups(id, ns)
    case 'chaos_results':
      return chaos(id, ns, args)
    default:
      return Promise.resolve({ error: `unknown platform tool ${name}` })
  }
}

/* ── security ── */

const TRIVY = '/apis/aquasecurity.github.io/v1alpha1'
/** Full reports fetched to rank fixable CVEs — the worst ones only; each can be megabytes. */
const CVE_SAMPLE = 8

async function vulnerabilities(id: K8sIdentity | string, ns: string | undefined, args: Json): Promise<Json> {
  const limit = clampInt(args.limit, 15, 1, 40)
  const listed = await listAll(id, nsPath(TRIVY, 'vulnerabilityreports', ns), { accept: TABLE_ACCEPT, max: 5000 })
  if (!listed.ok) return failure(listed, `list VulnerabilityReports (${scopeOf(ns)})`, { component: 'trivy-operator', namespace: ns })
  const rows = filterVulnRows(vulnRows(listed.items, listed.table), {
    workload: args.workload ? String(args.workload) : undefined,
    image: args.image ? String(args.image) : undefined,
  })
  const summary = summariseVulnRows(rows, limit)

  // Fixable CVEs need the vulnerability lists; read only the worst reports.
  let reports: TrivyReport[]
  if (listed.table) {
    const worst = [...rows].filter((r) => r.counts.critical + r.counts.high > 0)
      .sort((a, b) => b.counts.critical - a.counts.critical || b.counts.high - a.counts.high)
      .slice(0, CVE_SAMPLE)
    reports = (await pool(worst, 4, (r) =>
      getJson<TrivyReport>(id, `${TRIVY}/namespaces/${enc(r.namespace)}/vulnerabilityreports/${enc(r.report)}`))).filter((r): r is TrivyReport => !!r)
  } else {
    // The gateway ignored the Table Accept: the full reports are already here.
    const keep = new Set(rows.map((r) => `${r.namespace}/${r.report}`))
    reports = (listed.items as TrivyReport[]).filter((r) => keep.has(`${r.metadata?.namespace ?? ''}/${r.metadata?.name ?? ''}`))
  }
  return {
    scope: scopeOf(ns),
    ...summary,
    topFixable: topFixable(reports, limit),
    topFixableFrom: listed.table ? `the ${reports.length} worst reports (by critical, then high)` : `all ${reports.length} reports`,
    ...truncNote(listed.truncated, 'reports'),
    ...(rows.length === 0 && listed.items.length === 0 ? { note: 'No VulnerabilityReports in scope — trivy may not have scanned these workloads yet.' } : {}),
  }
}

async function configAudit(id: K8sIdentity | string, ns: string | undefined, args: Json): Promise<Json> {
  const include = ['config', 'secrets'].includes(String(args.include)) ? String(args.include) : 'all'
  const [cfg, sec] = await Promise.all([
    include !== 'secrets' ? listAll<TrivyReport>(id, nsPath(TRIVY, 'configauditreports', ns), { max: 1500 }) : null,
    include !== 'config' ? listAll<TrivyReport>(id, nsPath(TRIVY, 'exposedsecretreports', ns), { max: 1500 }) : null,
  ])
  const fails = [cfg, sec].filter((x): x is Fail => !!x && !x.ok)
  const oks = [cfg, sec].filter((x) => !!x && x.ok)
  if (!oks.length && fails.length) return failure(fails[0], `list trivy audit reports (${scopeOf(ns)})`, { component: 'trivy-operator', namespace: ns })
  return {
    scope: scopeOf(ns),
    ...(cfg ? { misconfigurations: cfg.ok ? { ...summariseConfigAudit(cfg.items), ...truncNote(cfg.truncated, 'reports') } : { error: sectionNote(cfg) } } : {}),
    ...(sec ? { exposedSecrets: sec.ok ? { ...summariseExposedSecrets(sec.items), ...truncNote(sec.truncated, 'reports') } : { error: sectionNote(sec) } } : {}),
  }
}

const POLICY_REPORTS = '/apis/wgpolicyk8s.io/v1alpha2'

async function policyViolations(id: K8sIdentity | string, ns: string | undefined, args: Json): Promise<Json> {
  const [nsReports, clusterReports] = await Promise.all([
    listAll<PolicyReport>(id, nsPath(POLICY_REPORTS, 'policyreports', ns), { max: 3000 }),
    ns ? null : listAll<PolicyReport>(id, `${POLICY_REPORTS}/clusterpolicyreports`, { max: 1000 }),
  ])
  if (!nsReports.ok && (!clusterReports || !clusterReports.ok)) {
    return failure(nsReports, `list PolicyReports (${scopeOf(ns)})`, { component: 'Kyverno policy reporting', namespace: ns })
  }
  const all = [...(nsReports.ok ? nsReports.items : []), ...(clusterReports?.ok ? clusterReports.items : [])]
  return {
    scope: scopeOf(ns),
    ...summarisePolicyReports(all, { includeWarn: args.includeWarn === true, policy: args.policy ? String(args.policy) : undefined }),
    ...(!nsReports.ok ? { namespacedReports: sectionNote(nsReports) } : {}),
    ...(clusterReports && !clusterReports.ok ? { clusterReports: sectionNote(clusterReports) } : {}),
    ...truncNote((nsReports.ok && nsReports.truncated) || (!!clusterReports?.ok && clusterReports.truncated), 'policy reports'),
  }
}

/** First served path of a kind across API versions (Kyverno's CEL policies moved v1alpha1 → v1). */
async function listFirst<T>(id: K8sIdentity | string, paths: string[], max = 200): Promise<Listed<T> | Fail> {
  let last: Fail = { ok: false, status: 404, message: '' }
  for (const p of paths) {
    const r = await listAll<T>(id, p, { max })
    if (r.ok || r.status !== 404) return r
    last = r
  }
  return last
}

const SIGNATURE_WORDS = /signature|cosign|sigstore|verify.?image|image verification|unsigned|not signed|no matching signatures|attestation/i

/**
 * Kyverno's image policies, from the console's one list of policy types
 * (@adhar/api-clients/kyverno) — the ClusterPolicy read is the labelled LEGACY
 * entry there, kept only because a pre-1.20 `verifyImages` rule may still be
 * deployed (Kyverno 1.20 no longer enforces those; see cel.ts).
 */
const gvrPath = (g: { group: string; version: string; resource: string }) => `/apis/${g.group}/${g.version}/${g.resource}`
const IMAGE_POLICY_GVR = KYVERNO_POLICY_GVRS.find((g) => g.kind === 'ImageValidatingPolicy')!
const LEGACY_CLUSTER_POLICY_GVR = LEGACY_KYVERNO_POLICY_GVRS.find((g) => g.kind === 'ClusterPolicy')!

async function supplyChain(id: K8sIdentity | string, ns: string | undefined): Promise<Json> {
  const [ivp, legacy, cip] = await Promise.all([
    listFirst<ImagePolicy>(id, [gvrPath(IMAGE_POLICY_GVR), gvrPath({ ...IMAGE_POLICY_GVR, version: 'v1alpha1' })]),
    listAll<ImagePolicy>(id, gvrPath(LEGACY_CLUSTER_POLICY_GVR), { max: 500 }),
    listFirst<ImagePolicy>(id, ['/apis/policy.sigstore.dev/v1beta1/clusterimagepolicies', '/apis/policy.sigstore.dev/v1alpha1/clusterimagepolicies']),
  ])
  const policies = [
    ...(ivp.ok ? ivp.items.map((p) => imagePolicyView(p, 'Kyverno ImageValidatingPolicy')) : []),
    ...(legacy.ok ? legacy.items.filter((p) => (p.spec?.rules ?? []).some((r) => r.verifyImages?.length)).map((p) => imagePolicyView(p, 'Kyverno ClusterPolicy verifyImages')) : []),
    ...(cip.ok ? cip.items.map((p) => imagePolicyView(p, 'Sigstore ClusterImagePolicy')) : []),
  ]
  const sources = { kyvernoImageValidatingPolicies: ivp, kyvernoClusterPolicies: legacy, sigstoreClusterImagePolicies: cip }
  const fails = Object.values(sources).filter((s): s is Fail => !s.ok)
  if (fails.length === Object.keys(sources).length) {
    if (fails.every((s) => s.status === 404)) {
      return { error: 'No image-signature verification is installed on this cluster (neither Kyverno image policies nor Sigstore policy-controller are served).', unavailable: true, hint: 'Say signatures are not enforced here rather than that every image is verified.' }
    }
    return failure(fails.find((s) => s.status !== 404)!, 'list image-verification policies', { component: 'Image verification policies', namespace: '-' })
  }

  // Denials show up as Warning events on the controller that could not create its pods.
  const names = policies.map((p) => p.name).filter((n): n is string => !!n)
  const ev = await listAll<{ involvedObject?: { kind?: string; name?: string; namespace?: string }; reason?: string; message?: string; count?: number; lastTimestamp?: string; eventTime?: string }>(
    id,
    nsPath('/api/v1', 'events', ns),
    { search: { fieldSelector: 'type=Warning' }, max: 1000 },
  )
  const denials = ev.ok
    ? ev.items
      .filter((e) => SIGNATURE_WORDS.test(e.message ?? '') || names.some((n) => (e.message ?? '').includes(n)))
      .sort((a, b) => (b.lastTimestamp ?? b.eventTime ?? '').localeCompare(a.lastTimestamp ?? a.eventTime ?? ''))
      .slice(0, 15)
      .map((e) => ({
        object: `${e.involvedObject?.kind ?? '?'}/${e.involvedObject?.namespace ? `${e.involvedObject.namespace}/` : ''}${e.involvedObject?.name ?? '?'}`,
        reason: e.reason,
        count: e.count ?? 1,
        lastSeen: e.lastTimestamp ?? e.eventTime,
        message: scrub(e.message, 260),
      }))
    : undefined

  return {
    scope: scopeOf(ns),
    policies: policies.slice(0, 20),
    ...(policies.length === 0 ? { note: 'Verification engines are installed but no signature-verification policy exists — images are not checked at admission.' } : {}),
    sources: Object.fromEntries(Object.entries(sources).map(([k, s]) => [k, s.ok ? `${s.items.length} read` : sectionNote(s)])),
    ...(denials ? { recentDenials: denials } : { recentDenials: `events ${sectionNote(ev as Fail)}` }),
  }
}

/* ── access ── */

const VERB_RE = /^([a-z]+|\*)$/
const RESOURCE_RE = /^([a-z0-9][a-z0-9.-]*|\*)(\/[a-z0-9-]+)?$/
const GROUP_RE = /^([a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?|\*)?$/

async function canI(id: K8sIdentity | string, args: Json): Promise<Json> {
  const verb = String(args.verb ?? '').trim().toLowerCase()
  const resourceArg = String(args.resource ?? '').trim().toLowerCase()
  let group = String(args.group ?? '').trim().toLowerCase()
  if (group === 'core' || group === 'v1') group = ''
  const namespace = args.namespace ? String(args.namespace) : undefined
  const name = args.name ? String(args.name) : undefined
  if (!VERB_RE.test(verb)) return { error: `invalid verb: ${verb.slice(0, 40)}` }
  if (!RESOURCE_RE.test(resourceArg)) return { error: `invalid resource: ${resourceArg.slice(0, 80)}` }
  if (!GROUP_RE.test(group)) return { error: `invalid group: ${group.slice(0, 80)}` }
  if (name !== undefined && !NAME_RE.test(name)) return { error: `invalid name: ${name.slice(0, 80)}` }
  const [resource, subresource] = resourceArg.split('/')
  const review = {
    apiVersion: 'authorization.k8s.io/v1',
    kind: 'SelfSubjectAccessReview',
    spec: {
      resourceAttributes: {
        verb,
        group,
        resource,
        ...(subresource ? { subresource } : {}),
        ...(namespace ? { namespace } : {}),
        ...(name ? { name } : {}),
      },
    },
  }
  const res = await apiServerFetch(id, '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(review),
  })
  if (!res.ok) return failure({ ok: false, status: res.status, message: await reasonOf(res) }, 'access review', { component: 'SelfSubjectAccessReview', namespace: namespace ?? '-' })
  const body = (await res.json()) as { status?: { allowed?: boolean; denied?: boolean; reason?: string; evaluationError?: string } }
  const question = `${verb} ${group ? `${group}/` : ''}${resourceArg}${name ? ` ${name}` : ''} ${namespace ? `in namespace ${namespace}` : 'cluster-wide'}`
  return {
    question: `can you ${question}`,
    allowed: body.status?.allowed === true,
    ...(body.status?.denied ? { explicitlyDenied: true } : {}),
    ...(body.status?.reason ? { reason: scrub(body.status.reason, 300) } : {}),
    ...(body.status?.evaluationError ? { evaluationError: scrub(body.status.evaluationError, 200) } : {}),
  }
}

async function whoAmI(id: K8sIdentity | string, ns: string | undefined): Promise<Json> {
  let userInfo: { username?: string; uid?: string; groups?: string[]; extra?: Record<string, unknown> } | undefined
  let fail: Fail | null = null
  for (const v of ['v1', 'v1beta1']) {
    const res = await apiServerFetch(id, `/apis/authentication.k8s.io/${v}/selfsubjectreviews`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiVersion: `authentication.k8s.io/${v}`, kind: 'SelfSubjectReview' }),
    })
    if (res.ok) {
      userInfo = ((await res.json()) as { status?: { userInfo?: typeof userInfo } }).status?.userInfo
      fail = null
      break
    }
    fail = { ok: false, status: res.status, message: await reasonOf(res) }
    if (res.status !== 404) break
  }
  if (fail) return failure(fail, 'SelfSubjectReview', { component: 'SelfSubjectReview (Kubernetes ≥ 1.27)', namespace: '-' })

  let rules: Json | undefined
  if (ns) {
    const res = await apiServerFetch(id, '/apis/authorization.k8s.io/v1/selfsubjectrulesreviews', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectRulesReview', spec: { namespace: ns } }),
    })
    rules = res.ok
      ? { namespace: ns, ...summariseRules((await res.json()) as RulesReview) }
      : { namespace: ns, error: sectionNote({ ok: false, status: res.status, message: await reasonOf(res) }) }
  }
  return {
    username: userInfo?.username,
    groups: (userInfo?.groups ?? []).slice(0, 60),
    // Extra VALUES can carry credential ids and scopes; the keys say enough.
    ...(userInfo?.extra && Object.keys(userInfo.extra).length ? { extraKeys: Object.keys(userInfo.extra).slice(0, 10) } : {}),
    ...(rules ? { permissions: rules } : {}),
  }
}

/* ── capacity & health ── */

interface CapacityData {
  views: NodeView[]
  podsRead: boolean
  podsTruncated: boolean
  pendingUnscheduled: number
}

async function loadCapacity(id: K8sIdentity | string): Promise<CapacityData | Json> {
  const [nodes, pods] = await Promise.all([
    listAll<NodeObj>(id, '/api/v1/nodes', { max: 1000 }),
    listAll<PodObj>(id, '/api/v1/pods', { search: { fieldSelector: 'status.phase!=Succeeded,status.phase!=Failed' }, max: 8000 }),
  ])
  if (!nodes.ok) return failure(nodes, 'list nodes', { component: 'Nodes', namespace: undefined })
  const podItems = pods.ok ? pods.items : []
  return {
    views: nodeViews(nodes.items, podItems),
    podsRead: pods.ok,
    podsTruncated: pods.ok && pods.truncated,
    pendingUnscheduled: podItems.filter((p) => !p.spec?.nodeName && p.status?.phase === 'Pending').length,
  }
}

const isFailure = (x: CapacityData | Json): x is Json => 'error' in x

function podsCaveat(d: CapacityData): Json {
  if (!d.podsRead) return { warning: 'Pods are not visible to you cluster-wide, so requested amounts are missing (shown as 0). Say so.' }
  if (d.podsTruncated) return { warning: 'Pod read stopped at the cap — requested amounts are under-counted. Say so.' }
  return {}
}

async function nodesSummary(id: K8sIdentity | string, args: Json): Promise<Json> {
  const d = await loadCapacity(id)
  if (isFailure(d)) return d
  const limit = clampInt(args.limit, 30, 1, 100)
  const poolArg = args.pool ? String(args.pool) : undefined
  const views = poolArg ? d.views.filter((n) => n.pool === poolArg) : d.views
  const cpuPct = (n: NodeView) => pct(n.requested.cpu, n.allocatable.cpu) ?? 0
  const sorted = [...views].sort((a, b) => Number(nodeHasIssue(b)) - Number(nodeHasIssue(a)) || cpuPct(b) - cpuPct(a))
  return {
    ...(poolArg ? { pool: poolArg } : {}),
    totals: {
      nodes: views.length,
      ready: views.filter((n) => n.ready).length,
      notReady: views.filter((n) => !n.ready).length,
      cordoned: views.filter((n) => !n.schedulable).length,
      underPressure: views.filter((n) => n.pressure.length).length,
      tainted: views.filter((n) => n.taints.length).length,
    },
    pools: [...new Set(d.views.map((n) => n.pool ?? 'default'))].slice(0, 20),
    nodes: sorted.slice(0, limit).map(renderNode),
    ...(sorted.length > limit ? { truncated: true, warning: `Listed ${limit} of ${sorted.length} nodes (problem nodes first).` } : {}),
    ...podsCaveat(d),
  }
}

async function capacity(id: K8sIdentity | string): Promise<Json> {
  const d = await loadCapacity(id)
  if (isFailure(d)) return d
  return {
    ...headroom(d.views),
    pendingUnscheduledPods: d.pendingUnscheduled,
    basis: 'requests (what the scheduler reserves), not live usage',
    ...podsCaveat(d),
  }
}

async function quotas(id: K8sIdentity | string, ns: string | undefined): Promise<Json> {
  const [rq, lr] = await Promise.all([
    listAll<QuotaObj>(id, nsPath('/api/v1', 'resourcequotas', ns), { max: 1000 }),
    listAll<LimitRangeObj>(id, nsPath('/api/v1', 'limitranges', ns), { max: 500 }),
  ])
  if (!rq.ok) return failure(rq, `list ResourceQuotas (${scopeOf(ns)})`, { component: 'ResourceQuotas', namespace: ns })
  const views = quotaViews(rq.items)
  return {
    scope: scopeOf(ns),
    quotas: views.length,
    atLimit: views.filter((v) => v.maxPct >= 100).length,
    nearLimit: views.filter((v) => v.maxPct >= 85 && v.maxPct < 100).length,
    items: views.slice(0, 40),
    ...(lr.ok ? { limitRanges: limitRangeViews(lr.items.slice(0, 30)) } : { limitRanges: sectionNote(lr) }),
    ...(views.length === 0 ? { note: 'No ResourceQuotas in scope — nothing caps these namespaces.' } : {}),
    ...truncNote(rq.truncated, 'quotas'),
  }
}

interface EventObj {
  type?: string
  reason?: string
  message?: string
  lastTimestamp?: string
  eventTime?: string
}

async function pvcs(id: K8sIdentity | string, ns: string | undefined): Promise<Json> {
  const [claims, pvs] = await Promise.all([
    listAll<PvcObj>(id, nsPath('/api/v1', 'persistentvolumeclaims', ns), { max: 3000 }),
    ns ? null : listAll<{ metadata?: { name?: string }; spec?: { capacity?: { storage?: string }; storageClassName?: string; claimRef?: { namespace?: string; name?: string } }; status?: { phase?: string } }>(id, '/api/v1/persistentvolumes', { max: 3000 }),
  ])
  if (!claims.ok) return failure(claims, `list PersistentVolumeClaims (${scopeOf(ns)})`, { component: 'PersistentVolumeClaims', namespace: ns })
  const summary = summarisePvcs(claims.items)

  // Why a claim is stuck is in its events; read them for the first few only.
  const stuck = summary.problems.filter((p) => p.phase === 'Pending' || p.phase === 'Lost').slice(0, 5)
  await pool(stuck, 5, async (p) => {
    const q = new URLSearchParams({ fieldSelector: `involvedObject.kind=PersistentVolumeClaim,involvedObject.name=${p.name}`, limit: '50' })
    const ev = await getJson<{ items?: EventObj[] }>(id, `/api/v1/namespaces/${enc(String(p.namespace))}/events?${q}`)
    const latest = (ev?.items ?? []).sort((a, b) => (b.lastTimestamp ?? b.eventTime ?? '').localeCompare(a.lastTimestamp ?? a.eventTime ?? ''))[0]
    if (latest) p.latestEvent = `${latest.type ?? ''} ${latest.reason ?? ''}: ${scrub(latest.message, 200) ?? ''}`.trim()
  })

  let volumes: Json | undefined
  if (pvs) {
    if (pvs.ok) {
      const phases: Record<string, number> = {}
      for (const v of pvs.items) phases[v.status?.phase ?? 'Unknown'] = (phases[v.status?.phase ?? 'Unknown'] ?? 0) + 1
      const orphaned = pvs.items.filter((v) => v.status?.phase === 'Released' || v.status?.phase === 'Failed')
      volumes = {
        total: pvs.items.length,
        phases,
        ...(orphaned.length
          ? {
            releasedOrFailed: orphaned.slice(0, 15).map((v) => ({
              name: v.metadata?.name,
              phase: v.status?.phase,
              capacity: v.spec?.capacity?.storage,
              storageClass: v.spec?.storageClassName,
              formerClaim: v.spec?.claimRef ? `${v.spec.claimRef.namespace}/${v.spec.claimRef.name}` : undefined,
            })),
          }
          : {}),
      }
    } else {
      volumes = { error: sectionNote(pvs) }
    }
  }
  return { scope: scopeOf(ns), ...summary, ...(volumes ? { persistentVolumes: volumes } : {}), ...truncNote(claims.truncated, 'claims') }
}

async function certificates(id: K8sIdentity | string, ns: string | undefined, args: Json): Promise<Json> {
  const days = clampInt(args.days, 21, 1, 365)
  type IssuerObj = { metadata?: { name?: string; namespace?: string }; status?: { conditions?: Array<{ type?: string; status?: string; reason?: string; message?: string }> } }
  const [certs, issuers, clusterIssuers] = await Promise.all([
    listAll<CertObj>(id, nsPath('/apis/cert-manager.io/v1', 'certificates', ns), { max: 3000 }),
    listAll<IssuerObj>(id, nsPath('/apis/cert-manager.io/v1', 'issuers', ns), { max: 500 }),
    ns ? null : listAll<IssuerObj>(id, '/apis/cert-manager.io/v1/clusterissuers', { max: 200 }),
  ])
  if (!certs.ok) return failure(certs, `list Certificates (${scopeOf(ns)})`, { component: 'cert-manager', namespace: ns })
  const notReadyIssuers = [
    ...(clusterIssuers?.ok ? clusterIssuers.items.map((i) => ({ i, kind: 'ClusterIssuer' })) : []),
    ...(issuers.ok ? issuers.items.map((i) => ({ i, kind: 'Issuer' })) : []),
  ]
    .filter(({ i }) => (i.status?.conditions ?? []).find((c) => c.type === 'Ready')?.status !== 'True')
    .slice(0, 10)
    .map(({ i, kind }) => {
      const ready = (i.status?.conditions ?? []).find((c) => c.type === 'Ready')
      return { kind, name: i.metadata?.name, ...(i.metadata?.namespace ? { namespace: i.metadata.namespace } : {}), reason: ready?.reason, message: scrub(ready?.message, 200) }
    })
  return {
    scope: scopeOf(ns),
    ...summariseCertificates(certs.items, days),
    ...(notReadyIssuers.length ? { issuersNotReady: notReadyIssuers } : {}),
    ...truncNote(certs.truncated, 'certificates'),
  }
}

/* ── platform resources ── */

/**
 * How many composite kinds crossplane_status reads: every kind the cluster
 * defines, up to a ceiling. A fixed 40 silently dropped the alphabetical tail
 * (topics, traces, vectors, webhooks) once the platform defined 44 XRDs. Each
 * kind is one bounded list call through a 6-wide pool and the reply is trimmed
 * separately (40 kinds with resources, 40 not-ready items), so reading all of
 * them costs calls, not reply size; the ceiling only stops a cluster with a
 * runaway number of XRDs from turning one tool call into hundreds of lists.
 */
export const XR_KINDS_CEILING = 100

export function xrKindsToRead<T>(kinds: T[]): { read: T[]; skipped: number } {
  const read = kinds.slice(0, Math.min(kinds.length, XR_KINDS_CEILING))
  return { read, skipped: kinds.length - read.length }
}

/** Discovery fallback for a caller who may not list XRDs: the Adhar API groups' kinds. */
async function adharKindsFromDiscovery(id: K8sIdentity | string): Promise<XrKind[]> {
  const apis = await getJson<{ groups?: Array<{ name?: string; preferredVersion?: { groupVersion?: string; version?: string } }> }>(id, '/apis')
  const groups = (apis?.groups ?? []).filter((g) => g.name && /(^|\.)adhar\.io$/.test(g.name) && g.preferredVersion?.groupVersion)
  const lists = await pool(groups.slice(0, 10), 4, async (g) => {
    const rl = await getJson<{ resources?: Array<{ name?: string; kind?: string; namespaced?: boolean; verbs?: string[] }> }>(id, `/apis/${g.preferredVersion!.groupVersion}`)
    return (rl?.resources ?? [])
      .filter((r) => r.name && r.kind && !r.name.includes('/') && (r.verbs ?? []).includes('list'))
      .map((r): XrKind => ({ group: g.name!, version: g.preferredVersion!.version ?? g.preferredVersion!.groupVersion!.split('/')[1], kind: r.kind!, plural: r.name!, namespaced: !!r.namespaced }))
  })
  return lists.flat()
}

async function crossplane(id: K8sIdentity | string, ns: string | undefined, args: Json): Promise<Json> {
  const xrds = await listAll<XrdObj>(id, '/apis/apiextensions.crossplane.io/v1/compositeresourcedefinitions', { max: 300 })
  let kinds: XrKind[]
  let via = 'XRDs'
  if (xrds.ok) {
    kinds = xrds.items.map(xrKindOf).filter((k): k is XrKind => !!k)
  } else if (xrds.status === 404) {
    return failure(xrds, 'list CompositeResourceDefinitions', { component: 'Crossplane', namespace: ns })
  } else {
    // Tenants usually cannot list XRDs (cluster-scoped); discovery is readable by everyone.
    kinds = await adharKindsFromDiscovery(id)
    via = 'API discovery (XRDs are not visible to you)'
    if (!kinds.length) return failure(xrds, 'list CompositeResourceDefinitions', { component: 'Crossplane', namespace: ns })
  }
  const want = args.kind ? String(args.kind).toLowerCase() : undefined
  if (want) kinds = kinds.filter((k) => [k.kind, k.plural, k.claim?.kind, k.claim?.plural].some((x) => x?.toLowerCase() === want))
  if (!kinds.length) return { scope: scopeOf(ns), error: want ? `No Adhar Resource kind matches "${want}".` : 'No composite resource kinds are defined.' }
  const { read: capped, skipped: kindsSkipped } = xrKindsToRead(kinds)

  const per = await pool(capped, 6, async (k) => {
    const base = `/apis/${k.group}/${k.version}`
    // Which list answers this scope: a namespaced XR or a claim live in a
    // namespace; a cluster-scoped XR does not.
    const attempts: Array<{ path: string; kind: string }> = ns
      ? [
        ...(k.namespaced ? [{ path: nsPath(base, k.plural, ns), kind: k.kind }] : []),
        ...(k.claim ? [{ path: nsPath(base, k.claim.plural, ns), kind: k.claim.kind }] : []),
      ]
      : [
        { path: `${base}/${k.plural}`, kind: k.kind },
        ...(k.claim ? [{ path: `${base}/${k.claim.plural}`, kind: k.claim.kind }] : []),
      ]
    let lastFail: Fail | null = null
    for (const a of attempts) {
      const r = await listAll<XrObj>(id, a.path, { max: 300 })
      if (r.ok) return { k, kind: a.kind, items: r.items, truncated: r.truncated }
      lastFail = r
      if (r.status !== 401 && r.status !== 403 && r.status !== 404) break
    }
    return { k, kind: k.kind, fail: lastFail }
  })

  const now = Date.now()
  const byKind: Json[] = []
  const notReady: Array<{ v: ReturnType<typeof xrView>; created: string }> = []
  const denied: string[] = []
  let instances = 0
  let truncated = false
  for (const p of per) {
    if ('fail' in p) {
      if (p.fail && (p.fail.status === 401 || p.fail.status === 403)) denied.push(p.kind)
      continue
    }
    if (p.truncated) truncated = true
    if (!p.items.length) continue
    instances += p.items.length
    const views = p.items.map((o) => ({ v: xrView(o, p.kind, now), created: o.metadata?.creationTimestamp ?? '' }))
    const count = (h: string) => views.filter((x) => x.v.health === h).length
    byKind.push({ kind: p.kind, total: views.length, healthy: count('healthy'), progressing: count('progressing'), degraded: count('degraded'), unknown: count('unknown') })
    notReady.push(...views.filter((x) => x.v.health !== 'healthy'))
  }
  const rank = (h: string) => (h === 'degraded' ? 0 : h === 'unknown' ? 1 : 2)
  notReady.sort((a, b) => rank(a.v.health) - rank(b.v.health) || a.created.localeCompare(b.created))
  return {
    scope: scopeOf(ns),
    kindsFrom: via,
    kinds: capped.length,
    ...(kindsSkipped > 0 ? { kindsTruncated: `${kindsSkipped} more kinds not read — narrow with kind=` } : {}),
    instances,
    notReadyCount: notReady.length,
    byKind: byKind.slice(0, 40),
    notReady: notReady.slice(0, 40).map((x) => x.v),
    ...(denied.length
      ? { notVisible: denied.slice(0, 15), hint: ns ? 'You cannot list these kinds in this namespace.' : 'You cannot list these kinds cluster-wide; ask again with namespace set.' }
      : {}),
    ...truncNote(truncated, 'instances'),
  }
}

async function autoscaling(id: K8sIdentity | string, ns: string | undefined): Promise<Json> {
  const [hpas, sos] = await Promise.all([
    listAll<HpaObj>(id, nsPath('/apis/autoscaling/v2', 'horizontalpodautoscalers', ns), { max: 2000 }),
    listAll<ScaledObjectObj>(id, nsPath('/apis/keda.sh/v1alpha1', 'scaledobjects', ns), { max: 1000 }),
  ])
  if (!hpas.ok) return failure(hpas, `list HorizontalPodAutoscalers (${scopeOf(ns)})`, { component: 'autoscaling/v2', namespace: ns })
  const hpaByKey = new Map(hpas.items.map((h) => [`${h.metadata?.namespace}/${h.metadata?.name}`, h]))
  const scaled = sos.ok
    ? sos.items.map((so) =>
      scaledObjectView(so, hpaByKey.get(`${so.metadata?.namespace}/${so.status?.hpaName ?? `keda-hpa-${so.metadata?.name}`}`))
    )
    : []
  // HPAs KEDA created are reported under their ScaledObject, not twice.
  const plain = hpas.items.map(hpaView).filter((h) => !h.managedBy)
  const problemsFirst = <T extends { problems?: string[] }>(xs: T[]) => [...xs].sort((a, b) => Number(!!b.problems) - Number(!!a.problems))
  return {
    scope: scopeOf(ns),
    totals: {
      hpas: plain.length,
      hpasAtMax: plain.filter((h) => h.atMax).length,
      hpasWithProblems: plain.filter((h) => h.problems).length,
      ...(sos.ok ? { scaledObjects: scaled.length, scaledObjectsWithProblems: scaled.filter((s) => s.problems).length } : {}),
    },
    hpas: problemsFirst(plain).slice(0, 40),
    ...(sos.ok ? { scaledObjects: problemsFirst(scaled).slice(0, 40) } : { scaledObjects: `KEDA ${sectionNote(sos)}` }),
    ...truncNote(hpas.truncated || (sos.ok && sos.truncated), 'autoscalers'),
  }
}

async function backups(id: K8sIdentity | string, ns: string | undefined): Promise<Json> {
  const V = '/apis/velero.io/v1'
  const [bk, sch, bsl] = await Promise.all([
    listAll<BackupObj>(id, nsPath(V, 'backups', ns), { max: 3000 }),
    listAll<ScheduleObj>(id, nsPath(V, 'schedules', ns), { max: 200 }),
    listAll<BslObj>(id, nsPath(V, 'backupstoragelocations', ns), { max: 50 }),
  ])
  if (!bk.ok) return failure(bk, `list Velero Backups (${scopeOf(ns)})`, { component: 'Velero', namespace: ns })
  return {
    scope: scopeOf(ns),
    ...summariseBackups(bk.items, sch.ok ? sch.items : [], bsl.ok ? bsl.items : null),
    ...(!sch.ok ? { schedulesError: sectionNote(sch) } : sch.items.length === 0 ? { note: 'No Velero Schedules — nothing is backed up automatically.' } : {}),
    ...(!bsl.ok ? { storageLocations: sectionNote(bsl) } : {}),
    ...truncNote(bk.truncated, 'backups'),
  }
}

async function chaos(id: K8sIdentity | string, ns: string | undefined, args: Json): Promise<Json> {
  const limit = clampInt(args.limit, 30, 1, 80)
  const r = await listAll<ChaosResultObj>(id, nsPath('/apis/litmuschaos.io/v1alpha1', 'chaosresults', ns), { max: 2000 })
  if (!r.ok) return failure(r, `list ChaosResults (${scopeOf(ns)})`, { component: 'Litmus', namespace: ns })
  return { scope: scopeOf(ns), ...summariseChaos(r.items, limit), ...truncNote(r.truncated, 'results') }
}
