import { z } from 'zod'
import { defineClient, HttpClient } from '../base/index.ts'
import {
  KYVERNO_CEL_EXCEPTION_GVR,
  KYVERNO_POLICY_GVRS,
  kyvernoModeSpec,
  kyvernoPolicyBackground,
  kyvernoPolicyGVR,
  type KyvernoPolicyGVR,
  kyvernoPolicyMode,
  kyvernoPolicyReady,
  kyvernoPolicyRules,
} from './cel.ts'

export * from './cel.ts'

/**
 * Kyverno policy engine client.
 *
 * Surfaces the full library: the CEL policy types Kyverno enforces
 * (policies.kyverno.io — ValidatingPolicy, MutatingPolicy, … and their
 * Namespaced variants; see ./cel.ts for why not kyverno.io ClusterPolicies),
 * PolicyReports + ClusterPolicyReports, PolicyExceptions, and per-policy rule
 * breakdowns.
 * The dashboard at `modules/deliver/src/views/policy.tsx` reads this.
 */

export const PolicyResultSchema = z.enum(['pass', 'fail', 'warn', 'error', 'skip'])
export type PolicyResult = z.infer<typeof PolicyResultSchema>

export const PolicySeveritySchema = z.enum(['low', 'medium', 'high', 'critical'])
export type PolicySeverity = z.infer<typeof PolicySeveritySchema>

export const PolicyActionSchema = z.enum(['validate', 'mutate', 'generate', 'verifyImages', 'delete'])
export type PolicyAction = z.infer<typeof PolicyActionSchema>

export const PolicyRuleSchema = z.object({
  name: z.string(),
  action: PolicyActionSchema,
  severity: PolicySeveritySchema.optional(),
  match: z
    .object({
      kinds: z.array(z.string()).optional(),
      namespaces: z.array(z.string()).optional(),
    })
    .optional(),
  description: z.string().optional(),
})
export type PolicyRule = z.infer<typeof PolicyRuleSchema>

export const PolicySchema = z.object({
  name: z.string(),
  /** Cluster-scoped if undefined. */
  namespace: z.string().optional(),
  /** The policy's kind: a CEL type (ValidatingPolicy, NamespacedMutatingPolicy, …) or a legacy one. */
  kind: z.string(),
  /** Enforce = the policy blocks (validationActions Deny); Audit = it only reports. */
  validationFailureAction: z.enum(['Audit', 'Enforce']),
  background: z.boolean().optional(),
  category: z.string().optional(),
  severity: PolicySeveritySchema.optional(),
  description: z.string().optional(),
  ready: z.boolean().optional(),
  /** Aggregate result counts from PolicyReport. */
  pass: z.number().optional(),
  fail: z.number().optional(),
  warn: z.number().optional(),
  rules: z.array(PolicyRuleSchema),
  created_at: z.string().optional(),
})
export type Policy = z.infer<typeof PolicySchema>

export const PolicyReportSchema = z.object({
  metadata: z.object({
    name: z.string(),
    namespace: z.string().optional(),
    creationTimestamp: z.string().optional(),
  }),
  summary: z.object({
    pass: z.number(),
    fail: z.number(),
    warn: z.number(),
    error: z.number(),
    skip: z.number(),
  }),
  results: z
    .array(
      z.object({
        policy: z.string(),
        rule: z.string(),
        result: PolicyResultSchema,
        severity: PolicySeveritySchema.optional(),
        category: z.string().optional(),
        message: z.string().optional(),
        timestamp: z.string().optional(),
        resources: z
          .array(z.object({ kind: z.string(), name: z.string(), namespace: z.string().optional() }))
          .optional(),
      }),
    )
    .optional(),
})
export type PolicyReport = z.infer<typeof PolicyReportSchema>

export const PolicyExceptionSchema = z.object({
  name: z.string(),
  namespace: z.string().optional(),
  policyRef: z.string(),
  rules: z.array(z.string()),
  match: z.object({
    kinds: z.array(z.string()).optional(),
    namespaces: z.array(z.string()).optional(),
    names: z.array(z.string()).optional(),
  }),
  reason: z.string().optional(),
  expires_at: z.string().optional(),
  created_at: z.string().optional(),
})
export type PolicyException = z.infer<typeof PolicyExceptionSchema>

export interface KyvernoClient {
  listPolicies(): Promise<Policy[]>
  getPolicy(name: string, namespace?: string): Promise<Policy>
  listPolicyReports(namespace?: string): Promise<PolicyReport[]>
  listExceptions(): Promise<PolicyException[]>
  /** Toggle a validating policy's mode (Audit ↔ Enforce = validationActions Audit ↔ Deny). */
  setEnforcementMode(name: string, mode: 'Audit' | 'Enforce', namespace?: string, kind?: string): Promise<void>
}

type RawPolicy = {
  apiVersion?: string
  kind?: string
  metadata: { name: string; namespace?: string; annotations?: Record<string, string>; creationTimestamp?: string }
  spec?: unknown
  status?: unknown
}

const ANN = 'policies.kyverno.io'

function severityOf(v: string | undefined): PolicySeverity | undefined {
  const s = v?.toLowerCase()
  return s === 'critical' || s === 'high' || s === 'medium' || s === 'low' ? s : undefined
}

/** Maps a raw Kyverno policy object (CEL or legacy) to the flattened Policy. */
export function toPolicy(raw: RawPolicy, kind: string): Policy {
  const ann = raw.metadata.annotations ?? {}
  const severity = severityOf(ann[`${ANN}/severity`])
  return {
    name: raw.metadata.name,
    namespace: raw.metadata.namespace,
    kind,
    validationFailureAction: kyvernoPolicyMode(raw),
    background: kyvernoPolicyBackground(raw),
    category: ann[`${ANN}/category`],
    severity,
    description: ann[`${ANN}/description`],
    ready: kyvernoPolicyReady(raw),
    rules: kyvernoPolicyRules({ ...raw, kind }).map((r) => ({
      name: r.name,
      action: r.action,
      severity,
      match: {
        kinds: r.kinds.length ? r.kinds : undefined,
        namespaces: r.namespaces.length ? r.namespaces : undefined,
      },
      description: r.message,
    })),
    created_at: raw.metadata.creationTimestamp,
  }
}

const policyPath = (g: KyvernoPolicyGVR, name?: string, namespace?: string) =>
  `/apis/${g.group}/${g.version}${g.namespaced && namespace ? `/namespaces/${namespace}` : ''}/${g.resource}${name ? `/${name}` : ''}`

/** The GVR of the policy named `name`: by kind when given, else the validating type of its scope. */
function gvrFor(kind: string | undefined, namespace: string | undefined): KyvernoPolicyGVR {
  return kyvernoPolicyGVR(kind) ?? KYVERNO_POLICY_GVRS.find((g) => g.kind === (namespace ? 'NamespacedValidatingPolicy' : 'ValidatingPolicy'))!
}

function build(http: HttpClient): KyvernoClient {
  return {
    listPolicies: async () => {
      const lists = await Promise.all(
        KYVERNO_POLICY_GVRS.map(async (g) => {
          try {
            const res = await http.get<{ items: RawPolicy[] }>(policyPath(g))
            return res.items.map((i) => toPolicy(i, g.kind))
          } catch (err) {
            // A CRD this Kyverno does not ship (404) is an empty list, not a failure.
            if ((err as { status?: number })?.status === 404) return []
            throw err
          }
        }),
      )
      return lists.flat()
    },
    getPolicy: async (name, namespace) => {
      for (const g of KYVERNO_POLICY_GVRS.filter((x) => x.namespaced === Boolean(namespace))) {
        try {
          return toPolicy(await http.get<RawPolicy>(policyPath(g, name, namespace)), g.kind)
        } catch (err) {
          if ((err as { status?: number })?.status !== 404) throw err
        }
      }
      throw Object.assign(new Error(`no Kyverno policy ${namespace ? `${namespace}/` : ''}${name}`), { status: 404 })
    },
    /**
     * Policy results.
     *
     * With no namespace this reads BOTH scopes, mirroring `listPolicies`.
     * Reading only `clusterpolicyreports` looks right and is badly wrong in
     * practice: Kyverno writes one namespaced PolicyReport per workload and
     * reserves the cluster-scoped report for cluster-scoped resources, so on a
     * real cluster the cluster scope holds a handful of reports while the
     * namespaced scope holds thousands. The Deliver policy view was built on
     * this call and consequently showed a fraction of the violations that the
     * Platform view showed from the same engine — the two disagreeing about
     * the same data is worse than either being merely incomplete.
     */
    listPolicyReports: async (ns) => {
      if (ns) {
        const res = await http.get<{ items: PolicyReport[] }>(
          `/apis/wgpolicyk8s.io/v1alpha2/namespaces/${ns}/policyreports`,
        )
        return res.items
      }
      const [cluster, namespaced] = await Promise.all([
        http.get<{ items: PolicyReport[] }>(`/apis/wgpolicyk8s.io/v1alpha2/clusterpolicyreports`),
        http.get<{ items: PolicyReport[] }>(`/apis/wgpolicyk8s.io/v1alpha2/policyreports`),
      ])
      return [...cluster.items, ...namespaced.items]
    },
    listExceptions: async () => {
      // CEL exceptions (policies.kyverno.io) exempt the policies Kyverno enforces;
      // kyverno.io/v2 ones exempt legacy rules only and are kept for visibility.
      const read = async (path: string) => {
        try {
          return (await http.get<{ items: PolicyException[] }>(path)).items
        } catch (err) {
          if ((err as { status?: number })?.status === 404) return []
          throw err
        }
      }
      const g = KYVERNO_CEL_EXCEPTION_GVR
      const [celExceptions, legacy] = await Promise.all([
        read(`/apis/${g.group}/${g.version}/${g.resource}`),
        read(`/apis/kyverno.io/v2/policyexceptions`),
      ])
      return [...celExceptions, ...legacy]
    },
    setEnforcementMode: async (name, mode, namespace, kind) => {
      const g = gvrFor(kind, namespace)
      const current = await http.get<RawPolicy>(policyPath(g, name, namespace))
      // A merge patch REPLACES the validationActions list, which is the point.
      await http.patch<void>(
        policyPath(g, name, namespace),
        { spec: kyvernoModeSpec(current, mode) },
        { headers: { 'Content-Type': 'application/merge-patch+json' } },
      )
    },
  }
}

/* ─────────── stub data ─────────── */

const ts = '2026-04-23T18:14:00Z'

const STUB_POLICIES: Policy[] = [
  {
    name: 'require-pod-resources',
    kind: 'ValidatingPolicy',
    validationFailureAction: 'Enforce',
    background: true,
    category: 'Best Practices',
    severity: 'medium',
    description: 'Every Pod must declare CPU and memory requests + limits.',
    ready: true,
    pass: 184,
    fail: 4,
    warn: 0,
    rules: [
      {
        name: 'validate-resources',
        action: 'validate',
        severity: 'medium',
        match: { kinds: ['Pod'] },
        description: 'spec.containers[*].resources.{requests,limits}.{cpu,memory} must be set',
      },
    ],
    created_at: '2026-03-04T10:00:00Z',
  },
  {
    name: 'disallow-host-network',
    kind: 'ValidatingPolicy',
    validationFailureAction: 'Enforce',
    background: true,
    category: 'Pod Security',
    severity: 'high',
    description: 'Pods must not use the host network namespace.',
    ready: true,
    pass: 142,
    fail: 0,
    warn: 0,
    rules: [
      {
        name: 'host-network',
        action: 'validate',
        severity: 'high',
        match: { kinds: ['Pod'] },
      },
    ],
    created_at: '2026-03-04T10:00:00Z',
  },
  {
    name: 'require-tenant-label',
    kind: 'ValidatingPolicy',
    validationFailureAction: 'Audit',
    category: 'Multi-tenancy',
    severity: 'high',
    description: 'Every workload must carry an adhar.io/tenant label.',
    ready: true,
    pass: 88,
    fail: 6,
    warn: 2,
    rules: [
      {
        name: 'check-for-labels',
        action: 'validate',
        severity: 'high',
        match: { kinds: ['Deployment', 'StatefulSet', 'DaemonSet'] },
      },
    ],
    created_at: '2026-03-21T12:00:00Z',
  },
  {
    name: 'verify-image-signatures',
    kind: 'ValidatingPolicy',
    validationFailureAction: 'Enforce',
    category: 'Supply Chain',
    severity: 'critical',
    description: 'Container images must be signed by Adhar Sigstore root.',
    ready: true,
    pass: 220,
    fail: 1,
    warn: 0,
    rules: [
      {
        name: 'verify-images',
        action: 'verifyImages',
        severity: 'critical',
        match: { kinds: ['Pod'] },
      },
    ],
    created_at: '2026-03-30T08:00:00Z',
  },
  {
    name: 'mutate-add-default-labels',
    kind: 'ValidatingPolicy',
    validationFailureAction: 'Audit',
    background: false,
    category: 'Best Practices',
    severity: 'low',
    description: 'Add default app.kubernetes.io/* labels on Deployment creation.',
    ready: true,
    pass: 0,
    fail: 0,
    warn: 0,
    rules: [
      {
        name: 'add-labels',
        action: 'mutate',
        severity: 'low',
        match: { kinds: ['Deployment'] },
      },
    ],
    created_at: '2026-04-02T09:00:00Z',
  },
  {
    name: 'generate-default-network-policy',
    kind: 'ValidatingPolicy',
    validationFailureAction: 'Audit',
    category: 'Networking',
    severity: 'medium',
    description: 'Generate a deny-all NetworkPolicy on every new namespace.',
    ready: true,
    rules: [
      {
        name: 'add-deny-all',
        action: 'generate',
        severity: 'medium',
        match: { kinds: ['Namespace'] },
      },
    ],
    created_at: '2026-04-09T14:00:00Z',
  },
  {
    name: 'disallow-latest-tag',
    kind: 'NamespacedValidatingPolicy',
    namespace: 'demo-portal',
    validationFailureAction: 'Audit',
    category: 'Best Practices',
    severity: 'medium',
    description: 'Deployments cannot use image tag :latest.',
    ready: true,
    pass: 14,
    fail: 1,
    warn: 0,
    rules: [{ name: 'no-latest', action: 'validate', match: { kinds: ['Deployment'] } }],
    created_at: '2026-04-12T07:00:00Z',
  },
]

const STUB_REPORTS: PolicyReport[] = [
  {
    metadata: { name: 'cluster-wide', creationTimestamp: ts },
    summary: { pass: 654, fail: 12, warn: 2, error: 0, skip: 38 },
    results: [
      {
        policy: 'require-tenant-label',
        rule: 'check-for-labels',
        result: 'fail',
        severity: 'high',
        category: 'Multi-tenancy',
        message: 'Deployment missing adhar.io/tenant label',
        timestamp: ts,
        resources: [{ kind: 'Deployment', name: 'orphan-app', namespace: 'default' }],
      },
      {
        policy: 'require-pod-resources',
        rule: 'validate-resources',
        result: 'fail',
        severity: 'medium',
        category: 'Best Practices',
        message: 'spec.containers[0].resources.limits.cpu missing',
        timestamp: ts,
        resources: [
          { kind: 'Pod', name: 'billing-service-xyz', namespace: 'demo-billing' },
          { kind: 'Pod', name: 'platform-bff-9d', namespace: 'demo-platform' },
        ],
      },
      {
        policy: 'verify-image-signatures',
        rule: 'verify-images',
        result: 'fail',
        severity: 'critical',
        category: 'Supply Chain',
        message: 'image harbor.adhar.local/library/legacy-tool:v0.1 not signed by trusted root',
        timestamp: ts,
        resources: [{ kind: 'Pod', name: 'legacy-tool-7c', namespace: 'kube-system' }],
      },
      {
        policy: 'require-tenant-label',
        rule: 'check-for-labels',
        result: 'warn',
        severity: 'high',
        category: 'Multi-tenancy',
        message: 'StatefulSet uses deprecated label adhar/tenant — switch to adhar.io/tenant',
        timestamp: ts,
        resources: [{ kind: 'StatefulSet', name: 'redis-cache', namespace: 'data' }],
      },
      {
        policy: 'disallow-latest-tag',
        rule: 'no-latest',
        result: 'fail',
        severity: 'medium',
        category: 'Best Practices',
        message: 'Container "web" uses image tag :latest',
        timestamp: ts,
        resources: [{ kind: 'Deployment', name: 'customer-portal', namespace: 'demo-portal' }],
      },
    ],
  },
  {
    metadata: { name: 'demo-billing', namespace: 'demo-billing', creationTimestamp: ts },
    summary: { pass: 84, fail: 2, warn: 0, error: 0, skip: 4 },
  },
  {
    metadata: { name: 'demo-portal', namespace: 'demo-portal', creationTimestamp: ts },
    summary: { pass: 38, fail: 1, warn: 1, error: 0, skip: 2 },
  },
  {
    metadata: { name: 'demo-platform', namespace: 'demo-platform', creationTimestamp: ts },
    summary: { pass: 96, fail: 1, warn: 0, error: 0, skip: 6 },
  },
]

const STUB_EXCEPTIONS: PolicyException[] = [
  {
    name: 'redis-cache-resources-exception',
    namespace: 'data',
    policyRef: 'require-pod-resources',
    rules: ['validate-resources'],
    match: { kinds: ['Pod'], names: ['redis-cache-*'], namespaces: ['data'] },
    reason: 'Memory limit pinned by operator; CPU bounded by HPA.',
    expires_at: '2026-06-01T00:00:00Z',
    created_at: '2026-04-12T08:00:00Z',
  },
  {
    name: 'kube-system-tenant-label-exception',
    policyRef: 'require-tenant-label',
    rules: ['check-for-labels'],
    match: { namespaces: ['kube-system', 'kube-public'] },
    reason: 'System namespaces are platform-owned, not tenant-mapped.',
    created_at: '2026-03-25T14:00:00Z',
  },
]

export const KyvernoClient = defineClient<KyvernoClient>(build, () => {
  const policies = STUB_POLICIES.slice()
  return {
    listPolicies: async () => policies,
    getPolicy: async (name, namespace) => {
      const p = policies.find((x) => x.name === name && x.namespace === namespace)
      if (!p) throw new Error(`Stub: policy ${namespace ?? 'cluster'}/${name} not found`)
      return p
    },
    listPolicyReports: async (ns) =>
      ns
        ? STUB_REPORTS.filter((r) => r.metadata.namespace === ns)
        : STUB_REPORTS,
    listExceptions: async () => STUB_EXCEPTIONS,
    setEnforcementMode: async (name, mode, namespace) => {
      const p = policies.find((x) => x.name === name && x.namespace === namespace)
      if (p) p.validationFailureAction = mode
    },
  }
})
