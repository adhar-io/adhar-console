import { decodeJwt } from 'jose'
import { claimsToUser, getServerAuthConfig, verifyAccessToken } from '@adhar/auth/server'
import { type McpConfig, normaliseResource } from './config.ts'

/**
 * The MCP endpoint as an OAuth 2.1 RESOURCE SERVER (MCP authorization spec,
 * RFC 9728, RFC 8707, RFC 6750).
 *
 * Bearer tokens only — the console's session cookie is never accepted here:
 * MCP hosts are not browsers, and a cookie-authenticated JSON-RPC endpoint
 * would be a CSRF target.
 *
 * Verification is the BFF's own: `verifyAccessToken` from @adhar/auth
 * (signature against the realm JWKS, issuer, expiry with the same 60 s skew).
 * On top of it, what a resource server must add:
 *
 *   • AUDIENCE (RFC 8707 §2): the token's `aud` must name THIS resource — its
 *     canonical URI, or an operator-listed alias (MCP_ALLOWED_AUDIENCES). A
 *     token minted for the console BFF (`adhar-console`), kubectl
 *     (`kubernetes`) or any other client is refused, even though the same
 *     realm signed it.
 *   • token type: Keycloak stamps `typ: "Bearer"` on access tokens; ID and
 *     refresh tokens are refused.
 *   • optional client allow-list (`azp`) and required scopes.
 */

export interface McpPrincipal {
  /** Keycloak subject. */
  sub: string
  username?: string
  email: string
  name: string
  /** Group names as the BFF keeps them (last path segment, case kept). */
  groups: string[]
  /** The OAuth client the token was issued to (`azp`). */
  clientId: string
  scopes: string[]
  /** Epoch seconds. */
  exp: number
  /** The raw bearer — handed ONLY to the Kubernetes gateway, as the BFF does for sessions. */
  token: string
}

export interface VerifiedToken {
  /** Claims as the BFF's verifier returns them. */
  claims: {
    sub: string
    email: string
    name: string
    preferred_username?: string
    groups?: string[]
    realm_access?: { roles: string[] }
    resource_access?: Record<string, { roles: string[] }>
    tenants?: string[]
    exp: number
    iat: number
  }
  /** The full (already signature-checked) payload, for aud/azp/scope/typ. */
  payload: Record<string, unknown>
}

export type VerifyToken = (token: string) => Promise<VerifiedToken>

export class AuthUnavailable extends Error {}

/** The BFF's verifier. Throws AuthUnavailable when Keycloak is not configured. */
export const defaultVerifyToken: VerifyToken = async (token) => {
  const cfg = getServerAuthConfig()
  if (!cfg) throw new AuthUnavailable('Keycloak is not configured')
  const claims = await verifyAccessToken(cfg, token)
  return { claims, payload: decodeJwt(token) as Record<string, unknown> }
}

export type AuthOutcome =
  | { ok: true; principal: McpPrincipal }
  | { ok: false; status: 401 | 403 | 503; error?: 'invalid_token' | 'insufficient_scope'; description: string; scope?: string[] }

/** `Authorization: Bearer <token>` — case-insensitive scheme, exactly one token. */
export function bearerFrom(req: Request): string | null {
  const h = req.headers.get('authorization')
  if (!h) return null
  const m = /^Bearer[ ]+([A-Za-z0-9._~+/-]+=*)$/i.exec(h.trim())
  return m ? m[1] : null
}

const asList = (v: unknown): string[] =>
  typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []

export async function authenticate(req: Request, cfg: McpConfig, verify: VerifyToken): Promise<AuthOutcome> {
  const token = bearerFrom(req)
  if (!token) return { ok: false, status: 401, description: 'Bearer token required' }
  if (!cfg.audiences.length) {
    return { ok: false, status: 503, description: 'MCP resource URI is not configured (set AUTH_PUBLIC_URL or MCP_RESOURCE_URL)' }
  }
  let v: VerifiedToken
  try {
    v = await verify(token)
  } catch (e) {
    if (e instanceof AuthUnavailable) return { ok: false, status: 503, description: 'Authorization server is not configured' }
    return { ok: false, status: 401, error: 'invalid_token', description: 'The access token is invalid or expired' }
  }
  const p = v.payload
  const typ = typeof p.typ === 'string' ? p.typ.toLowerCase() : undefined
  if (typ !== undefined && typ !== 'bearer' && typ !== 'at+jwt') {
    return { ok: false, status: 401, error: 'invalid_token', description: 'Not an access token' }
  }
  const aud = asList(p.aud).map(normaliseResource)
  if (!aud.some((a) => cfg.audiences.includes(a))) {
    return { ok: false, status: 401, error: 'invalid_token', description: 'The access token was not issued for this resource (audience mismatch)' }
  }
  const clientId = typeof p.azp === 'string' ? p.azp : typeof p.client_id === 'string' ? p.client_id : ''
  if (cfg.allowedClients && !cfg.allowedClients.has(clientId)) {
    return { ok: false, status: 403, description: 'This OAuth client is not permitted to use the Adhar MCP server' }
  }
  const scopes = typeof p.scope === 'string' ? p.scope.split(' ').filter(Boolean) : []
  const missing = cfg.requiredScopes.filter((s) => !scopes.includes(s))
  if (missing.length) {
    return { ok: false, status: 403, error: 'insufficient_scope', description: 'The access token lacks a required scope', scope: cfg.requiredScopes }
  }
  if (!v.claims.sub) return { ok: false, status: 401, error: 'invalid_token', description: 'Token has no subject' }
  const user = claimsToUser(v.claims)
  return {
    ok: true,
    principal: {
      sub: user.id,
      username: user.username,
      email: user.email,
      name: user.name,
      groups: user.groups ?? [],
      clientId: clientId || 'unknown',
      scopes,
      exp: v.claims.exp,
      token,
    },
  }
}

/* ───────────── RFC 9728 protected resource metadata ───────────── */

/** `/.well-known/oauth-protected-resource<resource path>` for the resource URI. */
export function resourceMetadataUrl(resource: string): string {
  const u = new URL(resource)
  const path = u.pathname === '/' ? '' : u.pathname
  return `${u.origin}/.well-known/oauth-protected-resource${path}`
}

const quote = (s: string) => `"${s.replace(/["\\]/g, '')}"`

/** RFC 6750 §3 / RFC 9728 §5.1 challenge. */
export function wwwAuthenticate(cfg: McpConfig, o: { error?: string; description?: string; scope?: string[] } = {}): string {
  const parts: string[] = []
  if (cfg.resource) parts.push(`resource_metadata=${quote(resourceMetadataUrl(cfg.resource))}`)
  const scope = o.scope ?? cfg.scopes
  if (scope.length) parts.push(`scope=${quote(scope.join(' '))}`)
  if (o.error) parts.push(`error=${quote(o.error)}`)
  if (o.description) parts.push(`error_description=${quote(o.description)}`)
  return parts.length ? `Bearer ${parts.join(', ')}` : 'Bearer'
}

export function protectedResourceMetadata(cfg: McpConfig): Record<string, unknown> | null {
  if (!cfg.resource || !cfg.authorizationServers.length) return null
  return {
    resource: cfg.resource,
    authorization_servers: cfg.authorizationServers,
    ...(cfg.scopes.length ? { scopes_supported: cfg.scopes } : {}),
    bearer_methods_supported: ['header'],
    resource_name: 'Adhar Platform',
  }
}
