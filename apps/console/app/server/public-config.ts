import { env } from '@adhar/utils'
import { getDiscovery, getServerAuthConfig, isServerAuthConfigured } from '@adhar/auth/server'
import { publicToolInfo } from './tool-registry.ts'
import { discoverRoutedApps } from './app-discovery.ts'
import { consolePublicUrl, platformDomain } from './domain.ts'
import { getRequestContext } from './request-user.ts'
import { PLATFORM_ORG_SLUG } from './tenancy/org-access.ts'
import { defaultProjectOf, projectsOfOrg } from './tenancy/org-projects.ts'

/**
 * The single source of truth for `GET /api/config` — non-secret runtime
 * configuration for the browser.
 *
 * Two entry points serve this route: the production Deno server
 * (`apps/console/server.ts`) and the TanStack file route
 * (`app/routes/api/config.ts`, dev/SSR). They used to carry two hand-copied
 * bodies that drifted — the server one never gained `giteaOrg` /
 * `argocdProject` / `docsBaseUrl` / `publicBaseDomain`, so on a real install
 * those came back `null` and the client fell back to defaults. Both now call
 * this builder. Secrets are never included.
 */

/**
 * Public base domain tools are exposed under (`<tool>.<base>`), used by the app
 * launcher to build URLs for tools whose external URL the BFF can't report
 * (adhar-controlplane `.svc` URLs). An explicit `ADHAR_BASE_DOMAIN` wins; otherwise it
 * is derived from `AUTH_PUBLIC_URL` by dropping the console's own first label
 * (`console.platform.adhar.io` → `platform.adhar.io`) so one immutable image
 * resolves the right hosts on any cluster/domain. Empty when unknowable — the
 * client then falls back to its own origin.
 */
export function publicBaseDomain(): string {
  // Single source of truth: the platform domain the install was configured
  // with (ADHAR_DOMAIN, else derived from the control-plane / console URL).
  return platformDomain()?.host ?? ''
}

/** Public scheme the platform is served on (from AUTH_PUBLIC_URL; https by default). */
function publicProtocol(): string {
  return platformDomain()?.protocol ?? 'https:'
}

/**
 * Does this realm let a visitor register themselves?
 *
 * Keycloak does not advertise it in OIDC discovery, so we ask the hosted
 * sign-up endpoint: it answers 400 when `registrationAllowed` is false and
 * serves the form (200, or a redirect) when it is true. Briefly cached, because
 * the sign-in page asks on every load and this is a realm setting rather than
 * per-request state.
 */
let selfRegistrationCache: { value: boolean; at: number } | undefined
/**
 * Re-probed after this long. Not cached for the process lifetime: turning
 * registration on is a realm change made *outside* the console, and a console
 * that kept saying "sign-up is turned off" until someone restarted the pod
 * would make a correct platform change look like it had not worked.
 */
const SELF_REG_TTL_MS = 5 * 60_000

async function selfRegistrationAllowed(): Promise<boolean> {
  if (selfRegistrationCache && Date.now() - selfRegistrationCache.at < SELF_REG_TTL_MS) {
    return selfRegistrationCache.value
  }
  const cfg = getServerAuthConfig()
  if (!cfg) return false
  try {
    const { authorization_endpoint } = await getDiscovery(cfg)
    const url = new URL(authorization_endpoint.replace(/\/auth$/, '/registrations'))
    url.searchParams.set('client_id', cfg.clientId)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('scope', 'openid')
    url.searchParams.set('redirect_uri', `${consolePublicUrl()}/api/auth/callback`)
    // /api/config is the first thing every page load waits on: a Keycloak that
    // accepts the connection and never answers must not hold it open.
    const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5_000) })
    // 400 is Keycloak's "registration not allowed". Anything else means the
    // form is reachable; a network failure is not evidence either way, so it is
    // treated as unavailable rather than advertising a door that may not open.
    selfRegistrationCache = { value: res.status !== 400, at: Date.now() }
    await res.body?.cancel()
  } catch {
    selfRegistrationCache = { value: false, at: Date.now() }
  }
  return selfRegistrationCache.value
}

/**
 * Whether a tool's reported URL was deliberately set, rather than derived.
 *
 * `toolUrl()` falls back to `https://<tool>.<base>` for every registry tool, so
 * a URL on the platform's own base domain is not evidence the tool exists —
 * MLflow kept a live tile in the apps drawer after it was uninstalled
 * (2026-10-24) because its derived URL read as "configured". On the base
 * domain only a gateway route proves an app is there (`discoveredApps`); a URL
 * on any other host is an operator pointing at an external service.
 */
export function isExplicitToolUrl(url: string, base: string): boolean {
  if (!url) return false
  if (!base) return true
  try {
    const host = new URL(url).hostname.toLowerCase()
    // `hostname` carries no port and a local base does (`adhar.localtest.me:8443`).
    const b = base.toLowerCase().replace(/^\./, '').replace(/:\d+$/, '')
    return host !== b && !host.endsWith(`.${b}`)
  } catch {
    return false
  }
}

/** The install-wide identifiers — the platform organisation's own. */
export function installBackendIds(): { giteaOrg: string; argocdProject: string; harborProject: string; planeWorkspace: string } {
  return {
    giteaOrg: env('GITEA_TEMPLATES_ORG') ?? env('GITEA_ORG') ?? 'adhar',
    argocdProject: env('ARGOCD_PROJECT') ?? 'default',
    // Harbor project the platform pushes images to (Harbor's default is `library`).
    harborProject: env('HARBOR_PROJECT') ?? 'library',
    // Plane workspace the Define phase works in — never a hardcoded company.
    planeWorkspace: env('PLANE_WORKSPACE') ?? env('PLANE_WORKSPACE_SLUG') ?? env('GITEA_TEMPLATES_ORG') ?? env('GITEA_ORG') ?? 'adhar',
  }
}

/**
 * The backend identifiers for the organisation the caller is working in.
 *
 * They used to be the install's for everyone, so every tenant's Develop,
 * Deliver and Define pages opened the PLATFORM's Gitea org, Argo CD project,
 * Harbor project and Plane workspace (2026-11-29). An organisation's are named
 * after its slug — the Organisation composition creates the Gitea org and the
 * private Harbor project `<slug>`, and Plane workspaces are the organisation's
 * slug (proxy.ts) — and its Argo CD project is one of its Projects' AppProjects
 * (the one named after it, else its only one, else the first). The platform's
 * own organisation, a personal tenant and an anonymous caller keep the
 * install's values.
 */
export function tenantBackendIds(
  org: string | null,
  projects: readonly string[] | null,
  install = installBackendIds(),
): { giteaOrg: string; argocdProject: string; harborProject: string; planeWorkspace: string } {
  if (!org || org === PLATFORM_ORG_SLUG) return install
  const list = projects ?? []
  return {
    giteaOrg: org,
    argocdProject: defaultProjectOf(org, list) ?? list[0] ?? org,
    harborProject: org,
    planeWorkspace: org,
  }
}

async function callerOrg(req: Request | undefined): Promise<string | null> {
  if (!req) return null
  try {
    const ctx = await getRequestContext(req)
    return ctx?.org?.slug ?? null
  } catch {
    return null
  }
}

export async function buildPublicConfig(
  req?: Request,
  deps: { callerOrg: typeof callerOrg; projectsOfOrg: (slug: string) => Promise<string[] | null> } = { callerOrg, projectsOfOrg: (slug) => projectsOfOrg(slug) },
): Promise<Record<string, unknown>> {
  const org = await deps.callerOrg(req)
  const ids = tenantBackendIds(org, org && org !== PLATFORM_ORG_SLUG ? await deps.projectsOfOrg(org) : null)
  const base = publicBaseDomain()
  // Start from the env-driven registry, then overlay what the cluster's
  // gateway actually routes: a discovered app gets its REAL public URL (the
  // registry only knows adhar-controlplane `.svc` URLs, reported as ''), and apps the
  // registry never heard of are added as configured. Discovery is best-effort
  // and can only add — it never marks a configured tool unavailable.
  const tools: Record<string, { configured: boolean; url: string; explicit?: boolean }> = publicToolInfo()
  for (const t of Object.values(tools)) t.explicit = isExplicitToolUrl(t.url, base)
  const discovered = await discoverRoutedApps(base, publicProtocol())
  for (const app of discovered) {
    tools[app.id] = { configured: true, url: app.url, explicit: false }
  }
  return {
    authConfigured: isServerAuthConfigured(),
    // Whether a visitor can create their own account. The console offers
    // "Create a new account", but self-registration is a realm setting that many
    // installs deliberately leave off — and onboarding cannot create an
    // organization for someone who has no account to own it. Knowing this up
    // front lets the sign-in page explain that an administrator must create the
    // account, instead of redirecting into a Keycloak error page.
    selfRegistration: await selfRegistrationAllowed(),
    tools,
    // Baked into the image at build time from the release tag (Dockerfile
    // ARG → ENV); an explicit env override still wins. 'dev' = local run.
    version: env('ADHAR_CONSOLE_VERSION') ?? 'dev',
    // The backend identifiers of the organisation the caller works in (the
    // install's for the platform organisation) — see tenantBackendIds.
    ...ids,
    docsBaseUrl: env('DOCS_BASE_URL') ?? env('DOCS_URL') ?? 'https://docs.adhar.io',
    // Credentials the console holds, never their values — see AppConfig.integrations.
    integrations: { plane: Boolean(env('PLANE_TOKEN')), strapi: Boolean(env('STRAPI_TOKEN')) },
    publicBaseDomain: base,
    // The one URL an install configures; the client derives tool hosts from it
    // exactly the way the server does.
    consoleUrl: consolePublicUrl(),
    // What the gateway exposes under the base domain, for the launcher and
    // for diagnosing "why isn't app X showing up" (`namespace/route`).
    discoveredApps: discovered.map(({ id, url, route, category, ui }) => ({ id, url, route, category, ui })),
  }
}

/** `/api/config` response — same headers from either entry point. */
export async function publicConfigResponse(req?: Request): Promise<Response> {
  return Response.json(await buildPublicConfig(req), { headers: { 'cache-control': 'no-store' } })
}
