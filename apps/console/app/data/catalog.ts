import { useEffect, useMemo } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type SourceStatus, useLiveCatalog } from './catalog-live.ts'
import { pruneStaleScaffolded } from './catalog-app-delete-model.ts'
import { useDescriptorOverlay } from './catalog-descriptor-io.ts'
import { teamCatalog } from './catalog-ownership.ts'
import { useCatalogScope } from './catalog-ownership-io.ts'

/**
 * Backstage-style Service Catalog.
 *
 * Every asset the org cares about is an `Entity` — Components (services,
 * websites, libraries), APIs, Resources (databases, queues, buckets),
 * Systems, Domains, Groups, and Users. Entities reference each other to form
 * the full software graph: a Component owns APIs, depends on Resources,
 * belongs to a System, and is owned by a Group.
 *
 * Entities come from live sources (cluster + Gitea, `catalog-live.ts`) merged
 * with the ones a user explicitly registered. There is no sample/seed
 * catalog: an empty platform shows an empty catalog.
 */

export type EntityKind = 'Component' | 'API' | 'Resource' | 'System' | 'Domain' | 'Group' | 'User'

export type ComponentType = 'service' | 'website' | 'library' | 'mobile-app' | 'documentation'
export type ApiType = 'openapi' | 'asyncapi' | 'graphql' | 'grpc' | 'trpc'
export type ResourceType =
  | 'database'
  | 'cache'
  | 'queue'
  | 'topic'
  | 'bucket'
  | 'cdn'
  | 'cluster'
  | 's3-bucket'

export type Lifecycle = 'production' | 'staging' | 'experimental' | 'deprecated'

export interface Link {
  url: string
  title: string
  icon?: 'docs' | 'dashboard' | 'repo' | 'runbook' | 'chat' | 'on-call'
}

export interface EntityMetadata {
  /** Stable kebab-case identifier — unique within the kind+namespace. */
  name: string
  /** Short namespace — defaults to "default". Aligns with Backstage convention. */
  namespace?: string
  /** Human title (free-form). */
  title?: string
  /** Markdown-friendly short description. */
  description?: string
  tags?: string[]
  links?: Link[]
  /**
   * Raw annotations carried through from the source (`adhar.io/*`,
   * `backstage.io/*`, `app.kubernetes.io/*`). Drives version / techdocs reads in
   * the catalog UI. Forwarded from live k8s objects and catalog-info.yaml.
   */
  annotations?: Record<string, string>
  /** ISO timestamp; bumped by the catalog on every save. */
  updatedAt?: string
  createdAt?: string
}

export interface EntitySpec {
  type?: ComponentType | ApiType | ResourceType
  lifecycle?: Lifecycle
  /** "group:platform" or just "platform" — references a Group entity. */
  owner?: string
  /** "system:billing" — references a System entity. */
  system?: string
  /** "domain:commerce" — references a Domain entity. */
  domain?: string
  /** Refs to API entities provided by this Component. */
  providesApis?: string[]
  /** Refs to API entities this Component consumes. */
  consumesApis?: string[]
  /** Refs to other Components / Resources this entity depends on. */
  dependsOn?: string[]
  /** APIs reference the Component that defines them. */
  definition?: string
  /** Resources may reference the underlying provider. */
  provider?: string
  /** Group: parent group ref. */
  parent?: string
  /** Group: list of `user:` refs. */
  members?: string[]
  /** User: full name + email. */
  email?: string
}

/** Where an entity came from — drives the source badge in the UI. */
export type EntityOrigin = 'live' | 'registered' | 'seed'

export interface Entity {
  apiVersion: 'backstage.io/v1alpha1'
  kind: EntityKind
  metadata: EntityMetadata
  spec: EntitySpec
  /** Non-schema hint: how this entity entered the catalog. Absent = seed. */
  origin?: EntityOrigin
  /** The platform project it belongs to; its teams own it (catalog-ownership.ts). Absent = nothing on the platform says. */
  project?: string
}

export type EntityRef = `${string}:${string}` | `${string}:${string}/${string}`



/* ─────────── persistence (user-registered / manual entities only) ─────────── */

/**
 * The store now holds ONLY the entities a user explicitly registered through the
 * UI. Live entities are derived fresh from the cluster / Gitea (see
 * `catalog-live.ts`) and never persisted; there is no seed fallback. A new storage key is used so any legacy full-catalog blob under the old
 * key is ignored rather than resurrected as the primary source.
 */
const REGISTERED_KEY = 'adhar.catalog.registered'

function readStore(): Entity[] {
  if (typeof localStorage === 'undefined') return []
  try {
    const raw = localStorage.getItem(REGISTERED_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as Entity[]
    return Array.isArray(parsed) ? parsed.map((e) => ({ ...e, origin: 'registered' as const })) : []
  } catch {
    return []
  }
}
function writeStore(entities: Entity[]): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(REGISTERED_KEY, JSON.stringify(entities))
  } catch {
    /* quota — ignore */
  }
}

function delay(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms))
}

async function fetchRegistered(): Promise<Entity[]> {
  await delay(40)
  return readStore()
}

async function persistEntity(next: Entity): Promise<Entity> {
  await delay(160)
  const list = readStore()
  const idx = list.findIndex(
    (e) =>
      e.kind === next.kind &&
      (e.metadata.namespace ?? 'default') === (next.metadata.namespace ?? 'default') &&
      e.metadata.name === next.metadata.name,
  )
  const stamped: Entity = {
    ...next,
    origin: 'registered',
    metadata: { ...next.metadata, updatedAt: new Date().toISOString() },
  }
  const updated = idx >= 0 ? list.with(idx, stamped) : [stamped, ...list]
  writeStore(updated)
  return stamped
}

/* ─────────── merge helpers ─────────── */

function entityKey(e: Entity): string {
  return `${e.kind}|${e.metadata.namespace ?? 'default'}|${e.metadata.name}`
}

/**
 * Merge entity lists by identity, first-writer-wins. Callers order sources by
 * precedence: registered (user intent) → live (cluster truth) → seed (fallback).
 */
export function mergeCatalogs(...lists: Entity[][]): Entity[] {
  const byKey = new Map<string, Entity>()
  for (const list of lists) {
    for (const e of list) {
      const k = entityKey(e)
      const had = byKey.get(k)
      if (!had) byKey.set(k, e)
      // A registered entry describes the service; which project it is in is the platform's to say.
      else if (!had.project && e.project) byKey.set(k, { ...had, project: e.project })
    }
  }
  return Array.from(byKey.values())
}

/* ─────────── React Query ─────────── */

const REGISTERED_QUERY_KEY = ['catalog', 'registered'] as const

/** Just the user-registered entities from the local store. */
export function useRegisteredEntities() {
  return useQuery<Entity[]>({
    queryKey: REGISTERED_QUERY_KEY,
    queryFn: fetchRegistered,
    staleTime: 60_000,
    placeholderData: [],
  })
}

export function useRegisterEntity() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: persistEntity,
    onMutate: async (next) => {
      await qc.cancelQueries({ queryKey: REGISTERED_QUERY_KEY })
      const prev = qc.getQueryData<Entity[]>(REGISTERED_QUERY_KEY)
      const optimistic = mergeEntity(prev ?? [], { ...next, origin: 'registered' })
      qc.setQueryData<Entity[]>(REGISTERED_QUERY_KEY, optimistic)
      return { prev }
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(REGISTERED_QUERY_KEY, ctx.prev)
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: REGISTERED_QUERY_KEY })
    },
  })
}

/** Drop a registered entity from the local store. */
function removeEntity(target: Pick<Entity, 'kind' | 'metadata'>): void {
  const same = (e: Entity) =>
    e.kind === target.kind &&
    (e.metadata.namespace ?? 'default') === (target.metadata.namespace ?? 'default') &&
    e.metadata.name === target.metadata.name
  writeStore(readStore().filter((e) => !same(e)))
}

export function useUnregisterEntity() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (target: Pick<Entity, 'kind' | 'metadata'>) => {
      removeEntity(target)
    },
    onSettled: () => {
      // Registered, live and deployment queries all share the `catalog` prefix.
      qc.invalidateQueries({ queryKey: ['catalog'] })
    },
  })
}

function mergeEntity(list: Entity[], next: Entity): Entity[] {
  const idx = list.findIndex(
    (e) =>
      e.kind === next.kind &&
      (e.metadata.namespace ?? 'default') === (next.metadata.namespace ?? 'default') &&
      e.metadata.name === next.metadata.name,
  )
  return idx >= 0 ? list.with(idx, next) : [next, ...list]
}

/* ─────────── composed catalog (registered + live, seed fallback) ─────────── */

export interface CatalogResult {
  /** The merged entity list the UI renders. */
  data: Entity[]
  /** True only when there is nothing to show yet. */
  isLoading: boolean
  /** True while sources refresh behind data that is already on screen. */
  refreshing: boolean
  /** Per-source health so the UI can render honest banners. */
  sources: SourceStatus[]
  /** True when live cluster/tool data is present (registered-only counts too). */
  live: boolean
  /**
   * True when loading finished and there is nothing to show — no live entity
   * and nothing registered. The catalog is then empty (never sample data).
   */
  offline: boolean
  /** The team the list is narrowed to; '' = the whole organisation. */
  team: string
  /** Services of the organisation other teams own (not in `data`). */
  otherTeams: number
  /** Services of the organisation no team owns (not in `data` while a team is selected). */
  unowned: Entity[]
}

/**
 * Primary catalog hook: the services of the organisation and team chosen in
 * the switcher, and only those (catalog-ownership.ts). Prefers live data (cluster + Gitea) merged with the
 * user's registered entities, each Gitea-backed one with its repository's
 * `catalog-info.yaml` overlaid. There is no sample
 * fallback: with nothing live and nothing registered the catalog is empty and
 * `offline` is set so the page can say why.
 */
export function useCatalog(): CatalogResult {
  const registeredQ = useRegisteredEntities()
  const scope = useCatalogScope()
  const liveCatalog = useLiveCatalog(scope)

  const sourcesHealthy = !liveCatalog.isLoading &&
    liveCatalog.sources.every((s) => s.state === 'ok' || s.state === 'empty')
  const registered = useMemo(
    () => pruneStaleScaffolded(registeredQ.data ?? [], liveCatalog.entities, sourcesHealthy),
    [registeredQ.data, liveCatalog.entities, sourcesHealthy],
  )
  const fetching = registeredQ.isLoading || liveCatalog.isLoading

  // Once every source has answered, forget stale scaffolded entries in this
  // browser's store too — hiding them only meant they came back on every load.
  const qc = useQueryClient()
  const prunedCount = (registeredQ.data?.length ?? 0) - registered.length
  useEffect(() => {
    if (!sourcesHealthy || prunedCount <= 0) return
    const stored = readStore()
    const kept = pruneStaleScaffolded(stored, liveCatalog.entities, true)
    if (kept.length === stored.length) return
    writeStore(kept)
    void qc.invalidateQueries({ queryKey: REGISTERED_QUERY_KEY })
  }, [sourcesHealthy, prunedCount, liveCatalog.entities, qc])

  const base = useMemo(() => {
    const hasReal = liveCatalog.hasLive || registered.length > 0
    // Nothing from a previous visit is painted while the sources load: a
    // browser-saved copy of the catalog showed the old cluster's (or another
    // tenant's) apps for a moment before live data replaced them. Within a
    // session the query cache already makes revisits instant.
    const isLoading = fetching && !hasReal
    const offline = !hasReal && !fetching
    // No sample data, ever: an empty platform shows an empty catalog (the
    // page renders an empty state), and the first real app appears as soon as
    // a source reports it.
    const data = mergeCatalogs(registered, liveCatalog.entities)
    return {
      data,
      isLoading,
      refreshing: !isLoading && (liveCatalog.isFetching || registeredQ.isFetching),
      sources: liveCatalog.sources,
      live: liveCatalog.hasLive,
      offline,
    }
  }, [
    registered,
    registeredQ.isFetching,
    liveCatalog.entities,
    liveCatalog.hasLive,
    liveCatalog.isLoading,
    liveCatalog.isFetching,
    liveCatalog.sources,
    fetching,
  ])

  // Each Gitea-backed entity's own `catalog-info.yaml` overlaid (owner,
  // description, title, links, tags, annotations; lifecycle by the deployed
  // rule) — so the drawer, filters, Teams and Scorecards all agree. Entities
  // render first and are enriched as descriptors arrive (catalog-descriptor-io.ts).
  const data = useDescriptorOverlay(base.data, entityRef)
  // Narrowed after the overlay: for a service no project owns, the owner its
  // `catalog-info.yaml` declares is what says whose it is.
  return useMemo(() => {
    if (scope.state !== 'ready') {
      const pending = scope.state === 'pending'
      return { ...base, data: [], isLoading: pending, live: false, offline: !pending, team: '', otherTeams: 0, unowned: [] }
    }
    const { entities, otherTeams, unowned } = teamCatalog(data, scope.team, scope.projects)
    const none = entities.length === 0
    return {
      ...base,
      data: entities,
      // "This team owns nothing" may only be said once every source has answered.
      isLoading: none && fetching,
      offline: none && !fetching,
      team: scope.team,
      otherTeams,
      unowned,
    }
  }, [base, data, scope, fetching])
}

/* ─────────── retired browser snapshot ─────────── */

// The catalog used to save a copy of itself here and paint it on the next
// load. It was neither cluster- nor tenant-scoped, so it showed stale apps;
// clear what earlier versions left behind.
try {
  globalThis.localStorage?.removeItem('adhar.catalog.snapshot.v1')
} catch {
  // storage unavailable — nothing to clear
}

/* ─────────── helpers used by UI ─────────── */

export function entityRef(e: Entity): EntityRef {
  const ns = e.metadata.namespace ?? 'default'
  const left = e.kind.toLowerCase()
  return ns === 'default' ? `${left}:${e.metadata.name}` : `${left}:${ns}/${e.metadata.name}`
}

export function parseRef(ref: string): { kind?: EntityKind; namespace: string; name: string } {
  const [left, right] = ref.includes(':') ? ref.split(':', 2) : ['', ref]
  const [ns, name] = right.includes('/') ? right.split('/', 2) : ['default', right]
  const kindMap: Record<string, EntityKind> = {
    component: 'Component',
    api: 'API',
    resource: 'Resource',
    system: 'System',
    domain: 'Domain',
    group: 'Group',
    user: 'User',
  }
  return { kind: kindMap[left.toLowerCase()], namespace: ns || 'default', name }
}

export function findEntity(list: Entity[], ref: string): Entity | undefined {
  const { kind, namespace, name } = parseRef(ref)
  return list.find(
    (e) =>
      (!kind || e.kind === kind) &&
      (e.metadata.namespace ?? 'default') === namespace &&
      e.metadata.name === name,
  )
}

export const KIND_LABEL: Record<EntityKind, string> = {
  Component: 'Components',
  API: 'APIs',
  Resource: 'Resources',
  System: 'Systems',
  Domain: 'Domains',
  Group: 'Groups',
  User: 'Users',
}

export const LIFECYCLE_TONE: Record<Lifecycle, 'healthy' | 'progressing' | 'info' | 'degraded'> = {
  production: 'healthy',
  staging: 'progressing',
  experimental: 'info',
  deprecated: 'degraded',
}
