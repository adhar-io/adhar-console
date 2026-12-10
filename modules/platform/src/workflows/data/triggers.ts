/**
 * Triggers (design 0026 §7.2–§7.3, W4-C2): what starts a template without a
 * person — a webhook (a WorkflowEventBinding whose discriminator is its own
 * name, plus a sender ServiceAccount whose token is the credential) or a
 * platform-event subscription (a binding on the `adhar-bus` discriminator,
 * fed by the relay). Reading is a plain kube list as the user; creating,
 * reading the token, test events and rotation go through the BFF, which does
 * them as the user too and refuses production (publish-only there).
 *
 * Rows mirror the CLI's `TriggerRowOf` (adhar platform/workflows/triggers.go)
 * so `adhar workflow trigger list` and this page say the same thing.
 */
import { bff, listAcross, type Listed } from './api.ts'
import { LABEL, WORKFLOW_EVENT_BINDINGS } from './gvr.ts'
import type { ScopeNamespace } from './scope.ts'

export const DISCRIMINATOR_BUS = 'adhar-bus'
export const LABEL_TRIGGER = 'adhar.io/trigger'

/** The CLI's limit: `<name>-webhook-token` must stay a DNS label (≤ 63). */
export const MAX_TRIGGER_NAME = 49
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/
const EVENT_TYPE = /^io\.adhar\.[a-z]+\.[a-z]+\.[a-z]+$/
const PARAM_NAME = /^[A-Za-z0-9_][-A-Za-z0-9_.]*$/

export interface EventBinding {
  metadata: { name: string; namespace?: string; labels?: Record<string, string>; creationTimestamp?: string }
  spec?: { event?: { selector?: string }; submit?: { workflowTemplateRef?: { name?: string; clusterScope?: boolean }; arguments?: { parameters?: Array<{ name?: string; valueFrom?: { event?: string } }> } } }
}

export type TriggerKind = 'webhook' | 'bus' | 'other'

export interface TriggerRow {
  namespace: string
  name: string
  /** `other` = a binding made by hand: shown, never managed here. */
  kind: TriggerKind
  discriminator?: string
  eventType?: string
  subject?: string
  /** `template/<n>` or `cluster-template/<n>`, as the CLI prints it. */
  template?: string
  selector: string
  parameters: string[]
  created?: string
}

const literal = (field: string) => new RegExp(`${field}\\s*==\\s*"((?:[^"\\\\]|\\\\.)*)"`)
const DISC_RE = literal('discriminator')
const TYPE_RE = literal('payload\\.type')
const SUBJECT_RE = literal('payload\\.subject')
const unquote = (m: RegExpExecArray | null) => {
  if (!m) return undefined
  try {
    return JSON.parse(`"${m[1]}"`) as string
  } catch {
    return m[1]
  }
}

export function readTriggerRow(b: EventBinding): TriggerRow {
  const selector = b.spec?.event?.selector ?? ''
  const discriminator = unquote(DISC_RE.exec(selector))
  const kind: TriggerKind = discriminator === DISCRIMINATOR_BUS ? 'bus' : b.metadata.labels?.[LABEL_TRIGGER] === 'webhook' ? 'webhook' : 'other'
  const ref = b.spec?.submit?.workflowTemplateRef
  const template = ref?.name ? `${ref.clusterScope ? 'cluster-template' : 'template'}/${ref.name}` : undefined
  return {
    namespace: b.metadata.namespace ?? '',
    name: b.metadata.name,
    kind,
    discriminator,
    eventType: unquote(TYPE_RE.exec(selector)),
    subject: unquote(SUBJECT_RE.exec(selector)),
    template,
    selector,
    parameters: (b.spec?.submit?.arguments?.parameters ?? []).map((p) => `${p.name ?? ''}=${p.valueFrom?.event ?? ''}`),
    created: b.metadata.creationTimestamp,
  }
}

export async function listTriggers(opts: { namespaces: readonly string[]; cluster?: string; only?: string }): Promise<Listed<TriggerRow>> {
  const r = await listAcross<EventBinding>(WORKFLOW_EVENT_BINDINGS, opts)
  return { ...r, items: r.items.map(readTriggerRow).sort((a, b) => a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name)) }
}

/** Runs a trigger started carry argo's binding label. */
export const firingsSelector = (name?: string) => (name ? `${LABEL.eventBinding}=${name}` : LABEL.eventBinding)

/* ─────────────────────────── create ─────────────────────────── */

/**
 * Where the console may create a trigger: dev and test team namespaces.
 * Production is publish-only (§7.2) and the platform's own namespace is not a
 * team's; the BFF refuses both again, this only keeps them out of the form.
 */
export function writableNamespaces(namespaces: readonly ScopeNamespace[]): ScopeNamespace[] {
  return namespaces.filter((n) => n.tier !== 'prod' && n.environment !== 'prod' && n.role !== 'platform')
}

export interface TriggerForm {
  name: string
  template: string
  clusterTemplate: boolean
  /** Extra condition, ANDed after the discriminator (expr-lang over payload/metadata). */
  selector: string
  /** `name=expr` lines. */
  parameters: string
  /** Subscriptions only. */
  eventType: string
  subject: string
}

export const emptyTriggerForm = (): TriggerForm => ({ name: '', template: '', clusterTemplate: false, selector: '', parameters: '', eventType: '', subject: '' })

export function parseParameterLines(text: string): { params: Record<string, string>; errors: string[] } {
  const params: Record<string, string> = {}
  const errors: string[] = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const i = line.indexOf('=')
    const k = i < 0 ? line : line.slice(0, i).trim()
    const v = i < 0 ? '' : line.slice(i + 1).trim()
    if (!PARAM_NAME.test(k)) errors.push(`${JSON.stringify(k)} is not a parameter name`)
    else if (!v) errors.push(`${k}: name the event field that fills it, e.g. ${k}=payload.after`)
    else params[k] = v
  }
  return { params, errors }
}

/** The CLI's refusals, said before the round trip; the BFF says them again. */
export function triggerFormErrors(f: TriggerForm, kind: 'webhook' | 'bus'): string[] {
  const out: string[] = []
  if (!DNS_LABEL.test(f.name) || f.name.length > MAX_TRIGGER_NAME) out.push(`Name: lowercase letters, digits and '-', at most ${MAX_TRIGGER_NAME} characters.`)
  if (f.name === DISCRIMINATOR_BUS) out.push(`Name: ${DISCRIMINATOR_BUS} is the relay's discriminator.`)
  if (!f.template.trim()) out.push('Pick the template the trigger starts.')
  if (kind === 'bus' && !EVENT_TYPE.test(f.eventType.trim())) out.push('Event type: a platform event type, io.adhar.<domain>.<object>.<verb>.')
  if (kind === 'webhook' && f.subject.trim()) out.push('A webhook has no subject; that is for platform events.')
  out.push(...parseParameterLines(f.parameters).errors)
  return out
}

export function triggerBody(f: TriggerForm, kind: 'webhook' | 'bus'): Record<string, unknown> {
  const { params } = parseParameterLines(f.parameters)
  return {
    name: f.name.trim(),
    template: f.template.trim(),
    ...(f.clusterTemplate ? { clusterTemplate: true } : {}),
    ...(f.selector.trim() ? { selector: f.selector.trim() } : {}),
    ...(Object.keys(params).length ? { parameters: params } : {}),
    ...(kind === 'bus' ? { eventType: f.eventType.trim(), ...(f.subject.trim() ? { subject: f.subject.trim() } : {}) } : {}),
  }
}

export interface TriggerCreated {
  ok: boolean
  kind: 'webhook' | 'bus'
  namespace: string
  name: string
  applied: string[]
  selector: string
  eventPath?: string
}

const seg = encodeURIComponent

export function createWebhook(namespace: string, f: TriggerForm, cluster?: string): Promise<TriggerCreated> {
  return bff<TriggerCreated>('POST', `/triggers/${seg(namespace)}/webhooks`, { body: triggerBody(f, 'webhook'), cluster })
}

export function createSubscription(namespace: string, f: TriggerForm, cluster?: string): Promise<TriggerCreated> {
  return bff<TriggerCreated>('POST', `/triggers/${seg(namespace)}/subscriptions`, { body: triggerBody(f, 'bus'), cluster })
}

/** The sender's token. Held in component state only while the dialog shows it; never cached by react-query. */
export function getWebhookToken(namespace: string, name: string, cluster?: string): Promise<{ token: string; eventPath: string }> {
  return bff('GET', `/triggers/${seg(namespace)}/webhooks/${seg(name)}/token`, { cluster })
}

export function testWebhook(namespace: string, name: string, payload: unknown, cluster?: string): Promise<{ ok: boolean; accepted: boolean }> {
  return bff('POST', `/triggers/${seg(namespace)}/webhooks/${seg(name)}/test`, { body: { payload }, cluster })
}

export function rotateWebhook(namespace: string, name: string, cluster?: string): Promise<{ ok: boolean }> {
  return bff('POST', `/triggers/${seg(namespace)}/webhooks/${seg(name)}/rotate`, { cluster })
}

/** The URL a sender posts to: argo-server's public address + the event path. */
export function webhookUrl(argoPublicUrl: string | null | undefined, namespace: string, name: string): string | null {
  if (!argoPublicUrl) return null
  return `${argoPublicUrl.replace(/\/+$/, '')}/api/v1/events/${seg(namespace)}/${seg(name)}`
}

/** A sender's request, ready to paste (the token placeholder, never the token). */
export const curlExample = (url: string) => `curl -X POST '${url}' \\\n  -H "Authorization: Bearer $TOKEN" \\\n  -H 'Content-Type: application/json' \\\n  -d '{"ref":"refs/heads/main"}'`
