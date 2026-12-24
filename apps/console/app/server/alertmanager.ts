import { env } from '@adhar/utils'
import { openStore } from './workspace/store.ts'
import { emitNotificationResult, type NotificationDoc } from './notify.ts'
import { observeNotification } from './support/service.ts'
import { namespaceOrgs } from './tenancy/namespace-orgs.ts'
import { tenantIdOfOrg } from './tenancy/org-tenant.ts'
import { PLATFORM_TENANT_ID } from './tenancy/org-access.ts'
import { alertSubject, cleanAnnotation, subjectType } from './alert-subject.ts'

export { alertSubject, cleanAnnotation }

/**
 * `POST /api/alerts/alertmanager` — the platform's Alertmanager receiver.
 *
 * Until this existed, Alertmanager's route was the chart default: every alert on
 * the platform — CIS findings, budget breaches, backup failures, a node under
 * memory pressure — was delivered to a receiver literally named `null`. The
 * rules were written, evaluated, fired, and discarded. "Incident response is in
 * the box" (ADR-0021) was a config file that ended in /dev/null.
 *
 * This turns each alert into a Notification Center entry visible to the whole
 * tenant, so the page called "Notifications & Insights" carries what the
 * platform is actually alerting on. A firing alert becomes a warning/error; its
 * resolution becomes a `success` entry so the timeline shows both edges.
 *
 * AUTHENTICATION is a shared bearer token, not a session: Alertmanager is not a
 * user. The token lives in the `alertmanager-console-webhook` Secret (minted by
 * an ESO Password generator in the kube-prometheus package) and reaches both
 * sides by reference — Alertmanager reads it from a mounted file, this server
 * from `ALERTMANAGER_WEBHOOK_TOKEN`. Neither has it in git. With the variable
 * unset the endpoint refuses everything rather than accepting anything: an open
 * ingest would let any pod in the cluster write to every user's notifications.
 *
 * DE-DUPLICATION uses the alert's fingerprint as the notification `key`, so a
 * repeat_interval re-delivery updates the existing entry instead of stacking a
 * new one every 12 hours for as long as the condition holds.
 */

/** Alertmanager webhook payload (version 4). */
interface AlertmanagerPayload {
  version?: string
  status?: 'firing' | 'resolved'
  receiver?: string
  groupLabels?: Record<string, string>
  commonLabels?: Record<string, string>
  externalURL?: string
  alerts?: AmAlert[]
}

export interface AmAlert {
  status?: 'firing' | 'resolved'
  labels?: Record<string, string>
  annotations?: Record<string, string>
  startsAt?: string
  endsAt?: string
  generatorURL?: string
  fingerprint?: string
}

const MAX_ALERTS_PER_POST = 200

/**
 * Something else that acts on each alert as it arrives — the automation
 * engine's "an alert fires" trigger (`automation/runtime.ts`). Given the alert
 * and the organisation it belongs to (`alertOrganisation`, null = the
 * platform's own); called synchronously and never awaited, its failures its
 * own, so the receiver answers Alertmanager exactly as before.
 */
export type AlertListener = (a: AmAlert, organisation: string | null) => void

const alertListeners = new Set<AlertListener>()

/** Subscribe; returns the unsubscribe. */
export function onAlert(fn: AlertListener): () => void {
  alertListeners.add(fn)
  return () => alertListeners.delete(fn)
}

function bearer(req: Request): string {
  const h = req.headers.get('authorization') ?? ''
  return h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : ''
}

/** Constant-time compare so the token cannot be recovered byte by byte. */
function tokenMatches(presented: string, expected: string): boolean {
  if (!presented || !expected || presented.length !== expected.length) return false
  let diff = 0
  for (let i = 0; i < expected.length; i++) diff |= presented.charCodeAt(i) ^ expected.charCodeAt(i)
  return diff === 0
}

/** Map Alertmanager severity to the Notification Center's level + severity. */
export function levelOf(a: AmAlert): { kind: NotificationDoc['kind']; severity: NotificationDoc['severity'] } {
  if (a.status === 'resolved') return { kind: 'success', severity: undefined }
  const s = (a.labels?.severity ?? '').toLowerCase()
  switch (s) {
    case 'critical':
      return { kind: 'error', severity: 'critical' }
    case 'warning':
      return { kind: 'warning', severity: 'high' }
    case 'info':
      return { kind: 'info', severity: 'low' }
    default:
      return { kind: 'warning', severity: 'medium' }
  }
}

/**
 * The source bucket the Notification Center filters on. Derived from the
 * rule's own labels where the platform sets them (`adhar_component`), else from
 * the alert name, so a cost alert files under the same heading as the page that
 * explains it.
 */
export function sourceOf(a: AmAlert): NotificationDoc['source'] {
  const comp = (a.labels?.adhar_component ?? '').toLowerCase()
  const name = (a.labels?.alertname ?? '').toLowerCase()
  if (comp.includes('cost') || name.includes('budget')) return 'platform'
  if (comp.includes('policy') || name.includes('kyverno') || name.includes('policy')) return 'policy'
  if (comp.includes('security') || name.includes('cve') || name.includes('vulnerab')) return 'security'
  if (name.includes('argo') || name.includes('sync')) return 'gitops'
  return 'system'
}

/**
 * `alertmanager:<fingerprint>:<start, epoch seconds>:<firing|resolved>`.
 *
 * The fingerprint names the alert (its label set), the start time the
 * OCCURRENCE: Alertmanager re-delivers an occurrence with the same `startsAt`
 * every repeat interval, and a new occurrence of the same alert starts later.
 * Keyed by fingerprint alone, a re-fire within the de-dupe window was dropped
 * (the feed then showed "resolved" while it was firing again), and the
 * resolution could not be paired with the firing it ends. The status suffix
 * keeps the two edges as two entries — the support pipeline resolves its
 * ticket on the second — and the feed folds them back into one card
 * (notification-feed.ts). No start time → the fingerprint-only key.
 */
export function alertKey(a: AmAlert): string | undefined {
  if (!a.fingerprint) return undefined
  const state = a.status === 'resolved' ? 'resolved' : 'firing'
  const started = a.startsAt ? Date.parse(a.startsAt) : NaN
  // Alertmanager's zero time for "unknown" is 0001-01-01, negative epoch.
  return Number.isFinite(started) && started > 0
    ? `alertmanager:${a.fingerprint}:${Math.floor(started / 1000)}:${state}`
    : `alertmanager:${a.fingerprint}:${state}`
}

/** One notification per alert. Exported for tests; no I/O. */
export function toNotification(a: AmAlert, externalURL?: string): NotificationDoc {
  const name = a.labels?.alertname ?? 'Alert'
  const ns = a.labels?.namespace
  const resolved = a.status === 'resolved'
  const { kind, severity } = levelOf(a)
  const description = cleanAnnotation(a.annotations?.description)
  const summary = cleanAnnotation(a.annotations?.summary) ?? description ?? name
  const subject = alertSubject(a.labels)
  // The rule's summary is the same sentence for every pod it fires on
  // ("Pod has been in a non-ready state…"), so sixty of them were sixty
  // identical titles. When it does not already name its object, the title is
  // the alert and the object, and the sentence moves into the body.
  const named = !!subject && !summary.includes(subject.name)
  const headline = named ? `${name} · ${subject.kind} ${subject.label}` : summary
  const title = `${resolved ? 'Resolved: ' : ''}${headline}`.slice(0, 200)
  const lines: string[] = []
  if (named) lines.push(summary)
  if (description && description !== summary) lines.push(description)
  if (ns && !subject) lines.push(`Namespace: ${ns}`)
  if (a.annotations?.runbook_url) lines.push(`Runbook: ${a.annotations.runbook_url}`)
  return {
    kind,
    source: sourceOf(a),
    // The alert's own identity, for the support-ticket pipeline (which pods,
    // which workload, which severity label) and the feed's alert card.
    // Bounded: label sets are small, but nothing here should trust that.
    alert: {
      name,
      fingerprint: a.fingerprint,
      status: resolved ? 'resolved' : 'firing',
      startsAt: a.startsAt || undefined,
      runbook: a.annotations?.runbook_url?.slice(0, 500) || undefined,
      labels: Object.fromEntries(Object.entries(a.labels ?? {}).slice(0, 30).map(([k, v]) => [k, String(v).slice(0, 200)])),
    },
    title,
    description: lines.join('\n').slice(0, 2000) || undefined,
    href: a.generatorURL || externalURL || undefined,
    key: alertKey(a),
    severity,
    actor: { id: 'alertmanager', label: 'Alertmanager' },
    target: subject
      ? { type: subjectType(subject), id: subject.label, label: subject.label }
      : ns
      ? { type: 'namespace', id: ns, label: ns }
      : { type: 'alert', id: name, label: name },
    // No audience: platform alerts are for everyone in the tenant.
    at: (resolved ? a.endsAt : a.startsAt) || new Date().toISOString(),
  }
}

/**
 * The organisation an alert is about, or null for the platform's own.
 *
 * Alertmanager posts every alert on the platform here, and they used to land
 * in ONE tenant — the platform's — so an organisation never saw its own
 * alerts, and the platform organisation saw everyone's (2026-11-29).
 *
 * In order (adhar design 0030 D10):
 *
 * 1. `adhar_ruler_tenant` — the Mimir ruler's tenant. Each organisation's
 *    Mimir rules are loaded into its own tenant with this label (and
 *    `organisation`) forced over whatever the rule wrote, so it is the one
 *    label on an alert no tenant chooses; Prometheus drops it from every alert
 *    it sends, so only the Mimir path carries it. It wins over the namespace,
 *    because a Mimir rule's `namespace` label is the rule's own to write.
 * 2. The NAMESPACE: which organisation a namespace belongs to is the
 *    cluster's answer (its labels). Prometheus pins a tenant rule's alerts to
 *    the rule's own namespace (`enforcedNamespaceLabel`), whatever it wrote.
 * 3. Only an alert with neither — which only the platform's own rules in
 *    adhar-system can raise — is routed by its organisation label: the
 *    Prometheus spellings of `adhar.io/organisation` (`organisation`,
 *    kube-state-metrics' `label_adhar_io_organisation`).
 *
 * An alert whose namespace belongs to no organisation is the platform's.
 * Nothing else can reach the receiver: Alertmanager admits only adhar-system
 * (the kube-prometheus package's tenancy-network.yaml).
 */
export function alertOrganisation(a: AmAlert, orgOfNamespace: (namespace: string) => string | undefined): string | null {
  const labels = a.labels ?? {}
  if (labels.adhar_ruler_tenant) return labels.adhar_ruler_tenant
  if (labels.namespace) return orgOfNamespace(labels.namespace) ?? null
  return labels.organisation || labels.label_adhar_io_organisation || labels.label_adhar_io_org || null
}

/**
 * The console tenant an alert is stored under: its organisation's tenant id
 * (through the directory — never the slug itself), else the platform tenant.
 */
export async function alertTenant(
  a: AmAlert,
  orgOfNamespace: (namespace: string) => string | undefined,
  tenantOfOrg: (slug: string) => Promise<string | null>,
  platformTenant: string,
): Promise<string> {
  const org = alertOrganisation(a, orgOfNamespace)
  if (!org) return platformTenant
  try {
    return (await tenantOfOrg(org)) ?? platformTenant
  } catch {
    return platformTenant
  }
}

/** What the receiver writes through; replaced in tests. */
export interface AlertmanagerDeps {
  openStore: typeof openStore
  namespaceOrgs: () => Promise<ReadonlyMap<string, string>>
  tenantOfOrg: (slug: string) => Promise<string | null>
  emit: typeof emitNotificationResult
  observe: typeof observeNotification
}

const defaultAlertmanagerDeps: AlertmanagerDeps = {
  openStore,
  namespaceOrgs: () => namespaceOrgs(),
  tenantOfOrg: (slug) => tenantIdOfOrg(slug),
  emit: emitNotificationResult,
  observe: observeNotification,
}

export async function handleAlertmanagerWebhook(req: Request, deps: AlertmanagerDeps = defaultAlertmanagerDeps): Promise<Response> {
  if (req.method.toUpperCase() !== 'POST') return new Response('Method Not Allowed', { status: 405 })

  const expected = env('ALERTMANAGER_WEBHOOK_TOKEN') ?? ''
  if (!expected) {
    // Refuse rather than accept: see the header.
    return Response.json({ error: 'webhook_not_configured' }, { status: 503 })
  }
  if (!tokenMatches(bearer(req), expected)) {
    return Response.json({ error: 'unauthorized' }, { status: 401 })
  }

  let payload: AlertmanagerPayload
  try {
    payload = (await req.json()) as AlertmanagerPayload
  } catch {
    return Response.json({ error: 'invalid_json' }, { status: 400 })
  }
  const alerts = (payload.alerts ?? []).slice(0, MAX_ALERTS_PER_POST)
  if (!alerts.length) return Response.json({ ok: true, created: 0 })

  // Platform alerts belong to the platform organisation's tenant; an
  // organisation's alerts to its own (alertTenant).
  const platformTenant = env('ALERTMANAGER_TENANT') ?? PLATFORM_TENANT_ID
  const nsOrgs = await deps.namespaceOrgs()
  const stores = new Map<string, Awaited<ReturnType<typeof openStore>>>()

  let created = 0
  for (const a of alerts) {
    // Watchdog is Alertmanager's own "I am alive" heartbeat; it is not news.
    if (a.labels?.alertname === 'Watchdog') continue
    for (const fn of alertListeners) {
      try {
        fn(a, alertOrganisation(a, (ns) => nsOrgs.get(ns)))
      } catch (e) {
        console.warn('[alerts] an alert listener failed:', e)
      }
    }
    const tenant = await alertTenant(a, (ns) => nsOrgs.get(ns), deps.tenantOfOrg, platformTenant)
    if (!stores.has(tenant)) stores.set(tenant, await deps.openStore(tenant))
    const store = stores.get(tenant)
    if (!store) return Response.json({ ok: false, error: 'store_unavailable' }, { status: 503 })
    const doc = toNotification(a, payload.externalURL)
    const res = await deps.emit(store, doc, 'alertmanager', { dedupeForever: !!doc.key && /:\d+:(firing|resolved)$/.test(doc.key) })
    if (res.id) created++
    deps.observe({ tenant, notificationId: res.id, doc, created: res.created, origin: 'alertmanager' })
  }
  return Response.json({ ok: true, received: alerts.length, created })
}
