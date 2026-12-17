/**
 * What to tell someone whose Prometheus query through the console failed.
 *
 * The console answers 503 `{ error: 'tool_not_configured' }` when it has no
 * PROMETHEUS_URL / MIMIR_URL (app/server/proxy.ts) — and ONLY that body means
 * "not configured". Every 503 used to be read that way, so when the console
 * itself was restarting and the gateway answered `no healthy upstream`, a
 * function's Metrics tab said "Prometheus is not configured for this install"
 * on a cluster whose Prometheus was healthy and configured (DigitalOcean,
 * 2026-12-17). A transient answer must read as transient.
 */
export function promFailureMessage(status: number, body?: unknown): string {
  if (isPromNotConfigured(status, body)) return 'Prometheus is not configured for this install.'
  if (status === 401) return 'Your session has expired; sign in again to see metrics.'
  if (status === 502 || status === 503 || status === 504) {
    return `Prometheus could not be reached through the console (HTTP ${status}); the console or Prometheus may be restarting. Try again in a moment.`
  }
  return `Prometheus returned HTTP ${status}.`
}

/** True only for the console's own answer that it has no Prometheus to ask. */
export function isPromNotConfigured(status: number, body?: unknown): boolean {
  if (status !== 503) return false
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body)
    } catch {
      return false
    }
  }
  return typeof body === 'object' && body !== null && (body as { error?: unknown }).error === 'tool_not_configured'
}

/** The body of a failed fetch, for promFailureMessage; never throws. */
export async function promFailureBody(res: Response): Promise<unknown> {
  try {
    return await res.text()
  } catch {
    return undefined
  }
}
