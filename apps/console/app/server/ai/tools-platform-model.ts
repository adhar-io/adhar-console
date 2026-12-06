import { crStatus } from '@adhar/utils'

/**
 * Pure summarisers behind the platform tools (tools-platform.ts).
 *
 * No I/O here: every function takes the objects the apiserver returned and
 * turns them into the bounded, ranked summary a model can reason over in a
 * few hundred tokens. Kept apart so each shape the platform's operators write
 * (trivy-operator, Kyverno, cert-manager, KEDA, Velero, Litmus, Crossplane) is
 * unit-tested without a cluster.
 *
 * Two rules hold for everything in this file:
 *   • nothing is invented — a field the operator did not report stays absent;
 *   • nothing secret-shaped leaves — free text from a status is passed through
 *     `scrub`, and the fields that CARRY secret material (trivy's exposed-secret
 *     `match`, KEDA trigger metadata, Secret data) are never read at all.
 */

/* ───────────────────────────── small helpers ───────────────────────────── */

export type Json = Record<string, unknown>

export interface Meta {
  name?: string
  namespace?: string
  creationTimestamp?: string
  labels?: Record<string, string>
  annotations?: Record<string, string>
  ownerReferences?: Array<{ kind?: string; name?: string }>
}

export interface Condition {
  type?: string
  status?: string
  reason?: string
  message?: string
  lastTransitionTime?: string
}

const DAY_MS = 86_400_000

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : 0
}

const round = (n: number, places = 1): number => {
  const f = 10 ** places
  return Math.round(n * f) / f
}

/** `ns/name` or just `name` for cluster-scoped objects. */
export const ref = (m: Meta | undefined): string => (m?.namespace ? `${m.namespace}/${m.name ?? '?'}` : m?.name ?? '?')

/** Age of a timestamp as `3d`, `5h`, `12m` — what a person reads at a glance. */
export function age(ts: string | undefined, now: number = Date.now()): string | undefined {
  if (!ts) return undefined
  const t = Date.parse(ts)
  if (!Number.isFinite(t)) return undefined
  const mins = Math.max(0, Math.round((now - t) / 60_000))
  if (mins < 60) return `${mins}m`
  const hours = Math.round(mins / 60)
  if (hours < 48) return `${hours}h`
  return `${Math.round(hours / 24)}d`
}

function cond(conditions: Condition[] | undefined, type: string): Condition | undefined {
  return (conditions ?? []).find((c) => c.type === type)
}

const condText = (c: Condition | undefined): string | undefined =>
  c ? `${c.type}=${c.status}${c.reason ? ` (${c.reason})` : ''}` : undefined

/* ───────────────────────────── secret hygiene ──────────────────────────── */

/**
 * Strip anything credential-shaped from free text before it reaches the model.
 *
 * Operator messages are mostly harmless ("validation error: privileged mode is
 * disallowed"), but a failed backup can echo a storage URL with keys, a
 * cert-manager error can quote an ACME account, and a Kyverno message can
 * repeat a field value. The model provider may be a third party and the
 * transcript is stored, so the cheap, conservative move is to cut these
 * patterns everywhere text is passed through, and to bound the length.
 */
const SECRET_PATTERNS: Array<[RegExp, string | ((m: string) => string)]> = [
  [/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g, '<redacted:pem>'],
  [/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*/g, '<redacted:jwt>'],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '<redacted:key>'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '<redacted:token>'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, '<redacted:token>'],
  // user:password@ in a URL
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s:/@]+:[^\s@/]+@/gi, '$1<redacted>@'],
  // key=value / key: value where the key names a credential
  [
    /\b((?:[a-z0-9_.-]*?)(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|credentials?|authorization|bearer))(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&)}\]]+)/gi,
    '$1$2<redacted>',
  ],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 <redacted>'],
  // Long opaque blobs (base64 key material): mixed case AND digits in one
  // unbroken run. Hex digests (image sha256) and ordinary paths/names — which
  // break on `.`, `-`, `_` long before 40 characters — are kept.
  [
    /[A-Za-z0-9+/]{40,}={0,2}/g,
    (m: string) => (/[a-z]/.test(m) && /[A-Z]/.test(m) && /\d/.test(m) && !/^[0-9a-f]+$/i.test(m) ? '<redacted:blob>' : m),
  ],
]

export function scrub(text: unknown, max = 240): string | undefined {
  if (typeof text !== 'string' || !text) return undefined
  let out = text
  for (const [re, rep] of SECRET_PATTERNS) {
    out = typeof rep === 'string' ? out.replace(re, rep) : out.replace(re, rep)
  }
  out = out.replace(/\s+/g, ' ').trim()
  return out.length > max ? `${out.slice(0, max - 1)}…` : out
}

/* ───────────────────────────── severities ──────────────────────────────── */

export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'unknown'] as const
export type Severity = typeof SEVERITIES[number]

const SEV_RANK: Record<string, number> = { critical: 5, high: 4, medium: 3, low: 2, info: 1, informational: 1, negligible: 1, unknown: 0 }

export function sevRank(s: string | undefined): number {
  return SEV_RANK[(s ?? '').toLowerCase()] ?? 0
}

export function normSeverity(s: string | undefined): string {
  const v = (s ?? '').toLowerCase()
  return v in SEV_RANK ? (v === 'negligible' ? 'low' : v === 'informational' ? 'info' : v) : 'unknown'
}

export interface SevCounts {
  critical: number
  high: number
  medium: number
  low: number
  unknown: number
}

const zeroCounts = (): SevCounts => ({ critical: 0, high: 0, medium: 0, low: 0, unknown: 0 })

/** Worst first: compare critical, then high, then medium, then low. */
export function bySeverityDesc(a: SevCounts, b: SevCounts): number {
  return b.critical - a.critical || b.high - a.high || b.medium - a.medium || b.low - a.low || b.unknown - a.unknown
}

function addCounts(into: SevCounts, c: SevCounts): void {
  for (const s of SEVERITIES) into[s] += c[s]
}

const total = (c: SevCounts) => c.critical + c.high + c.medium + c.low + c.unknown

/** trivy-operator's `report.summary` → counts. */
function trivySummary(s: Record<string, unknown> | undefined): SevCounts {
  return {
    critical: num(s?.criticalCount),
    high: num(s?.highCount),
    medium: num(s?.mediumCount),
    low: num(s?.lowCount),
    unknown: num(s?.unknownCount),
  }
}

/* ───────────────────────────── quantities ──────────────────────────────── */

const BIN: Record<string, number> = { Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50, Ei: 2 ** 60 }
const DEC: Record<string, number> = { n: 1e-9, u: 1e-6, m: 1e-3, '': 1, k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18 }

/** A Kubernetes resource.Quantity (`250m`, `1.5Gi`, `2e3`) as a plain number. */
export function parseQuantity(q: unknown): number {
  if (typeof q === 'number') return Number.isFinite(q) ? q : 0
  if (typeof q !== 'string') return 0
  const m = q.trim().match(/^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)([A-Za-z]*)$/)
  if (!m) return 0
  const n = Number(m[1])
  const suffix = m[2]
  const mult = BIN[suffix] ?? DEC[suffix]
  return mult === undefined || !Number.isFinite(n) ? 0 : n * mult
}

export function fmtCpu(cores: number): string {
  if (cores === 0) return '0'
  return cores < 1 ? `${Math.round(cores * 1000)}m` : `${round(cores, 2)}`
}

export function fmtBytes(bytes: number): string {
  if (bytes >= 2 ** 40) return `${round(bytes / 2 ** 40, 2)}Ti`
  if (bytes >= 2 ** 30) return `${round(bytes / 2 ** 30, 1)}Gi`
  if (bytes >= 2 ** 20) return `${Math.round(bytes / 2 ** 20)}Mi`
  if (bytes >= 2 ** 10) return `${Math.round(bytes / 2 ** 10)}Ki`
  return `${Math.round(bytes)}`
}

export function pct(used: number, of: number): number | undefined {
  if (!of) return used > 0 ? 100 : undefined
  return round((used / of) * 100, 1)
}

/* ═══════════════════════════ SECURITY ═══════════════════════════ */

/** The workload a trivy report is about. A ReplicaSet's hash is dropped so every rollout is one app. */
export function trivyWorkload(labels: Record<string, string> | undefined): { kind?: string; name?: string; container?: string } {
  const l = labels ?? {}
  const kind = l['trivy-operator.resource.kind']
  let name = l['trivy-operator.resource.name']
  if (name && kind === 'ReplicaSet') name = name.replace(/-[a-z0-9]{6,10}$/, '')
  return { kind, name, container: l['trivy-operator.container.name'] }
}

export interface VulnRow {
  namespace: string
  report: string
  workloadKind?: string
  workload?: string
  container?: string
  image?: string
  counts: SevCounts
}

interface K8sTable {
  kind?: string
  columnDefinitions?: Array<{ name: string }>
  rows?: Array<{ cells?: unknown[]; object?: { metadata?: Meta } }>
}

export interface TrivyVuln {
  vulnerabilityID?: string
  resource?: string
  installedVersion?: string
  fixedVersion?: string
  severity?: string
  score?: number
  title?: string
  primaryLink?: string
}

export interface TrivyReport {
  metadata?: Meta
  report?: {
    artifact?: { repository?: string; tag?: string; digest?: string }
    registry?: { server?: string }
    summary?: Record<string, unknown>
    vulnerabilities?: TrivyVuln[]
    checks?: Array<{ checkID?: string; title?: string; severity?: string; success?: boolean; category?: string }>
    secrets?: Array<{ ruleID?: string; title?: string; severity?: string; category?: string; target?: string }>
    updateTimestamp?: string
  }
}

const imageOf = (a: { repository?: string; tag?: string } | undefined, server?: string): string | undefined =>
  a?.repository ? `${server ? `${server}/` : ''}${a.repository}${a.tag ? `:${a.tag}` : ''}` : undefined

/**
 * VulnerabilityReport rows from either the Kubernetes Table form (printer
 * columns: Repository, Tag, … Critical, High, Medium, Low, Unknown) or the
 * plain list (report.summary). The Table form is ~1% of the size — trivy's
 * full list is tens of megabytes on a modest cluster.
 */
export function vulnRows(items: unknown[], table: K8sTable | null): VulnRow[] {
  if (table) {
    const cols = (table.columnDefinitions ?? []).map((c) => c.name.toLowerCase())
    const at = (name: string) => cols.indexOf(name)
    return (items as NonNullable<K8sTable['rows']>).map((r) => {
      const cells = r.cells ?? []
      const cell = (name: string) => (at(name) >= 0 ? cells[at(name)] : undefined)
      const md = r.object?.metadata ?? {}
      const w = trivyWorkload(md.labels)
      const repo = cell('repository')
      const tag = cell('tag')
      const counts = zeroCounts()
      for (const s of SEVERITIES) counts[s] = num(cell(s))
      return {
        namespace: md.namespace ?? '',
        report: md.name ?? String(cells[0] ?? ''),
        workloadKind: w.kind,
        workload: w.name,
        container: w.container,
        image: typeof repo === 'string' && repo ? `${repo}${typeof tag === 'string' && tag ? `:${tag}` : ''}` : undefined,
        counts,
      }
    })
  }
  return (items as TrivyReport[]).map((i) => {
    const w = trivyWorkload(i.metadata?.labels)
    return {
      namespace: i.metadata?.namespace ?? '',
      report: i.metadata?.name ?? '',
      workloadKind: w.kind,
      workload: w.name,
      container: w.container,
      image: imageOf(i.report?.artifact),
      counts: trivySummary(i.report?.summary),
    }
  })
}

export function filterVulnRows(rows: VulnRow[], f: { workload?: string; image?: string }): VulnRow[] {
  const w = f.workload?.toLowerCase()
  const im = f.image?.toLowerCase()
  return rows.filter((r) =>
    (!w || (r.workload ?? r.report).toLowerCase().includes(w)) &&
    (!im || (r.image ?? '').toLowerCase().includes(im))
  )
}

export function summariseVulnRows(rows: VulnRow[], limit = 15) {
  const totals = zeroCounts()
  const byNs = new Map<string, SevCounts & { reports: number }>()
  for (const r of rows) {
    addCounts(totals, r.counts)
    const g = byNs.get(r.namespace) ?? { ...zeroCounts(), reports: 0 }
    addCounts(g, r.counts)
    g.reports++
    byNs.set(r.namespace, g)
  }
  const worst = [...rows].filter((r) => total(r.counts) > 0).sort((a, b) => bySeverityDesc(a.counts, b.counts))
  return {
    reports: rows.length,
    totals,
    byNamespace: [...byNs.entries()]
      .map(([namespace, c]) => ({ namespace, ...c }))
      .sort(bySeverityDesc)
      .slice(0, limit),
    worstWorkloads: worst.slice(0, limit).map((r) => ({
      namespace: r.namespace,
      workload: r.workload ? `${r.workloadKind ?? 'Workload'}/${r.workload}` : r.report,
      container: r.container,
      image: r.image,
      ...r.counts,
    })),
  }
}

/**
 * The CVEs worth fixing first: only those with a fixed version (something a
 * team can actually do), ranked by severity, then by how many workloads carry
 * them, then by CVSS score.
 */
export function topFixable(reports: TrivyReport[], limit = 15) {
  const byId = new Map<string, {
    id: string
    severity: string
    score?: number
    title?: string
    package?: string
    installed?: string
    fixed?: string
    link?: string
    affected: Set<string>
  }>()
  for (const rep of reports) {
    const w = trivyWorkload(rep.metadata?.labels)
    const where = `${rep.metadata?.namespace ?? ''}/${w.name ?? rep.metadata?.name ?? '?'}`
    for (const v of rep.report?.vulnerabilities ?? []) {
      if (!v.vulnerabilityID || !v.fixedVersion) continue
      const g = byId.get(v.vulnerabilityID) ?? {
        id: v.vulnerabilityID,
        severity: normSeverity(v.severity),
        title: scrub(v.title, 120),
        package: v.resource,
        installed: v.installedVersion,
        fixed: v.fixedVersion,
        link: v.primaryLink,
        affected: new Set<string>(),
      }
      if (typeof v.score === 'number') g.score = Math.max(g.score ?? 0, v.score)
      g.affected.add(where)
      byId.set(v.vulnerabilityID, g)
    }
  }
  return [...byId.values()]
    .sort((a, b) => sevRank(b.severity) - sevRank(a.severity) || b.affected.size - a.affected.size || (b.score ?? 0) - (a.score ?? 0))
    .slice(0, limit)
    .map(({ affected, ...g }) => ({ ...g, workloads: affected.size, examples: [...affected].slice(0, 4) }))
}

/** trivy ConfigAuditReports → failing checks grouped by check, worst first. Titles and counts only. */
export function summariseConfigAudit(reports: TrivyReport[], limit = 25) {
  const totals = zeroCounts()
  const checks = new Map<string, { checkID: string; title?: string; severity: string; category?: string; resources: Set<string> }>()
  const perResource: Array<{ resource: string } & SevCounts> = []
  for (const r of reports) {
    const c = trivySummary(r.report?.summary)
    addCounts(totals, c)
    const w = trivyWorkload(r.metadata?.labels)
    const resource = `${r.metadata?.namespace ? `${r.metadata.namespace}/` : ''}${w.kind ?? ''}${w.kind ? '/' : ''}${w.name ?? r.metadata?.name ?? '?'}`
    if (total(c) > 0) perResource.push({ resource, ...c })
    for (const ch of r.report?.checks ?? []) {
      if (ch.success !== false || !ch.checkID) continue
      const g = checks.get(ch.checkID) ??
        { checkID: ch.checkID, title: scrub(ch.title, 140), severity: normSeverity(ch.severity), category: ch.category, resources: new Set<string>() }
      g.resources.add(resource)
      checks.set(ch.checkID, g)
    }
  }
  return {
    reports: reports.length,
    failing: totals,
    failingChecks: [...checks.values()]
      .sort((a, b) => sevRank(b.severity) - sevRank(a.severity) || b.resources.size - a.resources.size)
      .slice(0, limit)
      .map(({ resources, ...g }) => ({ ...g, resources: resources.size, examples: [...resources].slice(0, 4) })),
    worstResources: perResource.sort(bySeverityDesc).slice(0, 10),
  }
}

/**
 * trivy ExposedSecretReports → where secrets were found, by rule.
 *
 * The report's `match` field holds (a masked form of) the secret itself, and
 * is deliberately never read: rule, title, severity and the FILE it is in are
 * what a team needs to go and remove it.
 */
export function summariseExposedSecrets(reports: TrivyReport[], limit = 20) {
  const totals = zeroCounts()
  const rules = new Map<string, { ruleID: string; title?: string; severity: string; category?: string; locations: Set<string> }>()
  for (const r of reports) {
    addCounts(totals, trivySummary(r.report?.summary))
    const w = trivyWorkload(r.metadata?.labels)
    const image = imageOf(r.report?.artifact)
    for (const s of r.report?.secrets ?? []) {
      const id = s.ruleID ?? s.title ?? 'unknown'
      const g = rules.get(id) ??
        { ruleID: id, title: scrub(s.title, 120), severity: normSeverity(s.severity), category: s.category, locations: new Set<string>() }
      g.locations.add(`${r.metadata?.namespace ?? ''}/${w.name ?? r.metadata?.name ?? '?'}${image ? ` (${image})` : ''}${s.target ? ` → ${scrub(s.target, 120)}` : ''}`)
      rules.set(id, g)
    }
  }
  return {
    reports: reports.length,
    findings: totals,
    rules: [...rules.values()]
      .sort((a, b) => sevRank(b.severity) - sevRank(a.severity) || b.locations.size - a.locations.size)
      .slice(0, limit)
      .map(({ locations, ...g }) => ({ ...g, occurrences: locations.size, locations: [...locations].slice(0, 5) })),
  }
}

/* ─────────────── Kyverno PolicyReports (wgpolicyk8s.io/v1alpha2) ─────────────── */

export interface PolicyReport {
  metadata?: Meta
  scope?: { kind?: string; name?: string; namespace?: string }
  summary?: Record<string, unknown>
  results?: Array<{
    policy?: string
    rule?: string
    result?: string
    severity?: string
    category?: string
    message?: string
    resources?: Array<{ kind?: string; name?: string; namespace?: string }>
  }>
}

export function summarisePolicyReports(reports: PolicyReport[], opts: { includeWarn?: boolean; policy?: string; limit?: number } = {}) {
  const limit = opts.limit ?? 25
  const want = new Set(['fail', 'error', ...(opts.includeWarn ? ['warn'] : [])])
  const summary = { pass: 0, fail: 0, warn: 0, error: 0, skip: 0 }
  const groups = new Map<string, {
    policy: string
    rule?: string
    result: string
    severity: string
    category?: string
    message?: string
    resources: Set<string>
  }>()
  const byNs = new Map<string, number>()
  const policyFilter = opts.policy?.toLowerCase()
  for (const r of reports) {
    for (const k of Object.keys(summary) as Array<keyof typeof summary>) summary[k] += num(r.summary?.[k])
    for (const x of r.results ?? []) {
      const result = (x.result ?? '').toLowerCase()
      if (!want.has(result) || !x.policy) continue
      if (policyFilter && !x.policy.toLowerCase().includes(policyFilter)) continue
      const targets = x.resources?.length ? x.resources : r.scope ? [r.scope] : []
      const key = `${x.policy}|${x.rule ?? ''}|${result}`
      const g = groups.get(key) ?? {
        policy: x.policy,
        rule: x.rule,
        result,
        severity: normSeverity(x.severity),
        category: x.category,
        message: scrub(x.message, 200),
        resources: new Set<string>(),
      }
      for (const t of targets.length ? targets : [{ namespace: r.metadata?.namespace, name: r.metadata?.name, kind: 'PolicyReport' }]) {
        const ns = t.namespace ?? r.metadata?.namespace
        g.resources.add(`${t.kind ?? '?'}/${ns ? `${ns}/` : ''}${t.name ?? '?'}`)
        if (ns && result !== 'warn') byNs.set(ns, (byNs.get(ns) ?? 0) + 1)
      }
      groups.set(key, g)
    }
  }
  const violations = [...groups.values()]
    .sort((a, b) =>
      (a.result === 'warn' ? 1 : 0) - (b.result === 'warn' ? 1 : 0) ||
      sevRank(b.severity) - sevRank(a.severity) ||
      b.resources.size - a.resources.size
    )
  return {
    reports: reports.length,
    summary,
    violatedRules: violations.length,
    violations: violations.slice(0, limit).map(({ resources, ...g }) => ({ ...g, resources: resources.size, examples: [...resources].slice(0, 5) })),
    byNamespace: [...byNs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([namespace, failing]) => ({ namespace, failing })),
  }
}

/* ─────────────── supply chain: signature-verification policies ─────────────── */

export interface ImagePolicy {
  metadata?: Meta
  spec?: {
    validationActions?: string[]
    validationFailureAction?: string
    mode?: string
    images?: Array<{ glob?: string }>
    matchImageReferences?: Array<{ glob?: string; expression?: string }>
    evaluation?: { background?: { enabled?: boolean } }
    rules?: Array<{ name?: string; verifyImages?: Array<{ imageReferences?: string[] }> }>
  }
  status?: { conditions?: Condition[]; ready?: boolean }
}

/** One signature-verification policy, whatever engine enforces it. */
export function imagePolicyView(p: ImagePolicy, engine: string) {
  const s = p.spec ?? {}
  const images = [
    ...(s.matchImageReferences ?? []).map((m) => m.glob ?? m.expression),
    ...(s.images ?? []).map((m) => m.glob),
    ...(s.rules ?? []).flatMap((r) => (r.verifyImages ?? []).flatMap((v) => v.imageReferences ?? [])),
  ].filter((x): x is string => !!x)
  const st = crStatus(p)
  return {
    name: p.metadata?.name,
    engine,
    mode: s.validationActions?.join(',') ?? s.validationFailureAction ?? s.mode,
    images: images.slice(0, 6),
    ...(s.evaluation?.background?.enabled === false ? { backgroundScan: false } : {}),
    status: st.health === 'unknown' ? undefined : st.label,
  }
}

/* ═══════════════════════════ CAPACITY ═══════════════════════════ */

export interface NodeObj {
  metadata?: Meta
  spec?: { unschedulable?: boolean; taints?: Array<{ key?: string; value?: string; effect?: string }> }
  status?: {
    conditions?: Condition[]
    allocatable?: Record<string, string>
    capacity?: Record<string, string>
    nodeInfo?: { kubeletVersion?: string }
  }
}

interface ContainerRes {
  resources?: { requests?: Record<string, string>; limits?: Record<string, string> }
  restartPolicy?: string
}

export interface PodObj {
  metadata?: Meta
  spec?: { nodeName?: string; containers?: ContainerRes[]; initContainers?: ContainerRes[]; overhead?: Record<string, string> }
  status?: { phase?: string }
}

const RESOURCES = ['cpu', 'memory', 'nvidia.com/gpu'] as const
type Res = typeof RESOURCES[number]
export type ResVec = Record<Res, number>
const zeroVec = (): ResVec => ({ cpu: 0, memory: 0, 'nvidia.com/gpu': 0 })

/**
 * What the scheduler reserves for a pod: the larger of the app containers
 * (plus restartable sidecars) and the largest regular init container, plus
 * pod overhead — the same arithmetic kube-scheduler uses.
 */
export function podResources(p: PodObj, field: 'requests' | 'limits' = 'requests'): ResVec {
  const out = zeroVec()
  const inits = p.spec?.initContainers ?? []
  const sidecars = inits.filter((c) => c.restartPolicy === 'Always')
  for (const r of RESOURCES) {
    const q = (c: ContainerRes) => parseQuantity(c.resources?.[field]?.[r])
    const sidecarSum = sidecars.reduce((a, c) => a + q(c), 0)
    const app = (p.spec?.containers ?? []).reduce((a, c) => a + q(c), 0) + sidecarSum
    const init = inits.filter((c) => c.restartPolicy !== 'Always').reduce((m, c) => Math.max(m, q(c) + sidecarSum), 0)
    out[r] = Math.max(app, init) + (field === 'requests' ? parseQuantity(p.spec?.overhead?.[r]) : 0)
  }
  return out
}

const POOL_LABELS = [
  'doks.digitalocean.com/node-pool',
  'eks.amazonaws.com/nodegroup',
  'cloud.google.com/gke-nodepool',
  'kubernetes.azure.com/agentpool',
  'karpenter.sh/nodepool',
  'node.kubernetes.io/instance-type',
]

export interface NodeView {
  name: string
  pool?: string
  roles: string[]
  ready: boolean
  schedulable: boolean
  pressure: string[]
  taints: string[]
  kubelet?: string
  allocatable: ResVec & { pods: number }
  requested: ResVec & { pods: number }
  limits: ResVec
}

export function nodeViews(nodes: NodeObj[], pods: PodObj[]): NodeView[] {
  const used = new Map<string, { req: ResVec; lim: ResVec; pods: number }>()
  for (const p of pods) {
    const n = p.spec?.nodeName
    if (!n || p.status?.phase === 'Succeeded' || p.status?.phase === 'Failed') continue
    const u = used.get(n) ?? { req: zeroVec(), lim: zeroVec(), pods: 0 }
    const req = podResources(p, 'requests')
    const lim = podResources(p, 'limits')
    for (const r of RESOURCES) {
      u.req[r] += req[r]
      u.lim[r] += lim[r]
    }
    u.pods++
    used.set(n, u)
  }
  return nodes.map((n) => {
    const labels = n.metadata?.labels ?? {}
    const conds = n.status?.conditions ?? []
    const alloc = n.status?.allocatable ?? {}
    const u = used.get(n.metadata?.name ?? '') ?? { req: zeroVec(), lim: zeroVec(), pods: 0 }
    return {
      name: n.metadata?.name ?? '?',
      pool: POOL_LABELS.map((l) => labels[l]).find(Boolean),
      roles: Object.keys(labels).filter((l) => l.startsWith('node-role.kubernetes.io/')).map((l) => l.slice('node-role.kubernetes.io/'.length) || 'role'),
      ready: cond(conds, 'Ready')?.status === 'True',
      schedulable: !n.spec?.unschedulable,
      pressure: conds
        .filter((c) => c.type !== 'Ready' && c.status === 'True' && /Pressure|Unavailable/.test(c.type ?? ''))
        .map((c) => c.type!),
      taints: (n.spec?.taints ?? []).map((t) => `${t.key}${t.value ? `=${t.value}` : ''}:${t.effect}`),
      kubelet: n.status?.nodeInfo?.kubeletVersion,
      allocatable: {
        cpu: parseQuantity(alloc.cpu),
        memory: parseQuantity(alloc.memory),
        'nvidia.com/gpu': parseQuantity(alloc['nvidia.com/gpu']),
        pods: parseQuantity(alloc.pods),
      },
      requested: { ...u.req, pods: u.pods },
      limits: u.lim,
    }
  })
}

/** One node as the model reads it: problems first, numbers human-sized. */
export function renderNode(n: NodeView) {
  const issues = [
    ...(n.ready ? [] : ['NotReady']),
    ...(n.schedulable ? [] : ['cordoned']),
    ...n.pressure,
  ]
  return {
    name: n.name,
    ...(n.pool ? { pool: n.pool } : {}),
    ...(n.roles.length ? { roles: n.roles } : {}),
    ready: n.ready,
    ...(issues.length ? { issues } : {}),
    ...(n.taints.length ? { taints: n.taints } : {}),
    cpu: `${fmtCpu(n.requested.cpu)} / ${fmtCpu(n.allocatable.cpu)} requested (${pct(n.requested.cpu, n.allocatable.cpu) ?? 0}%)`,
    memory: `${fmtBytes(n.requested.memory)} / ${fmtBytes(n.allocatable.memory)} requested (${pct(n.requested.memory, n.allocatable.memory) ?? 0}%)`,
    pods: `${n.requested.pods} / ${n.allocatable.pods}`,
    ...(n.allocatable['nvidia.com/gpu'] ? { gpu: `${n.requested['nvidia.com/gpu']} / ${n.allocatable['nvidia.com/gpu']}` } : {}),
    ...(n.kubelet ? { kubelet: n.kubelet } : {}),
  }
}

export function nodeHasIssue(n: NodeView): boolean {
  return !n.ready || !n.schedulable || n.pressure.length > 0
}

/**
 * Cluster headroom from node views. Only Ready, schedulable nodes count as
 * capacity — a cordoned node's free CPU cannot take a pod. `largestFit` is the
 * most any single node could still accept, which is what decides whether a
 * big pod schedules at all, however much total headroom there is.
 */
export function headroom(views: NodeView[]) {
  const usable = views.filter((n) => n.ready && n.schedulable)
  const sum = (pick: (n: NodeView) => number, list = usable) => list.reduce((a, n) => a + pick(n), 0)
  const line = (r: 'cpu' | 'memory' | 'nvidia.com/gpu', fmt: (n: number) => string) => {
    const alloc = sum((n) => n.allocatable[r])
    const req = sum((n) => n.requested[r])
    const lim = sum((n) => n.limits[r])
    const free = Math.max(0, alloc - req)
    const largest = usable.reduce((m, n) => Math.max(m, n.allocatable[r] - n.requested[r]), 0)
    return {
      allocatable: fmt(alloc),
      requested: fmt(req),
      requestedPct: pct(req, alloc) ?? 0,
      free: fmt(free),
      largestFitOnOneNode: fmt(Math.max(0, largest)),
      limits: fmt(lim),
      limitsPct: pct(lim, alloc) ?? 0,
    }
  }
  const pools = new Map<string, NodeView[]>()
  for (const n of views) pools.set(n.pool ?? 'default', [...(pools.get(n.pool ?? 'default') ?? []), n])
  const gpus = sum((n) => n.allocatable['nvidia.com/gpu'])
  return {
    nodes: { total: views.length, usable: usable.length, notReady: views.filter((n) => !n.ready).length, cordoned: views.filter((n) => !n.schedulable).length },
    cpu: line('cpu', fmtCpu),
    memory: line('memory', fmtBytes),
    pods: { allocatable: sum((n) => n.allocatable.pods), running: sum((n) => n.requested.pods) },
    ...(gpus ? { gpu: line('nvidia.com/gpu', (n) => String(round(n, 0))) } : {}),
    byPool: [...pools.entries()].slice(0, 20).map(([pool, ns]) => {
      const ok = ns.filter((n) => n.ready && n.schedulable)
      const s = (r: 'cpu' | 'memory', f: 'allocatable' | 'requested') => ok.reduce((a, n) => a + n[f][r], 0)
      return {
        pool,
        nodes: ns.length,
        cpuRequestedPct: pct(s('cpu', 'requested'), s('cpu', 'allocatable')) ?? 0,
        memoryRequestedPct: pct(s('memory', 'requested'), s('memory', 'allocatable')) ?? 0,
      }
    }),
  }
}

/* ─────────────── ResourceQuota / LimitRange ─────────────── */

export interface QuotaObj {
  metadata?: Meta
  status?: { hard?: Record<string, string>; used?: Record<string, string> }
}

export function quotaViews(quotas: QuotaObj[]) {
  return quotas.map((q) => {
    const hard = q.status?.hard ?? {}
    const used = q.status?.used ?? {}
    const resources = Object.keys(hard)
      .map((r) => ({ resource: r, used: used[r] ?? '0', hard: hard[r], pct: pct(parseQuantity(used[r] ?? '0'), parseQuantity(hard[r])) ?? 0 }))
      .sort((a, b) => b.pct - a.pct)
    const maxPct = resources[0]?.pct ?? 0
    return {
      namespace: q.metadata?.namespace,
      name: q.metadata?.name,
      maxPct,
      ...(maxPct >= 100 ? { atLimit: true } : maxPct >= 85 ? { nearLimit: true } : {}),
      resources: resources.slice(0, 12),
    }
  }).sort((a, b) => b.maxPct - a.maxPct)
}

export interface LimitRangeObj {
  metadata?: Meta
  spec?: { limits?: Array<{ type?: string; default?: Json; defaultRequest?: Json; max?: Json; min?: Json; maxLimitRequestRatio?: Json }> }
}

export function limitRangeViews(lrs: LimitRangeObj[]) {
  return lrs.map((lr) => ({
    namespace: lr.metadata?.namespace,
    name: lr.metadata?.name,
    limits: (lr.spec?.limits ?? []).slice(0, 6).map((l) => ({
      type: l.type,
      ...(l.defaultRequest ? { defaultRequest: l.defaultRequest } : {}),
      ...(l.default ? { defaultLimit: l.default } : {}),
      ...(l.min ? { min: l.min } : {}),
      ...(l.max ? { max: l.max } : {}),
      ...(l.maxLimitRequestRatio ? { maxLimitRequestRatio: l.maxLimitRequestRatio } : {}),
    })),
  }))
}

/* ─────────────── PersistentVolumeClaims ─────────────── */

export interface PvcObj {
  metadata?: Meta
  spec?: { storageClassName?: string; accessModes?: string[]; volumeName?: string; resources?: { requests?: { storage?: string } } }
  status?: { phase?: string; capacity?: { storage?: string }; conditions?: Condition[] }
}

export function summarisePvcs(pvcs: PvcObj[], now: number = Date.now(), limit = 30) {
  const phases: Record<string, number> = {}
  const byClass = new Map<string, { count: number; bytes: number }>()
  const problems: Json[] = []
  for (const p of pvcs) {
    const phase = p.status?.phase ?? 'Unknown'
    phases[phase] = (phases[phase] ?? 0) + 1
    const sc = p.spec?.storageClassName ?? '(default)'
    const size = parseQuantity(p.status?.capacity?.storage ?? p.spec?.resources?.requests?.storage)
    const g = byClass.get(sc) ?? { count: 0, bytes: 0 }
    g.count++
    g.bytes += size
    byClass.set(sc, g)
    const resizing = (p.status?.conditions ?? []).filter((c) => c.status === 'True' && /Resiz/.test(c.type ?? ''))
    if (phase !== 'Bound' || resizing.length) {
      problems.push({
        namespace: p.metadata?.namespace,
        name: p.metadata?.name,
        phase,
        storageClass: sc,
        requested: p.spec?.resources?.requests?.storage,
        accessModes: p.spec?.accessModes,
        age: age(p.metadata?.creationTimestamp, now),
        ...(resizing.length ? { conditions: resizing.map((c) => `${condText(c)}${c.message ? `: ${scrub(c.message, 160)}` : ''}`) } : {}),
      })
    }
  }
  const rank = (ph: unknown) => (ph === 'Lost' ? 0 : ph === 'Pending' ? 1 : 2)
  problems.sort((a, b) => rank(a.phase) - rank(b.phase))
  return {
    total: pvcs.length,
    phases,
    byStorageClass: [...byClass.entries()].map(([storageClass, g]) => ({ storageClass, count: g.count, capacity: fmtBytes(g.bytes) })),
    problemCount: problems.length,
    problems: problems.slice(0, limit),
  }
}

/* ─────────────── cert-manager Certificates ─────────────── */

export interface CertObj {
  metadata?: Meta
  spec?: { dnsNames?: string[]; commonName?: string; issuerRef?: { name?: string; kind?: string } }
  status?: { notAfter?: string; renewalTime?: string; conditions?: Condition[] }
}

export function summariseCertificates(certs: CertObj[], days: number, now: number = Date.now(), limit = 30) {
  const horizon = now + days * DAY_MS
  const rows = certs.map((c) => {
    const ready = cond(c.status?.conditions, 'Ready')
    const notAfter = c.status?.notAfter ? Date.parse(c.status.notAfter) : NaN
    const daysLeft = Number.isFinite(notAfter) ? Math.floor((notAfter - now) / DAY_MS) : undefined
    const expired = Number.isFinite(notAfter) && notAfter <= now
    const expiring = !expired && Number.isFinite(notAfter) && notAfter <= horizon
    const notReady = !ready || ready.status !== 'True'
    return { c, ready, daysLeft, expired, expiring, notReady }
  })
  const flagged = rows
    .filter((r) => r.expired || r.expiring || r.notReady)
    .sort((a, b) =>
      Number(b.expired) - Number(a.expired) ||
      Number(b.notReady) - Number(a.notReady) ||
      (a.daysLeft ?? Infinity) - (b.daysLeft ?? Infinity)
    )
  return {
    total: certs.length,
    withinDays: days,
    expired: rows.filter((r) => r.expired).length,
    expiring: rows.filter((r) => r.expiring).length,
    notReady: rows.filter((r) => r.notReady).length,
    certificates: flagged.slice(0, limit).map((r) => ({
      namespace: r.c.metadata?.namespace,
      name: r.c.metadata?.name,
      state: r.expired ? 'expired' : r.notReady ? 'not-ready' : 'expiring',
      ...(r.daysLeft !== undefined ? { daysLeft: r.daysLeft, notAfter: r.c.status?.notAfter } : {}),
      ...(r.c.status?.renewalTime ? { renewalTime: r.c.status.renewalTime } : {}),
      issuer: r.c.spec?.issuerRef?.name ? `${r.c.spec.issuerRef.kind ?? 'Issuer'}/${r.c.spec.issuerRef.name}` : undefined,
      dnsNames: (r.c.spec?.dnsNames ?? (r.c.spec?.commonName ? [r.c.spec.commonName] : [])).slice(0, 4),
      ...(r.notReady ? { ready: r.ready ? condText(r.ready) : 'no Ready condition', message: scrub(r.ready?.message, 200) } : {}),
    })),
  }
}

/* ═══════════════════════════ PLATFORM RESOURCES ═══════════════════════════ */

/* ─────────────── HPA + KEDA ─────────────── */

interface MetricTarget {
  type?: string
  averageUtilization?: number
  averageValue?: string
  value?: string
}
interface MetricSpec {
  type?: string
  resource?: { name?: string; target?: MetricTarget; current?: MetricTarget }
  containerResource?: { name?: string; container?: string; target?: MetricTarget; current?: MetricTarget }
  pods?: { metric?: { name?: string }; target?: MetricTarget; current?: MetricTarget }
  object?: { metric?: { name?: string }; target?: MetricTarget; current?: MetricTarget }
  external?: { metric?: { name?: string }; target?: MetricTarget; current?: MetricTarget }
}

export interface HpaObj {
  metadata?: Meta
  spec?: { minReplicas?: number; maxReplicas?: number; scaleTargetRef?: { kind?: string; name?: string }; metrics?: MetricSpec[] }
  status?: { currentReplicas?: number; desiredReplicas?: number; currentMetrics?: MetricSpec[]; conditions?: Condition[]; lastScaleTime?: string }
}

const tgt = (t: MetricTarget | undefined) =>
  t?.averageUtilization !== undefined ? `${t.averageUtilization}%` : t?.averageValue ?? t?.value ?? '?'

function metricLine(spec: MetricSpec, current: MetricSpec | undefined): string {
  const body = spec.resource ?? spec.containerResource ?? spec.pods ?? spec.object ?? spec.external
  const cur = current?.resource ?? current?.containerResource ?? current?.pods ?? current?.object ?? current?.external
  const name = spec.resource?.name ?? spec.containerResource?.name ??
    (body as { metric?: { name?: string } } | undefined)?.metric?.name ?? spec.type ?? 'metric'
  const c = (cur as { current?: MetricTarget } | undefined)?.current
  return `${scrub(name, 60)}: ${c ? tgt(c) : '<unknown>'} / target ${tgt((body as { target?: MetricTarget } | undefined)?.target)}`
}

export function hpaView(h: HpaObj) {
  const s = h.status ?? {}
  const min = h.spec?.minReplicas ?? 1
  const max = h.spec?.maxReplicas ?? 0
  const current = s.currentReplicas ?? 0
  const conds = s.conditions ?? []
  const problems: string[] = []
  if (max && current >= max) problems.push('at maxReplicas')
  const able = cond(conds, 'AbleToScale')
  const active = cond(conds, 'ScalingActive')
  const limited = cond(conds, 'ScalingLimited')
  if (able?.status === 'False') problems.push(`AbleToScale=False (${able.reason ?? ''})`)
  if (active?.status === 'False') problems.push(`ScalingActive=False (${active.reason ?? ''})`)
  if (limited?.status === 'True' && !(max && current >= max)) problems.push(`ScalingLimited (${limited.reason ?? ''})`)
  const currentMetrics = s.currentMetrics ?? []
  const kedaOwner = (h.metadata?.ownerReferences ?? []).find((o) => o.kind === 'ScaledObject')?.name
  return {
    namespace: h.metadata?.namespace,
    name: h.metadata?.name,
    target: `${h.spec?.scaleTargetRef?.kind ?? '?'}/${h.spec?.scaleTargetRef?.name ?? '?'}`,
    replicas: { current, desired: s.desiredReplicas, min, max },
    atMax: !!max && current >= max,
    metrics: (h.spec?.metrics ?? []).slice(0, 6).map((m, i) => metricLine(m, currentMetrics[i])),
    ...(kedaOwner ? { managedBy: `ScaledObject/${kedaOwner}` } : {}),
    ...(s.lastScaleTime ? { lastScale: s.lastScaleTime } : {}),
    ...(problems.length
      ? { problems, detail: scrub([able, active, limited].filter((c) => c?.message && (c.type === 'ScalingLimited' ? c.status === 'True' : c.status === 'False')).map((c) => c!.message).join(' | '), 300) }
      : {}),
  }
}

export interface ScaledObjectObj {
  metadata?: Meta
  spec?: {
    scaleTargetRef?: { kind?: string; name?: string }
    minReplicaCount?: number
    maxReplicaCount?: number
    idleReplicaCount?: number
    // Trigger METADATA is never read: it can hold connection strings and hosts.
    triggers?: Array<{ type?: string; name?: string }>
  }
  status?: { conditions?: Condition[]; hpaName?: string; pausedReplicaCount?: number }
}

export function scaledObjectView(so: ScaledObjectObj, hpa?: HpaObj) {
  const conds = so.status?.conditions ?? []
  const ready = cond(conds, 'Ready')
  const active = cond(conds, 'Active')
  const fallback = cond(conds, 'Fallback')
  const paused = cond(conds, 'Paused')
  const ann = so.metadata?.annotations ?? {}
  const max = so.spec?.maxReplicaCount ?? 100
  const current = hpa?.status?.currentReplicas
  const problems: string[] = []
  if (ready && ready.status !== 'True') problems.push(`Ready=${ready.status} (${ready.reason ?? ''})`)
  if (fallback?.status === 'True') problems.push('Fallback active — the scaler cannot read its trigger')
  if (current !== undefined && current >= max) problems.push('at maxReplicaCount')
  const isPaused = paused?.status === 'True' || 'autoscaling.keda.sh/paused' in ann || 'autoscaling.keda.sh/paused-replicas' in ann
  return {
    namespace: so.metadata?.namespace,
    name: so.metadata?.name,
    target: `${so.spec?.scaleTargetRef?.kind ?? 'Deployment'}/${so.spec?.scaleTargetRef?.name ?? '?'}`,
    replicas: { current, min: so.spec?.minReplicaCount ?? 0, max, ...(so.spec?.idleReplicaCount !== undefined ? { idle: so.spec.idleReplicaCount } : {}) },
    triggers: (so.spec?.triggers ?? []).slice(0, 6).map((t) => (t.name ? `${t.type}:${t.name}` : t.type ?? '?')),
    active: active ? active.status === 'True' : undefined,
    ...(isPaused ? { paused: true } : {}),
    ...(problems.length
      ? {
        problems,
        detail: scrub(
          [ready?.status !== 'True' ? ready?.message : undefined, fallback?.status === 'True' ? fallback.message : undefined]
            .filter(Boolean)
            .join(' | '),
          300,
        ),
      }
      : {}),
  }
}

/* ─────────────── Velero ─────────────── */

export interface BackupObj {
  metadata?: Meta
  spec?: { includedNamespaces?: string[]; storageLocation?: string }
  status?: {
    phase?: string
    startTimestamp?: string
    completionTimestamp?: string
    expiration?: string
    errors?: number
    warnings?: number
    failureReason?: string
  }
}
export interface ScheduleObj {
  metadata?: Meta
  spec?: { schedule?: string; paused?: boolean; template?: { includedNamespaces?: string[]; ttl?: string } }
  status?: { phase?: string; lastBackup?: string; validationErrors?: string[] }
}
export interface BslObj {
  metadata?: Meta
  spec?: { default?: boolean; provider?: string }
  status?: { phase?: string; lastValidationTime?: string; message?: string }
}

const FAILED_BACKUP = new Set(['Failed', 'PartiallyFailed', 'FailedValidation', 'FinalizingPartiallyFailed'])

const backupTime = (b: BackupObj) => b.status?.startTimestamp ?? b.metadata?.creationTimestamp ?? ''

export function summariseBackups(backups: BackupObj[], schedules: ScheduleObj[], bsls: BslObj[] | null, now: number = Date.now()) {
  const sorted = [...backups].sort((a, b) => backupTime(b).localeCompare(backupTime(a)))
  const scheduleOf = (b: BackupObj) => b.metadata?.labels?.['velero.io/schedule-name']
  const weekAgo = new Date(now - 7 * DAY_MS).toISOString()
  const lastWeek = sorted.filter((b) => backupTime(b) >= weekAgo)
  const phases: Record<string, number> = {}
  for (const b of lastWeek) phases[b.status?.phase ?? 'Unknown'] = (phases[b.status?.phase ?? 'Unknown'] ?? 0) + 1

  const view = (b: BackupObj) => ({
    name: b.metadata?.name,
    ...(scheduleOf(b) ? { schedule: scheduleOf(b) } : {}),
    phase: b.status?.phase ?? 'Unknown',
    started: b.status?.startTimestamp,
    ...(b.status?.completionTimestamp ? { completed: b.status.completionTimestamp } : {}),
    ...(b.status?.errors ? { errors: b.status.errors } : {}),
    ...(b.status?.warnings ? { warnings: b.status.warnings } : {}),
    ...(b.status?.failureReason ? { failureReason: scrub(b.status.failureReason, 200) } : {}),
  })

  return {
    backups: backups.length,
    lastSevenDays: phases,
    schedules: schedules.slice(0, 30).map((s) => {
      const mine = sorted.filter((b) => scheduleOf(b) === s.metadata?.name)
      const ok = mine.find((b) => b.status?.phase === 'Completed')
      const latest = mine[0]
      const hours = ok?.status?.completionTimestamp ? Math.round((now - Date.parse(ok.status.completionTimestamp)) / 3_600_000) : undefined
      return {
        namespace: s.metadata?.namespace,
        name: s.metadata?.name,
        cron: s.spec?.schedule,
        ...(s.spec?.paused ? { paused: true } : {}),
        phase: s.status?.phase,
        ...(s.status?.validationErrors?.length ? { validationErrors: s.status.validationErrors.slice(0, 3).map((e) => scrub(e, 160)) } : {}),
        includedNamespaces: s.spec?.template?.includedNamespaces?.slice(0, 8),
        lastBackup: s.status?.lastBackup,
        latest: latest ? { name: latest.metadata?.name, phase: latest.status?.phase ?? 'Unknown', started: latest.status?.startTimestamp } : undefined,
        lastSuccess: ok?.status?.completionTimestamp,
        ...(hours !== undefined ? { hoursSinceLastSuccess: hours } : { noSuccessfulBackupFound: true }),
        failuresLastSevenDays: mine.filter((b) => backupTime(b) >= weekAgo && FAILED_BACKUP.has(b.status?.phase ?? '')).length,
      }
    }),
    recentFailures: sorted.filter((b) => FAILED_BACKUP.has(b.status?.phase ?? '')).slice(0, 10).map(view),
    latest: sorted.slice(0, 8).map(view),
    ...(bsls
      ? {
        storageLocations: bsls.slice(0, 10).map((l) => ({
          name: l.metadata?.name,
          provider: l.spec?.provider,
          ...(l.spec?.default ? { default: true } : {}),
          phase: l.status?.phase ?? 'Unknown',
          lastValidated: l.status?.lastValidationTime,
          ...(l.status?.message ? { message: scrub(l.status.message, 200) } : {}),
        })),
      }
      : {}),
  }
}

/* ─────────────── Litmus ChaosResults ─────────────── */

export interface ChaosResultObj {
  metadata?: Meta
  spec?: { engine?: string; experiment?: string }
  status?: {
    experimentStatus?: { phase?: string; verdict?: string; failStep?: string; probeSuccessPercentage?: string; errorOutput?: { reason?: string; errorCode?: string } }
    history?: { passedRuns?: number; failedRuns?: number; stoppedRuns?: number }
    probeStatuses?: Array<{ name?: string; type?: string; status?: { verdict?: string; description?: string } }>
  }
}

/** Litmus's error reason is often JSON with an inner reason; the inner one helps. */
function chaosError(r: ChaosResultObj): string | undefined {
  const out = r.status?.experimentStatus?.errorOutput
  const raw = out?.reason?.trim()
  if (!raw) return out?.errorCode || undefined
  try {
    const j = JSON.parse(raw) as { reason?: unknown; phase?: unknown }
    if (typeof j?.reason === 'string' && j.reason) return scrub(typeof j.phase === 'string' && j.phase ? `${j.reason} (${j.phase})` : j.reason, 200)
  } catch { /* plain text */ }
  return scrub(raw, 200)
}

export function summariseChaos(results: ChaosResultObj[], limit = 30) {
  const verdicts: Record<string, number> = {}
  const rows = results.map((r) => {
    const e = r.status?.experimentStatus ?? {}
    const verdict = e.verdict ?? 'Awaited'
    verdicts[verdict] = (verdicts[verdict] ?? 0) + 1
    const failedProbes = (r.status?.probeStatuses ?? []).filter((p) => /fail/i.test(p.status?.verdict ?? ''))
    return {
      namespace: r.metadata?.namespace,
      name: r.metadata?.name,
      engine: r.spec?.engine,
      experiment: r.spec?.experiment,
      phase: e.phase,
      verdict,
      ...(e.probeSuccessPercentage ? { probeSuccess: `${e.probeSuccessPercentage}%` } : {}),
      ...(e.failStep && e.failStep !== 'N/A' ? { failStep: scrub(e.failStep, 160) } : {}),
      ...(chaosError(r) ? { error: chaosError(r) } : {}),
      ...(failedProbes.length ? { failedProbes: failedProbes.slice(0, 4).map((p) => `${p.name} (${p.type}): ${scrub(p.status?.description, 120) ?? 'failed'}`) } : {}),
      history: { passed: r.status?.history?.passedRuns ?? 0, failed: r.status?.history?.failedRuns ?? 0, stopped: r.status?.history?.stoppedRuns ?? 0 },
      created: r.metadata?.creationTimestamp,
    }
  })
  const rank = (v: string) => (/fail/i.test(v) ? 0 : /error/i.test(v) ? 1 : /stop/i.test(v) ? 2 : /await/i.test(v) ? 3 : 4)
  rows.sort((a, b) => rank(a.verdict) - rank(b.verdict) || (b.created ?? '').localeCompare(a.created ?? ''))
  return { results: results.length, verdicts, items: rows.slice(0, limit) }
}

/* ─────────────── Crossplane XRs / claims ─────────────── */

export interface XrdObj {
  metadata?: Meta
  spec?: {
    group?: string
    names?: { kind?: string; plural?: string }
    claimNames?: { kind?: string; plural?: string }
    scope?: string
    versions?: Array<{ name?: string; served?: boolean; referenceable?: boolean }>
  }
}

export interface XrKind {
  group: string
  version: string
  kind: string
  plural: string
  namespaced: boolean
  claim?: { kind: string; plural: string }
}

/** The kinds an XRD makes listable, at its referenceable (else first served) version. */
export function xrKindOf(x: XrdObj): XrKind | null {
  const s = x.spec
  const v = s?.versions?.find((v) => v.referenceable && v.served !== false) ?? s?.versions?.find((v) => v.served !== false)
  if (!s?.group || !s.names?.plural || !s.names.kind || !v?.name) return null
  return {
    group: s.group,
    version: v.name,
    kind: s.names.kind,
    plural: s.names.plural,
    // Crossplane v2 XRDs say `scope: Namespaced`; v1 XRs are cluster-scoped.
    namespaced: s.scope === 'Namespaced',
    ...(s.claimNames?.kind && s.claimNames.plural ? { claim: { kind: s.claimNames.kind, plural: s.claimNames.plural } } : {}),
  }
}

export interface XrObj {
  metadata?: Meta
  spec?: { compositionRef?: { name?: string }; crossplane?: { compositionRef?: { name?: string } }; resourceRef?: { name?: string } }
  status?: { conditions?: Condition[] }
}

/** One composite or claim, health read the way the console's Adhar Resources pages read it. */
export function xrView(o: XrObj, kind: string, now: number = Date.now()) {
  const st = crStatus(o)
  const conds = o.status?.conditions ?? []
  const ready = cond(conds, 'Ready')
  const synced = cond(conds, 'Synced')
  const failing = [synced, ready].find((c) => c?.status === 'False')
  return {
    kind,
    name: o.metadata?.name,
    ...(o.metadata?.namespace ? { namespace: o.metadata.namespace } : {}),
    health: st.health,
    ...(ready ? { ready: condText(ready) } : { ready: 'no Ready condition yet' }),
    ...(synced ? { synced: condText(synced) } : {}),
    ...(failing?.message || st.message ? { message: scrub(failing?.message ?? st.message, 300) } : {}),
    composition: o.spec?.crossplane?.compositionRef?.name ?? o.spec?.compositionRef?.name,
    age: age(o.metadata?.creationTimestamp, now),
  }
}

/* ═══════════════════════════ ACCESS ═══════════════════════════ */

export interface RulesReview {
  status?: {
    resourceRules?: Array<{ verbs?: string[]; apiGroups?: string[]; resources?: string[]; resourceNames?: string[] }>
    nonResourceRules?: Array<{ verbs?: string[]; nonResourceURLs?: string[] }>
    incomplete?: boolean
    evaluationError?: string
  }
}

/** A SelfSubjectRulesReview as short lines, broad grants first. */
export function summariseRules(r: RulesReview, limit = 40) {
  const rules = r.status?.resourceRules ?? []
  const lines = rules.map((x) => {
    const groups = (x.apiGroups ?? ['']).map((g) => (g === '' ? 'core' : g)).join(',')
    const names = x.resourceNames?.length ? ` (only ${x.resourceNames.slice(0, 4).join(',')})` : ''
    const wild = (x.verbs ?? []).includes('*') || (x.resources ?? []).includes('*') || (x.apiGroups ?? []).includes('*')
    return { wild, line: `${(x.verbs ?? []).join(',')} on ${groups}/${(x.resources ?? []).slice(0, 12).join(',')}${names}` }
  })
  lines.sort((a, b) => Number(b.wild) - Number(a.wild))
  return {
    rules: rules.length,
    ...(lines.some((l) => l.wild) ? { wildcardGrants: lines.filter((l) => l.wild).length } : {}),
    resourceRules: lines.slice(0, limit).map((l) => l.line),
    ...(rules.length > limit ? { truncated: true } : {}),
    ...(r.status?.incomplete ? { incomplete: true } : {}),
    ...(r.status?.evaluationError ? { evaluationError: scrub(r.status.evaluationError, 200) } : {}),
  }
}
