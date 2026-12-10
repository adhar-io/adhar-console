import { parseAllDocuments } from 'yaml'
import { DRAFT_EXPIRES_ANNOTATION, DRAFT_LABEL, draftExpiry } from '../ops.ts'
import { DURABLE_KIND } from '../shape.ts'

/**
 * A durable test run's cluster draft (design 0029 §8.4, T3-C3): the same
 * rules as an Argo draft (design 0026 §4.5, `apps/console/app/server/workflows/drafts.ts`),
 * for a DurableWorkflow.
 *
 *   • its name is `<name>-draft-<user>` — never the GitOps copy's name;
 *   • its namespace is the one the person picked (a dev one);
 *   • label `adhar.io/workflow-draft: "true"` and annotation
 *     `adhar.io/draft-expires` = now + 7 days.
 *
 * The person's document is untouched: this is a copy. The YAML is read as
 * YAML 1.1, as the API server reads it, so the draft holds what applying the
 * file would. Pure: `draft_test.ts`; the name rules agree with the server's
 * (`apps/console/app/server/workflows/drafts_test.ts`).
 */

const DRAFT_INFIX = '-draft-'
const MAX_NAME = 63
const NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/

/** The user part of a draft's name: the API server's user name without its prefix, as a short DNS label. */
export function draftSlug(kubeUser: string): string {
  const trim = (s: string) => s.replace(/^-+|-+$/g, '')
  return trim(trim(kubeUser.replace(/^[a-z]+:/i, '').toLowerCase().replace(/[^a-z0-9]+/g, '-')).slice(0, 24)) || 'user'
}

/** `<name>-draft-<user>`; a name that already is a draft is kept, not doubled. */
export function draftName(name: string, slug: string): string {
  const suffix = `${DRAFT_INFIX}${slug}`
  let base = name
  const at = base.indexOf(DRAFT_INFIX)
  if (at > 0) base = base.slice(0, at)
  base = base.slice(0, MAX_NAME - suffix.length).replace(/[-.]+$/, '')
  return `${base || 'workflow'}${suffix}`
}

export interface DurableDraft {
  /** The object to apply, as the API server would read the YAML. */
  manifest: { apiVersion: string; kind: string; metadata: Record<string, unknown>; spec: Record<string, unknown> }
  name: string
  base: string
  expires: string
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

/** Make `text` the person's durable draft in `namespace`. Refuses anything that is not exactly one DurableWorkflow. */
export function prepareDurableTestRun(text: string, o: { namespace: string; kubeUser: string; now: Date }): { ok: true; draft: DurableDraft } | { ok: false; detail: string } {
  const bad = (detail: string) => ({ ok: false as const, detail })
  const docs = parseAllDocuments(text, { version: '1.1', uniqueKeys: true, logLevel: 'silent' })
  const real = (docs as unknown as Array<ReturnType<typeof parseAllDocuments>[number]>).filter((d) => d.contents !== null)
  if (real.length === 0) return bad('The YAML is empty.')
  if (real.length > 1) return bad('A draft is one DurableWorkflow; this YAML holds several documents.')
  if (real[0].errors.length) return bad(`The YAML does not parse: ${real[0].errors[0].message}`)
  const root = real[0].toJS({ maxAliasCount: 100 }) as unknown
  if (!isObj(root)) return bad('The YAML is not a Kubernetes object.')
  if (root.kind !== DURABLE_KIND) return bad(`A durable draft is a DurableWorkflow${typeof root.kind === 'string' ? `, not a ${root.kind}` : ''}.`)
  if (typeof root.apiVersion !== 'string' || !root.apiVersion.startsWith('workflows.adhar.io/')) return bad('apiVersion must be workflows.adhar.io/v1alpha1.')
  const meta = isObj(root.metadata) ? { ...root.metadata } : null
  if (!meta) return bad('metadata must be a map with a name.')
  const base = typeof meta.name === 'string' ? meta.name : ''
  if (!NAME.test(base)) return bad('metadata.name is missing or not a valid name.')
  if (meta.generateName !== undefined) return bad('A draft has a name, not a generateName.')
  if (meta.namespace !== undefined && meta.namespace !== o.namespace) return bad(`metadata.namespace (${String(meta.namespace)}) is not ${o.namespace}.`)
  if (!isObj(root.spec)) return bad('A DurableWorkflow needs a spec.')
  if (meta.labels !== undefined && !isObj(meta.labels)) return bad('metadata.labels must be a map.')
  if (meta.annotations !== undefined && !isObj(meta.annotations)) return bad('metadata.annotations must be a map.')
  const name = draftName(base, draftSlug(o.kubeUser))
  const expires = draftExpiry(o.now)
  meta.name = name
  meta.namespace = o.namespace
  meta.labels = { ...(meta.labels as Obj | undefined), [DRAFT_LABEL]: 'true' }
  meta.annotations = { ...(meta.annotations as Obj | undefined), [DRAFT_EXPIRES_ANNOTATION]: expires }
  // What the API server adds is not the author's to send back.
  for (const k of ['uid', 'resourceVersion', 'generation', 'creationTimestamp', 'managedFields']) delete meta[k]
  return { ok: true, draft: { manifest: { apiVersion: root.apiVersion, kind: DURABLE_KIND, metadata: meta, spec: root.spec }, name, base, expires } }
}

/** Whether an object on the cluster is a draft (and so may be replaced by one). */
export function isDraftObject(obj: unknown): boolean {
  const labels = isObj(obj) && isObj(obj.metadata) && isObj(obj.metadata.labels) ? obj.metadata.labels : {}
  return labels[DRAFT_LABEL] === 'true'
}
