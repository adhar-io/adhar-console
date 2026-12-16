/**
 * Test harness for the tool proxy: a real signed session cookie (so the proxy's
 * own session and group checks run), tool URLs pointing at fake hosts, and a
 * stubbed `fetch` that records every upstream call. Not a test file itself.
 */
import { getServerAuthConfig, signSessionToken } from '@adhar/auth/server'
import { proxyToolRequest } from './proxy.ts'
import type { ScopeContext } from './tool-scope.ts'

const ENV: Record<string, string> = {
  NODE_ENV: 'development',
  KEYCLOAK_URL: 'http://keycloak.test',
  AUTH_CLIENT_SECRET: 'client-secret',
  AUTH_COOKIE_SECRET: 'c'.repeat(40),
  AUTH_COOKIE_SECURE: 'false',
  ARGOCD_URL: 'http://argocd.test',
  ARGOCD_USERNAME: 'admin',
  ARGOCD_PASSWORD: 'pw',
  METABASE_URL: 'http://metabase.test',
  METABASE_USERNAME: 'admin',
  METABASE_PASSWORD: 'pw',
  GITEA_URL: 'http://gitea.test',
  GITEA_USERNAME: 'gitea_admin',
  GITEA_PASSWORD: 'pw',
}

export interface UpstreamCall {
  url: string
  method: string
  headers: Headers
}

export interface Harness {
  /** Proxy `/api/svc/<tool>/<splat>` as a user with these groups. */
  call(
    tool: string,
    splat: string,
    who: { groups: string[]; email?: string; organisations?: string[] },
    scope?: ScopeContext,
    init?: { method?: string; body?: string; headers?: Record<string, string> },
  ): Promise<Response>
  /** Answer upstream URLs starting with `http://<prefix>` with this JSON. */
  answer(prefix: string, body: unknown, status?: number): void
  upstreamCalls(host: string): UpstreamCall[]
}

const DENY_ALL: ScopeContext = {
  org: null,
  namespaces: () => Promise.resolve(new Set()),
  argoProjects: () => Promise.resolve(new Set()),
  argoAppProject: () => Promise.resolve(null),
  harborProjects: new Set(),
  harborProjectName: () => Promise.resolve(null),
  planeWorkspaces: new Set(),
  coderOwner: () => Promise.resolve(null),
  coderOwnerOf: () => Promise.resolve(null),
}

export async function withProxyHarness(fn: (h: Harness) => Promise<void>): Promise<void> {
  const prev = Object.fromEntries(Object.keys(ENV).map((k) => [k, Deno.env.get(k)]))
  for (const [k, v] of Object.entries(ENV)) Deno.env.set(k, v)
  const calls: UpstreamCall[] = []
  const answers: Array<{ prefix: string; body: unknown; status: number }> = []
  const realFetch = globalThis.fetch
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET'))
      .toUpperCase()
    calls.push({
      url,
      method,
      headers: new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)),
    })
    if (url.endsWith('/api/v1/session')) {
      return Promise.resolve(Response.json({ token: 'argocd-admin-session' }))
    }
    if (url.endsWith('/api/session')) {
      return Promise.resolve(Response.json({ id: 'metabase-admin-session' }))
    }
    // Gitea's Keycloak-source account for the session's subject (`u-<email>`).
    if (url.includes('/api/v1/admin/users?')) {
      const sub = new URL(url).searchParams.get('login_name') ?? ''
      const email = sub.replace(/^u-/, '')
      return Promise.resolve(Response.json([{ login: email.split('@')[0], email, login_name: sub, source_id: 2 }]))
    }
    if (url.includes('/admin/emails/search')) {
      const q = new URL(url).searchParams.get('q') ?? ''
      return Promise.resolve(Response.json([{ email: q, username: q.split('@')[0] }]))
    }
    const hit =
      answers.filter((a) => url.startsWith(`http://${a.prefix}`)).sort((a, b) =>
        b.prefix.length - a.prefix.length
      )[0]
    if (hit) return Promise.resolve(Response.json(hit.body, { status: hit.status }))
    return Promise.resolve(Response.json({}))
  }) as typeof fetch
  const h: Harness = {
    async call(tool, splat, who, scope, init) {
      const cfg = getServerAuthConfig()!
      const email = who.email ?? 'jane@acme.io'
      const token = await signSessionToken({
        user: {
          id: `u-${email}`,
          email,
          name: 'Jane',
          username: email,
          roles: [],
          groups: who.groups,
          tenants: [],
        },
        accessToken: 'user-access-token',
        expiresAt: Date.now() + 3_600_000,
        authTime: Date.now(),
        activeTenant: '',
      }, cfg)
      const req = new Request(`http://console/api/svc/${tool}/${splat}`, {
        method: init?.method ?? 'GET',
        body: init?.body,
        headers: { cookie: `${cfg.cookieName}=${token}`, ...(init?.headers ?? {}) },
      })
      return await proxyToolRequest(req, tool, splat.split('?')[0], {
        scopeContext: () => Promise.resolve(scope ?? DENY_ALL),
        organisations: who.organisations ? () => Promise.resolve(who.organisations!) : undefined,
      })
    },
    answer(prefix, body, status = 200) {
      answers.push({ prefix, body, status })
    },
    upstreamCalls(host) {
      return calls.filter((c) => new URL(c.url).host === host)
    },
  }
  try {
    await fn(h)
  } finally {
    globalThis.fetch = realFetch
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) Deno.env.delete(k)
      else Deno.env.set(k, v)
    }
  }
}
