import { getRequestContext } from '../request-user.ts'
import { isPlatformAdmin } from '../tenancy/org-access.ts'
import { sharedLiveGroups } from '../tenancy/entitlement.ts'

/**
 * Who is asking, as the AI history and audit routes need it. Always resolved
 * SERVER-SIDE from the session (request-user.ts) — never from anything the
 * browser put in a body or header.
 */
export interface AiCaller {
  /** Keycloak subject. */
  id: string
  email: string
  name: string
  /** The tenant this request is scoped to (organisation or personal). */
  tenant: string
  /** The organisation's slug, null for a personal tenant. */
  org: string | null
  /** Groups from the token — a fallback only; admin checks read Keycloak live. */
  groups: string[]
  refreshedCookie?: string
}

export async function resolveAiCaller(req: Request): Promise<AiCaller | null> {
  const ctx = await getRequestContext(req).catch(() => null)
  if (!ctx) return null
  return {
    id: ctx.user.id,
    email: ctx.user.email ?? '',
    name: ctx.user.name ?? '',
    tenant: ctx.activeTenant,
    org: ctx.org?.slug ?? null,
    groups: ctx.user.groups ?? [],
    refreshedCookie: ctx.refreshedCookie,
  }
}

/**
 * Platform staff, read live from Keycloak (a demoted admin loses access at
 * once). When Keycloak cannot be asked the caller is NOT staff: the token's
 * groups are what a demoted admin still carries until it expires, and not
 * being staff only narrows the caller to their own organisation.
 */
export async function callerIsPlatformAdmin(c: AiCaller): Promise<boolean> {
  const live = await sharedLiveGroups.get(c.id, 0).catch(() => null)
  return (live ? isPlatformAdmin(live) : false)
}

export function withCookie(res: Response, cookie?: string): Response {
  if (cookie) res.headers.append('set-cookie', cookie)
  return res
}
