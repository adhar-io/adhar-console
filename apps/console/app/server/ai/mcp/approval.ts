import { env } from '@adhar/utils'
import type { AiStore } from '../history-store.ts'

/**
 * Approval tokens for MCP tool calls that need the operator's go-ahead.
 *
 * THE PROBLEM. An approval is decided in the browser, but the call runs on the
 * server, as the caller. If "approved" were just a flag the browser sends, a
 * crafted resume could get the server to run any MCP tool with any arguments
 * — a call the server never proposed and the operator never saw.
 *
 * THE DESIGN. When the run loop pauses on an approval-required call it mints
 * a token: an HMAC-SHA256 over
 *
 *   { v, jti, sub, thr, tc, srv, tool, ah, agent, iat, exp }
 *
 *   sub    the caller's subject   — another person cannot redeem it
 *   thr    the thread id          — nor in another conversation
 *   tc     the tool-call id       — nor for another call
 *   tool   the namespaced tool    — nor for another tool
 *   ah     SHA-256 of the canonical (key-sorted) JSON arguments
 *                                 — nor with different arguments
 *   agent  the agent that asked   — nor under another agent's policy
 *   exp    short-lived (MCP_APPROVAL_TTL_SECONDS, default 600)
 *   jti    random; redeemed at most ONCE (ReplayGuard)
 *
 * The browser gets the token in the pause and must hand it back on resume.
 * The server then re-reads the tool call FROM THE RESUMED MESSAGES, recomputes
 * the argument hash, and runs only if every claim matches. So the browser can
 * approve or decline exactly what the server proposed — nothing else, once.
 *
 * KEY. MCP_APPROVAL_SECRET (≥ 32 chars) if set; otherwise derived from
 * AUTH_COOKIE_SECRET with a domain-separation label (so the cookie key is never
 * used directly); otherwise a random per-process key — fine for one replica,
 * and the console logs that multi-replica installs must set a secret.
 */

const enc = new TextEncoder()

export interface ApprovalClaims {
  v: 1
  jti: string
  sub: string
  thr: string
  tc: string
  srv: string
  tool: string
  ah: string
  agent: string
  iat: number
  exp: number
}

export type ApprovalBinding = Pick<ApprovalClaims, 'sub' | 'thr' | 'tc' | 'srv' | 'tool' | 'ah' | 'agent'>

function b64url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function b64urlDecode(s: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null
  try {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4))
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

/* ─────────────────────────── canonical args hash ─────────────────────────── */

/** JSON with object keys sorted at every depth — the same args always hash the same. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null)
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`
  const o = v as Record<string, unknown>
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`
}

export async function argsHash(args: unknown): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(canonicalJson(args)))))
}

/* ─────────────────────────── key ─────────────────────────── */

let keyPromise: Promise<CryptoKey> | null = null
let keySource = ''

function importKey(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

export function approvalKey(): Promise<CryptoKey> {
  const explicit = env('MCP_APPROVAL_SECRET') ?? ''
  const cookie = env('AUTH_COOKIE_SECRET') ?? ''
  const source = explicit.length >= 32 ? `x:${explicit}` : cookie ? `c:${cookie}` : 'random'
  if (keyPromise && keySource === source) return keyPromise
  keySource = source
  keyPromise = (async () => {
    if (explicit.length >= 32) return importKey(enc.encode(explicit))
    if (cookie) {
      // HMAC(cookieSecret, label) — a derived key, never the cookie key itself.
      const base = await importKey(enc.encode(cookie))
      return importKey(new Uint8Array(await crypto.subtle.sign('HMAC', base, enc.encode('adhar.ai.mcp.approval.v1'))))
    }
    console.warn('[mcp] no MCP_APPROVAL_SECRET or AUTH_COOKIE_SECRET: approval tokens use a per-process key (single replica only)')
    const raw = new Uint8Array(32)
    crypto.getRandomValues(raw)
    return importKey(raw)
  })()
  return keyPromise
}

/** Test hook: forget the derived key (after changing the env). */
export function resetApprovalKey(): void {
  keyPromise = null
  keySource = ''
}

export function approvalTtlMs(): number {
  const v = Number(env('MCP_APPROVAL_TTL_SECONDS') ?? '')
  return (Number.isFinite(v) && v > 0 ? Math.min(Math.floor(v), 3600) : 600) * 1000
}

/* ─────────────────────────── issue / verify ─────────────────────────── */

export async function issueApproval(
  binding: ApprovalBinding,
  opts: { now?: number; ttlMs?: number; key?: CryptoKey } = {},
): Promise<{ token: string; claims: ApprovalClaims }> {
  const now = opts.now ?? Date.now()
  const jti = new Uint8Array(16)
  crypto.getRandomValues(jti)
  const claims: ApprovalClaims = { v: 1, jti: b64url(jti), ...binding, iat: Math.floor(now / 1000), exp: Math.floor((now + (opts.ttlMs ?? approvalTtlMs())) / 1000) }
  const payload = enc.encode(JSON.stringify(claims))
  const key = opts.key ?? (await approvalKey())
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, payload))
  return { token: `${b64url(payload)}.${b64url(sig)}`, claims }
}

export type VerifyResult =
  | { ok: true; claims: ApprovalClaims }
  | { ok: false; reason: 'malformed' | 'bad_signature' | 'expired' | 'mismatch'; field?: keyof ApprovalBinding }

/**
 * Verify a token's signature, expiry and EVERY binding claim against what the
 * server recomputed from the resumed run. Constant-time signature check
 * (crypto.subtle.verify). Does not consume — see ReplayGuard.
 */
export async function verifyApproval(
  token: unknown,
  expect: ApprovalBinding,
  opts: { now?: number; key?: CryptoKey } = {},
): Promise<VerifyResult> {
  if (typeof token !== 'string' || token.length > 4096) return { ok: false, reason: 'malformed' }
  const dot = token.indexOf('.')
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return { ok: false, reason: 'malformed' }
  const payload = b64urlDecode(token.slice(0, dot))
  const sig = b64urlDecode(token.slice(dot + 1))
  if (!payload || !sig) return { ok: false, reason: 'malformed' }
  const key = opts.key ?? (await approvalKey())
  if (!(await crypto.subtle.verify('HMAC', key, sig, payload))) return { ok: false, reason: 'bad_signature' }
  let claims: ApprovalClaims
  try {
    claims = JSON.parse(new TextDecoder().decode(payload)) as ApprovalClaims
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  if (claims.v !== 1 || typeof claims.jti !== 'string' || typeof claims.exp !== 'number') return { ok: false, reason: 'malformed' }
  if ((opts.now ?? Date.now()) >= claims.exp * 1000) return { ok: false, reason: 'expired' }
  for (const field of ['sub', 'thr', 'tc', 'srv', 'tool', 'ah', 'agent'] as const) {
    if (claims[field] !== expect[field]) return { ok: false, reason: 'mismatch', field }
  }
  return { ok: true, claims }
}

/* ─────────────────────────── single use ─────────────────────────── */

export const JTI_TENANT = '_ai'
export const JTI_KIND = 'ai.mcp.approval-used'

/**
 * Remembers redeemed token ids until they would have expired anyway.
 *
 * In-process first (atomic within a replica), then the shared Postgres store
 * so a token redeemed on one replica is refused on another. The cross-replica
 * check is read-then-write — a race narrower than one network round trip,
 * between two requests that must both carry the same, operator-held token.
 */
export class ReplayGuard {
  private readonly used = new Map<string, number>()
  private lastSweep = 0

  constructor(
    private readonly open: () => Promise<AiStore | null> = () => Promise.resolve(null),
    private readonly now: () => number = Date.now,
  ) {}

  /** True exactly once per jti; false for a replay. */
  async consume(claims: Pick<ApprovalClaims, 'jti' | 'exp' | 'sub'>): Promise<boolean> {
    const now = this.now()
    if (now - this.lastSweep > 60_000) {
      this.lastSweep = now
      for (const [k, exp] of this.used) if (exp * 1000 < now) this.used.delete(k)
    }
    if (this.used.has(claims.jti)) return false
    this.used.set(claims.jti, claims.exp)
    const store = await this.open().catch(() => null)
    if (!store) return true
    try {
      if (await store.get(JTI_TENANT, JTI_KIND, claims.jti)) return false
      await store.put(JTI_TENANT, JTI_KIND, claims.jti, { exp: claims.exp }, claims.sub)
      // Rows outlive their token by at most the sweep interval.
      if (Math.random() < 0.05) await store.purgeBefore(JTI_TENANT, JTI_KIND, new Date(now - 2 * 3_600_000), 'created')
    } catch (e) {
      // The in-process record still stands; the store is best effort.
      console.warn('[mcp] approval replay store unavailable:', e instanceof Error ? e.message : e)
    }
    return true
  }
}
