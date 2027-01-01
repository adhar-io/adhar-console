import { env } from '@adhar/utils'
import { apiServerFetch, DEFAULT_CLUSTER_ALIASES, originOk, resolveClusterBase, resolveIdentity, type K8sIdentity } from './k8s/gateway.ts'
import { getRequestUser } from './request-user.ts'
import { proxyToolRequest } from './proxy.ts'
import { onAuditWrite, openStore } from './workspace/store.ts'
import { NOTIFICATION_KIND, type NotificationDoc } from './notify.ts'
import { subscribeFlows } from './flows/subscribe.ts'
import { flowsStats } from './flows/hub.ts'

/**
 * `/api/live` — ONE multiplexed WebSocket per browser tab that replaces
 * client-side polling with server push.
 *
 * Topics (client `{op:'sub', id, topic, params}` → server events tagged `id`):
 *
 *   k8s            list + **watch** a resource with the caller's own token
 *                  (RBAC intact). Emits `resync` (full list) then `ADDED` /
 *                  `MODIFIED` / `DELETED` deltas; relists on 410 Gone; retries
 *                  with backoff. One apiserver watch per subscription instead
 *                  of one HTTP stream per list per tab.
 *   poll           server-side change detection for pull-only backends
 *                  (Prometheus, Tempo, Harbor, Gitea …): the BFF fetches the
 *                  proxied tool path on an interval, hashes the body and only
 *                  pushes `changed` (with the body) when it differs. `{start}`
 *                  / `{end}` placeholders in the path slide with `windowMs`,
 *                  so range queries stay "now"-relative. De-duplicated per
 *                  user+path across subscriptions.
 *   notifications  pushes `invalidate` when the tenant's newest notification
 *                  changes (DB checked every few seconds, server side).
 *   audit          pushes `invalidate` when this replica writes an audit event
 *                  for the tenant — in-process, no DB polling. (Another
 *                  replica's writes reach the page through its 60s fallback.)
 *   flows          live network traffic for the Service map: ONE shared
 *                  Hubble Relay `GetFlows(follow)` stream per process,
 *                  aggregated into rolling 1-second buckets; each subscriber
 *                  gets a compact `frame` every ~1.5 s with only the
 *                  namespaces it may `list pods` in (flows/hub.ts). Emits
 *                  `status` with `unavailable` when no relay is configured,
 *                  so the page falls back to metrics.
 *
 * Auth: session cookie (same as every API), origin-checked; a subscription
 * never sees more than the user could fetch themselves. Heartbeat every 25 s;
 * everything is torn down when the socket closes.
 */

type Json = Record<string, unknown>

interface SubHandle {
  stop(): void
}

const HEARTBEAT_MS = 25_000
// Server-side polls are the last resort for pull-only backends: once a
// minute at most, shared per user + path across every tab.
const POLL_MIN_MS = 60_000
const POLL_MAX_MS = 300_000
const NOTIF_CHECK_MS = 4_000
const MAX_SUBS = 200
/** How long the first byte of a list may take before the watch loop retries. */
const LIST_HEADERS_TIMEOUT_MS = 30_000
/**
 * The same ceiling for the very first list of a watch, while a page is waiting
 * on it with nothing to show. A pooled connection that died while idle is the
 * usual reason a first list hangs; giving up on it quickly and going again on
 * a new connection costs seconds instead of the half minute above.
 */
const FIRST_LIST_HEADERS_TIMEOUT_MS = 8_000

export async function handleLive(req: Request): Promise<Response> {
  if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
    return new Response('Expected WebSocket upgrade', { status: 426 })
  }
  if (!originOk(req)) return new Response('Origin not allowed', { status: 403 })
  // Read everything needed off the request BEFORE upgrading: once
  // `Deno.upgradeWebSocket` has taken the connection, touching the request's
  // headers throws `Request closed` and the upgrade never completes.
  const cookie = req.headers.get('cookie') ?? ''
  const origin = new URL(req.url).origin
  const id = await resolveIdentity(req)
  const session = await getRequestUser(req)
  // Local dev: the demo session lives in the browser only, so the BFF never
  // sees a cookie here. When the gateway has already granted the local-dev
  // identity (ADHAR_DEV_CLUSTER_AUTH, laptop only — see devClusterIdentity),
  // the live hub answers under it too; otherwise every laptop showed
  // "Reconnecting" forever while polling quietly did the work.
  const auth = session ?? (id?.user.id === 'local-dev' ? { user: id.user, activeTenant: 'default' } : null)
  if (!id || !auth) return new Response('Unauthorized', { status: 401 })

  const { socket, response } = Deno.upgradeWebSocket(req)
  const subs = new Map<string, SubHandle>()
  let closed = false

  const send = (msg: Json) => {
    if (closed || socket.readyState !== WebSocket.OPEN) return
    try {
      socket.send(JSON.stringify(msg))
    } catch {
      // socket went away between checks
    }
  }

  const heartbeat = setInterval(() => send({ op: 'ping', t: Date.now() }), HEARTBEAT_MS)

  socket.onmessage = (ev) => {
    let msg: Json
    try {
      msg = JSON.parse(String(ev.data)) as Json
    } catch {
      return
    }
    const op = msg.op
    if (op === 'ping') return send({ op: 'pong', t: msg.t })
    if (op === 'pong') return
    const sid = typeof msg.id === 'string' ? msg.id : ''
    if (op === 'unsub') {
      subs.get(sid)?.stop()
      subs.delete(sid)
      return
    }
    if (op !== 'sub' || !sid) return
    if (subs.size >= MAX_SUBS) return send({ op: 'error', id: sid, message: 'too many subscriptions' })
    subs.get(sid)?.stop()
    const params = (msg.params ?? {}) as Json
    try {
      switch (msg.topic) {
        case 'k8s':
          subs.set(sid, watchK8s(sid, id, params, send))
          break
        case 'poll':
          subs.set(sid, pollTool(sid, { cookie, origin }, params, send))
          break
        case 'notifications':
          subs.set(sid, watchNotifications(sid, auth.activeTenant, auth.user.id, send))
          break
        case 'flows':
          subs.set(sid, subscribeFlows(sid, id, params, send))
          break
        case 'audit': {
          // The push only says "something changed"; the refetch it triggers
          // goes through the permission-gated audit API.
          const off = onAuditWrite(auth.activeTenant, (at) => send({ op: 'invalidate', id: sid, reason: 'audit-written', at }))
          subs.set(sid, { stop: off })
          break
        }
        default:
          send({ op: 'error', id: sid, message: `unknown topic ${String(msg.topic)}` })
      }
    } catch (e) {
      send({ op: 'error', id: sid, message: e instanceof Error ? e.message : String(e) })
    }
  }

  const teardown = () => {
    closed = true
    clearInterval(heartbeat)
    for (const s of subs.values()) s.stop()
    subs.clear()
  }
  socket.onclose = teardown
  socket.onerror = teardown
  socket.onopen = () => send({ op: 'hello', user: id.user.id, t: Date.now() })

  // Never touch the upgrade response, and never return anything else once
  // upgraded. Its headers are immutable, so appending a refreshed session
  // cookie threw; the handler then answered 500 instead of the upgrade, Deno
  // logged "Upgrade response was not returned from callback" and its listener
  // stopped accepting connections while the process lived on — the Gateway
  // served "upstream connect error … Connection refused" until the liveness
  // probe killed the pod (2026-10-26; reproduced on Deno 2.1.4). Dropping the
  // cookie loses nothing: a refresh keeps the session's server-side row and id
  // (sessionFromTokens), and the next plain request re-issues the cookie.
  return response
}

/* ─────────── k8s: list + watch with the user's token ─────────── */

/**
 * Shared apiserver watches.
 *
 * Every component that wants live data subscribes to the GVR it cares about,
 * and a busy page can easily ask for the same one a dozen times — the overview
 * alone reads pods, deployments and events from several panels at once. One
 * apiserver watch per *subscription* would multiply that across every open tab
 * and is what makes a push architecture fall over under load.
 *
 * So identical subscriptions share a single upstream watch, exactly as the
 * `poll` topic already shares its upstream fetches. The watcher keeps the
 * current object set in memory, which means a late joiner is served a `resync`
 * from cache **immediately** rather than waiting on a fresh list — the reason
 * a second panel opening the same resource now renders instantly.
 *
 * The cache key includes the user id: two users have different RBAC, and a
 * shared watch must never hand one user objects the apiserver would have
 * refused them.
 */
interface K8sWatcher {
  subscribers: Set<(m: Json) => void>
  /** Current object set, keyed by uid (or namespace/name), for instant resync. */
  items: Map<string, unknown>
  resourceVersion: string
  /** True once the first list has landed — before that there is nothing to replay. */
  ready: boolean
  /** Sticky fatal error (401/403/404): replayed to late joiners instead of a resync. */
  fatal?: Json
  stop(): void
}

const k8sWatchers = new Map<string, K8sWatcher>()

interface KubeObj {
  metadata?: { uid?: string; namespace?: string; name?: string; resourceVersion?: string }
  code?: number
}

function objKey(o: KubeObj): string {
  return o.metadata?.uid ?? `${o.metadata?.namespace ?? ''}/${o.metadata?.name ?? ''}`
}

function watchK8s(sid: string, id: K8sIdentity, params: Json, send: (m: Json) => void): SubHandle {
  const group = String(params.group ?? '')
  const version = String(params.version ?? 'v1')
  const resource = String(params.resource ?? '')
  const namespace = params.namespace ? String(params.namespace) : ''
  const labelSelector = params.labelSelector ? String(params.labelSelector) : ''
  const fieldSelector = params.fieldSelector ? String(params.fieldSelector) : ''
  // Every alias of the default cluster ('local', 'in-cluster', '') is one
  // cluster: normalise so they share a single upstream watch.
  const rawCluster = params.cluster ? String(params.cluster) : undefined
  const cluster = rawCluster && !DEFAULT_CLUSTER_ALIASES.has(rawCluster) ? rawCluster : undefined
  if (!resource) throw new Error('resource required')
  if (resolveClusterBase(cluster) === null) throw new Error(`unknown cluster ${cluster}`)

  const root = group ? `/apis/${group}/${version}` : `/api/${version}`
  const path = `${root}${namespace ? `/namespaces/${encodeURIComponent(namespace)}` : ''}/${resource}`
  const base = new URLSearchParams()
  if (labelSelector) base.set('labelSelector', labelSelector)
  if (fieldSelector) base.set('fieldSelector', fieldSelector)

  const key = `${id.user.id}|${cluster ?? ''}|${path}|${labelSelector}|${fieldSelector}`
  const deliver = (m: Json) => send({ ...m, id: sid })

  let watcher = k8sWatchers.get(key)
  if (!watcher) {
    const ac = new AbortController()
    let stopped = false
    const w: K8sWatcher = {
      subscribers: new Set(),
      items: new Map(),
      resourceVersion: '',
      ready: false,
      stop() {
        stopped = true
        ac.abort()
        // Only its own entry: a later watch may already hold this key.
        if (k8sWatchers.get(key) === w) k8sWatchers.delete(key)
      },
    }
    const fanout = (m: Json) => {
      for (const s of w.subscribers) s(m)
    }

    // Register this subscriber BEFORE the watch loop starts. The loop's first
    // action is an awaited fetch, so in practice registration always wins — but
    // relying on that is relying on an implementation detail of when a promise
    // yields. Doing it in this order means the opening `resync` cannot be
    // fanned out to an empty subscriber set and lost.
    w.subscribers.add(deliver)
    k8sWatchers.set(key, w)

    ;(async () => {
      let backoff = 1000
      let firstList = true
      while (!stopped) {
        try {
          // 1. list → resync snapshot, paged so large lists (cluster-wide
          // events, pods) arrive whole rather than cut off at one page.
          const items: KubeObj[] = []
          let rv = ''
          let cont = ''
          let failed = false
          for (let page = 0; page < 50; page++) {
            const lq = new URLSearchParams(base)
            lq.set('limit', '2000')
            if (cont) lq.set('continue', cont)
            // A ceiling on the wait for the apiserver to START answering.
            // Passing our own signal opts out of the gateway's default one, so
            // without this a list on a dead pooled connection never returned:
            // nothing was fanned out, `ready` stayed false, and the page sat
            // on its loading state until the user left and came back (which
            // stopped this watcher and started a fresh one). The body is not
            // timed — a large list may take a while to stream.
            const headers = new AbortController()
            const headersTimer = setTimeout(
              () => headers.abort(new DOMException('the cluster did not answer in time', 'TimeoutError')),
              firstList ? FIRST_LIST_HEADERS_TIMEOUT_MS : LIST_HEADERS_TIMEOUT_MS,
            )
            firstList = false
            let list: Response
            try {
              list = await apiServerFetch(id, path, {
                search: `?${lq}`,
                signal: AbortSignal.any([ac.signal, headers.signal]),
                cluster,
              })
            } finally {
              clearTimeout(headersTimer)
            }
            if (!list.ok) {
              // An expired continue token: start the list over.
              if (list.status === 410 && cont) {
                items.length = 0
                cont = ''
                continue
              }
              const body = await list.text().catch(() => '')
              const msg: Json = {
                op: 'error',
                status: list.status,
                message: body.slice(0, 300) || `list failed (${list.status})`,
              }
              // 401/403/404 will not fix themselves by retrying: the user lacks
              // access, or the CRD is not installed. Remember it so later
              // subscribers get the same honest answer without another round trip.
              if (list.status === 401 || list.status === 403 || list.status === 404) {
                w.fatal = msg
                w.ready = true
                fanout(msg)
                return
              }
              fanout(msg)
              failed = true
              break
            }
            const body = (await list.json()) as { items?: KubeObj[]; metadata?: { resourceVersion?: string; continue?: string } }
            items.push(...(body.items ?? []))
            rv = body.metadata?.resourceVersion ?? rv
            cont = body.metadata?.continue ?? ''
            if (!cont) break
          }
          if (failed) throw new Error('list failed')
          w.items = new Map(items.map((it) => [objKey(it), it]))
          w.resourceVersion = rv
          w.ready = true
          w.fatal = undefined
          fanout({ op: 'resync', items, resourceVersion: w.resourceVersion })
          backoff = 1000

          // 2. watch from that resourceVersion
          const wq = new URLSearchParams(base)
          wq.set('watch', '1')
          wq.set('allowWatchBookmarks', 'true')
          if (w.resourceVersion) wq.set('resourceVersion', w.resourceVersion)
          const res = await apiServerFetch(id, path, { search: `?${wq}`, signal: ac.signal, cluster })
          if (!res.ok || !res.body) {
            if (res.status === 410) continue // relist
            throw new Error(`watch ${res.status}`)
          }
          const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
          let buf = ''
          for (;;) {
            const { value, done } = await reader.read()
            if (done || stopped) break
            buf += value
            let nl: number
            while ((nl = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, nl).trim()
              buf = buf.slice(nl + 1)
              if (!line) continue
              let ev: { type?: string; object?: KubeObj }
              try {
                ev = JSON.parse(line)
              } catch {
                continue
              }
              if (ev.type === 'ERROR') {
                if (ev.object?.code === 410) w.resourceVersion = ''
                throw new Error('watch stream error')
              }
              if (ev.object?.metadata?.resourceVersion) {
                w.resourceVersion = ev.object.metadata.resourceVersion
              }
              if (ev.type === 'BOOKMARK') continue
              // Keep the shared snapshot current so the next subscriber to
              // arrive sees the same state this one just saw.
              if (ev.object) {
                const k = objKey(ev.object)
                if (ev.type === 'DELETED') w.items.delete(k)
                else w.items.set(k, ev.object)
              }
              fanout({ op: 'event', type: ev.type, object: ev.object })
            }
          }
          // clean close (server timeout) → loop relists immediately
        } catch (e) {
          if (stopped || ac.signal.aborted) return
          const message = e instanceof Error ? e.message : String(e)
          fanout({ op: 'status', state: 'reconnecting', message })
          // Nothing has ever loaded and it has failed twice: say so, so the
          // page shows an error with a retry instead of loading forever. The
          // loop keeps trying, and a later `resync` clears the error.
          if (!w.ready && backoff > 1000) fanout({ op: 'error', status: 504, message: message || 'the cluster did not answer' })
          await new Promise((r) => setTimeout(r, backoff))
          backoff = Math.min(backoff * 2, 15_000)
        }
      }
    })()

    watcher = w
  } else {
    // Joining a watch that already exists.
    watcher.subscribers.add(deliver)
    if (watcher.ready) {
      // Replay the cached state straight away, so a panel opening onto an
      // already-watched resource paints with no round trip at all.
      if (watcher.fatal) deliver(watcher.fatal)
      else {
        deliver({
          op: 'resync',
          items: Array.from(watcher.items.values()),
          resourceVersion: watcher.resourceVersion,
        })
      }
    }
    // Not ready yet: the in-flight list's `resync` will fan out to this
    // subscriber along with everyone else.
  }

  const w = watcher
  let left = false
  return {
    stop() {
      if (left) return
      left = true
      w.subscribers.delete(deliver)
      if (w.subscribers.size === 0) w.stop()
    },
  }
}

/* ─────────── poll: server-side change detection for pull-only tools ─────────── */

interface PollCtx {
  cookie: string
  origin: string
}

/** Shared upstream pollers, keyed per user cookie + tool + path + interval. */
const pollers = new Map<string, { subscribers: Set<(m: Json) => void>; stop(): void; last?: { hash: string; body: unknown } }>()

function fnv(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16)
}

function pollTool(sid: string, ctx: PollCtx, params: Json, send: (m: Json) => void): SubHandle {
  const tool = String(params.tool ?? '')
  const rawPath = String(params.path ?? '')
  const intervalMs = Math.min(POLL_MAX_MS, Math.max(POLL_MIN_MS, Number(params.intervalMs ?? POLL_MIN_MS) || POLL_MIN_MS))
  const windowMs = Number(params.windowMs ?? 0) || 0
  if (!tool || !rawPath) throw new Error('tool and path required')
  if (!/^[a-z0-9-]+$/.test(tool)) throw new Error('bad tool')

  const key = `${fnv(ctx.cookie)}|${tool}|${rawPath}|${intervalMs}|${windowMs}`
  // `hashOnly` subscribers only want the change signal — don't ship the body.
  const hashOnly = params.hashOnly === true
  const deliver = (m: Json) => send(hashOnly && 'body' in m ? { ...m, body: undefined, id: sid } : { ...m, id: sid })
  let entry = pollers.get(key)
  if (!entry) {
    const subscribers = new Set<(m: Json) => void>()
    let inflight = false
    const e = { subscribers, last: undefined as { hash: string; body: unknown } | undefined, stop() {} }
    const tick = async () => {
      if (inflight) return
      inflight = true
      try {
        const now = Date.now()
        const path = rawPath
          .replace(/\{start\}/g, encodeURIComponent(new Date(now - windowMs).toISOString()))
          .replace(/\{end\}/g, encodeURIComponent(new Date(now).toISOString()))
        const splat = path.replace(/^\//, '')
        const req = new Request(`${ctx.origin}/api/svc/${tool}/${splat}`, {
          headers: { cookie: ctx.cookie, accept: 'application/json', origin: ctx.origin },
        })
        const res = await proxyToolRequest(req, tool, splat.split('?')[0])
        const text = await res.text()
        if (!res.ok) {
          for (const s of subscribers) s({ op: 'error', status: res.status, message: text.slice(0, 300) })
          return
        }
        const hash = fnv(text)
        if (e.last?.hash === hash) return
        let body: unknown = text
        try {
          body = JSON.parse(text)
        } catch {
          // non-JSON tool response — ship as text
        }
        e.last = { hash, body }
        for (const s of subscribers) s({ op: 'changed', body, hash, at: now })
      } catch (err) {
        for (const s of subscribers) s({ op: 'error', message: err instanceof Error ? err.message : String(err) })
      } finally {
        inflight = false
      }
    }
    const timer = setInterval(() => void tick(), intervalMs)
    e.stop = () => {
      clearInterval(timer)
      pollers.delete(key)
    }
    void tick()
    entry = e
    pollers.set(key, e)
  } else if (entry.last) {
    // Late joiner gets the current snapshot immediately.
    deliver({ op: 'changed', body: entry.last.body, hash: entry.last.hash, at: Date.now() })
  }
  entry.subscribers.add(deliver)
  const e = entry
  return {
    stop() {
      e.subscribers.delete(deliver)
      if (e.subscribers.size === 0) e.stop()
    },
  }
}

/* ─────────── notifications: DB change detection ─────────── */

/**
 * One DB check per tenant, however many sockets are listening: every tab used
 * to run its own query every few seconds. The check stops with its last
 * subscriber.
 */
const notifWatchers = new Map<string, { subscribers: Set<(m: Json) => void>; stop(): void }>()

function watchNotifications(sid: string, tenant: string, userId: string, send: (m: Json) => void): SubHandle {
  void userId
  const deliver = (m: Json) => send({ ...m, id: sid })
  let w = notifWatchers.get(tenant)
  if (!w) {
    const subscribers = new Set<(m: Json) => void>()
    let lastAt = ''
    let lastCount = -1
    let inflight = false
    const tick = async () => {
      if (inflight) return
      inflight = true
      try {
        const store = await openStore(tenant)
        if (!store) return
        const page = await store.query<NotificationDoc>(NOTIFICATION_KIND, { sort: { path: 'at', direction: 'desc' }, limit: 1, offset: 0 })
        const at = page.items[0]?.data.at ?? ''
        if (lastCount === -1) {
          lastAt = at
          lastCount = page.total
          return
        }
        if (at !== lastAt || page.total !== lastCount) {
          lastAt = at
          lastCount = page.total
          for (const s of subscribers) s({ op: 'invalidate', reason: 'notifications-changed', at })
        }
      } catch {
        // DB hiccup — try next tick
      } finally {
        inflight = false
      }
    }
    const timer = setInterval(() => void tick(), NOTIF_CHECK_MS)
    void tick()
    w = {
      subscribers,
      stop() {
        clearInterval(timer)
        notifWatchers.delete(tenant)
      },
    }
    notifWatchers.set(tenant, w)
  }
  w.subscribers.add(deliver)
  const entry = w
  return {
    stop() {
      entry.subscribers.delete(deliver)
      if (entry.subscribers.size === 0) entry.stop()
    },
  }
}

/** Exposed for diagnostics (`/api/live` is WS-only; this reports hub load). */
export function liveStats(): {
  pollers: number
  watches: number
  watchSubscribers: number
  notificationChecks: number
  flows: ReturnType<typeof flowsStats>
} {
  let watchSubscribers = 0
  for (const w of k8sWatchers.values()) watchSubscribers += w.subscribers.size
  return { pollers: pollers.size, watches: k8sWatchers.size, watchSubscribers, notificationChecks: notifWatchers.size, flows: flowsStats() }
}

// Keep `env` referenced for future tunables without unused-import churn.
void env
