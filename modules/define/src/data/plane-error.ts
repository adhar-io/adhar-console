/**
 * Plane error → a sentence a person can act on. Pure (no imports) so it is
 * testable on its own; re-exported from `plane.ts`.
 */

type PlaneFailure = { status?: number; body?: unknown } | undefined

function ownRefusal(err: PlaneFailure): string | undefined {
  if (err?.status !== 403 || !err.body || typeof err.body !== 'object') return undefined
  const b = err.body as { error?: unknown; detail?: unknown }
  return typeof b.error === 'string' && typeof b.detail === 'string' && b.detail ? b.detail : undefined
}

/**
 * Plane knows the console's key, but its account is not a member of what was
 * asked for: an organisation's workspace that does not exist yet, or a project
 * made minutes ago. Plane answers that AND a bad key with 403; only the text
 * tells them apart ("Given API token is not valid"). Reading both as a bad key
 * told every organisation but the platform's that the key was broken (2026-12-19).
 */
export function workspacePending(e: unknown): boolean {
  const err = e as PlaneFailure
  if (err?.status !== 403 || ownRefusal(err)) return false
  const detail = (err.body as { detail?: unknown } | null | undefined)?.detail
  return !(typeof detail === 'string' && /api token|authentication/i.test(detail))
}

/**
 * A sentence a person can act on, from whatever a Plane call threw. The BFF
 * and Plane both answer in JSON — `{error}`, `{detail}`, or DRF field errors
 * (`{name: ["This field is required."]}`) — and the raw `HTTP 400 at …`
 * message names none of that.
 */
export function planeError(e: unknown, fallback = 'Plane request failed.'): string {
  const err = e as { status?: number; body?: unknown; message?: string } | undefined
  const status = err?.status
  const body = err?.body
  if (status === 429) {
    // DRF's throttle answer says when: "Request was throttled. Expected available in 42 seconds."
    const detail = body && typeof body === 'object' ? (body as { detail?: unknown }).detail : undefined
    const secs = typeof detail === 'string' ? Number(detail.match(/available in (\d+)/)?.[1]) : NaN
    return Number.isFinite(secs) && secs > 0
      ? `Plane is rate-limiting the console right now. Try again in ${secs} second${secs === 1 ? '' : 's'}.`
      : 'Plane is rate-limiting the console right now. Try again in a minute.'
  }
  // The console's own refusals (an invitation route, a membership change by
  // someone who is not an organisation admin, a part of Plane only platform
  // staff may use) carry a code AND say why — they are not Plane answering.
  const own = ownRefusal(err)
  if (own) return own
  if (workspacePending(e)) {
    return "The console has no access here yet. The platform creates each organization's Plane workspace, and adds the console to its projects, within five minutes. If this lasts longer, ask an operator to check the plane-project-access job in adhar-system."
  }
  if (status === 401 || status === 403) {
    return 'Plane rejected the console\'s API key. An operator needs to re-run the Plane setup so the console gets a valid token.'
  }
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>
    if (b.error === 'tool_not_configured') return 'Plane is not connected to this console (no PLANE_URL).'
    if (b.error === 'upstream_unreachable') return 'The console could not reach Plane. It may be restarting.'
    for (const key of ['error', 'detail', 'message']) {
      if (typeof b[key] === 'string' && b[key]) return b[key] as string
    }
    const fields = Object.entries(b)
      .filter(([, v]) => Array.isArray(v) && v.length && typeof v[0] === 'string')
      .map(([k, v]) => `${k.replace(/_/g, ' ')}: ${(v as string[])[0]}`)
    if (fields.length) return fields.join(' · ')
  }
  if (status === 404) return 'Plane has no such item, or it was deleted.'
  return e instanceof Error && e.message ? e.message : fallback
}
