import { useCallback, useEffect } from 'react'
import { useQuery } from '@tanstack/react-query'
import { type LiveWatchRef, useWatchSignal } from './live.ts'

/**
 * Non-secret runtime configuration served by the BFF at `/api/config`.
 *
 * This is how a single immutable image is configured per environment — the UI
 * reads real backend identifiers here instead of hardcoding them. Notably
 * `giteaOrg` / `argocdProject` replace the old bogus `"acme"` constants that
 * made Develop/Deliver query a non-existent org/project (404 / empty).
 */
export interface AppConfig {
  authConfigured: boolean
  /**
   * Whether a visitor can create their own account. False on invite-only
   * installs, where onboarding cannot create an organization because there is
   * nobody to own it — the sign-in page says so instead of offering a button
   * that leads to an identity-provider error.
   */
  selfRegistration: boolean
  tools: Record<string, { configured: boolean; url: string; explicit?: boolean }>
  /**
   * What the cluster's gateway routes under the base domain and is applied right
   * now (empty when unknown). `category` is the owning package's; `ui: false`
   * means what answers there is an API rather than something to open.
   */
  discoveredApps?: Array<{ id: string; url: string; route?: string; category?: string; ui?: boolean }>
  version: string
  /** Gitea org that owns the platform's repos (single-tenant per install). */
  giteaOrg: string
  /** Argo CD project the platform's Applications live under. */
  argocdProject: string
  /** Harbor project the platform's images are pushed to. */
  harborProject: string
  /** Base URL of the platform documentation site (no trailing slash). */
  docsBaseUrl: string
  /**
   * Public base domain tools are exposed under (`<tool>.<base>`), e.g.
   * `platform.adhar.io`. Derived server-side from ADHAR_BASE_DOMAIN or
   * AUTH_PUBLIC_URL; empty when unknown (the client then uses its own origin).
   */
  publicBaseDomain: string
  /** Plane workspace slug the Define phase works in (PLANE_WORKSPACE, else the Gitea org). */
  planeWorkspace: string
  /**
   * Whether the console holds a credential for tools that cannot be used
   * without one (Plane's API key, Strapi's API token). Lets a page explain
   * "not connected" instead of surfacing a 401 from deep inside a query.
   */
  integrations?: { plane: boolean; strapi: boolean }
}

/** Safe defaults matching the real platform install, used until `/api/config`
 *  resolves (so queries fire against correct values immediately). */
export const APP_CONFIG_DEFAULTS: AppConfig = {
  authConfigured: false,
  selfRegistration: false,
  tools: {},
  version: '',
  giteaOrg: 'adhar',
  argocdProject: 'default',
  harborProject: 'library',
  docsBaseUrl: 'https://docs.adhar.io',
  publicBaseDomain: '',
  planeWorkspace: 'adhar',
}

/** Whether the console is connected to `tool` (undefined until the config loads). */
export function useIntegration(tool: 'plane' | 'strapi'): boolean | undefined {
  const cfg = useAppConfig()
  const off = cfg.data ? cfg.data.integrations?.[tool] === false : false
  // On a fresh install the tool's setup job publishes its key minutes after
  // the console is up, and the server applies it without a restart — so a
  // page that says "not connected" keeps asking, and connects on its own.
  const refetch = cfg.refetch
  useEffect(() => {
    if (!off) return
    const t = setInterval(() => void refetch(), 20_000)
    return () => clearInterval(t)
  }, [off, refetch])
  if (!cfg.data) return undefined
  return cfg.data.integrations?.[tool] ?? true
}

export const APP_CONFIG_QUERY_KEY = ['app-config'] as const

export function useAppConfig(opts: { refetchInterval?: number | false } = {}) {
  return useQuery<AppConfig>({
    queryKey: APP_CONFIG_QUERY_KEY,
    queryFn: async () => {
      const r = await fetch('/api/config', { credentials: 'include' })
      if (!r.ok) throw new Error(`/api/config ${r.status}`)
      return { ...APP_CONFIG_DEFAULTS, ...(await r.json()) }
    },
    // Install config only changes with an upgrade (which reloads the page);
    // every module reads it, so it is fetched once per session. `discoveredApps`
    // is the one part that moves, and `useLiveAppConfig` invalidates this when
    // it does.
    staleTime: 30 * 60_000,
    refetchInterval: opts.refetchInterval,
  })
}

/**
 * Longer than the BFF caches its route list (`TTL_MS` in app-discovery.ts), so
 * the refetch a watch event triggers cannot be answered from a list taken before
 * that event. Trailing, because no further event would ever correct it.
 */
export const APP_CONFIG_SETTLE_MS = 2_500
/** A sync rewrites Application status constantly; one refetch per this window is plenty. */
const APP_CONFIG_THROTTLE_MS = 15_000
const PLATFORM_NAMESPACE = 'adhar-system'

const ROUTES_WATCH: LiveWatchRef = { group: 'gateway.networking.k8s.io', version: 'v1', resource: 'httproutes', namespace: PLATFORM_NAMESPACE }
const APPLICATIONS_WATCH: LiveWatchRef = { group: 'argoproj.io', version: 'v1alpha1', resource: 'applications', namespace: PLATFORM_NAMESPACE }

/**
 * Keep the app list in `/api/config` current while `active`, on the live socket.
 *
 * Both resources are needed: a route appears partway through a sync, and the app
 * becomes offerable when its Application turns Healthy, with no route change at
 * all. Returns the `refetchInterval` for the query, which is `false` while both
 * watches hold and a (≥60 s) fallback when one is refused, as it is for people
 * with no RBAC on those resources.
 */
export function useLiveAppConfig(active = true): number | false {
  const opts = { enabled: active, settleMs: APP_CONFIG_SETTLE_MS, throttleMs: APP_CONFIG_THROTTLE_MS }
  const routes = useWatchSignal(ROUTES_WATCH, [APP_CONFIG_QUERY_KEY], opts)
  const applications = useWatchSignal(APPLICATIONS_WATCH, [APP_CONFIG_QUERY_KEY], opts)
  return routes || applications
}

/**
 * True once `/api/config` has answered (or failed). Until then the identifiers
 * below are the PLATFORM organisation's, so a page that would query a backend
 * or keep something by them waits for this: in any other organisation the first
 * queries would go to the platform's workspace.
 */
export function useAppConfigSettled(): boolean {
  return !useAppConfig().isPending
}

/** The Gitea org, with the real default while config loads. */
export function useGiteaOrg(): string {
  return useAppConfig().data?.giteaOrg || APP_CONFIG_DEFAULTS.giteaOrg
}

/** The Argo CD project, with the real default while config loads. */
export function useArgocdProject(): string {
  return useAppConfig().data?.argocdProject || APP_CONFIG_DEFAULTS.argocdProject
}

/** The documentation site base URL (no trailing slash). */
export function useDocsUrl(): string {
  return (useAppConfig().data?.docsBaseUrl || APP_CONFIG_DEFAULTS.docsBaseUrl).replace(/\/$/, '')
}

/**
 * Public base domain tools live under (`<tool>.<base>`). Prefers the BFF value;
 * falls back to the console's own origin minus its first label
 * (`console.platform.adhar.io` → `platform.adhar.io`); empty if unknowable.
 */
export function usePublicBaseDomain(): string {
  const fromConfig = (useAppConfig().data?.publicBaseDomain ?? '').trim()
  if (fromConfig) return fromConfig
  if (typeof window === 'undefined') return ''
  const rest = window.location.host.split('.').slice(1).join('.')
  return rest.includes('.') ? rest : ''
}

/** The Plane workspace slug the Define phase works in, with the real default while config loads. */
export function usePlaneWorkspace(): string {
  return useAppConfig().data?.planeWorkspace || APP_CONFIG_DEFAULTS.planeWorkspace
}

/** The Harbor project (registry namespace), with the real default while config loads. */
export function useHarborProject(): string {
  return useAppConfig().data?.harborProject || APP_CONFIG_DEFAULTS.harborProject
}

/**
 * Rewrite a URL a backend reported with an IN-CLUSTER host (Gitea's
 * `html_url`, Harbor's registry host, …) into one the BROWSER can open.
 *
 * The BFF reaches tools at `http://<svc>.<ns>.svc.cluster.local:<port>`, so
 * anything they self-report carries that host — a dead link in the UI. We keep
 * the path and swap the origin for the tool's public URL (`/api/config.tools`)
 * or `<tool>.<publicBaseDomain>`. Returns the input unchanged when it is
 * already public or nothing better is known.
 */
export function toPublicUrl(raw: string, opts: { toolUrl?: string; tool?: string; baseDomain?: string; protocol?: string }): string {
  if (!raw) return raw
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return raw
  }
  if (!isInternalHost(u.host)) return raw
  const proto = opts.protocol ?? (typeof location !== 'undefined' ? location.protocol : 'https:')
  let origin = ''
  if (opts.toolUrl) {
    try {
      const t = new URL(opts.toolUrl)
      if (!isInternalHost(t.host)) origin = t.origin
    } catch {
      /* ignore malformed */
    }
  }
  if (!origin && opts.tool && opts.baseDomain) origin = `${proto}//${opts.tool}.${opts.baseDomain}`
  if (!origin) return raw
  return `${origin.replace(/\/$/, '')}${u.pathname}${u.search}${u.hash}`
}

/**
 * Which public tool an adhar-controlplane Service name belongs to.
 *
 * A URL a backend self-reports names the Service the BFF used —
 * `gitea-http`, `prometheus-grafana`, `argocd-server` — not the tool.
 * The table is the well-known chart Service names; the fallback strips the
 * usual role suffixes (`-http`, `-server`, `-core`, …) so an unlisted chart
 * still resolves when its Service is named after the tool.
 */
const TOOL_BY_SERVICE: Record<string, string> = {
  gitea: 'gitea',
  'gitea-http': 'gitea',
  harbor: 'harbor',
  'harbor-core': 'harbor',
  'harbor-portal': 'harbor',
  grafana: 'grafana',
  'prometheus-grafana': 'grafana',
  'kube-prometheus-stack-grafana': 'grafana',
  prometheus: 'prometheus',
  'prometheus-server': 'prometheus',
  'prometheus-kube-prometheus-prometheus': 'prometheus',
  alertmanager: 'alertmanager',
  argocd: 'argocd',
  'argocd-server': 'argocd',
  'argo-cd-argocd-server': 'argocd',
  'argo-rollouts-dashboard': 'argo-rollouts',
  kargo: 'kargo',
  'kargo-api': 'kargo',
  plane: 'plane',
  'plane-web': 'plane',
  'plane-app': 'plane',
  keycloak: 'keycloak',
  metabase: 'metabase',
  nexus: 'nexus',
  'nexus-repository-manager': 'nexus',
  coder: 'coder',
  vault: 'vault',
  openbao: 'vault',
  loki: 'loki',
  tempo: 'tempo',
  kyverno: 'kyverno',
  backstage: 'backstage',
  rustfs: 'rustfs',
  minio: 'rustfs',
  'tekton-dashboard': 'tekton',
}

export function toolForInternalHost(host: string): string | undefined {
  const label = host.split(':')[0].split('.')[0].toLowerCase()
  return TOOL_BY_SERVICE[label] ?? TOOL_BY_SERVICE[label.replace(/-(http|https|server|core|portal|api|ui|web|svc|service|app)$/, '')]
}

/**
 * The one place a link gets made openable.
 *
 * Returns a function that rewrites a URL with an adhar-controlplane host to the
 * tool's public URL (from `/api/config.tools`, else `<tool>.<base>`),
 * keeping the path. Public URLs pass through untouched, as does anything
 * whose tool cannot be inferred — a wrong rewrite is worse than a dead
 * link, because it looks right. Pass `tool` when the caller knows it.
 */
export function usePublicUrl(): (url: string, tool?: string) => string {
  const cfg = useAppConfig().data
  const base = usePublicBaseDomain()
  return useCallback(
    (url: string, tool?: string) => {
      if (!url) return url
      let host = ''
      try {
        host = new URL(url).host
      } catch {
        return url
      }
      if (!isInternalHost(host)) return url
      const t = tool ?? toolForInternalHost(host)
      if (!t) return url
      return toPublicUrl(url, { tool: t, toolUrl: cfg?.tools?.[t]?.url, baseDomain: base })
    },
    [cfg, base],
  )
}

/** Service DNS / localhost / bare hostnames a browser can't resolve. */
function isInternalHost(host: string): boolean {
  const h = host.split(':')[0]
  return (
    h.endsWith('.svc') ||
    h.endsWith('.svc.cluster.local') ||
    h.endsWith('.local') ||
    h === 'localhost' ||
    h === '127.0.0.1' ||
    !h.includes('.')
  )
}

/**
 * Public, browser-openable base URL for a backing tool (empty when unknown).
 * Prefers what `/api/config` reports, else `<tool>.<publicBaseDomain>`.
 */
export function useToolPublicUrl(tool: string): string {
  const cfg = useAppConfig().data
  const base = usePublicBaseDomain()
  // Once the cluster has reported its routes, a tool with neither a route nor
  // an operator-set URL is not installed: its `<tool>.<base>` address would be
  // a dead link (Metabase, Strapi, PostHog… after being disabled — the same bug
  // that kept MLflow in the apps drawer, 2026-10-24). Callers treat '' as
  // "unknown" and hide the link.
  if (!toolInstalled(cfg, tool)) return ''
  const reported = cfg?.tools?.[tool]?.url ?? ''
  if (reported && !isInternalHost(safeHost(reported))) return reported.replace(/\/$/, '')
  return base ? `${typeof location !== 'undefined' ? location.protocol : 'https:'}//${tool}.${base}` : ''
}

/**
 * Whether a tool runs on this cluster, as far as the console can tell: routed
 * by the gateway, or pointed at by an operator-set URL. With no route evidence
 * at all (no cluster access, an older BFF), every tool is assumed present —
 * never hide what can't be disproved.
 */
export function toolInstalled(cfg: Pick<AppConfig, 'tools' | 'discoveredApps'> | undefined, tool: string): boolean {
  const routes = cfg?.discoveredApps ?? []
  if (!cfg || routes.length === 0) return true
  if (routes.some((r) => r.id === tool)) return true
  return cfg.tools?.[tool]?.explicit === true
}

/** Reactive {@link toolInstalled}: true while the config loads. */
export function useToolInstalled(tool: string): boolean {
  return toolInstalled(useAppConfig().data, tool)
}

function safeHost(u: string): string {
  try {
    return new URL(u).host
  } catch {
    return ''
  }
}
