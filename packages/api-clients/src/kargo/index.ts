import { z } from 'zod'
import { defineClient, HttpClient } from '../base/index.ts'

// Project-environment model (shared vs per-app stages) — pure, see the file.
export * from './project-envs.ts'

/**
 * Kargo (promotion pipelines).
 *
 * Kargo's API server speaks Connect-RPC/gRPC-web, not the REST paths a
 * generic proxy can call — so the console reads Kargo's Kubernetes CRDs
 * directly through the console's k8s gateway (`/api/k8s`, the signed-in
 * user's RBAC): `stages`, `freights`, `warehouses` and `promotions` in
 * `kargo.akuity.io/v1alpha1`. Promoting creates a `Promotion` resource —
 * exactly what the Kargo CLI/UI do.
 *
 * A Kargo *project* is a namespace (labelled `kargo.akuity.io/project`). The
 * caller passes the platform project; when that namespace has no stages the
 * client falls back to every project the user can see.
 */

export const StageSchema = z.object({
  name: z.string(),
  /** Kargo project == namespace. */
  project: z.string(),
  /**
   * Object labels. The control plane stamps every Stage it composes with
   * `adhar.io/application` and `adhar.io/environment`; without them a service's
   * own promotion chain cannot be told apart from every other app's stages.
   */
  labels: z.record(z.string(), z.string()).optional(),
  currentFreight: z.string().optional(),
  currentFreightAlias: z.string().optional(),
  lastPromoted: z.string().optional(),
  phase: z.enum(['NotApplicable', 'Pending', 'Promoting', 'Verifying', 'Steady', 'Failed', 'Erroring', 'Unknown']),
  health: z.enum(['Healthy', 'Unhealthy', 'Progressing', 'Unknown']).optional(),
  /** Upstream stages this one promotes from (empty = fed by a warehouse). */
  upstream: z.array(z.string()).optional(),
  warehouse: z.string().optional(),
  /**
   * Every Warehouse the stage requests freight from (`spec.requestedFreight[].origin`).
   * A per-app stage has one; a project's shared stage (`adhar.io/stage-scope:
   * project`) has one per application in the project.
   */
  origins: z.array(z.string()).optional(),
  /**
   * The freight currently in the stage, per origin warehouse (= application):
   * `status.freightHistory[0].items`. In a shared stage `currentFreight` is just
   * the first of these — read this map to know what ONE app is running.
   */
  freightByOrigin: z.record(z.string(), z.string()).optional(),
  /** The freight (and its origin) the running promotion carries. */
  currentPromotionFreight: z.string().optional(),
  currentPromotionOrigin: z.string().optional(),
  /** The freight (and its origin) of the last finished promotion. */
  lastPromotionFreight: z.string().optional(),
  lastPromotionOrigin: z.string().optional(),
  message: z.string().optional(),
  /** Promotion currently running against this stage, if any. */
  currentPromotion: z.string().optional(),
  /** Outcome of the last promotion (Succeeded / Failed / …). */
  lastPromotionPhase: z.string().optional(),
  /** Latest verification (Argo Rollouts AnalysisRun) of the current freight. */
  verification: z
    .object({
      phase: z.string(),
      message: z.string().optional(),
      startTime: z.string().optional(),
      finishTime: z.string().optional(),
      /** The Argo Rollouts AnalysisRun behind it — a shared stage's run has per-app metrics (`<app>-…`). */
      analysisRun: z.object({ name: z.string(), namespace: z.string() }).optional(),
    })
    .optional(),
  /** Controller conditions that are not True (e.g. Reconciling, Healthy=False). */
  issues: z.array(z.string()).optional(),
})
export type Stage = z.infer<typeof StageSchema>

export const WarehouseSchema = z.object({
  name: z.string(),
  project: z.string(),
  /** Artifact subscriptions this warehouse watches. */
  subscriptions: z.array(
    z.object({
      kind: z.enum(['image', 'git', 'chart']),
      repoURL: z.string(),
      /** Semver constraint / tag selection / branch — whatever the kind uses. */
      selector: z.string().optional(),
    }),
  ),
  /** Freight most recently produced by this warehouse. */
  lastFreight: z.string().optional(),
  lastDiscovered: z.string().optional(),
  /** Discovery interval (e.g. "5m0s") when set. */
  interval: z.string().optional(),
  issues: z.array(z.string()).optional(),
  created: z.string(),
})
export type Warehouse = z.infer<typeof WarehouseSchema>

export const FreightSchema = z.object({
  id: z.string(),
  alias: z.string().optional(),
  project: z.string(),
  warehouse: z.string().optional(),
  images: z.array(z.object({ repoURL: z.string(), tag: z.string(), digest: z.string().optional() })),
  commits: z.array(z.object({ repoURL: z.string(), id: z.string(), message: z.string().optional(), branch: z.string().optional() })).optional(),
  charts: z.array(z.object({ repoURL: z.string(), name: z.string().optional(), version: z.string() })).optional(),
  verifiedIn: z.array(z.string()).optional(),
  approvedFor: z.array(z.string()).optional(),
  created: z.string(),
})
export type Freight = z.infer<typeof FreightSchema>

/**
 * What a person should read for a freight: the application and the build it
 * carries (`reactapp 33406bf`), never Kargo's generated alias. The alias
 * (`dunking-seagull`) is random by design and says nothing about what is
 * deployed, so it read like a placeholder image rather than a real build. A
 * commit-SHA tag is shortened to seven characters; any other tag (a semver,
 * `latest`) is shown as it is. Falls back to the alias, then the id.
 */
export function freightDisplayName(f: Pick<Freight, 'id' | 'alias' | 'warehouse' | 'images'>): string {
  const img = f.images?.[0]
  const app = f.warehouse || (img ? img.repoURL.split('/').pop() : undefined)
  const tag = img?.tag
  const build = tag
    ? (/^[0-9a-f]{12,40}$/.test(tag) ? tag.slice(0, 7) : tag)
    : img?.digest ? img.digest.replace(/^sha256:/, '').slice(0, 7) : undefined
  if (app && build) return `${app} ${build}`
  return f.alias ?? f.id.slice(0, 12)
}

export interface Promotion {
  name: string
  project: string
  stage: string
  freight: string
  phase: 'Pending' | 'Running' | 'Succeeded' | 'Failed' | 'Errored' | 'Aborted' | 'Unknown'
  message?: string
  created: string
  finished?: string
  /** Who created it (`kargo.akuity.io/create-actor`): a user, or the controller for auto-promotion. */
  actor?: string
  /** The commit the promotion pushed (its `git-push` step's output), when it got that far. */
  commit?: string
  /** The warehouse (= application) the promoted freight came from, when Kargo recorded it. */
  origin?: string
}

export interface KargoClient {
  listStages(project: string): Promise<Stage[]>
  listFreight(project: string): Promise<Freight[]>
  listPromotions(project: string): Promise<Promotion[]>
  listWarehouses(project: string): Promise<Warehouse[]>
  promote(project: string, stage: string, freight: string): Promise<void>
  /** Abort a running promotion (Kargo honours the `kargo.akuity.io/abort` annotation). */
  abortPromotion(project: string, promotion: string): Promise<void>
  /** Manually approve freight for a stage that it has not been verified in. */
  approveFreight(project: string, freight: string, stage: string): Promise<void>
  /** Ask the warehouse to discover artifacts now (`kargo.akuity.io/refresh`). */
  refreshWarehouse(project: string, warehouse: string): Promise<void>
  /** Force the stage to reconcile now. */
  refreshStage(project: string, stage: string): Promise<void>
}

/* ─────────── raw CRD shapes (subset) ─────────── */

export interface KMeta {
  name: string
  namespace?: string
  creationTimestamp?: string
  labels?: Record<string, string>
  annotations?: Record<string, string>
}
export interface RawStage {
  metadata: KMeta
  spec?: {
    requestedFreight?: Array<{ origin?: { kind?: string; name?: string }; sources?: { direct?: boolean; stages?: string[] } }>
    subscriptions?: { warehouse?: string; upstreamStages?: Array<{ name: string }> }
  }
  status?: {
    phase?: string
    message?: string
    health?: { status?: string; issues?: string[] }
    currentFreight?: { name?: string; id?: string }
    freightHistory?: Array<{
      items?: Record<string, { name?: string; origin?: { kind?: string; name?: string } }>
      verificationHistory?: Array<{ phase?: string; message?: string; startTime?: string; finishTime?: string; analysisRun?: { name?: string; namespace?: string } }>
    }>
    lastPromotion?: { name?: string; finishedAt?: string; status?: { phase?: string }; freight?: { name?: string; origin?: { kind?: string; name?: string } } }
    currentPromotion?: { name?: string; freight?: { name?: string; origin?: { kind?: string; name?: string } } }
    conditions?: Array<{ type?: string; status?: string; reason?: string; message?: string }>
  }
}
interface RawWarehouse {
  metadata: KMeta
  spec?: {
    interval?: string
    subscriptions?: Array<{
      image?: { repoURL: string; semverConstraint?: string; allowTags?: string; imageSelectionStrategy?: string }
      git?: { repoURL: string; branch?: string; semverConstraint?: string; commitSelectionStrategy?: string }
      chart?: { repoURL: string; name?: string; semverConstraint?: string }
    }>
  }
  status?: {
    lastFreightID?: string
    lastHandledRefresh?: string
    conditions?: Array<{ type?: string; status?: string; reason?: string; message?: string; lastTransitionTime?: string }>
    discoveredArtifacts?: { discoveredAt?: string }
  }
}
interface RawFreight {
  metadata: KMeta
  alias?: string
  warehouse?: string
  origin?: { kind?: string; name?: string }
  images?: Array<{ repoURL: string; tag?: string; digest?: string }>
  commits?: Array<{ repoURL: string; id?: string; message?: string; branch?: string }>
  charts?: Array<{ repoURL: string; name?: string; version?: string }>
  status?: { verifiedIn?: Record<string, unknown>; approvedFor?: Record<string, unknown> }
}
export interface RawPromotion {
  metadata: KMeta
  spec?: { stage?: string; freight?: string }
  status?: { phase?: string; message?: string; finishedAt?: string; state?: Record<string, unknown>; freight?: { name?: string; origin?: { kind?: string; name?: string } } }
}

const API = '/apis/kargo.akuity.io/v1alpha1'
/** Annotation/status updates go as JSON merge patches so the rest of the object is untouched. */
const MERGE_PATCH = { 'content-type': 'application/merge-patch+json' }

/** Raw Kargo Stage → `Stage` (exported for tests). */
export function toStage(s: RawStage): Stage {
  const st = s.status ?? {}
  const latest = st.freightHistory?.[0]?.items
  const current = st.currentFreight?.name ?? (latest ? Object.values(latest)[0]?.name : undefined)
  const rawPhase = st.phase ?? 'NotApplicable'
  const phase = (['NotApplicable', 'Pending', 'Promoting', 'Verifying', 'Steady', 'Failed', 'Erroring'].includes(rawPhase) ? rawPhase : 'Unknown') as Stage['phase']
  const h = st.health?.status
  const upstream = [
    ...(s.spec?.subscriptions?.upstreamStages ?? []).map((u) => u.name),
    ...(s.spec?.requestedFreight ?? []).flatMap((r) => r.sources?.stages ?? []),
  ]
  const warehouse = s.spec?.subscriptions?.warehouse ?? s.spec?.requestedFreight?.find((r) => r.origin?.kind === 'Warehouse')?.origin?.name
  const origins = [...new Set([
    ...(s.spec?.subscriptions?.warehouse ? [s.spec.subscriptions.warehouse] : []),
    ...(s.spec?.requestedFreight ?? []).filter((r) => (r.origin?.kind ?? 'Warehouse') === 'Warehouse' && r.origin?.name).map((r) => r.origin!.name!),
  ])]
  const freightByOrigin: Record<string, string> = {}
  for (const [key, item] of Object.entries(latest ?? {})) {
    const origin = item?.origin?.name ?? (key.includes('/') ? key.slice(key.indexOf('/') + 1) : key)
    if (origin && item?.name) freightByOrigin[origin] = item.name
  }
  const verification = st.freightHistory?.[0]?.verificationHistory?.[0]
  const issues = [
    ...(st.health?.issues ?? []),
    ...(st.conditions ?? [])
      .filter((c) => c.status === 'False' && c.type === 'Healthy' || c.type === 'Reconciling' && c.status === 'True' || c.status === 'False' && c.type === 'Ready')
      .map((c) => `${c.type}${c.reason ? ` (${c.reason})` : ''}${c.message ? `: ${c.message}` : ''}`),
  ]
  return {
    name: s.metadata.name,
    project: s.metadata.namespace ?? '',
    ...(s.metadata.labels ? { labels: s.metadata.labels } : {}),
    currentFreight: current,
    lastPromoted: st.lastPromotion?.finishedAt,
    phase,
    health: h === 'Healthy' || h === 'Unhealthy' || h === 'Progressing' ? h : h ? 'Unknown' : undefined,
    upstream: [...new Set(upstream)],
    warehouse,
    ...(origins.length ? { origins } : {}),
    ...(Object.keys(freightByOrigin).length ? { freightByOrigin } : {}),
    message: st.message ?? st.health?.issues?.[0],
    currentPromotion: st.currentPromotion?.name,
    ...(st.currentPromotion?.freight?.name ? { currentPromotionFreight: st.currentPromotion.freight.name } : {}),
    ...(st.currentPromotion?.freight?.origin?.name ? { currentPromotionOrigin: st.currentPromotion.freight.origin.name } : {}),
    lastPromotionPhase: st.lastPromotion?.status?.phase,
    ...(st.lastPromotion?.freight?.name ? { lastPromotionFreight: st.lastPromotion.freight.name } : {}),
    ...(st.lastPromotion?.freight?.origin?.name ? { lastPromotionOrigin: st.lastPromotion.freight.origin.name } : {}),
    verification: verification?.phase
      ? {
        phase: verification.phase,
        message: verification.message,
        startTime: verification.startTime,
        finishTime: verification.finishTime,
        ...(verification.analysisRun?.name
          ? { analysisRun: { name: verification.analysisRun.name, namespace: verification.analysisRun.namespace ?? s.metadata.namespace ?? '' } }
          : {}),
      }
      : undefined,
    issues: issues.length ? [...new Set(issues)] : undefined,
  }
}

function toWarehouse(w: RawWarehouse): Warehouse {
  const subs = (w.spec?.subscriptions ?? []).flatMap((s): Warehouse['subscriptions'] => {
    if (s.image) return [{ kind: 'image', repoURL: s.image.repoURL, selector: s.image.semverConstraint ?? s.image.allowTags ?? s.image.imageSelectionStrategy }]
    if (s.git) return [{ kind: 'git', repoURL: s.git.repoURL, selector: s.git.branch ?? s.git.semverConstraint ?? s.git.commitSelectionStrategy }]
    if (s.chart) return [{ kind: 'chart', repoURL: s.chart.repoURL, selector: [s.chart.name, s.chart.semverConstraint].filter(Boolean).join(' ') || undefined }]
    return []
  })
  const issues = (w.status?.conditions ?? [])
    .filter((c) => (c.type === 'Healthy' && c.status === 'False') || (c.type === 'Ready' && c.status === 'False'))
    .map((c) => `${c.type}${c.reason ? ` (${c.reason})` : ''}${c.message ? `: ${c.message}` : ''}`)
  return {
    name: w.metadata.name,
    project: w.metadata.namespace ?? '',
    subscriptions: subs,
    lastFreight: w.status?.lastFreightID,
    lastDiscovered: w.status?.discoveredArtifacts?.discoveredAt ?? w.status?.conditions?.find((c) => c.type === 'Healthy')?.lastTransitionTime,
    interval: w.spec?.interval,
    issues: issues.length ? issues : undefined,
    created: w.metadata.creationTimestamp ?? new Date(0).toISOString(),
  }
}

function toFreight(f: RawFreight): Freight {
  return {
    id: f.metadata.name,
    alias: f.alias ?? f.metadata.labels?.['kargo.akuity.io/alias'],
    project: f.metadata.namespace ?? '',
    warehouse: f.warehouse ?? f.origin?.name,
    images: (f.images ?? []).map((i) => ({ repoURL: i.repoURL, tag: i.tag ?? (i.digest ? i.digest.slice(0, 19) : 'latest'), digest: i.digest })),
    commits: (f.commits ?? []).map((c) => ({ repoURL: c.repoURL, id: c.id ?? '', message: c.message, branch: c.branch })),
    charts: (f.charts ?? []).map((c) => ({ repoURL: c.repoURL, name: c.name, version: c.version ?? '' })),
    verifiedIn: Object.keys(f.status?.verifiedIn ?? {}),
    approvedFor: Object.keys(f.status?.approvedFor ?? {}),
    created: f.metadata.creationTimestamp ?? new Date(0).toISOString(),
  }
}

export function toPromotion(p: RawPromotion): Promotion {
  const ph = p.status?.phase ?? 'Unknown'
  return {
    name: p.metadata.name,
    project: p.metadata.namespace ?? '',
    stage: p.spec?.stage ?? '',
    freight: p.spec?.freight ?? '',
    phase: (['Pending', 'Running', 'Succeeded', 'Failed', 'Errored', 'Aborted'].includes(ph) ? ph : 'Unknown') as Promotion['phase'],
    message: p.status?.message,
    created: p.metadata.creationTimestamp ?? new Date(0).toISOString(),
    finished: p.status?.finishedAt,
    ...(p.metadata.annotations?.['kargo.akuity.io/create-actor'] ? { actor: p.metadata.annotations['kargo.akuity.io/create-actor'] } : {}),
    ...(pushedCommit(p.status?.state) ? { commit: pushedCommit(p.status?.state) } : {}),
    ...(p.status?.freight?.origin?.name ? { origin: p.status.freight.origin.name } : {}),
  }
}

/** The `commit` a promotion's git-push step recorded in `status.state` (keyed by the step's alias). */
function pushedCommit(state: Record<string, unknown> | undefined): string | undefined {
  for (const v of Object.values(state ?? {})) {
    const c = v && typeof v === 'object' ? (v as { commit?: unknown }).commit : undefined
    if (typeof c === 'string' && /^[0-9a-f]{7,40}$/i.test(c)) return c
  }
  return undefined
}

/** Namespace-scoped list; empty (or forbidden) → fall back to every namespace the user can see. */
async function listScoped<T extends { metadata: KMeta }>(http: HttpClient, resource: string, project: string): Promise<T[]> {
  const all = async () => (await http.get<{ items: T[] }>(`${API}/${resource}?limit=500`)).items ?? []
  if (!project) return all()
  try {
    const mine = (await http.get<{ items: T[] }>(`${API}/namespaces/${encodeURIComponent(project)}/${resource}?limit=500`)).items ?? []
    if (mine.length) return mine
  } catch (e) {
    const status = (e as { status?: number }).status
    if (status && status !== 403 && status !== 404) throw e
  }
  try {
    return await all()
  } catch (e) {
    const status = (e as { status?: number }).status
    if (status === 403) return []
    throw e
  }
}

function build(_http: HttpClient): KargoClient {
  // Always talk to the console's k8s gateway — Kargo has no REST proxy.
  const k8s = new HttpClient({ baseUrl: '/api/k8s', credentials: 'include' })
  const bySort = (a: string | undefined, b: string | undefined) => (b ?? '').localeCompare(a ?? '')
  return {
    listStages: async (project) => (await listScoped<RawStage>(k8s, 'stages', project)).map(toStage),
    listFreight: async (project) =>
      (await listScoped<RawFreight>(k8s, 'freights', project)).map(toFreight).sort((a, b) => bySort(a.created, b.created)),
    listPromotions: async (project) =>
      (await listScoped<RawPromotion>(k8s, 'promotions', project)).map(toPromotion).sort((a, b) => bySort(a.created, b.created)).slice(0, 100),
    listWarehouses: async (project) =>
      (await listScoped<RawWarehouse>(k8s, 'warehouses', project)).map(toWarehouse).sort((a, b) => a.name.localeCompare(b.name)),
    promote: async (project, stage, freight) => {
      await k8s.post<unknown>(`${API}/namespaces/${encodeURIComponent(project)}/promotions`, {
        apiVersion: 'kargo.akuity.io/v1alpha1',
        kind: 'Promotion',
        metadata: { generateName: `${stage}-`, namespace: project },
        spec: { stage, freight },
      })
    },
    // Kargo's controllers act on annotations for these (same as `kargo` CLI):
    // abort = `kargo.akuity.io/abort: <promotion name>`, refresh =
    // `kargo.akuity.io/refresh: <any new value>`. JSON merge patches keep the
    // rest of the object untouched.
    abortPromotion: async (project, promotion) => {
      await k8s.patch<unknown>(
        `${API}/namespaces/${encodeURIComponent(project)}/promotions/${encodeURIComponent(promotion)}`,
        // The value is an abort request, not a name: Kargo ignores anything but a known action.
        { metadata: { annotations: { 'kargo.akuity.io/abort': JSON.stringify({ action: 'terminate' }) } } },
        { headers: MERGE_PATCH },
      )
    },
    approveFreight: async (project, freight, stage) => {
      // Approval lives in Freight status; the status subresource takes a merge patch.
      await k8s.patch<unknown>(
        `${API}/namespaces/${encodeURIComponent(project)}/freights/${encodeURIComponent(freight)}/status`,
        { status: { approvedFor: { [stage]: { approvedAt: new Date().toISOString() } } } },
        { headers: MERGE_PATCH },
      )
    },
    refreshWarehouse: async (project, warehouse) => {
      await k8s.patch<unknown>(
        `${API}/namespaces/${encodeURIComponent(project)}/warehouses/${encodeURIComponent(warehouse)}`,
        { metadata: { annotations: { 'kargo.akuity.io/refresh': new Date().toISOString() } } },
        { headers: MERGE_PATCH },
      )
    },
    refreshStage: async (project, stage) => {
      await k8s.patch<unknown>(
        `${API}/namespaces/${encodeURIComponent(project)}/stages/${encodeURIComponent(stage)}`,
        { metadata: { annotations: { 'kargo.akuity.io/refresh': new Date().toISOString() } } },
        { headers: MERGE_PATCH },
      )
    },
  }
}

const STUB_STAGES: Stage[] = [
  { name: 'dev', project: 'default', currentFreight: 'fr-1', currentFreightAlias: 'brave-otter', lastPromoted: '2026-04-19T05:00:00Z', phase: 'Steady', health: 'Healthy', warehouse: 'main' },
  { name: 'staging', project: 'default', currentFreight: 'fr-0', lastPromoted: '2026-04-17T12:00:00Z', phase: 'Promoting', health: 'Progressing', upstream: ['dev'] },
  { name: 'prod', project: 'default', currentFreight: 'fr-0', lastPromoted: '2026-04-15T16:30:00Z', phase: 'Steady', health: 'Healthy', upstream: ['staging'] },
]

const STUB_FREIGHT: Freight[] = [
  { id: 'fr-1', alias: 'brave-otter', project: 'default', warehouse: 'main', images: [{ repoURL: 'harbor.adhar.local/library/adhar-console', tag: 'v0.2.0' }], verifiedIn: ['dev'], created: '2026-04-19T04:55:00Z' },
  { id: 'fr-0', alias: 'calm-heron', project: 'default', warehouse: 'main', images: [{ repoURL: 'harbor.adhar.local/library/adhar-console', tag: 'v0.1.9' }], verifiedIn: ['dev', 'staging', 'prod'], created: '2026-04-15T16:00:00Z' },
]

export const KargoClient = defineClient<KargoClient>(build, () => ({
  listStages: async () => STUB_STAGES,
  listFreight: async () => STUB_FREIGHT,
  listPromotions: async () => [],
  listWarehouses: async () => [
    { name: 'main', project: 'default', subscriptions: [{ kind: 'image', repoURL: 'harbor.adhar.local/library/adhar-console', selector: '^0.x' }], lastFreight: 'fr-1', interval: '5m0s', created: '2026-04-01T00:00:00Z' },
  ],
  promote: async () => {},
  abortPromotion: async () => {},
  approveFreight: async () => {},
  refreshWarehouse: async () => {},
  refreshStage: async () => {},
}))
