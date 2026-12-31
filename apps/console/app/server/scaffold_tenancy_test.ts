import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import { getServerAuthConfig, signSessionToken } from '@adhar/auth/server'
import { handleScaffold, type ScaffoldDeps } from './scaffolder.ts'
import {
  scaffoldScope,
  type ScaffoldScopeDeps,
  type ScaffoldScopeInput,
} from './tenancy/scaffold-scope.ts'
import type { XrManifest } from './control-plane.ts'

// The scaffolder wrote every tenant's repository into the platform's Gitea
// org, accepted any project (default: the platform's own), overwrote another
// organisation's same-named Application, and copied any repository the admin
// could read into the new one (2026-11-29).

const PROJECTS: Record<string, string> = {
  acme: 'acme',
  'acme-web': 'acme',
  globex: 'globex',
  adhar: 'adhar',
}
const APPS: Record<string, string> = { billing: 'globex', 'acme-api': 'acme' }

const cluster: ScaffoldScopeDeps = {
  projectsOfOrg: (slug) =>
    Promise.resolve(Object.entries(PROJECTS).filter(([, o]) => o === slug).map(([p]) => p).sort()),
  projectOrganisation: (name) => Promise.resolve(PROJECTS[name] ?? null),
  applicationProject: (name) =>
    Promise.resolve(
      APPS[name] ? { exists: true as const, project: APPS[name] } : { exists: false as const },
    ),
}

const base: ScaffoldScopeInput = {
  staff: false,
  org: 'acme',
  gitops: true,
  appName: 'new-svc',
  installGiteaOrg: 'adhar',
  platformTemplatesRepo: 'adhar/adhar-templates',
}

Deno.test("scaffold scope: a member's service goes in their organisation's Gitea org and project", async () => {
  assertEquals(await scaffoldScope(base, cluster), { ok: true, giteaOrg: 'acme', imageOrg: 'acme', project: 'acme' })
  assertEquals(await scaffoldScope({ ...base, requestedProject: 'acme-web' }, cluster), {
    ok: true,
    giteaOrg: 'acme',
    imageOrg: 'acme',
    project: 'acme-web',
  })
})

Deno.test("scaffold scope: a template's default project (the platform's) means the organisation's own in a tenant", async () => {
  assertEquals(await scaffoldScope({ ...base, requestedProject: 'adhar' }, cluster), {
    ok: true,
    giteaOrg: 'acme',
    imageOrg: 'acme',
    project: 'acme',
  })
})

Deno.test("scaffold scope: a member cannot deploy into another organisation's project, or the platform's", async () => {
  for (const p of ['globex']) {
    const r = await scaffoldScope({ ...base, requestedProject: p }, cluster)
    assert(!r.ok)
    assertEquals([r.status, r.error], [403, 'project_not_in_organisation'], p)
  }
  // The platform organisation's members asking for a tenant's project.
  const fromPlatform = await scaffoldScope(
    { ...base, org: 'adhar', requestedProject: 'acme' },
    cluster,
  )
  assert(!fromPlatform.ok && fromPlatform.status === 403)
  const missing = await scaffoldScope({ ...base, requestedProject: 'nope' }, cluster)
  assert(!missing.ok && missing.status === 404)
  const unreadable = await scaffoldScope({ ...base, requestedProject: 'acme' }, {
    ...cluster,
    projectOrganisation: () => Promise.resolve(undefined),
  })
  assert(!unreadable.ok && unreadable.status === 503)
})

Deno.test("scaffold scope: a name another organisation's Application holds is refused, not overwritten", async () => {
  const r = await scaffoldScope({ ...base, appName: 'billing' }, cluster)
  assert(!r.ok)
  assertEquals([r.status, r.error], [409, 'application_name_taken'])
  // The organisation's own application may be re-applied.
  assert((await scaffoldScope({ ...base, appName: 'acme-api' }, cluster)).ok)
  // Staff cannot overwrite across organisations either.
  const staff = await scaffoldScope(
    { ...base, staff: true, org: 'adhar', appName: 'billing' },
    cluster,
  )
  assert(!staff.ok && staff.status === 409)
})

Deno.test('scaffold scope: only staff choose another templates repository; a personal tenant has nowhere to scaffold', async () => {
  const r = await scaffoldScope({ ...base, templatesRepo: 'globex/private' }, cluster)
  assert(!r.ok && r.status === 403)
  assert(
    (await scaffoldScope(
      { ...base, staff: true, org: 'adhar', templatesRepo: 'globex/private' },
      cluster,
    )).ok,
  )
  const personal = await scaffoldScope({ ...base, org: null }, cluster)
  assert(!personal.ok && personal.status === 409)
})

Deno.test('scaffold scope: platform staff keep the install org and the platform project by default', async () => {
  assertEquals(await scaffoldScope({ ...base, staff: true, org: 'adhar' }, cluster), {
    ok: true,
    giteaOrg: 'adhar',
    imageOrg: 'adhar',
    project: 'adhar',
  })
  assertEquals(await scaffoldScope({ ...base, staff: true, org: null }, cluster), {
    ok: true,
    giteaOrg: 'adhar',
    imageOrg: 'adhar',
    project: 'adhar',
  })
  // Working in a tenant organisation, staff scaffold into it like its members.
  assertEquals(await scaffoldScope({ ...base, staff: true, org: 'globex' }, cluster), {
    ok: true,
    giteaOrg: 'globex',
    imageOrg: 'globex',
    project: 'globex',
  })
})

Deno.test('scaffold scope: a service made for a team goes in that team’s project, so its catalog lists it', async () => {
  const OWNED: Record<string, string[]> = { 'acme/web': ['acme-web'], 'acme/many': ['acme-a', 'acme-b'], 'adhar/ops': ['adhar-ops'] }
  const deps = { ...cluster, projectsOfTeam: (o: string, t: string) => Promise.resolve(OWNED[`${o}/${t}`] ?? []) }
  const project = async (i: Partial<ScaffoldScopeInput>) => {
    const r = await scaffoldScope({ ...base, ...i }, deps)
    return r.ok ? r.project : r.error
  }
  for (const owner of ['group:web', 'group:default/web', 'web']) assertEquals(await project({ owner }), 'acme-web', owner)
  assertEquals(await project({ owner: 'group:many' }), 'acme-a')
  // A team without a project, or none named: the organisation's default, as before.
  assertEquals(await project({ owner: 'group:design' }), 'acme')
  assertEquals(await project({}), 'acme')
  // Asked for by name wins.
  assertEquals(await project({ owner: 'group:web', requestedProject: 'acme' }), 'acme')
  assertEquals(await project({ staff: true, org: 'adhar', owner: 'group:ops' }), 'adhar-ops')
})

/* ── the handler applies it before creating anything ── */

const ENV: Record<string, string> = {
  NODE_ENV: 'development',
  KEYCLOAK_URL: 'http://keycloak.test',
  AUTH_CLIENT_SECRET: 'client-secret',
  AUTH_COOKIE_SECRET: 'c'.repeat(40),
  AUTH_COOKIE_SECURE: 'false',
  GITEA_URL: 'http://gitea.test',
  GITEA_USERNAME: 'gitea_admin',
  GITEA_PASSWORD: 'pw',
  GITEA_ORG: 'adhar',
}

async function scaffoldAs(
  org: string,
  body: Record<string, unknown>,
  scope: ScaffoldScopeDeps = cluster,
): Promise<{ status: number; gitea: string[]; applied: XrManifest[] }> {
  const prev = Object.fromEntries(Object.keys(ENV).map((k) => [k, Deno.env.get(k)]))
  for (const [k, v] of Object.entries(ENV)) Deno.env.set(k, v)
  const gitea: string[] = []
  const applied: XrManifest[] = []
  const real = globalThis.fetch
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.startsWith('http://gitea.test')) {
      gitea.push(`${(init?.method ?? 'GET').toUpperCase()} ${new URL(url).pathname}`)
      if (url.endsWith('/repos') && init?.method === 'POST') {
        const { name } = JSON.parse(String(init.body)) as { name: string }
        const owner = url.split('/orgs/')[1].split('/')[0]
        return Promise.resolve(
          Response.json({
            html_url: `http://gitea.test/${owner}/${name}`,
            clone_url: `http://gitea.test/${owner}/${name}.git`,
          }, { status: 201 }),
        )
      }
      return Promise.resolve(Response.json({}, { status: 201 }))
    }
    return Promise.resolve(new Response('', { status: 404 }))
  }) as typeof fetch
  const deps: ScaffoldDeps = {
    organisation: () => Promise.resolve(org),
    requirePermission: () => Promise.resolve(null),
    scope,
    applyApplication: (m) => {
      applied.push(m)
      return Promise.resolve({ ok: true, status: 200, detail: 'applied' })
    },
  }
  try {
    const cfg = getServerAuthConfig()!
    const token = await signSessionToken({
      user: {
        id: 'u1',
        email: 'jane@acme.io',
        name: 'Jane',
        roles: [],
        groups: [`org-${org}`],
        tenants: [],
      },
      accessToken: 'at',
      expiresAt: Date.now() + 3_600_000,
      authTime: Date.now(),
      activeTenant: '',
    }, cfg)
    const res = await handleScaffold(
      new Request('http://console/api/scaffold', {
        method: 'POST',
        headers: { cookie: `${cfg.cookieName}=${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      deps,
    )
    await res.body?.cancel()
    return { status: res.status, gitea, applied }
  } finally {
    globalThis.fetch = real
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) Deno.env.delete(k)
      else Deno.env.set(k, v)
    }
  }
}

Deno.test("scaffold: a member's repository is created in their organisation and registered in its project", async () => {
  const r = await scaffoldAs('acme', { name: 'new-svc', scaffold: { gitops: true } })
  assertEquals(r.status, 200)
  assertEquals(r.gitea[0], 'POST /api/v1/orgs/acme/repos')
  assertEquals(r.applied.map((m) => [m.metadata.name, m.spec.parameters.project]), [[
    'new-svc',
    'acme',
  ]])
  assert(
    String((r.applied[0].spec.parameters.source as { repoURL: string }).repoURL).includes(
      '/acme/new-svc',
    ),
  )
})

Deno.test('scaffold: a refused scaffold creates nothing — no repository, no Application', async () => {
  const taken = await scaffoldAs('acme', { name: 'billing', scaffold: { gitops: true } })
  assertEquals(taken.status, 409)
  assertEquals(taken.gitea, [])
  assertEquals(taken.applied, [])
  const theirs = await scaffoldAs('acme', {
    name: 'new-svc',
    params: { project: 'globex' },
    scaffold: { gitops: true },
  })
  assertEquals(theirs.status, 403)
  assertEquals(theirs.gitea, [])
})

// A project created since 2026-12-31 has a Gitea organisation of its own, named
// after it (Project status.giteaOrganisation): its services' repositories go
// there, while the image stays the organisation's Harbor project.
const OWN_GITEA: Record<string, string> = { 'acme-web': 'acme-web', acme: 'acme' }
const withOwnGitea: ScaffoldScopeDeps = {
  ...cluster,
  projectGiteaOrganisation: (name) => Promise.resolve(OWN_GITEA[name] ?? null),
}

Deno.test("scaffold scope: a project's own Gitea organisation holds its services' repositories", async () => {
  assertEquals(await scaffoldScope({ ...base, requestedProject: 'acme-web' }, withOwnGitea), {
    ok: true,
    giteaOrg: 'acme-web',
    imageOrg: 'acme',
    project: 'acme-web',
  })
  // A project whose repositories are its organisation's (created before, or
  // not composed yet) keeps them there.
  assertEquals(await scaffoldScope(base, withOwnGitea), { ok: true, giteaOrg: 'acme', imageOrg: 'acme', project: 'acme' })
  assertEquals(await scaffoldScope({ ...base, staff: true, org: 'adhar' }, withOwnGitea), {
    ok: true,
    giteaOrg: 'adhar',
    imageOrg: 'adhar',
    project: 'adhar',
  })
  // Never a guess: an unreadable answer refuses before anything is created.
  const unreadable = await scaffoldScope({ ...base, requestedProject: 'acme-web' }, {
    ...withOwnGitea,
    projectGiteaOrganisation: () => Promise.resolve(undefined),
  })
  assert(!unreadable.ok && unreadable.status === 503)
  // Another organisation's project is still refused first.
  const theirs = await scaffoldScope({ ...base, requestedProject: 'globex' }, {
    ...withOwnGitea,
    projectGiteaOrganisation: () => Promise.resolve('globex'),
  })
  assert(!theirs.ok && theirs.status === 403)
})

Deno.test("scaffold: a service of a project with its own Gitea organisation is created and deployed from there", async () => {
  const r = await scaffoldAs('acme', { name: 'new-svc', params: { project: 'acme-web' }, scaffold: { gitops: true } }, withOwnGitea)
  assertEquals(r.status, 200)
  assertEquals(r.gitea[0], 'POST /api/v1/orgs/acme-web/repos')
  assertEquals(r.applied.map((m) => [m.metadata.name, m.spec.parameters.project]), [['new-svc', 'acme-web']])
  assert(String((r.applied[0].spec.parameters.source as { repoURL: string }).repoURL).includes('/acme-web/new-svc'))
})
