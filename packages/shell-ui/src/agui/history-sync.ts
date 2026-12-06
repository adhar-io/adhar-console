/**
 * Adhar AI conversation history — keeping the browser's copy and the server's
 * in step.
 *
 * The server (`/api/ai/threads`) is the durable, per-user record; localStorage
 * is the offline cache. The rules:
 *
 *   • Last writer wins, per thread, on the conversation's own `updatedAt`.
 *   • A local thread the server has never had is PUSHED, never dropped — the
 *     server being down, or the database missing, can never lose a thread.
 *   • A thread this browser saw on the server and the server no longer has was
 *     deleted elsewhere (another tab or device, or retention) and goes locally too.
 *   • A delete made while offline is remembered (a tombstone) and replayed.
 *   • The cache is per USER: when the server's history owner differs from the
 *     one the cache was synced with, someone else signed in on this browser,
 *     and the old cache is neither shown nor pushed into the new account.
 *
 * Everything that decides is a pure function here so it can be tested without
 * a browser; `syncHistory` does the I/O through an injected `HistoryIO`.
 */

export interface SyncThread {
  id: string
  updatedAt: string
}

export interface RemoteSummary {
  id: string
  updatedAt: string
}

/** What this browser remembers about its last sync. */
export interface SyncMeta {
  /** History owner the cache belongs to (server's opaque id), null before the first sync. */
  owner: string | null
  /** Ids known to have been on the server. */
  synced: string[]
  /** Ids deleted here that the server may still have. */
  tombstones: string[]
}

export const EMPTY_META: SyncMeta = { owner: null, synced: [], tombstones: [] }
const META_KEY = 'adhar.assist.threads.sync.v1'
/** Bound on the remembered id lists (well above the server's per-user cap). */
const META_IDS_MAX = 300

const t = (iso: string | undefined) => {
  const n = Date.parse(iso ?? '')
  return Number.isFinite(n) ? n : 0
}

export interface SyncPlan {
  /** Server copy is newer, or only the server has it: download. */
  fetch: string[]
  /** Local copy is newer, or only this browser has it: upload. */
  push: string[]
  /** Deleted elsewhere: remove from the local cache. */
  dropLocal: string[]
  /** Deleted here while the server could not be told: delete there now. */
  deleteRemote: string[]
}

/**
 * Decide what to move where. `max` bounds what is downloaded (the local cache
 * holds the newest `max` threads); uploads are never bounded by it, because a
 * thread that exists only here must reach the server before it can be evicted.
 */
export function planSync(local: SyncThread[], remote: RemoteSummary[], meta: SyncMeta, max: number): SyncPlan {
  const tomb = new Set(meta.tombstones)
  const synced = new Set(meta.synced)
  const L = new Map(local.filter((x) => !tomb.has(x.id)).map((x) => [x.id, x]))
  const R = new Map(remote.map((x) => [x.id, x]))
  const plan: SyncPlan = { fetch: [], push: [], dropLocal: [], deleteRemote: [] }

  for (const id of tomb) if (R.has(id)) plan.deleteRemote.push(id)

  for (const [id, l] of L) {
    const r = R.get(id)
    if (!r) {
      if (synced.has(id)) plan.dropLocal.push(id)
      else plan.push.push(id)
    } else if (t(l.updatedAt) > t(r.updatedAt)) {
      plan.push.push(id)
    }
  }

  // Downloads: the newest `max` of everything that will remain, server-newer only.
  const surviving = [
    ...[...L.values()].filter((l) => !plan.dropLocal.includes(l.id)).map((l) => ({ id: l.id, at: t(l.updatedAt) })),
    ...[...R.values()].filter((r) => !tomb.has(r.id) && !L.has(r.id)).map((r) => ({ id: r.id, at: t(r.updatedAt) })),
  ].sort((a, b) => b.at - a.at)
  for (const { id } of surviving.slice(0, max)) {
    const r = R.get(id)
    if (!r || tomb.has(id)) continue
    const l = L.get(id)
    if (!l || t(r.updatedAt) > t(l.updatedAt)) plan.fetch.push(id)
  }
  return plan
}

/**
 * Fold a sync's outcome into the CURRENT history (which may have changed while
 * the sync was in flight): downloaded threads replace older local copies,
 * deleted-elsewhere ones go, newest first, capped at `max`.
 */
export function applySync<T extends SyncThread>(current: T[], fetched: T[], dropLocal: string[], max: number): T[] {
  const byId = new Map(current.map((x) => [x.id, x]))
  for (const id of dropLocal) byId.delete(id)
  for (const f of fetched) {
    const have = byId.get(f.id)
    if (!have || t(f.updatedAt) >= t(have.updatedAt)) byId.set(f.id, f)
  }
  return [...byId.values()].sort((a, b) => t(b.updatedAt) - t(a.updatedAt)).slice(0, max)
}

/** Whether the local cache belongs to the user the server says is signed in. */
export function ownerDecision(cached: string | null, server: string): 'adopt' | 'same' | 'switch' {
  if (!cached) return 'adopt'
  return cached === server ? 'same' : 'switch'
}

const capIds = (ids: Iterable<string>) => [...new Set(ids)].slice(-META_IDS_MAX)

export function markSynced(meta: SyncMeta, ids: string[]): SyncMeta {
  return { ...meta, synced: capIds([...meta.synced, ...ids]) }
}

export function addTombstones(meta: SyncMeta, ids: string[]): SyncMeta {
  return { ...meta, tombstones: capIds([...meta.tombstones, ...ids]), synced: meta.synced.filter((id) => !ids.includes(id)) }
}

export function clearTombstones(meta: SyncMeta, ids: string[]): SyncMeta {
  return { ...meta, tombstones: meta.tombstones.filter((id) => !ids.includes(id)) }
}

/* ─────────────────────────── I/O ─────────────────────────── */

export interface HistoryIO<T> {
  list(): Promise<{ owner: string; threads: RemoteSummary[] } | null>
  get(id: string): Promise<T | null>
  put(thread: T): Promise<boolean>
  del(id: string): Promise<boolean>
}

export interface SyncOutcome<T> {
  fetched: T[]
  dropLocal: string[]
  meta: SyncMeta
  /** Someone else's cache was found and must be replaced, not merged. */
  switched: boolean
}

/**
 * One round trip with the server. Null when the server cannot keep history —
 * the caller changes nothing and the local copy stands.
 */
export async function syncHistory<T extends SyncThread>(
  local: T[],
  meta: SyncMeta,
  io: HistoryIO<T>,
  max: number,
): Promise<SyncOutcome<T> | null> {
  const remote = await io.list()
  if (!remote) return null

  const who = ownerDecision(meta.owner, remote.owner)
  let m: SyncMeta = who === 'switch' ? { ...EMPTY_META, owner: remote.owner } : { ...meta, owner: remote.owner }
  // A different user's cache is not merged into this account — nor shown.
  const mine = who === 'switch' ? [] : local
  const plan = planSync(mine, remote.threads, m, max)

  const done: string[] = []
  for (const id of plan.deleteRemote) if (await io.del(id)) done.push(id)
  m = clearTombstones(m, done)
  // Tombstones the server never had need no replay either.
  m = clearTombstones(m, m.tombstones.filter((id) => !remote.threads.some((r) => r.id === id)))

  const byId = new Map(mine.map((x) => [x.id, x]))
  const pushed: string[] = []
  for (const id of plan.push) {
    const th = byId.get(id)
    if (th && (await io.put(th))) pushed.push(id)
  }
  const fetched: T[] = []
  for (const id of plan.fetch) {
    const th = await io.get(id)
    if (th) fetched.push(th)
  }
  const deleted = new Set([...plan.deleteRemote, ...m.tombstones])
  m = markSynced(m, [...remote.threads.map((r) => r.id).filter((id) => !deleted.has(id)), ...pushed])
  m = { ...m, synced: m.synced.filter((id) => !plan.dropLocal.includes(id)) }
  return { fetched, dropLocal: who === 'switch' ? local.map((x) => x.id) : plan.dropLocal, meta: m, switched: who === 'switch' }
}

export function loadSyncMeta(): SyncMeta {
  try {
    const raw = globalThis.localStorage?.getItem(META_KEY)
    if (!raw) return { ...EMPTY_META }
    const v = JSON.parse(raw) as Partial<SyncMeta>
    return {
      owner: typeof v.owner === 'string' ? v.owner : null,
      synced: Array.isArray(v.synced) ? v.synced.filter((x): x is string => typeof x === 'string') : [],
      tombstones: Array.isArray(v.tombstones) ? v.tombstones.filter((x): x is string => typeof x === 'string') : [],
    }
  } catch {
    return { ...EMPTY_META }
  }
}

export function saveSyncMeta(meta: SyncMeta): void {
  try {
    globalThis.localStorage?.setItem(META_KEY, JSON.stringify(meta))
  } catch {
    // quota / private mode
  }
}
