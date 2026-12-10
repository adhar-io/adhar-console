import { derivedUrl, env } from '@adhar/utils'
import { orgOfLabels } from '../graph/model.ts'
import { apiServerFetch } from '../k8s/gateway.ts'
import { emitNotificationResult, type NotificationDoc } from '../notify.ts'
import { metricsTenantOf } from '../resilience-reports.ts'
import { getK8sServiceToken, getTool } from '../tool-registry.ts'
import { getKeycloakAdmin } from '../workspace/keycloak-admin.ts'
import { openStore } from '../workspace/store.ts'
import { withTenant } from '../observability-tenant.ts'
import { nodesOf, type WfObject } from '../workflows/model.ts'
import {
  type AlertSample,
  type Blast,
  buildReport,
  type GameDayReport,
  isFinished,
  LABEL_PLAN,
  NOTES_KIND,
  overdueItems,
  planOf,
  RECORDER_USER,
  REPORT_KIND,
  reportId,
  REPORTS_TENANT,
  type RunEvent,
  runEvents,
  type ScribeNote,
  syncActionItem,
  type WfLike,
} from './report-model.ts'

/**
 * The game-day recorder (design 0026 §8.2, §8.7, §8.9): finished runs → the
 * FROZEN report; transitions → notifications; the run window → Grafana
 * annotations; linked action items → their state, every ten minutes.
 *
 * It polls (every 60 s) instead of watching: game days are few, a poll needs
 * no informer (an absent Argo CRD cannot wedge anything — it is just a 404),
 * and the full object is needed anyway (the nodes carry the verdicts). It runs
 * as the console's ServiceAccount, which already lists workflows cluster-wide
 * for the workflow recorder (`console-event-watcher`).
 *
 * Every notification carries a deterministic key (run uid + transition), so a
 * restart that re-sees a transition is de-duplicated by `emitNotification`.
 * A report is written once per run (`<ns>.<run>`); a report that exists is
 * never rebuilt, because its owner may have started editing it.
 */

const TICK_MS = 60_000
const SYNC_MS = 10 * 60_000
const LIST_PATH = '/apis/argoproj.io/v1alpha1/workflows'
const CATALOGUE_PATH = '/api/v1/namespaces/adhar-system/configmaps/adhar-gameday-catalogue'
const PLATFORM_TENANT = 'default'
/** A report stays a draft at most this long before the owner is reminded. */
const DRAFT_REMINDER_MS = 3 * 86400_000

export interface RecorderDeps {
  listRuns(): Promise<WfLike[] | null>
  store(): Promise<RecorderStore | null>
  emit(tenant: string, doc: NotificationDoc): Promise<void>
  tenantOf(namespace: string): Promise<string>
  audience(participants: GameDayReport['participants'], roles?: string[]): Promise<string[] | undefined>
  alerts(namespaces: string[], startMs: number, endMs: number): Promise<AlertSample[]>
  catalogue(): Promise<{ blast: Record<string, Blast>; hypotheses: Record<string, string> }>
  annotate(r: GameDayReport): Promise<void>
  issueState(item: GameDayReport['actionItems'][number]): Promise<'open' | 'closed' | undefined>
  now(): number
  log(m: string): void
}

export interface RecorderStore {
  get<T>(kind: string, id: string): Promise<{ data: T } | null>
  put<T extends Record<string, unknown>>(kind: string, id: string, data: T, userId: string): Promise<unknown>
  query<T>(kind: string, q: { equals?: Array<{ path: string; value: string }>; sort?: { path: string; direction: 'asc' | 'desc' }; limit: number; offset: number }): Promise<{ items: Array<{ data: T }>; total: number }>
}

/**
 * Links in notifications and Grafana annotations must work from a mail client
 * or a Slack message, so they are absolute: CONSOLE_PUBLIC_URL, then the
 * console's own public URL (AUTH_PUBLIC_URL / ADHAR_CONSOLE_URL), else
 * `https://console.<ADHAR_DOMAIN>` — the same order as the bots' link builder.
 * Empty only when none is known; a relative link is then the best there is.
 */
export const consoleUrl = () => derivedUrl('console', 'CONSOLE_PUBLIC_URL', 'AUTH_PUBLIC_URL', 'ADHAR_CONSOLE_URL')
export const runLink = (ns: string, run: string) => `${consoleUrl()}/deliver?section=chaos&tab=gamedays&gameday=${encodeURIComponent(`${ns}/${run}`)}`
export const reportLink = (id: string) => `${consoleUrl()}/deliver?section=chaos&tab=gamedays&gdreport=${encodeURIComponent(id)}`

/** The notification a transition becomes (pure; the recorder adds the audience). */
export function notificationFor(e: RunEvent, wf: WfLike, at: string): { doc: NotificationDoc; roles?: string[] } {
  const ns = wf.metadata.namespace ?? ''
  const name = wf.metadata.name
  const plan = planOf(wf)
  const title = plan?.displayName ?? wf.metadata.labels?.[LABEL_PLAN] ?? name
  const env = plan?.environment ? `${ns}/${plan.environment}` : ns
  const target = { type: 'gameday', id: `${ns}/${name}`, label: title }
  const base = { source: 'platform' as const, key: e.key, target, at, href: runLink(ns, name) }
  switch (e.type) {
    case 'started':
      return { doc: { ...base, kind: 'info', title: `Game day in progress on ${env}`, description: `${title} started. Expect injected faults in ${ns} until it ends.` } }
    case 'checkpoint':
      return {
        doc: { ...base, kind: 'warning', severity: 'high', title: `Checkpoint waiting: ${title}`, description: e.question ?? `Stage ${e.stage} is waiting for a decision. Silence is an abort when the timeout passes.` },
        roles: ['approver', 'owner'],
      }
    case 'aborted':
      return { doc: { ...base, kind: 'error', severity: 'high', title: `Game day aborted: ${title}`, description: e.reason ?? 'Stopped; the revert step recovers every fault.' } }
    case 'completed':
      return {
        doc: {
          ...base,
          kind: e.verdict === 'passed' ? 'success' : e.verdict === 'failed' ? 'warning' : 'info',
          title: `Game day ${e.verdict}: ${title}`,
          description: 'The report draft is ready for the retrospective.',
          href: reportLink(reportId(ns, name)),
        },
      }
  }
}

export class GameDayRecorder {
  private seen = new Set<string>()
  private lastSync = 0
  constructor(private deps: RecorderDeps) {}

  async tick(): Promise<void> {
    const runs = await this.deps.listRuns()
    if (!runs) return
    const store = await this.deps.store()
    const at = new Date(this.deps.now()).toISOString()
    for (const wf of runs) {
      const tenant = await this.deps.tenantOf(wf.metadata.namespace ?? '').catch(() => PLATFORM_TENANT)
      const participants = planOf(wf)?.participants ?? []
      for (const e of runEvents(wf)) {
        if (this.seen.has(e.key)) continue
        this.seen.add(e.key)
        const n = notificationFor(e, wf, at)
        const audience = await this.deps.audience(participants, n.roles).catch(() => undefined)
        await this.deps.emit(tenant, { ...n.doc, ...(audience?.length ? { audience } : {}) }).catch((err) => this.deps.log(`notify ${e.key}: ${err}`))
      }
      if (store && isFinished(wf)) await this.freeze(store, wf, at)
    }
    if (store && this.deps.now() - this.lastSync >= SYNC_MS) {
      this.lastSync = this.deps.now()
      await this.syncActionItems(store, at).catch((e) => this.deps.log(`action items: ${e}`))
    }
  }

  private async freeze(store: RecorderStore, wf: WfLike, at: string): Promise<void> {
    const id = reportId(wf.metadata.namespace ?? '', wf.metadata.name)
    if (this.seen.has(`report:${id}`)) return
    if (await store.get(REPORT_KIND, id)) {
      this.seen.add(`report:${id}`)
      return
    }
    const notes = (await store.get<{ notes: ScribeNote[] }>(NOTES_KIND, id))?.data.notes ?? []
    const start = Date.parse(wf.status?.startedAt ?? '') || this.deps.now()
    const end = Date.parse(wf.status?.finishedAt ?? '') || this.deps.now()
    const ns = wf.metadata.namespace ?? ''
    const plan = planOf(wf)
    const targetNamespaces = [ns, ...(plan?.environment ? [`${ns}-${plan.environment}`] : [])]
    // ALERTS over the run window ± 20 minutes, as AWS FIS reports do.
    const alerts = await this.deps.alerts(targetNamespaces, start - 20 * 60_000, end + 20 * 60_000).catch(() => [])
    const cat = await this.deps.catalogue().catch(() => ({ blast: {}, hypotheses: {} }))
    const report = buildReport({ wf, notes, alerts, blast: cat.blast, hypotheses: cat.hypotheses, now: at })
    await store.put(REPORT_KIND, id, report as unknown as Record<string, unknown>, RECORDER_USER)
    this.seen.add(`report:${id}`)
    this.deps.log(`report ${id} frozen (${report.verdict}, score ${report.score.total ?? '—'})`)
    await this.deps.annotate(report).catch((e) => this.deps.log(`annotations ${id}: ${e}`))
  }

  /** Linked issues' state into the report (never into the hashed content), and overdue reminders. */
  private async syncActionItems(store: RecorderStore, at: string): Promise<void> {
    const page = await store.query<GameDayReport>(REPORT_KIND, { sort: { path: 'recordedAt', direction: 'desc' }, limit: 200, offset: 0 })
    for (const { data: r } of page.items) {
      let next = r
      for (const item of r.actionItems.filter((a) => a.state !== 'closed')) {
        const state = await this.deps.issueState(item).catch(() => undefined)
        if (state && state !== item.state) next = syncActionItem(next, item.id, state, at)
      }
      if (next !== r) await store.put(REPORT_KIND, r.id, next as unknown as Record<string, unknown>, RECORDER_USER)
      const tenant = await this.deps.tenantOf(r.namespace).catch(() => PLATFORM_TENANT)
      for (const item of overdueItems(next, at)) {
        const audience = await this.deps.audience(item.owner ? [{ role: 'owner', user: item.owner }] : r.participants, ['owner']).catch(() => undefined)
        await this.deps.emit(tenant, {
          kind: 'warning',
          source: 'platform',
          key: `${r.id}:overdue:${item.id}:${at.slice(0, 10)}`,
          title: `Overdue game-day action item: ${item.title}`,
          description: `From ${r.displayName ?? r.plan} (${r.run}); due ${item.due}.`,
          href: item.url,
          at,
          ...(audience?.length ? { audience } : {}),
        }).catch(() => {})
      }
      if (r.status === 'draft' && Date.parse(at) - Date.parse(r.recordedAt) > DRAFT_REMINDER_MS) {
        const audience = await this.deps.audience(r.participants, ['owner']).catch(() => undefined)
        await this.deps.emit(tenant, {
          kind: 'info',
          source: 'platform',
          key: `${r.id}:draft-reminder:${at.slice(0, 10)}`,
          title: `Finalize the game-day report: ${r.displayName ?? r.plan}`,
          description: 'Reports finalized within five working days score full process points.',
          href: reportLink(r.id),
          at,
          ...(audience?.length ? { audience } : {}),
        }).catch(() => {})
      }
    }
  }
}

/* ─────────────────────────── live dependencies ─────────────────────────── */

async function getJson<T>(token: string, path: string, search?: string): Promise<T | null> {
  const r = await apiServerFetch(token, path, search ? { search } : {}).catch(() => null)
  if (!r?.ok) {
    await r?.body?.cancel()
    return null
  }
  return (await r.json()) as T
}

function toolHeaders(name: string): { baseUrl: string; headers: Record<string, string> } | null {
  const t = getTool(name)
  if (!t?.baseUrl) return null
  const headers: Record<string, string> = { accept: 'application/json', ...(t.headers ?? {}) }
  if (t.authMode === 'service' && t.serviceToken) headers.authorization = `Bearer ${t.serviceToken}`
  if (t.authMode === 'basic' && t.username && t.password) headers.authorization = `Basic ${btoa(`${t.username}:${t.password}`)}`
  return { baseUrl: t.baseUrl.replace(/\/$/, ''), headers }
}

/** One Grafana annotation per stage and per fault window, tagged for the dashboards' `gameday` annotation query. */
export function annotationsFor(r: GameDayReport): Array<{ time: number; timeEnd?: number; tags: string[]; text: string }> {
  const tags = (extra: string[]) => ['gameday', r.plan, r.run, ...(r.environment ? [r.environment] : []), ...extra]
  const out: Array<{ time: number; timeEnd?: number; tags: string[]; text: string }> = []
  if (r.window.start) out.push({ time: Date.parse(r.window.start), ...(r.window.end ? { timeEnd: Date.parse(r.window.end) } : {}), tags: tags(r.targets), text: `Game day ${r.displayName ?? r.plan} (${r.run}): ${r.verdict}` })
  for (const h of r.hypotheses) {
    if (!h.startedAt) continue
    out.push({ time: Date.parse(h.startedAt), ...(h.endedAt ? { timeEnd: Date.parse(h.endedAt) } : {}), tags: tags([h.app]), text: `${h.stage}: ${h.scenario} on ${h.app} — hypothesis ${h.verdict === 'Pass' ? 'held' : h.verdict === 'Fail' ? 'broke' : h.verdict}` })
  }
  return out
}

function liveDeps(token: string): RecorderDeps {
  const nsOrg = new Map<string, { org?: string; at: number }>()
  return {
    listRuns: async () => {
      const body = await getJson<{ items?: WfObject[] }>(token, LIST_PATH, `?labelSelector=${encodeURIComponent(LABEL_PLAN)}&limit=500`)
      if (!body) return null
      // Argo may compress the nodes; the report needs them.
      return await Promise.all((body.items ?? []).map(async (w) => {
        const nodes = await nodesOf(w).catch(() => null)
        return { ...w, status: { ...(w.status ?? {}), ...(nodes ? { nodes } : {}) } } as unknown as WfLike
      }))
    },
    store: () => openStore(REPORTS_TENANT),
    emit: async (tenant, doc) => {
      const store = await openStore(tenant).catch(() => null)
      if (store) await emitNotificationResult(store, doc, 'system')
    },
    tenantOf: async (ns) => {
      const hit = nsOrg.get(ns)
      if (hit && Date.now() - hit.at < 600_000) return hit.org ?? PLATFORM_TENANT
      const n = await getJson<{ metadata?: { labels?: Record<string, string> } }>(token, `/api/v1/namespaces/${encodeURIComponent(ns)}`)
      const org = orgOfLabels(n?.metadata?.labels)
      nsOrg.set(ns, { org, at: Date.now() })
      return org ?? PLATFORM_TENANT
    },
    audience: async (participants, roles) => {
      const k = getKeycloakAdmin()
      if (!k) return undefined
      const ps = roles ? participants.filter((p) => roles.includes(p.role)) : participants
      if (!ps.length) return undefined
      const ids = await Promise.all(ps.map(async (p) => {
        if (p.user) {
          const u = p.user.replace(/^oidc:/i, '')
          const hit = u.includes('@') ? await k.findUserByEmail(u.toLowerCase()) : await k.findUserByUsername(u)
          return hit?.id ? [hit.id] : []
        }
        if (p.group) return (await k.listGroupMembers(p.group.replace(/^\//, '')).catch(() => ({ members: [] }))).members.map((m) => m.id)
        return []
      }))
      const flat = [...new Set(ids.flat())]
      return flat.length ? flat : undefined
    },
    alerts: async (namespaces, startMs, endMs) => {
      const t = toolHeaders('prometheus')
      if (!t || !namespaces.length) return []
      const tenant = await metricsTenantOf(namespaces[0])
      if (!tenant) return []
      const sel = namespaces.map((n) => n.replace(/[^a-z0-9-]/g, '')).join('|')
      const q = new URLSearchParams({ query: `ALERTS{alertstate="firing",namespace=~"${sel}"}`, start: String(startMs / 1000), end: String(endMs / 1000), step: '15' })
      const res = await fetch(`${t.baseUrl}/api/v1/query_range?${q}`, { headers: withTenant(t.headers, tenant), signal: AbortSignal.timeout(20_000) }).catch(() => null)
      if (!res?.ok) {
        await res?.body?.cancel()
        return []
      }
      const body = (await res.json()) as { data?: { result?: Array<{ metric?: Record<string, string>; values?: Array<[number, string]> }> } }
      return (body.data?.result ?? []).filter((s) => s.metric?.alertname && s.values?.length).map((s) => ({
        alertname: s.metric!.alertname,
        ...(s.metric!.severity ? { severity: s.metric!.severity } : {}),
        firedAt: new Date(s.values![0][0] * 1000).toISOString(),
      }))
    },
    catalogue: async () => {
      const cm = await getJson<{ data?: Record<string, string> }>(token, CATALOGUE_PATH)
      const blast: Record<string, Blast> = {}
      const hypotheses: Record<string, string> = {}
      for (const v of Object.values(cm?.data ?? {})) {
        try {
          const parsed = JSON.parse(v)
          for (const e of Array.isArray(parsed) ? parsed : [parsed]) {
            if (typeof e?.id !== 'string') continue
            if (e.blast === 'low' || e.blast === 'medium' || e.blast === 'high') blast[e.id] = e.blast
            if (typeof e.hypothesis === 'string') hypotheses[e.id] = e.hypothesis
          }
        } catch { /* skip */ }
      }
      return { blast, hypotheses }
    },
    annotate: async (r) => {
      const t = toolHeaders('grafana')
      if (!t) return
      for (const a of annotationsFor(r)) {
        const res = await fetch(`${t.baseUrl}/api/annotations`, { method: 'POST', headers: { ...t.headers, 'content-type': 'application/json' }, body: JSON.stringify(a), signal: AbortSignal.timeout(10_000) }).catch(() => null)
        await res?.body?.cancel()
      }
    },
    issueState: async (item) => {
      if (item.tracker !== 'gitea') return undefined // Plane state sync arrives with a Plane read helper; the link stays.
      const m = /^([^/#\s]+)\/([^/#\s]+)#([0-9]+)$/.exec(item.ref)
      const t = toolHeaders('gitea')
      if (!m || !t) return undefined
      const res = await fetch(`${t.baseUrl}/api/v1/repos/${encodeURIComponent(m[1])}/${encodeURIComponent(m[2])}/issues/${m[3]}`, { headers: t.headers, signal: AbortSignal.timeout(10_000) }).catch(() => null)
      if (!res?.ok) {
        await res?.body?.cancel()
        return undefined
      }
      const issue = (await res.json()) as { state?: string }
      return issue.state === 'closed' ? 'closed' : issue.state === 'open' ? 'open' : undefined
    },
    now: Date.now,
    log: (m) => console.log(`[gamedays] ${m}`),
  }
}

/** Start the recorder; returns the stop function. Off without a ServiceAccount token. */
export function startGameDayRecorder(): () => void {
  if (env('ADHAR_GAMEDAYS_RECORDER_DISABLED') === 'true') {
    console.log('[gamedays] recorder disabled by environment')
    return () => {}
  }
  const token = getK8sServiceToken()
  if (!token) {
    console.log('[gamedays] no ServiceAccount token — game-day reports are not recorded')
    return () => {}
  }
  const recorder = new GameDayRecorder(liveDeps(token))
  let busy = false
  const run = () => {
    if (busy) return
    busy = true
    recorder.tick().catch((e) => console.warn('[gamedays] tick:', e instanceof Error ? e.message : e)).finally(() => (busy = false))
  }
  const timer = setInterval(run, TICK_MS)
  setTimeout(run, 5_000)
  console.log('[gamedays] recorder started (poll 60 s)')
  return () => clearInterval(timer)
}
