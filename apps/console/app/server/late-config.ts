import { env } from '@adhar/utils'
import { getK8sServiceToken } from './tool-registry.ts'
import { apiServerFetch } from './k8s/gateway.ts'

/**
 * Connection settings that arrive AFTER the console has started.
 *
 * Plane's API key, the AI model and Strapi's token are written into Secrets
 * by setup jobs that finish minutes after the console's pod is up — on a
 * fresh install Plane's took ten. The Deployment reads them as optional env
 * vars, which are fixed at pod start, so the console said "Plane isn't
 * connected" until a reload job noticed and restarted it. Anyone who opened
 * the console in that window was told a working platform was misconfigured.
 *
 * So the console reads those same Secrets itself, with its own
 * ServiceAccount, and applies them to its environment as they appear (and
 * when they rotate). Everything that reads configuration does so per request
 * (`getToolRegistry`, `/api/config`, the AI provider), so a value applied
 * here takes effect on the next request — no restart, no window.
 *
 * Only ever inside a cluster, only the keys listed here, and never logged:
 * a log line names the env var, not its value.
 */

export interface LateSecret {
  secret: string
  /** env var → key in the Secret. */
  keys: Record<string, string>
}

export const LATE_SECRETS: LateSecret[] = [
  { secret: 'plane-api-token', keys: { PLANE_URL: 'PLANE_URL', PLANE_TOKEN: 'PLANE_TOKEN', PLANE_WORKSPACE: 'PLANE_WORKSPACE', PLANE_STORAGE_URL: 'PLANE_STORAGE_URL' } },
  { secret: 'adhar-ai-llm', keys: { AI_MODEL: 'PRIMARY_MODEL', AI_SECONDARY_MODEL: 'SECONDARY_MODEL' } },
  { secret: 'strapi-api-token', keys: { STRAPI_URL: 'STRAPI_URL', STRAPI_TOKEN: 'STRAPI_TOKEN' } },
  // Design Files' Penpot access token, written by the penpot package's
  // penpot-console-token Job (an "Adhar Console" robot account's token). Only
  // the token: PENPOT_URL stays the Deployment's literal. Optional — Penpot is
  // an add-on, so its absence never keeps the fast refresh running.
  { secret: 'penpot-api-token', keys: { PENPOT_TOKEN: 'PENPOT_TOKEN' } },
]

/** Keys a working install may legitimately never have. */
const OPTIONAL_LATE_KEYS = new Set(['AI_SECONDARY_MODEL', 'PLANE_STORAGE_URL', 'PENPOT_TOKEN'])

/**
 * Which env vars a Secret's data changes. A key that is absent or empty in
 * the Secret never clears a value the console already has: a Secret that is
 * mid-write, or one an operator overrode with a plain env var, must not
 * disconnect a working console.
 */
export function lateUpdates(def: LateSecret, data: Record<string, string> | undefined, current: (name: string) => string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, key] of Object.entries(def.keys)) {
    const raw = data?.[key]
    if (!raw) continue
    let value: string
    try {
      value = new TextDecoder().decode(Uint8Array.from(atob(raw), (c) => c.charCodeAt(0))).trim()
    } catch {
      continue
    }
    if (value && value !== current(name)) out[name] = value
  }
  return out
}

/** Every env var the late Secrets feed is set. */
export function lateComplete(current: (name: string) => string | undefined): boolean {
  return LATE_SECRETS.every((d) => Object.keys(d.keys).filter((k) => !OPTIONAL_LATE_KEYS.has(k)).every((k) => !!current(k)))
}

function namespace(): string {
  const fromEnv = env('POD_NAMESPACE') ?? env('ADHAR_NAMESPACE')
  if (fromEnv) return fromEnv
  try {
    return Deno.readTextFileSync('/var/run/secrets/kubernetes.io/serviceaccount/namespace').trim() || 'adhar-system'
  } catch {
    return 'adhar-system'
  }
}

async function refreshOnce(ns: string): Promise<void> {
  const token = getK8sServiceToken()
  if (!token) return
  for (const def of LATE_SECRETS) {
    try {
      const res = await apiServerFetch(token, `/api/v1/namespaces/${encodeURIComponent(ns)}/secrets/${encodeURIComponent(def.secret)}`, { signal: AbortSignal.timeout(8000) })
      if (!res.ok) {
        // 404 = the setup job has not published it yet; 403 = this install does not let the console read it.
        await res.body?.cancel()
        continue
      }
      const data = ((await res.json()) as { data?: Record<string, string> }).data
      const updates = lateUpdates(def, data, (n) => Deno.env.get(n))
      for (const [name, value] of Object.entries(updates)) Deno.env.set(name, value)
      if (Object.keys(updates).length) console.log(`[late-config] applied ${Object.keys(updates).join(', ')} from Secret ${def.secret} — no restart needed`)
    } catch {
      /* the apiserver was unreachable this round; the next one retries */
    }
  }
}

/**
 * Start reading late Secrets: every 20 seconds while something is still
 * missing (a fresh install), every 5 minutes after that (rotation). Returns a
 * stop function. A no-op outside a cluster.
 */
export function startLateConfig(): () => void {
  if (!env('KUBERNETES_SERVICE_HOST') || !getK8sServiceToken()) return () => {}
  const ns = namespace()
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const tick = async () => {
    if (stopped) return
    await refreshOnce(ns)
    if (stopped) return
    timer = setTimeout(tick, lateComplete((n) => Deno.env.get(n)) ? 5 * 60_000 : 20_000)
  }
  void tick()
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}
