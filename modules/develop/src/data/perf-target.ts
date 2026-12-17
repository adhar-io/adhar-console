/**
 * Before a perf test starts: is the thing it measures actually there?
 *
 * A test's BASE_URL names an in-cluster Service — `http://<app>.<env>.svc.cluster.local`.
 * When the application has not been promoted to that environment the name does
 * not resolve, and k6 still runs the whole profile: on DigitalOcean
 * (2026-12-17) four runs against `test` made ~1,600 requests each, every one
 * `lookup <app>.test.svc.cluster.local: no such host`, 0 bytes sent, and each
 * reported a 100% failure rate that read like the application failing under
 * load. Nothing had been promoted to `test` — the shared `dev` verification
 * was failing on another application — so there was nothing to measure.
 *
 * A missing Service is refused with the reason; anything this cannot decide
 * (an external URL, a Service it is not allowed to read) is left to run.
 */

export interface InClusterTarget {
  service: string
  namespace: string
}

const SERVICE_HOST = /^([a-z0-9]([-a-z0-9]*[a-z0-9])?)\.([a-z0-9]([-a-z0-9]*[a-z0-9])?)\.svc(\.cluster\.local)?\.?$/

/** The Service a BASE_URL names, when it names one by its cluster DNS name. */
export function inClusterTarget(baseUrl: string | undefined): InClusterTarget | null {
  if (!baseUrl) return null
  let host: string
  try {
    host = new URL(baseUrl).hostname.toLowerCase()
  } catch {
    return null
  }
  const m = SERVICE_HOST.exec(host)
  return m ? { service: m[1], namespace: m[3] } : null
}

/**
 * Why the test must not start, or null. `serviceExists` answers true / false,
 * or undefined when it could not tell (forbidden, unreachable) — which never
 * blocks a run.
 */
export async function perfTargetProblem(
  baseUrl: string | undefined,
  serviceExists: (namespace: string, name: string) => Promise<boolean | undefined>,
): Promise<string | null> {
  const t = inClusterTarget(baseUrl)
  if (!t) return null
  const exists = await serviceExists(t.namespace, t.service).catch(() => undefined)
  if (exists !== false) return null
  return `${t.service} is not deployed in ${t.namespace}: there is no Service "${t.service}" in namespace "${t.namespace}", ` +
    `so every request in this test would fail before reaching it. Promote the application to ${t.namespace} first, ` +
    `or point the test's BASE_URL at an environment it runs in.`
}
