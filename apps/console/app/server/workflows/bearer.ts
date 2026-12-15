import { jwtVerify, type JWTVerifyGetKey } from 'jose'
import { getJwks, getServerAuthConfig } from '@adhar/auth/server'
import type { K8sIdentity } from '../k8s/gateway.ts'

/**
 * CLI bearers for `/api/workflows/temporal/*` (design 0029 D-11, V-31) and for
 * the Argo Workflows actions only argo-server serves — retry, resubmit,
 * approve/reject and the archive, the routes `authz.ts CLI_BEARER_OPS` names
 * (design 0026 drift 19). `adhar workflow` performs those through this BFF so
 * that the SSAR as the caller and the approver policy run on a server for
 * every surface: the API server's service proxy to argo-server would need
 * `services/proxy`, and argo-server enforces no approver rule.
 *
 * No other `/api/*` route accepts a bearer, and this one does not reuse
 * `verifyAccessToken` (`packages/auth/src/server.ts`), which deliberately skips
 * the audience. A bearer is accepted when ALL hold:
 *
 *   • its signature verifies against the realm's JWKS and its issuer is the realm;
 *   • `aud` contains `adhar-console` — the Audience mapper the platform adds to
 *     the public `adhar-cli` client, without which Keycloak would refuse to
 *     exchange it anyway (F-19: the subject token must name the requester);
 *   • `azp` (the client it was issued to) is in `CLI_CLIENTS` — so a token minted
 *     for some other client that happens to carry the audience is refused.
 *
 * The verified token is then treated exactly like a session's: one SSAR as that
 * user, then exchanged for `aud: temporal`. It is never forwarded to Temporal.
 */

export const CONSOLE_AUDIENCE = 'adhar-console'
export const CLI_CLIENTS: readonly string[] = ['adhar-cli']

export interface BearerVerifier {
  issuer: string
  keys: JWTVerifyGetKey
}

export type BearerResult = { ok: true; id: K8sIdentity } | { ok: false; detail: string }

/** `Authorization: Bearer <jwt>` → the token, or null. */
export function bearerOf(req: Request): string | null {
  const h = req.headers.get('authorization') ?? ''
  const m = /^Bearer\s+([A-Za-z0-9._~+/=-]+)$/i.exec(h.trim())
  return m ? m[1] : null
}

export async function verifyCliBearer(token: string, v: BearerVerifier): Promise<BearerResult> {
  let payload: Record<string, unknown>
  try {
    payload = (await jwtVerify(token, v.keys, { issuer: v.issuer, audience: CONSOLE_AUDIENCE, clockTolerance: '30s' })).payload as Record<string, unknown>
  } catch (e) {
    return { ok: false, detail: `The bearer token was refused: ${(e as Error)?.message ?? e}.` }
  }
  const azp = typeof payload.azp === 'string' ? payload.azp : ''
  if (!CLI_CLIENTS.includes(azp)) return { ok: false, detail: `Bearer tokens are accepted from ${CLI_CLIENTS.join(', ')} only (this one was issued to ${azp || 'no client'}).` }
  const sub = typeof payload.sub === 'string' ? payload.sub : ''
  if (!sub) return { ok: false, detail: 'The bearer token names no subject.' }
  const username = typeof payload.preferred_username === 'string' ? payload.preferred_username : undefined
  const groups = Array.isArray(payload.groups) ? payload.groups.filter((g): g is string => typeof g === 'string') : undefined
  return {
    ok: true,
    id: {
      token,
      user: {
        id: sub,
        name: (typeof payload.name === 'string' && payload.name) || username || sub,
        email: typeof payload.email === 'string' ? payload.email : '',
        ...(username ? { username } : {}),
        ...(groups ? { groups } : {}),
      },
    },
  }
}

/** The realm's verifier, or null when sign-in is not configured. */
export async function realBearerVerifier(): Promise<BearerVerifier | null> {
  const cfg = getServerAuthConfig()
  if (!cfg) return null
  return { issuer: cfg.issuer, keys: await getJwks(cfg) }
}
