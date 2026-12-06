/**
 * Legacy (MCP 2025-03-26 … 2025-11-25) session ids.
 *
 * Handshake-era clients get an `Mcp-Session-Id` from `initialize` and must
 * send it on every later request. The id here is SELF-CONTAINED and signed —
 * `<payload>.<hmac>` with the subject, OAuth client, negotiated version and
 * expiry inside — rather than a key into a process-local map, so:
 *
 *   • any console replica can serve any request of a session (no sticky
 *     routing; a rolling restart does not drop every connected IDE), and
 *   • a session id is useless to anyone but its owner: it is bound to the
 *     token's subject and client, and the bearer is still checked on every
 *     request — the id is never a credential on its own.
 *
 * DELETE revokes on the replica that receives it (a small in-memory deny-list
 * until the id would have expired anyway); other replicas honour it until its
 * TTL. Acceptable because the id grants nothing the caller's token does not.
 *
 * The modern revision (2026-07-28) has no sessions; none of this applies there.
 */

export interface SessionClaims {
  sub: string
  client: string
  version: string
  /** Epoch ms. */
  exp: number
}

const enc = new TextEncoder()

const b64u = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

function fromB64u(s: string): Uint8Array<ArrayBuffer> | null {
  try {
    const pad = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)
    return Uint8Array.from(atob(pad), (c) => c.charCodeAt(0))
  } catch {
    return null
  }
}

export class SessionManager {
  #key: Promise<CryptoKey>
  #revoked = new Map<string, number>()

  constructor(secret: string | null, private readonly now: () => number = Date.now) {
    this.#key = (async () => {
      const raw = secret
        ? new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(`adhar-mcp-session-v1:${secret}`)))
        : crypto.getRandomValues(new Uint8Array(32))
      return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
    })()
  }

  async issue(c: Omit<SessionClaims, 'exp'>, ttlSeconds: number): Promise<string> {
    const nonce = b64u(crypto.getRandomValues(new Uint8Array(9)))
    const body = { s: c.sub, c: c.client, v: c.version, e: this.now() + ttlSeconds * 1000, n: nonce }
    const payload = b64u(enc.encode(JSON.stringify(body)))
    const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await this.#key, enc.encode(payload)))
    return `${payload}.${b64u(sig)}`
  }

  /** The session's claims if the id is authentic, unexpired and not revoked; else null. */
  async verify(id: string): Promise<SessionClaims | null> {
    if (id.length > 1024 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(id)) return null
    if (this.#revoked.has(id)) return null
    const [payload, sig] = id.split('.')
    const sigBytes = fromB64u(sig)
    if (!sigBytes) return null
    const ok = await crypto.subtle.verify('HMAC', await this.#key, sigBytes, enc.encode(payload))
    if (!ok) return null
    const raw = fromB64u(payload)
    if (!raw) return null
    try {
      const b = JSON.parse(new TextDecoder().decode(raw)) as { s?: unknown; c?: unknown; v?: unknown; e?: unknown }
      if (typeof b.s !== 'string' || typeof b.c !== 'string' || typeof b.v !== 'string' || typeof b.e !== 'number') return null
      if (b.e <= this.now()) return null
      return { sub: b.s, client: b.c, version: b.v, exp: b.e }
    } catch {
      return null
    }
  }

  revoke(id: string, exp: number): void {
    const t = this.now()
    if (this.#revoked.size > 10_000) {
      for (const [k, e] of this.#revoked) if (e <= t) this.#revoked.delete(k)
    }
    this.#revoked.set(id, exp)
  }
}
