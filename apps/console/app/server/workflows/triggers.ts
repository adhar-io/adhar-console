/**
 * Triggers (design 0026 §7.2–§7.3; W4-C2): WorkflowEventBindings, built here
 * EXACTLY as the adhar CLI builds them (platform/workflows/triggers.go
 * `TriggerObjects`), so a trigger made in the console and one made with
 * `adhar workflow trigger create` are the same objects.
 *
 *   - a WEBHOOK: discriminator = the binding's own name, plus the bundle a
 *     sender needs — ServiceAccount `<name>-webhook`, a Role that may read that
 *     one template and create workflows, its RoleBinding, and a
 *     service-account-token Secret `<name>-webhook-token` (the API server mints
 *     the token; nothing secret is written by anyone).
 *   - a BUS SUBSCRIPTION: discriminator `adhar-bus`, selecting on the
 *     CloudEvent's type (and optionally its subject). The platform relay posts
 *     every event about a project to that project's home namespace, so a
 *     subscription needs no token of its own.
 *
 * Pure: no I/O. Every object is BUILT from validated fields; a client's object
 * is never forwarded.
 */

export const DISCRIMINATOR_BUS = 'adhar-bus'
export const LABEL_TRIGGER = 'adhar.io/trigger'
export const TRIGGER_WEBHOOK = 'webhook'
export const TRIGGER_BUS = 'bus'
export const TRIGGER_FIELD_MANAGER = 'adhar-console-triggers'
const ARGO = 'argoproj.io'

export interface TriggerSpec {
  namespace: string
  name: string
  template: string
  clusterTemplate?: boolean
  /** An extra expr condition ANDed onto the binding's own. */
  selector?: string
  /** Template parameter → the event expression that fills it (`commit` → `payload.after`). */
  params?: Record<string, string>
  /** A bus subscription: the CloudEvent type, and optionally the subject. */
  eventType?: string
  subject?: string
}

const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
const DNS_SUBDOMAIN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/
const EVENT_TYPE = /^io\.adhar\.[a-z]+\.[a-z]+\.[a-z]+$/
const PARAM_NAME = /^[A-Za-z0-9_][-A-Za-z0-9_.]*$/
const MAX_EXPR = 4096
const MAX_PARAMS = 50

export const isBus = (s: TriggerSpec) => Boolean(s.eventType)

/** platform/workflows/triggers.go `validate`, message for message where it matters. */
export function triggerError(s: TriggerSpec): string | null {
  if (!DNS_LABEL.test(s.namespace)) return `namespace ${JSON.stringify(s.namespace)} is not a DNS label`
  // The webhook's ServiceAccount, Role and Secret carry suffixes; every derived name must stay a label.
  if (!DNS_LABEL.test(`${s.name}-webhook-token`)) return `trigger name ${JSON.stringify(s.name)}: must be a DNS label of at most ${63 - '-webhook-token'.length} characters`
  if (s.name === DISCRIMINATOR_BUS) return `${JSON.stringify(s.name)} is the platform relay's discriminator; name the trigger something else`
  if (!s.template || !DNS_SUBDOMAIN.test(s.template) || s.template.length > 253) return 'template: a template name is required'
  if (isBus(s) && !EVENT_TYPE.test(s.eventType!)) return `event ${JSON.stringify(s.eventType)} is not a platform event type (io.adhar.<domain>.<object>.<verb>)`
  if (!isBus(s) && s.subject) return 'subject selects platform events; a webhook selects with selector'
  if ((s.selector ?? '').length > MAX_EXPR) return `selector is over ${MAX_EXPR} characters`
  const params = Object.entries(s.params ?? {})
  if (params.length > MAX_PARAMS) return `at most ${MAX_PARAMS} parameters`
  for (const [k, v] of params) {
    if (!PARAM_NAME.test(k)) return `param ${JSON.stringify(k)}: not a parameter name`
    if (!v.trim()) return `param ${k}: name the event field that fills it, e.g. ${k}=payload.after`
    if (v.length > MAX_EXPR) return `param ${k}: the expression is over ${MAX_EXPR} characters`
  }
  return null
}

/** An expr string literal (expr-lang reads Go's quoting; JSON's is a subset for what is accepted here). */
const quote = (s: string) => JSON.stringify(s)

/** The binding's selector (triggers.go `TriggerSelector`). */
export function triggerSelector(s: TriggerSpec): string {
  const parts = isBus(s)
    ? [`discriminator == ${quote(DISCRIMINATOR_BUS)}`, `payload.type == ${quote(s.eventType!)}`, ...(s.subject ? [`payload.subject == ${quote(s.subject)}`] : [])]
    : [`discriminator == ${quote(s.name)}`]
  const extra = (s.selector ?? '').trim()
  if (extra) parts.push(`(${extra})`)
  return parts.join(' && ')
}

type Obj = Record<string, unknown>

/** What the console applies, in order: the binding, then (webhook) ServiceAccount, Role, RoleBinding and token Secret. */
export function triggerObjects(s: TriggerSpec): Obj[] {
  const err = triggerError(s)
  if (err) throw new Error(err)
  const kind = isBus(s) ? TRIGGER_BUS : TRIGGER_WEBHOOK
  const names = Object.keys(s.params ?? {}).sort()
  const submit: Obj = { workflowTemplateRef: { name: s.template, ...(s.clusterTemplate ? { clusterScope: true } : {}) } }
  if (names.length) submit.arguments = { parameters: names.map((k) => ({ name: k, valueFrom: { event: s.params![k] } })) }
  const web: Obj = {
    apiVersion: `${ARGO}/v1alpha1`,
    kind: 'WorkflowEventBinding',
    metadata: { name: s.name, namespace: s.namespace, labels: { [LABEL_TRIGGER]: kind } },
    spec: { event: { selector: triggerSelector(s) }, submit },
  }
  if (isBus(s)) return [web]
  const sa = `${s.name}-webhook`
  const meta = (name: string, extra: Obj = {}) => ({ name, namespace: s.namespace, labels: { [LABEL_TRIGGER]: TRIGGER_WEBHOOK }, ...extra })
  const rules: Obj[] = [
    { apiGroups: [ARGO], resources: ['workfloweventbindings'], verbs: ['get', 'list'] },
    { apiGroups: [ARGO], resources: ['workflows'], verbs: ['create'] },
  ]
  // A Role cannot grant a cluster-scoped read; every signed-in user already reads the catalogue.
  if (!s.clusterTemplate) rules.unshift({ apiGroups: [ARGO], resources: ['workflowtemplates'], resourceNames: [s.template], verbs: ['get'] })
  return [
    web,
    { apiVersion: 'v1', kind: 'ServiceAccount', metadata: meta(sa) },
    { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'Role', metadata: meta(sa), rules },
    {
      apiVersion: 'rbac.authorization.k8s.io/v1',
      kind: 'RoleBinding',
      metadata: meta(sa),
      roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name: sa },
      subjects: [{ kind: 'ServiceAccount', name: sa, namespace: s.namespace }],
    },
    tokenSecret(s.namespace, s.name),
  ]
}

/** A webhook's token Secret: the API server fills `token`. */
export function tokenSecret(namespace: string, name: string): Obj {
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    type: 'kubernetes.io/service-account-token',
    metadata: { name: `${name}-webhook-token`, namespace, labels: { [LABEL_TRIGGER]: TRIGGER_WEBHOOK }, annotations: { 'kubernetes.io/service-account.name': `${name}-webhook` } },
  }
}

/** The API path an object is applied at (server-side apply), and the access it needs. */
export function objectPath(o: Obj): { path: string; group: string; resource: string } {
  const md = o.metadata as { name: string; namespace: string }
  const ns = encodeURIComponent(md.namespace)
  const name = encodeURIComponent(md.name)
  switch (o.kind) {
    case 'WorkflowEventBinding':
      return { path: `/apis/${ARGO}/v1alpha1/namespaces/${ns}/workfloweventbindings/${name}`, group: ARGO, resource: 'workfloweventbindings' }
    case 'ServiceAccount':
      return { path: `/api/v1/namespaces/${ns}/serviceaccounts/${name}`, group: '', resource: 'serviceaccounts' }
    case 'Role':
      return { path: `/apis/rbac.authorization.k8s.io/v1/namespaces/${ns}/roles/${name}`, group: 'rbac.authorization.k8s.io', resource: 'roles' }
    case 'RoleBinding':
      return { path: `/apis/rbac.authorization.k8s.io/v1/namespaces/${ns}/rolebindings/${name}`, group: 'rbac.authorization.k8s.io', resource: 'rolebindings' }
    case 'Secret':
      return { path: `/api/v1/namespaces/${ns}/secrets/${name}`, group: '', resource: 'secrets' }
  }
  throw new Error(`no path for ${String(o.kind)}`)
}

/** argo-server's event endpoint for a trigger (triggers.go `EventPath`). */
export const eventPath = (namespace: string, discriminator: string) => `/api/v1/events/${encodeURIComponent(namespace)}/${encodeURIComponent(discriminator)}`

/* ─────────────────────────── bodies ─────────────────────────── */

const obj = (b: unknown): Obj | null => (b && typeof b === 'object' && !Array.isArray(b) ? b as Obj : null)

/** `{name, template, clusterTemplate?, selector?, parameters?: {name: expr} | ["name=expr"], eventType?, subject?}`. */
export function parseTriggerBody(namespace: string, body: unknown, kind: 'webhook' | 'bus'): { ok: true; value: TriggerSpec } | { ok: false; detail: string } {
  const b = obj(body)
  if (!b) return { ok: false, detail: 'Expected a JSON object.' }
  for (const k of ['name', 'template', 'selector', 'eventType', 'subject'] as const) {
    if (b[k] !== undefined && typeof b[k] !== 'string') return { ok: false, detail: `${k} must be a string.` }
  }
  if (b.clusterTemplate !== undefined && typeof b.clusterTemplate !== 'boolean') return { ok: false, detail: 'clusterTemplate must be a boolean.' }
  let params: Record<string, string> = {}
  if (Array.isArray(b.parameters)) {
    for (const p of b.parameters) {
      const i = typeof p === 'string' ? p.indexOf('=') : -1
      if (i <= 0) return { ok: false, detail: 'parameters must be "name=expression".' }
      params[(p as string).slice(0, i)] = (p as string).slice(i + 1)
    }
  } else if (obj(b.parameters)) {
    for (const [k, v] of Object.entries(b.parameters as Obj)) {
      if (typeof v !== 'string') return { ok: false, detail: `parameter ${k} must be a string expression.` }
    }
    params = { ...(b.parameters as Record<string, string>) }
  } else if (b.parameters !== undefined) return { ok: false, detail: 'parameters must be an object or a list.' }
  if (kind === 'bus' && !b.eventType) return { ok: false, detail: 'A platform-event trigger names the event type (eventType).' }
  if (kind === 'webhook' && b.eventType) return { ok: false, detail: 'A webhook takes no eventType; subscribe to platform events instead.' }
  const spec: TriggerSpec = {
    namespace,
    name: (b.name as string | undefined) ?? '',
    template: (b.template as string | undefined) ?? '',
    ...(b.clusterTemplate === true ? { clusterTemplate: true } : {}),
    ...(b.selector ? { selector: b.selector as string } : {}),
    ...(Object.keys(params).length ? { params } : {}),
    ...(b.eventType ? { eventType: b.eventType as string } : {}),
    ...(b.subject ? { subject: b.subject as string } : {}),
  }
  const err = triggerError(spec)
  return err ? { ok: false, detail: err } : { ok: true, value: spec }
}

const MAX_TEST_PAYLOAD = 256 * 1024

/** `{payload?}` for a test event: any JSON value, bounded. */
export function parseTestEvent(body: unknown): { ok: true; payload: unknown } | { ok: false; detail: string } {
  const b = obj(body ?? {})
  if (!b) return { ok: false, detail: 'Expected a JSON object: {payload}.' }
  const payload = b.payload ?? {}
  if (JSON.stringify(payload).length > MAX_TEST_PAYLOAD) return { ok: false, detail: `The payload is over ${MAX_TEST_PAYLOAD / 1024} KiB.` }
  return { ok: true, payload }
}
