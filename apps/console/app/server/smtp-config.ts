import { apiServerFetch } from './k8s/gateway.ts'
import { getK8sServiceToken } from './tool-registry.ts'

/**
 * The platform's outgoing-mail settings — ONE Secret, read by two parties.
 *
 *   adhar-system/adhar-smtp
 *     enabled          "true" | "false"
 *     host             SMTP server host name
 *     port             "587", "465", "25", …
 *     security         "starttls" | "ssl" | "none"
 *     from             envelope / header sender address
 *     fromDisplayName  the name shown beside it
 *     username         SMTP AUTH user (empty = no AUTH)
 *     password         SMTP AUTH password (never returned by any API)
 *
 * THIS IS A CONTRACT with the platform: Keycloak's realm `smtpServer` follows
 * this Secret (and `verifyEmail` is on while `enabled` is "true"), so the
 * console's invitation and provisioning emails, Keycloak's set-password and
 * verify-email messages all leave through the same server. The console writes
 * it from Settings → Email (platform admins, smtp-settings.ts) and reads it
 * for every message it sends (mail.ts); the `SMTP_*` / `MAIL_API_*` environment
 * stays a fallback for a console with no Secret.
 *
 * The key names, the namespace and the Secret name are pinned by
 * smtp-settings_test.ts — changing any of them breaks Keycloak's half.
 */

export const SMTP_SECRET_NAME = 'adhar-smtp'
export const SMTP_SECRET_NAMESPACE = 'adhar-system'
export const SMTP_KEYS = ['enabled', 'host', 'port', 'security', 'from', 'fromDisplayName', 'username', 'password'] as const
export type SmtpSecurity = 'starttls' | 'ssl' | 'none'

export interface SmtpSettings {
  enabled: boolean
  host: string
  port: number
  security: SmtpSecurity
  from: string
  fromDisplayName: string
  username: string
  password: string
}

export const DEFAULT_PORT: Record<SmtpSecurity, number> = { starttls: 587, ssl: 465, none: 25 }

function decode(v: unknown): string {
  if (typeof v !== 'string' || !v) return ''
  try {
    const bin = atob(v)
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))
  } catch {
    return ''
  }
}

function encode(s: string): string {
  let bin = ''
  for (const b of new TextEncoder().encode(s)) bin += String.fromCharCode(b)
  return btoa(bin)
}

const isSecurity = (v: string): v is SmtpSecurity => v === 'starttls' || v === 'ssl' || v === 'none'

/** A Secret's `data` (base64 values) → settings. Unknown or missing keys read as empty. */
export function settingsFromSecretData(data: Record<string, unknown> | undefined): SmtpSettings {
  const get = (k: (typeof SMTP_KEYS)[number]) => decode(data?.[k]).trim()
  const security = get('security').toLowerCase()
  const sec: SmtpSecurity = isSecurity(security) ? security : 'starttls'
  const port = Number(get('port'))
  return {
    enabled: get('enabled').toLowerCase() === 'true',
    host: get('host'),
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT[sec],
    security: sec,
    from: get('from'),
    fromDisplayName: get('fromDisplayName'),
    username: get('username'),
    // Not trimmed: a password may end in a space.
    password: decode(data?.password),
  }
}

/** Settings → a Secret's `data`, with EXACTLY the contract's keys. */
export function secretDataFromSettings(s: SmtpSettings): Record<string, string> {
  return {
    enabled: encode(s.enabled ? 'true' : 'false'),
    host: encode(s.host),
    port: encode(String(s.port)),
    security: encode(s.security),
    from: encode(s.from),
    fromDisplayName: encode(s.fromDisplayName),
    username: encode(s.username),
    password: encode(s.password),
  }
}

export function secretPath(): string {
  return `/api/v1/namespaces/${SMTP_SECRET_NAMESPACE}/secrets/${SMTP_SECRET_NAME}`
}

export type SmtpRead =
  | { found: true; settings: SmtpSettings; resourceVersion?: string }
  | { found: false }
  | { error: string }

/** Read the Secret with the console's ServiceAccount. */
export async function readSmtpSecret(token: string | undefined = getK8sServiceToken()): Promise<SmtpRead> {
  if (!token) return { error: 'console ServiceAccount token unavailable' }
  try {
    const res = await apiServerFetch(token, secretPath(), { signal: AbortSignal.timeout(10_000) })
    if (res.status === 404) {
      await res.body?.cancel()
      return { found: false }
    }
    if (!res.ok) {
      await res.body?.cancel()
      return { error: `reading Secret ${SMTP_SECRET_NAMESPACE}/${SMTP_SECRET_NAME} answered HTTP ${res.status}` }
    }
    const obj = (await res.json()) as { data?: Record<string, unknown>; metadata?: { resourceVersion?: string } }
    return { found: true, settings: settingsFromSecretData(obj.data), resourceVersion: obj.metadata?.resourceVersion }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

/* ── the cached view mail.ts sends with ── */

const TTL_MS = 30_000
let cached: { at: number; value: SmtpRead } | null = null

/**
 * The Secret as mail.ts sees it, cached for 30 s, so a save in Settings →
 * Email reaches the next email within half a minute on every replica (and at
 * once on the replica that saved it: `invalidateSmtpCache`). A failed read is
 * not cached: the next send asks again.
 */
export async function cachedSmtpSecret(
  read: () => Promise<SmtpRead> = () => readSmtpSecret(),
  now = Date.now(),
): Promise<SmtpRead> {
  if (cached && now - cached.at < TTL_MS) return cached.value
  const r = await read()
  if (!('error' in r)) cached = { at: now, value: r }
  return r
}

/** Settings that can send: enabled, with a host and a sender. */
export function usableSmtp(s: SmtpSettings): boolean {
  return s.enabled && Boolean(s.host) && Boolean(s.from)
}

export function invalidateSmtpCache(): void {
  cached = null
}

/** RFC 5322 `From:` for the settings. */
export function fromHeader(s: Pick<SmtpSettings, 'from' | 'fromDisplayName'>): string {
  const name = s.fromDisplayName.replace(/["\\\r\n]/g, '').trim()
  return name ? `"${name}" <${s.from}>` : s.from
}
