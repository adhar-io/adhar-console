/**
 * The provisioning form's model: how the form's inputs and the manifest it
 * applies map onto each other, for every Adhar Platform kind.
 *
 * Three rules, each the fix for something the form got wrong (2026-12-25):
 *
 * 1. ONE name. A kind whose inputs carry their own `name` (Team, Organisation,
 *    Project, Environment, Pipeline, Secret, …) used to show two "Name *"
 *    fields: the object's `metadata.name` and `spec.parameters.name`. Filling
 *    the first — the one at the top — left the second empty, and the apiserver
 *    refused the Team with `spec.parameters.name: Required value`. Now the
 *    input `name` is the name you type, and `metadata.name` is derived from it
 *    exactly as the console's own provisioning names the object
 *    (`apps/console/app/server/control-plane.ts`): `<organisation>-<name>` for a
 *    Team, whose names are unique only inside an organisation while every Team
 *    shares one namespace; the same name for everything else. It can still be
 *    overridden.
 * 2. The RIGHT namespace. Kinds whose compositions refuse anything but
 *    `adhar-system` (PLATFORM_NAMESPACE_KINDS: Organisation, Team, …) are fixed
 *    there; the form took the page's namespace, and a Team created in `dev`
 *    sat in a ReconcileError. Project and Cluster default there. Everything
 *    else defaults to the namespace being worked in, never to `default` while
 *    there is a better answer.
 * 3. YAML and form are one document. Editing the YAML used to DETACH it, after
 *    which the form silently built nothing. Now a YAML edit that parses is read
 *    back into the form (`formFromManifest`), and whatever the form has no
 *    input for (labels, annotations, extra spec keys) is carried in `extras`
 *    and merged back when the form builds — so switching panes loses nothing.
 */

import type { XrFormField } from '../views/xr-list.tsx'

export const TENANCY_NAMESPACE = 'adhar-system'

/**
 * Kinds that EVERY composition refuses outside adhar-system — tenancy (the
 * Organisation and Team compositions), and what spends the platform's cloud
 * accounts or grants cluster-wide authority (AuthStack, BackupPolicy,
 * CostTracker, GitOps, Logging, Network). The object is accepted by the
 * apiserver anywhere and only then refused by its composition, so a wrong
 * namespace became a `Synced=False` ReconcileError that composed nothing.
 * Counted from platform/controlplane/configuration/compositions (each one's
 * "must be created in namespace adhar-system" guard), 2026-12-25 — keep in
 * step when a composition gains or loses that guard.
 */
export const PLATFORM_NAMESPACE_KINDS: ReadonlySet<string> = new Set([
  'Organisation', 'Team', 'AuthStack', 'BackupPolicy', 'CostTracker', 'GitOps', 'Logging', 'Network',
])
/**
 * Kinds that belong in adhar-system by default without being refused
 * elsewhere: the console writes every Project there, and six of the seven
 * Cluster compositions require it (vcluster does not).
 */
export const PLATFORM_DEFAULT_KINDS: ReadonlySet<string> = new Set(['Project', 'Cluster'])

/** The input that IS the object's name, when the kind has one. */
export function linkedNameField(fields: readonly XrFormField[] | undefined): XrFormField | undefined {
  return fields?.find((f) => f.key === 'name' && (f.type === 'text' || (f.type === 'select' && !f.optionsFromKind)))
}

const trimName = (s: string) => s.slice(0, 63).replace(/[-.]+$/, '')

/**
 * The `metadata.name` the form derives from its inputs. Empty while the name
 * input is empty, so the preview shows the placeholder rather than half a name.
 */
export function objectNameFor(kind: string, values: Record<string, string | boolean>): string {
  const name = typeof values.name === 'string' ? values.name.trim() : ''
  if (!name) return ''
  if (kind === 'Team') {
    const org = typeof values.organisation === 'string' ? values.organisation.trim() : ''
    return org ? trimName(`${org}-${name}`) : name
  }
  return name
}

/**
 * The namespace a new object of `kind` should default to. Tenancy kinds are
 * fixed; anything else takes the first of: the namespace the list is showing,
 * the namespace selected in the console, the first project of the team being
 * worked in (a project's name is its namespace). `default` only when none of
 * those is known.
 */
export function defaultNamespaceFor(
  kind: string,
  hints: { listNamespace?: string; activeNamespace?: string; projectNamespaces?: readonly string[] } = {},
): string {
  if (PLATFORM_NAMESPACE_KINDS.has(kind) || PLATFORM_DEFAULT_KINDS.has(kind)) return TENANCY_NAMESPACE
  return hints.listNamespace || hints.activeNamespace || hints.projectNamespaces?.find(Boolean) || 'default'
}

function getPath(obj: Record<string, unknown> | undefined, path: string): unknown {
  let cur: unknown = obj
  for (const p of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined
    cur = (cur as Record<string, unknown>)[p]
  }
  return cur
}

function deletePath(obj: Record<string, unknown>, path: string): void {
  const parts = path.split('.')
  let cur: unknown = obj
  for (let i = 0; i < parts.length - 1; i++) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return
    cur = (cur as Record<string, unknown>)[parts[i]]
  }
  if (cur !== null && typeof cur === 'object' && !Array.isArray(cur)) delete (cur as Record<string, unknown>)[parts.at(-1)!]
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

/** Drop empty objects left behind once the form's keys are taken out. */
function prune(o: Record<string, unknown>): Record<string, unknown> {
  for (const [k, v] of Object.entries(o)) {
    if (isObj(v)) {
      prune(v)
      if (!Object.keys(v).length) delete o[k]
    }
  }
  return o
}

/**
 * Form values read from a document's inputs. Unlike the initial values of a
 * new form, a key the document does NOT carry stays empty instead of taking
 * the schema default: deleting an optional key in the YAML must not make the
 * form put it back.
 */
export function valuesFromInputs(
  fields: readonly XrFormField[],
  inputs: Record<string, unknown> | undefined,
): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {}
  for (const f of fields) {
    const v = getPath(inputs, f.key)
    if (f.type === 'boolean') {
      out[f.key] = typeof v === 'boolean' ? v : typeof f.default === 'boolean' ? f.default : false
    } else if (f.type === 'json') {
      out[f.key] = v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v, null, 2)
    } else {
      out[f.key] = v === undefined || v === null || typeof v === 'object' ? '' : String(v)
    }
  }
  return out
}

/** What a document carries that the form has no input for. */
export interface FormExtras {
  /** `metadata` minus name and namespace (labels, annotations, …). */
  metadata?: Record<string, unknown>
  /** `spec` minus the form's inputs and the composition selector. */
  spec?: Record<string, unknown>
}

export interface ReadManifest {
  name: string
  namespace: string
  values: Record<string, string | boolean>
  matchLabels?: Record<string, string>
  extras: FormExtras
  /** True when `metadata.name` is NOT what the form would derive — an override. */
  nameOverridden: boolean
}

/** Read a manifest back into the form. `parametersMode`: inputs under `spec.parameters`. */
export function formFromManifest(
  kind: string,
  fields: readonly XrFormField[],
  parametersMode: boolean,
  doc: { metadata?: Record<string, unknown>; spec?: Record<string, unknown> },
): ReadManifest {
  const meta = { ...(doc.metadata ?? {}) }
  const name = typeof meta.name === 'string' ? meta.name : ''
  const namespace = typeof meta.namespace === 'string' ? meta.namespace : ''
  delete meta.name
  delete meta.namespace

  const spec = structuredClone(isObj(doc.spec) ? doc.spec : {})
  const inputs = (parametersMode ? spec.parameters : spec) as Record<string, unknown> | undefined
  const values = valuesFromInputs(fields, isObj(inputs) ? inputs : undefined)
  const selector = isObj(spec.compositionSelector) && isObj(spec.compositionSelector.matchLabels)
    ? Object.fromEntries(Object.entries(spec.compositionSelector.matchLabels).map(([k, v]) => [k, String(v)]))
    : undefined
  delete spec.compositionSelector
  if (isObj(inputs)) for (const f of fields) deletePath(inputs, f.key)
  prune(spec)

  const derived = linkedNameField(fields) ? objectNameFor(kind, values) : ''
  return {
    name,
    namespace,
    values,
    ...(selector ? { matchLabels: selector } : {}),
    extras: {
      ...(Object.keys(meta).length ? { metadata: meta } : {}),
      ...(Object.keys(spec).length ? { spec } : {}),
    },
    nameOverridden: Boolean(derived) && name !== derived,
  }
}

/** Merge `extra` under `built`: what the form built wins, the rest is carried. */
export function mergeUnder(built: Record<string, unknown>, extra: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!extra) return built
  const out: Record<string, unknown> = structuredClone(extra)
  for (const [k, v] of Object.entries(built)) {
    out[k] = isObj(v) && isObj(out[k]) ? mergeUnder(v, out[k] as Record<string, unknown>) : v
  }
  return out
}

/**
 * Why an object of a platform-only kind cannot go where the document puts it,
 * or null. Its compositions refuse any namespace but adhar-system, and they
 * refuse it AFTER the apiserver accepted the object: a Team in `dev` was
 * created, then sat `Synced=False` with a ReconcileError and composed nothing
 * (2026-12-25). Said before apply instead.
 */
export function platformNamespaceProblem(kind: string, namespace: string | undefined): string | null {
  if (!PLATFORM_NAMESPACE_KINDS.has(kind) || !namespace || namespace === TENANCY_NAMESPACE) return null
  const why = kind === 'Organisation' || kind === 'Team' ? "tenancy is the platform's to compose" : 'it acts with the platform\'s own accounts and authority'
  return `A ${kind} must be created in namespace ${TENANCY_NAMESPACE}, not "${namespace}": ${why}, and its composition refuses any other namespace.`
}

/** `key=value` lines ↔ a labels map, for the form's Labels input. */
export function labelsToText(labels: unknown): string {
  if (!isObj(labels)) return ''
  return Object.entries(labels).map(([k, v]) => `${k}=${String(v)}`).join('\n')
}
export function textToLabels(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t || t.startsWith('#')) continue
    const i = t.indexOf('=')
    if (i <= 0) continue
    out[t.slice(0, i).trim()] = t.slice(i + 1).trim()
  }
  return out
}

function sampleFor(f: XrFormField): string {
  if (f.type === 'boolean') return String(f.default === true)
  if (f.type === 'number') return String(f.default ?? f.min ?? 0)
  if (f.type === 'json') return typeof f.default === 'string' ? f.default.replace(/\s+/g, ' ') : f.placeholder ?? '{}'
  if (f.type === 'select' && f.options?.length) return JSON.stringify(String(f.default ?? f.options[0].value))
  return JSON.stringify(f.default !== undefined ? String(f.default) : '')
}

/**
 * The YAML with every optional input it does not set listed as a comment in
 * its place, so the YAML shows all the fields the form does — and uncommenting
 * one sets it (the edit is read back into the form). Comments change nothing
 * the apiserver receives. An inputs block rendered as `{}` gets no hints: a
 * key uncommented under it would not parse.
 */
export function withOptionalHints(
  yaml: string,
  fields: readonly XrFormField[],
  values: Record<string, string | boolean>,
  parametersMode: boolean,
): string {
  const unset = fields.filter((f) => !f.required && f.type !== 'boolean' && !(typeof values[f.key] === 'string' && (values[f.key] as string).trim()) && !f.key.includes('.'))
  if (!unset.length) return yaml
  const lines = yaml.split('\n')
  const header = parametersMode ? /^ {2}parameters:\s*$/ : /^spec:\s*$/
  const start = lines.findIndex((l) => header.test(l))
  if (start < 0) return yaml
  const indent = parametersMode ? 4 : 2
  let end = start + 1
  while (end < lines.length && (lines[end].trim() === '' || lines[end].length - lines[end].trimStart().length >= indent)) end++
  const pad = ' '.repeat(indent)
  const width = Math.max(...unset.map((f) => `${f.key}: ${sampleFor(f)}`.length))
  const hints = [
    `${pad}# optional — uncomment to set:`,
    ...unset.map((f) => {
      const kv = `${f.key}: ${sampleFor(f)}`
      const what = f.type === 'select' && f.options?.length ? `one of ${f.options.map((o) => o.value).join(', ')}` : f.help?.replace(/\s+/g, ' ').slice(0, 90)
      return `${pad}# ${kv}${what ? `${' '.repeat(width - kv.length + 2)}# ${what}` : ''}`
    }),
  ]
  return [...lines.slice(0, end), ...hints, ...lines.slice(end)].join('\n')
}
