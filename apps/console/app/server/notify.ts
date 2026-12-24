import { env } from '@adhar/utils'
import type { AuditDoc, Store } from './workspace/store.ts'
import { type MailMessage, type MailResult, notificationMail, sendMail } from './mail.ts'

/**
 * Notification emission — the ONE place that turns "something happened" into
 * a durable, per-tenant notification document. Producers:
 *
 *   • every workspace mutation (via `writeAudit` → `notifyFromAudit`)
 *   • the insights scanner (`notifications.ts` → cluster signals)
 *   • Adhar AI (proposals / finished diagnoses, `ai/handlers.ts`)
 *   • any client through `POST /api/notifications` (`useNotifications().notify`)
 *
 * Documents live in the generic document store under `console.notification`;
 * per-user read/dismissed flags live in the `notification_state` table.
 */

export const NOTIFICATION_KIND = 'console.notification'

export type NotificationLevel = 'info' | 'success' | 'warning' | 'error' | 'insight'
export type NotificationSource = 'workspace' | 'platform' | 'gitops' | 'policy' | 'security' | 'ai' | 'system' | 'user'

export interface NotificationDoc {
  kind: NotificationLevel
  source: NotificationSource
  title: string
  description?: string
  /** Deep link (console path or external URL). */
  href?: string
  /** Stable key for de-duplication (insights re-scan). */
  key?: string
  severity?: 'low' | 'medium' | 'high' | 'critical'
  actor?: { id: string; label: string }
  target?: { type: string; id: string; label: string }
  /** User ids allowed to see it; everyone in the tenant when omitted. */
  audience?: string[]
  /** Suggested Adhar AI prompt ("Ask Adhar AI"). */
  prompt?: string
  /**
   * The Settings → Notification routing category this belongs to, when the
   * producer knows; otherwise derived from `source` (`routingCategory`).
   */
  category?: RoutingCategory
  at: string
  [k: string]: unknown
}

/* ─────────── routing: the email channel ─────────── */

/** The categories of Settings → Notification routing (modules/workspace data/preferences.ts). */
export type RoutingCategory = 'deploys' | 'policy-violations' | 'security' | 'billing' | 'cost-alerts'
export const ROUTING_KIND = 'workspace.notification-routing'
export const ROUTING_DOC_ID = 'current'

/** Workspace actions that are about who may do what — the `security` category. */
const SECURITY_TARGETS = new Set(['member', 'role', 'token', 'api-token', 'sso', 'ip-allowlist', 'invitation'])

/**
 * The routing category of a notification, or null when it belongs to none
 * (it then stays in-app only). A producer's explicit `category` wins.
 */
export function routingCategory(doc: NotificationDoc): RoutingCategory | null {
  if (doc.category) return doc.category
  switch (doc.source) {
    case 'gitops':
      return 'deploys'
    case 'policy':
      return 'policy-violations'
    case 'security':
      return 'security'
    case 'workspace':
      return doc.target && SECURITY_TARGETS.has(doc.target.type) ? 'security' : null
    default:
      return null
  }
}

interface StoredRoute {
  channel?: string
  target?: string
  enabled?: boolean
}

/** A ceiling per organisation and category, so a flapping alert cannot become an email storm. */
const EMAIL_BUDGET = { max: 20, windowMs: 60 * 60_000 }
const emailHits = new Map<string, number[]>()

function overBudget(key: string, now: number): boolean {
  const recent = (emailHits.get(key) ?? []).filter((t) => now - t < EMAIL_BUDGET.windowMs)
  if (recent.length >= EMAIL_BUDGET.max) {
    emailHits.set(key, recent)
    return true
  }
  recent.push(now)
  emailHits.delete(key)
  if (emailHits.size >= 5_000) emailHits.delete(emailHits.keys().next().value!)
  emailHits.set(key, recent)
  return false
}

/** Test seam: forget the email budget. */
export function resetEmailBudget(): void {
  emailHits.clear()
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * Deliver a NEW notification by email when the organisation's routing sends
 * its category to the email channel. Until 2026-12-02 the routing page saved
 * "Email → ops@acme" and nothing ever read it: the email channel existed only
 * in the form. Never throws; returns what happened, for tests and logs.
 */
export async function deliverByEmail(
  store: Store,
  doc: NotificationDoc,
  send: (msg: MailMessage) => Promise<MailResult> = (m) => sendMail(m),
  now = Date.now(),
): Promise<'sent' | 'not_routed' | 'over_budget' | 'failed'> {
  const category = routingCategory(doc)
  if (!category) return 'not_routed'
  try {
    const routing = await store.get<{ routes?: Record<string, StoredRoute> }>(ROUTING_KIND, ROUTING_DOC_ID)
    const route = routing?.data.routes?.[category]
    if (!route || route.channel !== 'email' || route.enabled === false) return 'not_routed'
    const to = (route.target ?? '').trim()
    if (!EMAIL_RE.test(to) || /[\r\n]/.test(to)) return 'not_routed'
    if (overBudget(`${store.tenant}\u0000${category}`, now)) return 'over_budget'
    const org = await store.get<{ name?: string }>('workspace.org', 'current').catch(() => null)
    const msg = notificationMail({
      title: doc.title,
      description: doc.description,
      href: doc.href,
      orgName: typeof org?.data.name === 'string' ? org.data.name : undefined,
      consoleUrl: (env('AUTH_PUBLIC_URL') ?? env('ADHAR_CONSOLE_URL') ?? '').replace(/\/$/, ''),
    })
    const res = await send({ ...msg, to })
    if (!res.sent && res.reason !== 'not_configured') console.warn(`[notify] routed email (${category}) failed: ${res.detail ?? res.reason}`)
    return res.sent ? 'sent' : 'failed'
  } catch (e) {
    console.warn('[notify] routed email failed:', e instanceof Error ? e.message : e)
    return 'failed'
  }
}

/** Keep the newest N per tenant; older ones are pruned opportunistically. */
const RETENTION = 3000
const PRUNE_BATCH = 300
let pruneCounter = 0

export async function emitNotification(store: Store, doc: NotificationDoc, byUserId = 'system'): Promise<string | null> {
  return (await emitNotificationResult(store, doc, byUserId)).id
}

/**
 * `emitNotification`, also saying whether a NEW document was written or the
 * key de-duplicated onto a recent one — the support-ticket pipeline treats a
 * de-duplicated failure as "still happening", not as a fresh occurrence.
 */
export async function emitNotificationResult(
  store: Store,
  doc: NotificationDoc,
  byUserId = 'system',
  opts: { dedupeForever?: boolean } = {},
): Promise<{ id: string | null; created: boolean }> {
  try {
    // De-dupe keyed notifications within 6 h so a re-scan doesn't spam. A key
    // that names ONE occurrence (an alert's fingerprint + start) is de-duped
    // for good: the window is measured on `at`, which for an alert is when it
    // started, so a re-delivery of an alert firing for more than 6 h used to
    // land as a fresh copy every repeat interval.
    if (doc.key) {
      const recent = await store.query<NotificationDoc>(NOTIFICATION_KIND, {
        equals: [{ path: 'key', value: doc.key }],
        range: opts.dedupeForever ? undefined : { path: 'at', from: new Date(Date.now() - 6 * 60 * 60_000).toISOString() },
        limit: 1,
        offset: 0,
      })
      if (recent.items.length) return { id: recent.items[0].id, created: false }
    }
    const id = crypto.randomUUID()
    await store.put(NOTIFICATION_KIND, id, doc, byUserId)
    if (++pruneCounter % 50 === 0) void prune(store)
    // A de-duplicated notification (above) is not news, so it is not mailed.
    void deliverByEmail(store, doc)
    return { id, created: true }
  } catch (e) {
    console.warn('[notify] failed to write notification:', e)
    return { id: null, created: false }
  }
}

async function prune(store: Store) {
  try {
    const page = await store.query<NotificationDoc>(NOTIFICATION_KIND, { limit: 1, offset: 0 })
    if (page.total <= RETENTION) return
    const oldest = await store.query<NotificationDoc>(NOTIFICATION_KIND, {
      sort: { path: 'at', direction: 'asc' },
      limit: Math.min(PRUNE_BATCH, page.total - RETENTION),
      offset: 0,
    })
    for (const d of oldest.items) await store.remove(NOTIFICATION_KIND, d.id)
  } catch {
    // best-effort
  }
}

/* ─────────── audit → notification ─────────── */

const VERB: Record<string, string> = {
  create: 'created',
  update: 'updated',
  delete: 'deleted',
  invite: 'invited',
  revoke: 'revoked',
  rotate: 'rotated',
  approve: 'approved',
  reject: 'rejected',
  activate: 'activated',
  transfer: 'transferred',
  add: 'added',
  remove: 'removed',
  mint: 'minted',
  enable: 'enabled',
  disable: 'disabled',
  save: 'saved',
  // Membership (Keycloak groups) — `member.create_account` would otherwise
  // read "Member create_account: …".
  create_account: 'account created',
  setup_email: 'set-password email sent',
  update_role: 'role changed',
  member_add: 'member added',
  member_remove: 'member removed',
  migrated_to_keycloak: 'moved to Keycloak',
  // `member.leave` — someone left the organisation from the switcher.
  leave: 'left',
}

/**
 * Where a workspace notification points.
 *
 * `/settings` — NOT `/workspace`, which every one of these used to say and
 * which is not a route: the workspace remote is mounted at `/settings`, and
 * `$phase` accepts only the six lifecycle phases plus `platform`. Every one
 * of these links 404'd. The section names were always right; only the base
 * was wrong.
 */
const HREF_BY_TYPE: Record<string, string> = {
  team: '/settings?section=teams',
  member: '/settings?section=members',
  role: '/settings?section=roles',
  project: '/settings?section=projects',
  environment: '/settings?section=environments',
  token: '/settings?section=tokens',
  'api-token': '/settings?section=tokens',
  webhook: '/settings?section=webhooks',
  approval: '/settings?section=approvals',
  organization: '/settings?section=organization',
  settings: '/settings',
}

/** `team.create` + target → "Team created: Platform Engineering". */
export function notifyFromAudit(store: Store, audit: AuditDoc): Promise<string | null> {
  const [noun = 'resource', verb = 'changed'] = audit.action.split('.')
  const past = VERB[verb] ?? verb
  const label = audit.target.label || audit.target.id
  const nounLabel = noun.replace(/[-_]/g, ' ')
  const title = `${cap(nounLabel)} ${past}: ${label}`
  const failed = audit.outcome !== 'success'
  return emitNotification(
    store,
    {
      kind: failed ? 'error' : verb === 'delete' || verb === 'revoke' || verb === 'remove' ? 'warning' : 'success',
      source: 'workspace',
      title: failed ? `Failed — ${title}` : title,
      description: `${audit.actor.label} · ${audit.action}${audit.ip ? ` · ${audit.ip}` : ''}`,
      href: HREF_BY_TYPE[audit.target.type] ?? HREF_BY_TYPE[noun] ?? '/settings?section=audit',
      actor: { id: audit.actor.id, label: audit.actor.label },
      target: audit.target,
      severity: failed ? 'high' : 'low',
      prompt: failed ? `The workspace action "${audit.action}" on ${audit.target.type} "${label}" failed. Explain likely causes and how to fix it.` : undefined,
      at: audit.at,
    },
    audit.actor.id,
  )
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}
