/**
 * The Kyverno policy types the console reads, and how to read them.
 *
 * Kyverno 1.20 deleted its legacy engine: a `kyverno.io` ClusterPolicy or
 * Policy is still accepted by the API server and enforces NOTHING. What
 * Kyverno enforces are the CEL policy types of `policies.kyverno.io/v1`
 * (served by the 1.19 CRDs too), so every console view that lists policies
 * lists these. A view that kept reading `clusterpolicies` would show an empty
 * library on a guarded cluster, or a stale, inert one on a migrated cluster —
 * either way the wrong answer to "what is protecting this cluster".
 *
 * The CEL types have no named rules and no `validationFailureAction`:
 *   - the action is `spec.validationActions` (Deny blocks = the legacy
 *     Enforce; Audit / Warn report), and only the validating types have one;
 *   - what a policy evaluates is `spec.validations` / `mutations` /
 *     `generate` / (deleting) `conditions`, each a CEL expression with a
 *     message, matched by `spec.matchConstraints` (admission resourceRules);
 *   - readiness is `status.conditionStatus.ready`;
 *   - background scanning is `spec.evaluation.background.enabled` (default on).
 * The helpers below read both shapes, so a cluster mid-migration still shows
 * its legacy objects for what they are (`isLegacyKyvernoPolicy`).
 */

export interface KyvernoPolicyGVR {
  kind: string
  group: string
  version: string
  resource: string
  namespaced: boolean
}

const cel = (kind: string, resource: string, namespaced: boolean): KyvernoPolicyGVR => ({
  kind,
  group: 'policies.kyverno.io',
  version: 'v1',
  resource,
  namespaced,
})

/** The policy types Kyverno enforces, cluster-wide first. */
export const KYVERNO_POLICY_GVRS: readonly KyvernoPolicyGVR[] = [
  cel('ValidatingPolicy', 'validatingpolicies', false),
  cel('ImageValidatingPolicy', 'imagevalidatingpolicies', false),
  cel('MutatingPolicy', 'mutatingpolicies', false),
  cel('GeneratingPolicy', 'generatingpolicies', false),
  cel('DeletingPolicy', 'deletingpolicies', false),
  cel('NamespacedValidatingPolicy', 'namespacedvalidatingpolicies', true),
  cel('NamespacedImageValidatingPolicy', 'namespacedimagevalidatingpolicies', true),
  cel('NamespacedMutatingPolicy', 'namespacedmutatingpolicies', true),
  cel('NamespacedGeneratingPolicy', 'namespacedgeneratingpolicies', true),
  cel('NamespacedDeletingPolicy', 'namespaceddeletingpolicies', true),
]

/** The kyverno.io types Kyverno 1.20 no longer enforces. */
export const LEGACY_KYVERNO_POLICY_GVRS: readonly KyvernoPolicyGVR[] = [
  { kind: 'ClusterPolicy', group: 'kyverno.io', version: 'v1', resource: 'clusterpolicies', namespaced: false },
  { kind: 'Policy', group: 'kyverno.io', version: 'v1', resource: 'policies', namespaced: true },
]

/** The CEL PolicyException (exempts CEL policies; kyverno.io/v2 ones exempt legacy rules only). */
export const KYVERNO_CEL_EXCEPTION_GVR = {
  group: 'policies.kyverno.io',
  version: 'v1',
  resource: 'policyexceptions',
  namespaced: true,
} as const

export type KyvernoPolicyKind = string

/** The GVR of a policy kind (CEL or legacy), or undefined for anything else. */
export function kyvernoPolicyGVR(kind: string | undefined): KyvernoPolicyGVR | undefined {
  return [...KYVERNO_POLICY_GVRS, ...LEGACY_KYVERNO_POLICY_GVRS].find((g) => g.kind === kind)
}

export function isLegacyKyvernoPolicy(obj: { apiVersion?: string }): boolean {
  return (obj.apiVersion ?? '').startsWith('kyverno.io/')
}

type Obj = { spec?: unknown; status?: unknown }

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : []
}
function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

/**
 * Enforce when the policy BLOCKS: a CEL policy whose validationActions holds
 * Deny, or a legacy one whose validationFailureAction (or a rule's
 * failureAction) is Enforce. Everything else only reports: Audit.
 */
export function kyvernoPolicyMode(p: Obj): 'Enforce' | 'Audit' {
  const spec = rec(p.spec)
  const actions = arr(spec.validationActions).map((a) => str(a)?.toLowerCase())
  if (actions.length) return actions.includes('deny') ? 'Enforce' : 'Audit'
  const top = str(spec.validationFailureAction)
  const perRule = arr(spec.rules).map((r) => str(rec(rec(r).validate).failureAction)).find(Boolean)
  return (top ?? perRule ?? 'Audit').toLowerCase() === 'enforce' ? 'Enforce' : 'Audit'
}

/** Whether toggling Audit ⇄ Enforce means anything for this policy (validating types only). */
export function kyvernoPolicyHasMode(p: Obj & { kind?: string }): boolean {
  const spec = rec(p.spec)
  if (Array.isArray(spec.validationActions)) return true
  if (isLegacyKyvernoPolicy(p as { apiVersion?: string })) return true
  return /ValidatingPolicy$/.test(p.kind ?? '')
}

/**
 * The spec that switches a policy to `mode`: validationActions [Deny] / [Audit]
 * on a CEL policy (any Warn is kept, since Warn may sit beside Audit), or
 * validationFailureAction on a legacy one.
 */
export function kyvernoModeSpec(p: Obj & { apiVersion?: string }, mode: 'Enforce' | 'Audit'): Record<string, unknown> {
  const spec = rec(p.spec)
  if (isLegacyKyvernoPolicy(p)) return { ...spec, validationFailureAction: mode }
  const warn = arr(spec.validationActions).some((a) => a === 'Warn')
  // Deny and Warn may not be combined (the CRD refuses it).
  const actions = mode === 'Enforce' ? ['Deny'] : warn ? ['Audit', 'Warn'] : ['Audit']
  return { ...spec, validationActions: actions }
}

export function kyvernoPolicyBackground(p: Obj): boolean {
  const spec = rec(p.spec)
  const enabled = rec(rec(spec.evaluation).background).enabled
  if (typeof enabled === 'boolean') return enabled
  if (typeof spec.background === 'boolean') return spec.background
  return true
}

/** Ready: true / false when Kyverno has said so, undefined while it has not. */
export function kyvernoPolicyReady(p: Obj): boolean | undefined {
  const status = rec(p.status)
  const cs = rec(status.conditionStatus)
  if (typeof cs.ready === 'boolean') return cs.ready
  if (typeof status.ready === 'boolean') return status.ready
  const ready = arr(status.conditions).map(rec).find((c) => str(c.type) === 'Ready')
  if (ready) return str(ready.status) === 'True'
  return undefined
}

export type KyvernoRuleAction = 'validate' | 'mutate' | 'generate' | 'verifyImages' | 'delete'

export interface KyvernoRuleView {
  /** A legacy rule's name; a CEL entry's position (`validation 1`), since CEL entries are unnamed. */
  name: string
  action: KyvernoRuleAction
  message?: string
  expression?: string
  kinds: string[]
  namespaces: string[]
}

/** Kinds a CEL policy matches, from matchConstraints.resourceRules (resources, as written). */
function celMatch(spec: Record<string, unknown>): { kinds: string[]; namespaces: string[] } {
  const mc = rec(spec.matchConstraints)
  const kinds = new Set<string>()
  for (const r of arr(mc.resourceRules)) for (const res of arr(rec(r).resources)) if (str(res)) kinds.add(str(res)!)
  const namespaces = new Set<string>()
  for (const e of arr(rec(mc.namespaceSelector).matchExpressions)) {
    const ex = rec(e)
    if (str(ex.key) === 'kubernetes.io/metadata.name' && str(ex.operator) === 'In') {
      for (const v of arr(ex.values)) if (str(v)) namespaces.add(str(v)!)
    }
  }
  return { kinds: [...kinds], namespaces: [...namespaces] }
}

function legacyMatch(match: unknown): { kinds: string[]; namespaces: string[] } {
  const kinds = new Set<string>()
  const namespaces = new Set<string>()
  const collect = (block: unknown) => {
    const resources = rec(rec(block).resources)
    for (const k of arr(resources.kinds)) if (str(k)) kinds.add(str(k)!)
    for (const n of arr(resources.namespaces)) if (str(n)) namespaces.add(str(n)!)
  }
  const m = rec(match)
  collect(m)
  for (const b of arr(m.any)) collect(b)
  for (const b of arr(m.all)) collect(b)
  return { kinds: [...kinds], namespaces: [...namespaces] }
}

/**
 * What a policy evaluates, one entry per legacy rule or per CEL validation /
 * mutation / generate entry / deletion condition.
 */
export function kyvernoPolicyRules(p: Obj & { kind?: string }): KyvernoRuleView[] {
  const spec = rec(p.spec)
  if (Array.isArray(spec.rules)) {
    return arr(spec.rules).map((r) => {
      const rule = rec(r)
      const action: KyvernoRuleAction = 'mutate' in rule
        ? 'mutate'
        : 'generate' in rule
        ? 'generate'
        : 'verifyImages' in rule
        ? 'verifyImages'
        : 'validate'
      return { name: str(rule.name) ?? 'rule', action, message: str(rec(rule.validate).message), ...legacyMatch(rule.match) }
    })
  }
  const match = celMatch(spec)
  const kind = p.kind ?? ''
  const entries: Array<[string, KyvernoRuleAction, unknown[]]> = [
    ['validation', /ImageValidatingPolicy$/.test(kind) ? 'verifyImages' : 'validate', arr(spec.validations)],
    ['mutation', 'mutate', arr(spec.mutations)],
    ['generate', 'generate', arr(spec.generate)],
    ['condition', 'delete', /DeletingPolicy$/.test(kind) ? arr(spec.conditions) : []],
  ]
  const out: KyvernoRuleView[] = []
  for (const [label, action, list] of entries) {
    list.forEach((e, i) => {
      const entry = rec(e)
      out.push({
        name: `${label} ${i + 1}`,
        action,
        message: str(entry.message) ?? str(entry.messageExpression),
        expression: str(entry.expression) ?? str(rec(entry.applyConfiguration).expression) ??
          str(rec(entry.jsonPatch).expression),
        ...match,
      })
    })
  }
  return out
}
