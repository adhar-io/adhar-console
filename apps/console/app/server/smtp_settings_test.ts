/**
 * Settings → Email and the `adhar-system/adhar-smtp` Secret it writes.
 *
 * The Secret is a CONTRACT with the platform: Keycloak's realm smtpServer
 * follows it, so its name, namespace and exactly these eight keys are pinned
 * here. The password is write-only, only platform admins see or change the
 * settings, and mail.ts sends with the Secret — which, when present, overrides
 * the environment (switching mail off in the console switches it off).
 */
import { assert, assertEquals, assertFalse } from 'jsr:@std/assert@1'
import { EMPTY_SETTINGS, handleSmtpSettings, mergeSettings, type SmtpSettingsDeps } from './smtp-settings.ts'
import {
  secretDataFromSettings,
  settingsFromSecretData,
  SMTP_KEYS,
  SMTP_SECRET_NAME,
  SMTP_SECRET_NAMESPACE,
  type SmtpRead,
  type SmtpSettings,
} from './smtp-config.ts'
import { type MailTransport, pickTransport } from './mail.ts'
import type { RequestContext } from './request-user.ts'
import type { MailMessage } from './mail.ts'

const SAVED: SmtpSettings = {
  enabled: true,
  host: 'smtp.example.test',
  port: 587,
  security: 'starttls',
  from: 'noreply@example.test',
  fromDisplayName: 'Adhar',
  username: 'mailer',
  password: 's3cret-pass',
}

Deno.test('the Secret contract: adhar-system/adhar-smtp with exactly these keys', () => {
  assertEquals([SMTP_SECRET_NAMESPACE, SMTP_SECRET_NAME], ['adhar-system', 'adhar-smtp'])
  assertEquals([...SMTP_KEYS], ['enabled', 'host', 'port', 'security', 'from', 'fromDisplayName', 'username', 'password'])
  const data = secretDataFromSettings(SAVED)
  assertEquals(Object.keys(data).sort(), [...SMTP_KEYS].sort())
  assertEquals(atob(data.enabled), 'true')
  assertEquals(atob(data.port), '587')
  assertEquals(atob(data.security), 'starttls')
  assertEquals(settingsFromSecretData(data), SAVED)
  assertEquals(atob(secretDataFromSettings({ ...SAVED, enabled: false }).enabled), 'false')
})

/** `live`: the caller's groups as Keycloak holds them now (default: the session's); null = Keycloak cannot say. */
function setup(opts: { admin?: boolean; stored?: SmtpSettings | null; live?: string[] | null; deps?: Partial<SmtpSettingsDeps> } = {}) {
  const writes: SmtpSettings[] = []
  const sent: Array<{ msg: MailMessage; s: SmtpSettings }> = []
  let current: SmtpRead = opts.stored === null || opts.stored === undefined ? { found: false } : { found: true, settings: opts.stored }
  const ctx: RequestContext = {
    user: { id: 'u1', email: 'pat@platform.test', name: 'pat', roles: [], groups: opts.admin === false ? ['org-acme-admin'] : ['platform-admin'], tenants: [] },
    activeTenant: 'default',
    org: null,
    access: { role: null, via: null },
    personal: true,
    degraded: false,
  }
  const deps: Partial<SmtpSettingsDeps> = {
    context: () => Promise.resolve(ctx),
    liveGroups: { get: () => Promise.resolve(opts.live === undefined ? ctx.user.groups ?? [] : opts.live), invalidate: () => {} },
    read: () => Promise.resolve(current),
    write: (s) => {
      writes.push(s)
      current = { found: true, settings: s }
      return Promise.resolve({ ok: true })
    },
    send: (msg, s) => {
      sent.push({ msg, s })
      return Promise.resolve({ sent: true, transport: 'smtp' })
    },
    originOk: () => true,
    consoleUrl: () => 'https://console.example.test',
    realm: () => Promise.resolve({ smtpHost: 'smtp.example.test', verifyEmail: true, resetPasswordAllowed: true }),
    reachable: () => Promise.resolve(true),
    mxHosts: () => Promise.resolve([]),
    ...(opts.deps ?? {}),
  }
  const call = async (method: string, sub = '', body?: unknown) => {
    const res = await handleSmtpSettings(
      new Request(`http://console.test/api/settings/smtp${sub ? `/${sub}` : ''}`, {
        method,
        ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
      }),
      sub,
      deps,
    )
    return { status: res.status, body: await res.json(), text: '' }
  }
  return { call, writes, sent }
}

Deno.test('the password is never returned, and a blank one keeps the stored password', async () => {
  const h = setup({ stored: SAVED })
  const got = await h.call('GET')
  assertEquals(got.status, 200)
  assertFalse(JSON.stringify(got.body).includes(SAVED.password))
  assertEquals(got.body.settings.passwordSet, true)
  const saved = await h.call('PUT', '', { host: 'smtp2.example.test', password: '' })
  assertEquals(saved.status, 200)
  assertEquals(h.writes[0].password, SAVED.password, 'blank keeps')
  assertEquals(h.writes[0].host, 'smtp2.example.test')
  assertFalse(JSON.stringify(saved.body).includes(SAVED.password))
  await h.call('PUT', '', { clearPassword: true })
  assertEquals(h.writes[1].password, '')
})

Deno.test('only platform admins see or change the email server', async () => {
  const h = setup({ admin: false, stored: SAVED })
  assertEquals((await h.call('GET')).status, 403)
  assertEquals((await h.call('PUT', '', { host: 'evil.example.test' })).status, 403)
  assertEquals((await h.call('POST', 'test', { to: 'a@b.test' })).status, 403)
  assertEquals(h.writes.length, 0)
})

Deno.test('when Keycloak cannot confirm the caller is a platform admin, the email server is neither shown nor changed', async () => {
  // The session still says platform-admin; Keycloak cannot be asked.
  const h = setup({ stored: SAVED, live: null })
  for (const [m, sub, body] of [['GET', '', undefined], ['PUT', '', { host: 'evil.example.test' }], ['POST', 'test', { to: 'a@b.test' }]] as const) {
    const r = await h.call(m, sub, body)
    assertEquals([r.status, r.body.error], [503, 'authorization_unavailable'], `${m} ${sub}`)
    assertFalse(JSON.stringify(r.body).includes(SAVED.host), 'nothing of the settings is shown')
  }
  assertEquals([h.writes.length, h.sent.length], [0, 0])
  // A platform-admin role Keycloak no longer holds counts for nothing either.
  const stale = setup({ stored: SAVED, live: [] })
  assertEquals((await stale.call('PUT', '', { host: 'evil.example.test' })).status, 403)
  assertEquals(stale.writes.length, 0)
})

Deno.test('validation: incomplete, bad host, header injection and plaintext auth to the internet are refused', () => {
  const p = (body: Record<string, unknown>, stored = EMPTY_SETTINGS) => {
    const r = mergeSettings(body, stored)
    return 'error' in r ? r.error : 'ok'
  }
  assertEquals(p({ enabled: true }), 'incomplete')
  assertEquals(p({ host: 'https://smtp.example.test/x', from: 'a@b.test' }), 'invalid_host')
  assertEquals(p({ host: 'smtp.example.test', from: 'a@b.test\r\nBcc: x@y.test' }), 'invalid_from')
  assertEquals(p({ host: 'smtp.example.test', from: 'a@b.test', fromDisplayName: 'x\r\nBcc: y' }), 'invalid_value')
  assertEquals(p({ port: 70000 }), 'invalid_port')
  assertEquals(p({ security: 'tls1' }), 'invalid_security')
  assertEquals(p({ enabled: true, host: 'smtp.example.test', from: 'a@b.test', security: 'none', username: 'u', password: 'p' }), 'plaintext_auth')
  assertEquals(p({ enabled: true, host: 'mailpit.adhar-system.svc', from: 'a@b.test', security: 'none', username: 'u', password: 'p' }), 'ok')
  assertEquals(p({ enabled: true, host: 'smtp.example.test', port: 465, security: 'ssl', from: 'A@B.test' }), 'ok')
})

Deno.test('a test email goes out with the unsaved form values, the stored password filling a blank one', async () => {
  const h = setup({ stored: SAVED })
  const r = await h.call('POST', 'test', { to: 'pat@platform.test', settings: { host: 'smtp3.example.test', password: '' } })
  assertEquals([r.status, r.body.sent], [200, true])
  assertEquals(h.sent[0].msg.to, 'pat@platform.test')
  assertEquals([h.sent[0].s.host, h.sent[0].s.password], ['smtp3.example.test', SAVED.password])
  assertEquals(h.writes.length, 0, 'testing saves nothing')
  assertEquals((await h.call('POST', 'test', { to: 'nope' })).status, 400)
})

Deno.test('mail.ts: the Secret, when present, decides — disabled means no mail even with SMTP_* set', () => {
  const env: MailTransport = { kind: 'smtp', source: 'env', host: 'env-smtp', port: 25, security: 'none', from: 'env@x.test' }
  const fromEnv = () => env
  assertEquals(pickTransport({ found: false }, fromEnv), env, 'no Secret: the environment')
  const t = pickTransport({ found: true, settings: SAVED }, fromEnv)
  assert(t && t.kind === 'smtp')
  assertEquals([t.source, t.host, t.port, t.security, t.username, t.from], ['secret', SAVED.host, 587, 'starttls', 'mailer', '"Adhar" <noreply@example.test>'])
  assertEquals(pickTransport({ found: true, settings: { ...SAVED, enabled: false } }, fromEnv), null, 'switched off in the console')
  assertEquals(pickTransport({ found: true, settings: { ...SAVED, host: '' } }, fromEnv), null)
})

Deno.test('the page shows what Keycloak has now, and when it will follow', async () => {
  const h = setup({ stored: SAVED })
  const got = await h.call('GET')
  assertEquals(got.body.realm, { smtpHost: 'smtp.example.test', verifyEmail: true, resetPasswordAllowed: true })
  assertEquals(got.body.applyNote, 'Keycloak applies changes within 5 minutes.')
})

Deno.test('an enabled but incomplete server is refused before saving: Keycloak would leave verification off', async () => {
  const h = setup({ stored: EMPTY_SETTINGS })
  const r = await h.call('PUT', '', { enabled: true, host: 'smtp.example.test' })
  assertEquals([r.status, r.body.error], [400, 'incomplete'])
  assert(String(r.body.detail).includes('from address') && String(r.body.detail).includes('Keycloak'))
  assertEquals(h.writes.length, 0)
})

Deno.test('a failed test send says why: the domain\'s incoming (MX) server, or a port the cloud blocks', async () => {
  const fail = (detail: string) => () => Promise.resolve({ sent: false, reason: 'error' as const, detail })
  const godaddy = { ...SAVED, host: 'smtp.secureserver.net', port: 587, security: 'starttls' as const, from: 'admin@adhar.example' }
  const probed: string[] = []
  const h = setup({
    stored: godaddy,
    deps: {
      send: fail('Connection timed out'),
      reachable: (host, port) => {
        probed.push(`${host}:${port}`)
        return Promise.resolve(false)
      },
      mxHosts: (d) => Promise.resolve(d === 'adhar.example' ? ['smtp.secureserver.net', 'mailstore1.secureserver.net'] : []),
    },
  })
  const got = await h.call('POST', 'test', { to: 'pat@platform.test' })
  assertEquals(got.status, 502)
  assertEquals(probed, ['smtp.secureserver.net:587'])
  const d: string = got.body.detail
  assert(d.includes('MX record') && d.includes('smtpout.secureserver.net'), d)
  assert(d.includes('could not connect to smtp.secureserver.net:587') && d.includes('2525'), d)
  assert(d.includes('Connection timed out'), 'the server\'s own words are kept')
  assertFalse(d.includes(SAVED.password))

  // A reachable submission server that rejects the login: only its own words.
  const h2 = setup({ stored: { ...godaddy, host: 'smtpout.secureserver.net' }, deps: { send: fail('535 Authentication failed'), mxHosts: () => Promise.resolve(['smtp.secureserver.net']) } })
  assertEquals((await h2.call('POST', 'test', { to: 'pat@platform.test' })).body.detail, '535 Authentication failed')
})

Deno.test('the page says the saved server cannot be reached, before anyone sends a test', async () => {
  const blocked = { ...SAVED, host: 'smtpout.example.test', port: 465, security: 'ssl' as const }
  const probed: string[] = []
  const reachable = (answer: boolean) => (host: string, port: number) => {
    probed.push(`${host}:${port}`)
    return Promise.resolve(answer)
  }
  const h = setup({ stored: blocked, deps: { reachable: reachable(false) } })
  const got = await h.call('GET', 'delivery')
  assertEquals([got.status, got.body.reachable], [200, false])
  assertEquals(probed, ['smtpout.example.test:465'], 'the SAVED server and port')
  const d: string = got.body.detail
  assert(d.includes('could not connect to smtpout.example.test:465') && d.includes('2525'), d)
  assertFalse(JSON.stringify(got.body).includes(SAVED.password))
  assertEquals(h.sent.length, 0, 'looking never sends mail')

  assertEquals((await setup({ stored: blocked, deps: { reachable: reachable(true) } }).call('GET', 'delivery')).body, { reachable: true })
  // A check that itself breaks accuses nobody.
  const broken = setup({ stored: blocked, deps: { reachable: () => Promise.reject(new Error('no net permission')) } })
  assertEquals((await broken.call('GET', 'delivery')).body, { reachable: true })

  // Mail off or never set up: nothing is probed and nothing is wrong.
  probed.length = 0
  for (const stored of [{ ...blocked, enabled: false }, { ...EMPTY_SETTINGS, enabled: true }, null]) {
    assertEquals((await setup({ stored, deps: { reachable: reachable(false) } }).call('GET', 'delivery')).body, { reachable: null })
  }
  assertEquals(probed, [])

  assertEquals((await setup({ admin: false, stored: blocked }).call('GET', 'delivery')).status, 403)
  assertEquals((await setup({ stored: blocked }).call('POST', 'delivery', {})).status, 404)
})
