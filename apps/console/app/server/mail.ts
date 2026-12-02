import { env } from '@adhar/utils'
import { cachedSmtpSecret, fromHeader, type SmtpRead, type SmtpSettings, usableSmtp } from './smtp-config.ts'

/**
 * Outbound email for the console (invitations, workspace provisioning,
 * notification routing). Set-password and verify-email messages are
 * Keycloak's to send — through the SAME server, because Keycloak's realm
 * follows the `adhar-smtp` Secret too (smtp-config.ts).
 *
 * Where the settings come from, first match wins:
 *
 *   1. **The `adhar-system/adhar-smtp` Secret** — what a platform admin saved in
 *      Settings → Email. When the Secret exists it DECIDES: `enabled: "false"`
 *      means no email, whatever the environment says, so switching mail off
 *      in the console switches it off.
 *   2. **HTTP API** — `MAIL_API_URL` (+ optional `MAIL_API_TOKEN`,
 *      `MAIL_API_AUTH_HEADER`). The console POSTs
 *      `{from, to, subject, text, html}` as JSON (Resend, Mailgun-compatible
 *      gateways, a Kubernetes-side webhook).
 *   3. **SMTP from the environment** — `SMTP_HOST` (+ `SMTP_PORT`,
 *      `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_TLS=starttls|implicit|none`).
 *
 * SMTP is implemented directly over `Deno.connect` / `Deno.startTls`: EHLO →
 * optional STARTTLS → AUTH PLAIN/LOGIN → MAIL/RCPT/DATA. No third-party module,
 * so the container build stays hermetic.
 *
 * When nothing is configured `sendMail` resolves `{ sent: false, reason:
 * 'not_configured' }` — callers still record the in-app notification and tell
 * the user email wasn't sent, rather than pretending it was.
 */

/** How one message leaves. */
export type MailTransport =
  | {
    kind: 'smtp'
    source: 'secret' | 'env'
    host: string
    port: number
    security: 'starttls' | 'ssl' | 'none'
    username?: string
    password?: string
    from: string
  }
  | { kind: 'http'; source: 'env'; url: string; token?: string; authHeader?: string; from: string }

/** An SMTP transport from saved settings (also what Settings → Email tests with). */
export function smtpTransport(s: SmtpSettings, source: 'secret' | 'env' = 'secret'): MailTransport {
  return {
    kind: 'smtp',
    source,
    host: s.host,
    port: s.port,
    security: s.security,
    ...(s.username ? { username: s.username, password: s.password } : {}),
    from: fromHeader(s),
  }
}

function envTransport(): MailTransport | null {
  const url = env('MAIL_API_URL')
  const from = env('MAIL_FROM') ?? env('SMTP_FROM') ?? 'Adhar Console <no-reply@adhar.local>'
  if (url) return { kind: 'http', source: 'env', url, token: env('MAIL_API_TOKEN'), authHeader: env('MAIL_API_AUTH_HEADER'), from }
  const host = env('SMTP_HOST')
  if (!host) return null
  const mode = (env('SMTP_TLS') ?? 'starttls').toLowerCase()
  const security = mode === 'implicit' || mode === 'ssl' ? 'ssl' : mode === 'none' ? 'none' : 'starttls'
  return {
    kind: 'smtp',
    source: 'env',
    host,
    port: Number(env('SMTP_PORT') ?? (security === 'ssl' ? 465 : 587)),
    security,
    username: env('SMTP_USERNAME'),
    password: env('SMTP_PASSWORD'),
    from,
  }
}

/** Pure: the transport a Secret read plus the environment give. */
export function pickTransport(secret: SmtpRead, fromEnv: () => MailTransport | null = envTransport): MailTransport | null {
  if ('found' in secret && secret.found) return usableSmtp(secret.settings) ? smtpTransport(secret.settings) : null
  return fromEnv()
}

/** The transport the next message would use, or null when email is not configured. */
export async function resolveMailTransport(): Promise<MailTransport | null> {
  return pickTransport(await cachedSmtpSecret())
}

export interface MailMessage {
  to: string
  subject: string
  text: string
  html?: string
  replyTo?: string
}

export interface MailResult {
  sent: boolean
  transport?: 'http' | 'smtp'
  reason?: 'not_configured' | 'invalid_recipient' | 'error'
  detail?: string
}

/** Whether any email can be sent right now (Secret, else environment). */
export async function isMailConfigured(): Promise<boolean> {
  return (await resolveMailTransport().catch(() => null)) !== null
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
/** A recipient is one address, never a header injection. */
// deno-lint-ignore no-control-regex
const UNSAFE_RE = /[\r\n\x00]/

export async function sendMail(msg: MailMessage, opts: { transport?: MailTransport | null } = {}): Promise<MailResult> {
  const to = msg.to.trim()
  if (!EMAIL_RE.test(to) || UNSAFE_RE.test(to)) return { sent: false, reason: 'invalid_recipient', detail: msg.to }
  try {
    const transport = opts.transport !== undefined ? opts.transport : await resolveMailTransport()
    if (!transport) return { sent: false, reason: 'not_configured' }
    const clean = { ...msg, to, subject: msg.subject.replace(/[\r\n]+/g, ' ') }
    return transport.kind === 'http' ? await sendViaHttp(clean, transport) : await sendViaSmtp(clean, transport)
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    console.warn('[mail] send failed:', detail)
    return { sent: false, reason: 'error', detail }
  }
}

/* ─────────── HTTP transport ─────────── */

async function sendViaHttp(msg: MailMessage, t: Extract<MailTransport, { kind: 'http' }>): Promise<MailResult> {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (t.token) headers.set(t.authHeader ?? 'authorization', t.token.startsWith('Bearer ') || t.authHeader ? t.token : `Bearer ${t.token}`)
  const res = await fetch(t.url, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(20_000),
    body: JSON.stringify({
      from: t.from,
      to: [msg.to],
      subject: msg.subject,
      text: msg.text,
      html: msg.html,
      reply_to: msg.replyTo,
    }),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    return { sent: false, transport: 'http', reason: 'error', detail: `HTTP ${res.status} ${body.slice(0, 200)}` }
  }
  return { sent: true, transport: 'http' }
}

/* ─────────── SMTP transport ─────────── */

interface SmtpConn {
  read(): Promise<string>
  write(line: string): Promise<void>
  upgrade(hostname: string): Promise<void>
  close(): void
}

function makeConn(conn: Deno.Conn): SmtpConn {
  let current: Deno.Conn = conn
  const dec = new TextDecoder()
  const enc = new TextEncoder()
  return {
    async read() {
      const buf = new Uint8Array(4096)
      const n = await current.read(buf)
      return n ? dec.decode(buf.subarray(0, n)) : ''
    },
    async write(line) {
      await current.write(enc.encode(line))
    },
    async upgrade(hostname) {
      current = await Deno.startTls(current as Deno.TcpConn, { hostname })
    },
    close() {
      try {
        current.close()
      } catch {
        // already closed
      }
    },
  }
}

/** Read a reply and assert its status code prefix (SMTP replies may be multi-line). */
async function expect(conn: SmtpConn, codes: string[], step: string): Promise<string> {
  const reply = await conn.read()
  const code = reply.slice(0, 3)
  if (!codes.includes(code)) throw new Error(`SMTP ${step}: expected ${codes.join('/')}, got ${reply.trim().slice(0, 160)}`)
  return reply
}

/** A whole SMTP conversation may not take longer than this. */
const SMTP_DEADLINE_MS = 30_000

async function sendViaSmtp(msg: MailMessage, t: Extract<MailTransport, { kind: 'smtp' }>): Promise<MailResult> {
  const hostname = t.host
  const mode = t.security
  const port = t.port
  const user = t.username
  const pass = t.password
  const helo = env('SMTP_HELO') ?? 'adhar-console'

  const raw = mode === 'ssl'
    ? await Deno.connectTls({ hostname, port })
    : await Deno.connect({ hostname, port })
  const conn = makeConn(raw)
  // A server that accepts the connection and then says nothing would hold the
  // caller (a provisioning job, a test-send request) forever.
  const deadline = setTimeout(() => conn.close(), SMTP_DEADLINE_MS)
  try {
    await expect(conn, ['220'], 'greeting')
    await conn.write(`EHLO ${helo}\r\n`)
    let ehlo = await expect(conn, ['250'], 'EHLO')

    if (mode === 'starttls') {
      if (!/STARTTLS/i.test(ehlo)) throw new Error('SMTP server does not advertise STARTTLS (choose security "none" to allow plaintext)')
      await conn.write('STARTTLS\r\n')
      await expect(conn, ['220'], 'STARTTLS')
      await conn.upgrade(hostname)
      await conn.write(`EHLO ${helo}\r\n`)
      ehlo = await expect(conn, ['250'], 'EHLO (TLS)')
    }

    if (user && pass) {
      if (/AUTH[ =-][^\n]*PLAIN/i.test(ehlo)) {
        const payload = btoa(`\0${user}\0${pass}`)
        await conn.write(`AUTH PLAIN ${payload}\r\n`)
        await expect(conn, ['235'], 'AUTH PLAIN')
      } else {
        await conn.write('AUTH LOGIN\r\n')
        await expect(conn, ['334'], 'AUTH LOGIN')
        await conn.write(`${btoa(user)}\r\n`)
        await expect(conn, ['334'], 'AUTH username')
        await conn.write(`${btoa(pass)}\r\n`)
        await expect(conn, ['235'], 'AUTH password')
      }
    }

    const from = t.from
    const fromAddr = /<([^>]+)>/.exec(from)?.[1] ?? from
    await conn.write(`MAIL FROM:<${fromAddr}>\r\n`)
    await expect(conn, ['250'], 'MAIL FROM')
    await conn.write(`RCPT TO:<${msg.to.trim()}>\r\n`)
    await expect(conn, ['250', '251'], 'RCPT TO')
    await conn.write('DATA\r\n')
    await expect(conn, ['354'], 'DATA')
    await conn.write(buildMime(from, msg))
    await expect(conn, ['250'], 'body')
    await conn.write('QUIT\r\n')
    return { sent: true, transport: 'smtp' }
  } finally {
    clearTimeout(deadline)
    conn.close()
  }
}

/** RFC 5322 message with a plain/HTML alternative body; dot-stuffed and terminated. */
function buildMime(from: string, msg: MailMessage): string {
  const boundary = `adhar-${crypto.randomUUID()}`
  const headers = [
    `From: ${from}`,
    `To: ${msg.to}`,
    `Subject: ${encodeHeader(msg.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@adhar>`,
    'MIME-Version: 1.0',
    ...(msg.replyTo ? [`Reply-To: ${msg.replyTo}`] : []),
  ]
  let body: string
  if (msg.html) {
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`)
    body = [
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      msg.text,
      `--${boundary}`,
      'Content-Type: text/html; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      msg.html,
      `--${boundary}--`,
    ].join('\r\n')
  } else {
    headers.push('Content-Type: text/plain; charset=utf-8')
    body = msg.text
  }
  // Dot-stuffing: a line that is just "." would otherwise end the DATA phase.
  const stuffed = body.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..')
  return `${headers.join('\r\n')}\r\n\r\n${stuffed}\r\n.\r\n`
}

/** RFC 2047 encode a header value when it isn't plain ASCII. */
function encodeHeader(v: string): string {
  return /^[\x20-\x7E]*$/.test(v) ? v : `=?UTF-8?B?${btoa(unescape(encodeURIComponent(v)))}?=`
}

/* ─────────── templates ─────────── */

export interface ProvisioningMailInput {
  orgName: string
  orgSlug: string
  recipientName?: string
  consoleUrl: string
  steps: Array<{ label: string; status: 'done' | 'skipped' | 'failed'; detail?: string }>
}

/** "Your workspace is ready" — sent when provisioning finishes. */
export function provisioningMail(input: ProvisioningMailInput): MailMessage {
  const failed = input.steps.filter((s) => s.status === 'failed')
  const ok = failed.length === 0
  const greeting = input.recipientName ? `Hi ${input.recipientName},` : 'Hi,'
  const lines = input.steps.map((s) => `  ${s.status === 'done' ? '✓' : s.status === 'skipped' ? '–' : '✗'} ${s.label}${s.detail ? ` — ${s.detail}` : ''}`)
  const text = [
    greeting,
    '',
    ok
      ? `Your Adhar workspace "${input.orgName}" is ready.`
      : `Your Adhar workspace "${input.orgName}" was created, but some steps need attention.`,
    '',
    'What we provisioned:',
    ...lines,
    '',
    `Open the console: ${input.consoleUrl}`,
    '',
    '— Adhar',
  ].join('\n')
  const rows = input.steps
    .map(
      (s) =>
        `<tr><td style="padding:6px 10px;font:14px system-ui;color:${s.status === 'failed' ? '#b91c1c' : s.status === 'skipped' ? '#6b7280' : '#047857'}">${s.status === 'done' ? '✓' : s.status === 'skipped' ? '–' : '✗'}</td><td style="padding:6px 10px;font:14px system-ui;color:#111827">${escapeHtml(s.label)}${s.detail ? `<div style="color:#6b7280;font-size:12px">${escapeHtml(s.detail)}</div>` : ''}</td></tr>`,
    )
    .join('')
  const html = `<div style="background:#f8fafc;padding:24px">
  <div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:16px;overflow:hidden">
    <div style="padding:20px 24px;background:linear-gradient(135deg,#4f46e5,#0ea5e9);color:#fff">
      <div style="font:600 18px system-ui">Your workspace is ready</div>
      <div style="font:14px system-ui;opacity:.9">${escapeHtml(input.orgName)}</div>
    </div>
    <div style="padding:20px 24px">
      <p style="font:14px system-ui;color:#111827;margin:0 0 12px">${escapeHtml(greeting)}</p>
      <p style="font:14px system-ui;color:#374151;margin:0 0 16px">${ok ? `Provisioning finished for <strong>${escapeHtml(input.orgName)}</strong>. Everything below is live on the platform.` : `We created <strong>${escapeHtml(input.orgName)}</strong>, but some steps need attention — details below.`}</p>
      <table style="width:100%;border-collapse:collapse;border:1px solid #e5e7eb;border-radius:10px">${rows}</table>
      <p style="margin:20px 0 0"><a href="${escapeHtml(input.consoleUrl)}" style="display:inline-block;background:#4f46e5;color:#fff;font:600 14px system-ui;padding:10px 18px;border-radius:10px;text-decoration:none">Open the console</a></p>
    </div>
  </div>
</div>`
  return {
    to: '',
    subject: ok ? `Your Adhar workspace "${input.orgName}" is ready` : `Adhar workspace "${input.orgName}" needs attention`,
    text,
    html,
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

/** The shared shell of every console email: a header band, a body, one button. */
function frame(title: string, subtitle: string, bodyHtml: string, button?: { href: string; label: string }): string {
  return `<div style="background:#f8fafc;padding:24px">
  <div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:16px;overflow:hidden">
    <div style="padding:20px 24px;background:linear-gradient(135deg,#4f46e5,#0ea5e9);color:#fff">
      <div style="font:600 18px system-ui">${escapeHtml(title)}</div>
      <div style="font:14px system-ui;opacity:.9">${escapeHtml(subtitle)}</div>
    </div>
    <div style="padding:20px 24px;font:14px system-ui;color:#374151">${bodyHtml}${
    button
      ? `<p style="margin:20px 0 0"><a href="${escapeHtml(button.href)}" style="display:inline-block;background:#4f46e5;color:#fff;font:600 14px system-ui;padding:10px 18px;border-radius:10px;text-decoration:none">${escapeHtml(button.label)}</a></p>`
      : ''
  }</div>
  </div>
</div>`
}

export interface InvitationMailInput {
  kind: 'create-org' | 'join-org'
  link: string
  token: string
  orgName?: string
  role?: 'admin' | 'member'
  team?: string
  invitedBy: string
  expiresAt: string
  note?: string
}

/** The invitation itself: what it is for, the link, and the token to paste. */
export function invitationMail(input: InvitationMailInput): MailMessage {
  const what = input.kind === 'create-org'
    ? 'create an organisation on the Adhar platform'
    : `join ${input.orgName ?? 'an organisation'} on the Adhar platform as ${input.role === 'admin' ? 'an admin' : 'a member'}${input.team ? ` (team ${input.team})` : ''}`
  const expires = new Date(input.expiresAt).toUTCString()
  const text = [
    'Hi,',
    '',
    `${input.invitedBy} invited you to ${what}.`,
    ...(input.note ? ['', `"${input.note}"`] : []),
    '',
    `Accept: ${input.link}`,
    '',
    'If the link does not open, sign up or sign in, then paste this invitation token when the console asks for it:',
    `  ${input.token}`,
    '',
    `The invitation expires ${expires}. If you were not expecting it, ignore this email.`,
    '',
    '— Adhar',
  ].join('\n')
  const html = frame(
    input.kind === 'create-org' ? 'You are invited to Adhar' : `Join ${input.orgName ?? 'an organisation'}`,
    `from ${input.invitedBy}`,
    `<p style="margin:0 0 12px">${escapeHtml(input.invitedBy)} invited you to ${escapeHtml(what)}.</p>${
      input.note ? `<p style="margin:0 0 12px;color:#6b7280">“${escapeHtml(input.note)}”</p>` : ''
    }<p style="margin:0 0 8px">If the button does not work, sign up or sign in and paste this invitation token when the console asks for it:</p><pre style="background:#f3f4f6;border-radius:8px;padding:10px;font:12px ui-monospace,monospace;white-space:pre-wrap;word-break:break-all">${escapeHtml(input.token)}</pre><p style="margin:12px 0 0;color:#6b7280;font-size:12px">Expires ${escapeHtml(expires)}. If you were not expecting this, ignore it.</p>`,
    { href: input.link, label: input.kind === 'create-org' ? 'Create your organisation' : 'Accept the invitation' },
  )
  return {
    to: '',
    subject: input.kind === 'create-org' ? 'Your invitation to create an organisation on Adhar' : `Invitation to join ${input.orgName ?? 'an organisation'} on Adhar`,
    text,
    html,
  }
}

/** A routed notification (notify.ts): its title, description and link. */
export function notificationMail(input: { title: string; description?: string; href?: string; orgName?: string; consoleUrl: string }): MailMessage {
  const link = input.href
    ? /^https?:\/\//.test(input.href) ? input.href : `${input.consoleUrl.replace(/\/$/, '')}${input.href.startsWith('/') ? '' : '/'}${input.href}`
    : input.consoleUrl
  const text = [input.title, ...(input.description ? ['', input.description] : []), '', `Open: ${link}`, '', '— Adhar'].join('\n')
  return {
    to: '',
    subject: `[Adhar${input.orgName ? ` · ${input.orgName}` : ''}] ${input.title}`.slice(0, 200),
    text,
    html: frame(input.title, input.orgName ?? 'Adhar', input.description ? `<p style="margin:0">${escapeHtml(input.description)}</p>` : '', {
      href: link,
      label: 'Open in the console',
    }),
  }
}

/** The "it works" message Settings → Email sends. */
export function testMail(input: { sentBy: string; consoleUrl: string }): MailMessage {
  return {
    to: '',
    subject: 'Adhar test email',
    text: `This is a test email from the Adhar console, sent by ${input.sentBy}.\n\nIf you can read it, outgoing email works.\n\n${input.consoleUrl}`,
    html: frame('Outgoing email works', 'Adhar console', `<p style="margin:0">This is a test email sent by ${escapeHtml(input.sentBy)}. If you can read it, the console can send email.</p>`),
  }
}
