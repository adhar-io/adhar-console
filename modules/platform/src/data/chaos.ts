import { useQuery } from '@tanstack/react-query'
import { kube, type KubeObject } from '@adhar/api-clients/k8s'
import { POLL_FLOOR_MS, useLiveRefetch } from '@adhar/shell-ui'
import { clusterParam, useActiveCluster } from './client.ts'
import { watchOf } from './live.ts'
import {
  CHAOS_FAULTS,
  CHAOS_NAMESPACE,
  CHAOS_SERVICE_ACCOUNT,
  ENGINES_GVR,
  EXPERIMENTS_GVR,
  LITMUS_GROUP,
  LITMUS_VERSION,
  RESULTS_GVR,
  canDeleteRun,
  faultById,
  faultUnavailable,
  nodeTargetEnv,
  podsAffected,
  chaosNodes,
  type ChaosEngine,
  type ChaosFault,
  type ChaosNode,
  type NodeObject,
  type ChaosProbe,
  type ChaosResult,
  type TargetMode,
} from './chaos-kinds.ts'

/**
 * LitmusChaos — deliberate failure, on purpose, with a way back.
 *
 * Litmus models a run as one polymorphic object (`ChaosEngine`) that names the
 * fault it runs, so "show me every experiment" is a single list call, and the
 * verdict of each run lands in a `ChaosResult` beside it. The catalogue of
 * faults that can be run is the set of `ChaosExperiment` definitions the
 * platform installed — read from the cluster, not assumed, so a definition
 * somebody removed is not offered.
 *
 * The important safety property is that a run is never deleted to stop it.
 * Litmus recovers the fault on the way out of a running engine (`engineState:
 * stop`), and deleting the object while the runner is mid-injection can leave
 * the fault applied — a NetworkPolicy partition, a tc qdisc — with nothing
 * left to undo it. Stopping goes through the engine state, which is the
 * operator's own supported path back.
 */

/**
 * Every read and write here goes to the cluster selected in the top bar —
 * the chaos objects of one cluster must never be shown (or stopped!) as if
 * they were another's. `cluster` is the gateway's `?cluster=` value
 * (undefined for the default cluster); the query keys carry the selection so
 * switching clusters never shows the previous cluster's cached runs.
 */
export function useChaosCluster(): { cluster: string | undefined; key: string } {
  const { cluster } = useActiveCluster()
  return { cluster: clusterParam(cluster), key: cluster }
}

export function isNotFound(error: unknown): boolean {
  return (error as { status?: number } | null)?.status === 404
}

/** A 404 listing engines means Litmus's CRDs are not installed at all. */
export const isCrdMissing = isNotFound

/**
 * Every chaos read below is a Kubernetes object, so none of them polls: each
 * query is invalidated by an apiserver watch on the live socket the moment the
 * object changes (an engine moving to `injecting`, a verdict landing), and
 * falls back to the 60 s floor only while the socket is down. Lists of the
 * same resource in the same namespace share one watch params set, so the hub
 * holds a single upstream watch for every panel that shows them.
 */
const LIVE_FALLBACK_MS = POLL_FLOOR_MS

/** Fault definitions and target namespaces change on installs, not during a run. */
const CATALOG_STALE_MS = 10 * 60_000

/* ─────────── reads ─────────── */

const byNewest = (a: { metadata: { creationTimestamp?: string } }, b: { metadata: { creationTimestamp?: string } }) =>
  (b.metadata.creationTimestamp ?? '').localeCompare(a.metadata.creationTimestamp ?? '')

/**
 * Every chaos run on the cluster.
 *
 * `namespace` filters by the TARGET (`appinfo.appns`), not by where the engine
 * object lives: runs are created in the platform namespace beside the operator
 * (see `CHAOS_NAMESPACE`), and an operator looking at a team's namespace wants
 * the faults pointed at it, wherever the engine sits.
 */
export function useChaosEngines(namespace?: string) {
  const { cluster, key } = useChaosCluster()
  const queryKey = ['chaos', 'engines', key] as const
  const query = useQuery({
    queryKey,
    queryFn: async (): Promise<ChaosEngine[]> => {
      const res = await kube.list<ChaosEngine>(ENGINES_GVR, { limit: 500, cluster })
      return (res.items ?? []).sort(byNewest)
    },
    retry: false,
    // Engines live wherever they were created; the list is cluster-wide, so is the watch.
    refetchInterval: useLiveRefetch(watchOf(ENGINES_GVR, { cluster }), [queryKey], LIVE_FALLBACK_MS),
  })
  const all = query.data ?? []
  const engines = namespace ? all.filter((e) => e.spec?.appinfo?.appns === namespace) : all
  return {
    engines,
    all,
    isLoading: query.isLoading,
    installed: !isNotFound(query.error),
    error: query.error && !isNotFound(query.error) ? query.error : undefined,
    refetch: () => void query.refetch(),
  }
}

/** One engine, re-read whenever the engines in its namespace change. A deleted engine reads as `gone`. */
export function useChaosEngine(namespace: string | undefined, name: string | null) {
  const { cluster, key } = useChaosCluster()
  const enabled = Boolean(namespace && name)
  const queryKey = ['chaos', 'engine', key, namespace, name] as const
  const interval = useLiveRefetch(watchOf(ENGINES_GVR, { namespace, cluster }), [queryKey], LIVE_FALLBACK_MS, enabled)
  const query = useQuery({
    queryKey,
    queryFn: () => kube.get<ChaosEngine>(ENGINES_GVR, namespace!, name!, { cluster }),
    enabled,
    retry: false,
    refetchInterval: (q) => (q.state.error ? false : interval),
  })
  return { ...query, gone: isNotFound(query.error) }
}

/**
 * One ChaosResult (`<engine>-<fault>`), re-read whenever the results in its
 * namespace change while the run is `live`. Absent until the runner writes it.
 */
export function useChaosResult(namespace: string | undefined, name: string | undefined, live: boolean) {
  const { cluster, key } = useChaosCluster()
  const enabled = Boolean(namespace && name)
  const queryKey = ['chaos', 'result', key, namespace, name] as const
  const interval = useLiveRefetch(watchOf(RESULTS_GVR, { namespace, cluster }), [queryKey], LIVE_FALLBACK_MS, enabled && live)
  return useQuery({
    queryKey,
    queryFn: async () => {
      try {
        return await kube.get<ChaosResult>(RESULTS_GVR, namespace!, name!, { cluster })
      } catch (e) {
        if (isNotFound(e)) return null
        throw e
      }
    },
    enabled,
    retry: false,
    refetchInterval: live ? interval : false,
  })
}

/**
 * The fault definitions installed on the cluster, matched to the catalogue.
 *
 * Only faults with both a definition on the cluster AND an entry in
 * `CHAOS_FAULTS` are offered: the definition is what makes a run possible, the
 * catalogue entry is what makes it explainable.
 */
export function useInstalledFaults() {
  const { cluster, key } = useChaosCluster()
  const query = useQuery({
    queryKey: ['chaos', 'experiments', key, CHAOS_NAMESPACE] as const,
    queryFn: async () => {
      const res = await kube.list<{ metadata: { name: string } }>(EXPERIMENTS_GVR, { namespace: CHAOS_NAMESPACE, limit: 200, cluster })
      return new Set((res.items ?? []).map((i) => i.metadata.name))
    },
    retry: false,
    // The installed definitions are a catalogue: they change when a package is
    // (un)installed, not while someone is looking at this page.
    staleTime: CATALOG_STALE_MS,
  })
  const nodes = useChaosNodes()
  const names = query.data ?? new Set<string>()
  const runtimes = (nodes.data ?? []).map((n) => n.runtime).filter(Boolean)
  // Installed AND runnable here: a definition for a fault this cluster cannot
  // run (docker-service-kill on containerd) is listed with its reason instead
  // of offered, because the run would fail half-applied.
  const unavailable: Array<{ fault: ChaosFault; reason: string }> = []
  const installed: ChaosFault[] = []
  for (const f of CHAOS_FAULTS) {
    if (!names.has(f.id)) continue
    const reason = faultUnavailable(f, { runtimes })
    if (reason) unavailable.push({ fault: f, reason })
    else installed.push(f)
  }
  // A failed read must not read as "nothing is installed".
  return {
    installed,
    unavailable,
    definitions: names.size,
    isLoading: query.isLoading,
    error: query.error ? (query.error as Error) : undefined,
    refetch: () => void query.refetch(),
  }
}

/**
 * The cluster's nodes, for the node picker and the runtime check. A read the
 * person may not make (nodes are cluster-scoped) yields an error and an empty
 * list; the launcher then takes a typed node name and rules nothing out.
 */
export function useChaosNodes() {
  const { cluster, key } = useChaosCluster()
  return useQuery({
    queryKey: ['chaos', 'nodes', key],
    queryFn: async (): Promise<ChaosNode[]> => {
      const res = await kube.list<NodeObject>({ group: '', version: 'v1', resource: 'nodes', namespaced: false }, { cluster })
      return chaosNodes(res.items ?? [])
    },
    staleTime: CATALOG_STALE_MS,
    retry: false,
  })
}

/**
 * The verdicts of every run, keyed by ChaosResult name (`<engine>-<fault>`).
 * Pushed by the results watch; `_fast` is kept for callers and no longer
 * changes anything — a verdict lands the moment the runner writes it.
 */
export function useChaosResults(_fast = false) {
  const { cluster, key } = useChaosCluster()
  const queryKey = ['chaos', 'results', key] as const
  const query = useQuery({
    queryKey,
    queryFn: async () => {
      const res = await kube.list<ChaosResult>(RESULTS_GVR, { namespace: CHAOS_NAMESPACE, limit: 500, cluster })
      const out = new Map<string, ChaosResult>()
      for (const r of res.items ?? []) out.set(r.metadata.name, r)
      return out
    },
    retry: false,
    refetchInterval: useLiveRefetch(watchOf(RESULTS_GVR, { namespace: CHAOS_NAMESPACE, cluster }), [queryKey], LIVE_FALLBACK_MS),
  })
  return query.data ?? EMPTY_RESULTS
}

const EMPTY_RESULTS = new Map<string, ChaosResult>()

export interface TargetNamespace {
  name: string
  labels: Record<string, string>
}

/** Namespaces chaos may be pointed at (with their labels, for the production rail). */
export function useTargetNamespaces() {
  const { cluster, key } = useChaosCluster()
  return useQuery({
    queryKey: ['chaos', 'target-namespaces', key],
    queryFn: async (): Promise<TargetNamespace[]> => {
      const res = await kube.list<{ metadata: { name: string; labels?: Record<string, string> } }>(
        { group: '', version: 'v1', resource: 'namespaces', namespaced: false },
        { cluster },
      )
      return (res.items ?? []).map((n) => ({ name: n.metadata.name, labels: n.metadata.labels ?? {} })).sort((a, b) => a.name.localeCompare(b.name))
    },
    staleTime: CATALOG_STALE_MS,
    retry: false,
  })
}

/* ─────────── writes ─────────── */

/**
 * Stop a run.
 *
 * `engineState: stop` is Litmus's own halt: the runner ends the injection,
 * recovers the target, and the result records `Stopped`. Deleting the engine
 * instead would skip that recovery. There is no resume — a stopped run is
 * over, and running the fault again is a new run with its own verdict.
 */
export function stopChaosEngine(namespace: string, name: string, cluster?: string): Promise<unknown> {
  return kube.patch(ENGINES_GVR, namespace, name, { spec: { engineState: 'stop' } }, 'merge', { cluster })
}

/**
 * Delete a run and its result.
 *
 * Offered only for runs that can no longer apply anything (`canDeleteRun`) —
 * the view gates on that too, and the reason is in `stopChaosEngine` above.
 */
export async function deleteChaosEngine(engine: ChaosEngine, cluster?: string): Promise<unknown> {
  if (!canDeleteRun(engine)) throw new Error('Stop the run first — deleting it now could leave the fault applied')
  const ns = engine.metadata.namespace ?? CHAOS_NAMESPACE
  const fault = engine.spec?.experiments?.[0]?.name
  await kube.delete(ENGINES_GVR, ns, engine.metadata.name, { cluster })
  if (fault) {
    // Best effort: the result is history, not a lock.
    await kube.delete(RESULTS_GVR, ns, `${engine.metadata.name}-${fault}`, { cluster }).catch(() => undefined)
  }
  return undefined
}

/** Create an engine from a full manifest (a re-run). */
export function applyChaosEngine(manifest: ChaosEngine, cluster?: string): Promise<ChaosEngine> {
  return kube.apply<ChaosEngine>(manifest as unknown as KubeObject, { cluster })
}

export interface HttpSteadyState {
  kind?: 'http'
  url: string
  /** Expected status code; anything else fails the run. */
  statusCode: number
  intervalSeconds: number
}

/**
 * A steady state read from Prometheus: `query` must keep satisfying
 * `criteria value` (e.g. error ratio `<=` 0.01) through the fault. The SLI
 * people actually hold a service to, where a health URL only says "up".
 * promProbe is one of the two probe kinds the platform admits for everyone
 * (adhar-chaosengine-guardrails); command and k8s probes are refused.
 */
export interface PromSteadyState {
  kind: 'prom'
  endpoint: string
  query: string
  criteria: PromCriteria
  value: string
  intervalSeconds: number
}

export type PromCriteria = '==' | '!=' | '<' | '<=' | '>' | '>='
export const PROM_CRITERIA: PromCriteria[] = ['<=', '<', '==', '!=', '>=', '>']

/** The platform Prometheus, as the Litmus runner reaches it from adhar-system. */
export const PLATFORM_PROMETHEUS = 'http://prometheus-kube-prometheus-prometheus.adhar-system.svc.cluster.local:9090'

export type SteadyStateProbe = HttpSteadyState | PromSteadyState

/** The Litmus probe for a steady state. Pure; one failed poll fails the run. */
export function steadyStateProbe(s: SteadyStateProbe): ChaosProbe {
  const runProperties = {
    probeTimeout: '5s',
    interval: `${s.intervalSeconds}s`,
    retry: 1,
    // A single failed poll fails the run: the hypothesis is "keeps
    // serving", not "serves most of the time".
    stopOnFailure: true,
  }
  if (s.kind === 'prom') {
    return {
      name: 'steady-state',
      type: 'promProbe',
      mode: 'Continuous',
      runProperties,
      'promProbe/inputs': { endpoint: s.endpoint, query: s.query, comparator: { criteria: s.criteria, value: s.value } },
    }
  }
  return {
    name: 'steady-state',
    type: 'httpProbe',
    mode: 'Continuous',
    runProperties,
    'httpProbe/inputs': {
      url: s.url,
      insecureSkipVerify: true,
      method: { get: { criteria: '==', responseCode: String(s.statusCode) } },
    },
  }
}

export interface NewChaosEngine {
  /** Fault id — a ChaosExperiment name. */
  fault: string
  name: string
  /** Namespace whose pods are targeted. */
  targetNamespace: string
  /** `app=checkout`. Litmus takes one label; empty means every pod. */
  label?: string
  appKind?: 'deployment' | 'statefulset' | 'daemonset' | 'rollout'
  mode: TargetMode
  percent?: string
  /** Env overrides for the fault's knobs (TOTAL_CHAOS_DURATION included). */
  env?: Record<string, string>
  /** For node faults: the node to hit. */
  node?: string
  /**
   * Exact pod names to target (Litmus `TARGET_PODS`), inside the target
   * namespace. Takes precedence over the share of matching pods.
   */
  pods?: string[]
  /**
   * The hypothesis, as a probe. Litmus runs it continuously through the fault
   * and fails the verdict when it stops holding — which is what turns
   * "I broke it" into "the system survived" or "it did not".
   */
  steadyState?: SteadyStateProbe
}

/** The ChaosEngine manifest for a run. Pure, so the game-day builder can reuse it. */
export function engineManifest(input: NewChaosEngine): ChaosEngine {
  const fault = faultById(input.fault)
  if (!fault) throw new Error(`unknown chaos fault: ${input.fault}`)

  const env: Record<string, string> = {}
  for (const k of fault.knobs) if (k.value !== '') env[k.env] = k.value
  Object.assign(env, input.env ?? {})
  const pods = (input.pods ?? []).map((p) => p.trim()).filter(Boolean)
  if (!fault.node) {
    if (pods.length) env.TARGET_PODS = pods.join(',')
    else {
      const pct = podsAffected(input.mode, input.percent)
      if (pct) env.PODS_AFFECTED_PERC = pct
    }
  } else if (input.node) {
    // The variable differs per fault (nodeTargetEnv); the wrong one is
    // ignored and Litmus picks a node itself.
    env[nodeTargetEnv(fault)] = input.node
  }

  const probes: ChaosProbe[] = input.steadyState ? [steadyStateProbe(input.steadyState)] : []

  return {
    apiVersion: `${LITMUS_GROUP}/${LITMUS_VERSION}`,
    kind: 'ChaosEngine',
    metadata: {
      name: input.name,
      namespace: CHAOS_NAMESPACE,
      labels: {
        'app.kubernetes.io/managed-by': 'adhar-console',
        'adhar.io/chaos-fault': input.fault,
        'adhar.io/chaos-target': input.targetNamespace,
      },
    },
    spec: {
      engineState: 'active',
      // Litmus's annotation gate exists for clusters where every workload must
      // opt in with a label; the platform gates in the console instead.
      annotationCheck: 'false',
      chaosServiceAccount: CHAOS_SERVICE_ACCOUNT,
      // Runner and experiment pods stay after the run so their logs are the
      // record of what happened; deleting the engine cleans them up.
      jobCleanUpPolicy: 'retain',
      ...(fault.node
        ? {}
        : {
          appinfo: {
            appns: input.targetNamespace,
            ...(input.label ? { applabel: input.label } : {}),
            appkind: input.appKind ?? 'deployment',
          },
        }),
      experiments: [{
        name: input.fault,
        spec: {
          components: { env: Object.entries(env).map(([name, value]) => ({ name, value })) },
          ...(probes.length ? { probe: probes } : {}),
        },
      }],
    },
  }
}

export function createChaosEngine(input: NewChaosEngine, cluster?: string): Promise<ChaosEngine> {
  return kube.apply<ChaosEngine>(engineManifest(input) as unknown as KubeObject, { cluster })
}

/* ─────────────────────────── game days ─────────────────────────── */

/**
 * A game day is an Argo `Workflow` (`buildGameDay`) whose steps each create a
 * ChaosEngine and wait for the verdict in its ChaosResult, with recovery
 * pauses between them and a revert step at the end. It runs on the
 * platform's own Argo Workflows — the `argo-workflows` package, which not
 * every install enables — so where Argo's CRDs are absent the list below
 * reports "not installed" (a 404) instead of an empty list.
 *
 * Game days made here are NOT visible in Litmus's ChaosCenter. ChaosCenter
 * lists the runs of a chaos infrastructure enrolled into it (its subscriber
 * reports them), and the platform enrols none: enrolling one installs
 * Litmus's own Argo workflow controller beside the platform's, and the
 * platform runs exactly one. This page is where game days are run and read.
 *
 * Progress lives in `status.nodes`: one entry per step, with a phase and
 * timestamps. That is the real record; the workflow's own phase only says
 * whether the whole run is still going and how it ended.
 */
export const WORKFLOWS_GVR = { group: 'argoproj.io', version: 'v1alpha1', resource: 'workflows', namespaced: true }

export interface ChaosWorkflowNode {
  id: string
  name: string
  displayName?: string
  type?: string
  templateName?: string
  phase?: string
  message?: string
  startedAt?: string
  finishedAt?: string
  children?: string[]
}

export interface ChaosWorkflow {
  metadata: {
    name: string
    namespace?: string
    creationTimestamp?: string
    labels?: Record<string, string>
    annotations?: Record<string, string>
  }
  spec?: { entrypoint?: string; templates?: Array<Record<string, unknown>>; [k: string]: unknown }
  status?: {
    phase?: string
    message?: string
    startedAt?: string
    finishedAt?: string
    progress?: string
    nodes?: Record<string, ChaosWorkflowNode>
  }
}

export const LABEL_GAMEDAY = 'adhar.io/chaos-gameday'

export function useChaosWorkflows(namespace?: string) {
  const { cluster, key } = useChaosCluster()
  const queryKey = ['chaos', 'workflows', key]
  const query = useQuery({
    queryKey,
    queryFn: async () => {
      const res = await kube.list<ChaosWorkflow>(WORKFLOWS_GVR, {
        namespace: CHAOS_NAMESPACE,
        labelSelector: LABEL_GAMEDAY,
        limit: 200,
        cluster,
      })
      return (res.items ?? []).sort(byNewest)
    },
    refetchInterval: useLiveRefetch(
      watchOf(WORKFLOWS_GVR, { namespace: CHAOS_NAMESPACE, labelSelector: LABEL_GAMEDAY, cluster }),
      [queryKey],
      LIVE_FALLBACK_MS,
    ),
    retry: false,
  })
  const all = query.data ?? []
  return {
    ...query,
    data: namespace ? all.filter((w) => w.metadata.labels?.['adhar.io/chaos-target'] === namespace) : query.data,
    /**
     * Every game day, whatever it targets: a new name must be unique among
     * all of them (applying a taken one would rewrite that workflow), not
     * just among the ones the namespace filter shows.
     */
    all,
    /** Argo Workflows' CRD is absent: game days need the optional package. */
    notInstalled: isNotFound(query.error),
  }
}

export function useChaosWorkflow(namespace: string | undefined, name: string | null) {
  const { cluster, key } = useChaosCluster()
  const enabled = Boolean(namespace && name)
  const queryKey = ['chaos', 'workflow', key, namespace, name]
  // Game days carry the game-day label, so this rides the same watch as the
  // list above when both are on screen; any other namespace gets its own.
  const watch = watchOf(WORKFLOWS_GVR, {
    namespace,
    ...(namespace === CHAOS_NAMESPACE ? { labelSelector: LABEL_GAMEDAY } : {}),
    cluster,
  })
  const interval = useLiveRefetch(watch, [queryKey], LIVE_FALLBACK_MS, enabled)
  const query = useQuery({
    queryKey,
    queryFn: () => kube.get<ChaosWorkflow>(WORKFLOWS_GVR, namespace, name!, { cluster }),
    refetchInterval: (q) => (!enabled || q.state.error ? false : interval),
    enabled,
    retry: false,
  })
  return { ...query, gone: isNotFound(query.error) }
}

/** The engines a game day created (labelled with its name), for the live target view. */
export function useGameDayEngines(name: string | null, live: boolean) {
  const { cluster, key } = useChaosCluster()
  const queryKey = ['chaos', 'gameday-engines', key, name]
  const interval = useLiveRefetch(watchOf(ENGINES_GVR, { namespace: CHAOS_NAMESPACE, cluster }), [queryKey], LIVE_FALLBACK_MS, !!name && live)
  return useQuery({
    queryKey,
    queryFn: async () => (await kube.list<ChaosEngine>(ENGINES_GVR, { namespace: CHAOS_NAMESPACE, labelSelector: `${LABEL_GAMEDAY}=${name}`, cluster })).items ?? [],
    enabled: !!name,
    retry: false,
    refetchInterval: live ? interval : false,
  })
}

export function createGameDay(manifest: Record<string, unknown>, cluster?: string): Promise<ChaosWorkflow> {
  return kube.apply<ChaosWorkflow>(manifest as unknown as KubeObject, { cluster })
}

/**
 * Abort a running game day. `spec.shutdown: Stop` is Argo's graceful stop: no
 * new step starts and the exit handler — the `revert` step that stops and
 * removes every engine the game day made — still runs. (`Terminate` would
 * skip it and could strand a fault.)
 */
export function stopGameDay(namespace: string, name: string, cluster?: string): Promise<unknown> {
  return kube.patch(WORKFLOWS_GVR, namespace, name, { spec: { shutdown: 'Stop' } }, 'merge', { cluster })
}

/**
 * Delete a game day. Its engines are its own children (the revert step deletes
 * them, and the workflow owns nothing else), so removing the workflow is safe
 * once it is no longer running — the view gates on that.
 */
export function deleteGameDay(namespace: string, name: string, cluster?: string): Promise<unknown> {
  return kube.delete(WORKFLOWS_GVR, namespace, name, { cluster })
}
