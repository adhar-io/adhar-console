/**
 * Projects through the control plane: a Project XR's name is its namespace,
 * global across the platform, so the console names its projects
 * `<org>-<project>` and never writes over (or deletes) a Project XR of
 * another organisation that happens to share the name. Readiness is what the
 * XR's conditions say.
 */
import { assert, assertEquals } from 'jsr:@std/assert@1'
import { applyXr, deleteConsoleXr, projectManifest, projectXrName, readinessOf } from './control-plane.ts'

Deno.env.set('K8S_API_URL', 'https://apiserver.test')

function stubProjects(objects: Record<string, unknown>) {
  const calls: Array<{ url: string; method: string }> = []
  const real = globalThis.fetch
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
    const method = (init?.method ?? 'GET').toUpperCase()
    calls.push({ url: url.toString(), method })
    const name = url.pathname.split('/projects/')[1]
    if (method === 'GET' && !name) return Promise.resolve(Response.json({ items: Object.values(objects) }))
    if (method === 'GET') {
      const obj = objects[name]
      return Promise.resolve(obj ? Response.json(obj) : new Response('not found', { status: 404 }))
    }
    return Promise.resolve(new Response('{}', { status: 200 }))
  }) as typeof fetch
  return { calls, restore: () => void (globalThis.fetch = real) }
}

Deno.test('a console project is named <org>-<project>; the default project is the organisation', () => {
  assertEquals(projectXrName('acme', 'web'), 'acme-web')
  assertEquals(projectXrName('acme', 'acme'), 'acme')
  assertEquals(projectXrName('acme', 'acme-web'), 'acme-web')
  assert(projectXrName('a'.repeat(30), 'b'.repeat(30)).length <= 40)
  const m = projectManifest({ name: 'acme-web', organisation: 'acme', team: 'core', environments: ['dev', 'prod'] })
  assertEquals(m.kind, 'Project')
  assertEquals(m.metadata.namespace, 'adhar-system')
  assertEquals(m.spec.parameters, {
    name: 'acme-web',
    organisation: 'acme',
    team: 'core',
    environments: [
      { name: 'dev', tier: 'dev', autoPromote: true },
      { name: 'prod', tier: 'prod', autoPromote: false },
    ],
  })
  assertEquals(m.metadata.labels['adhar.io/organisation'], 'acme')
})

const betasWeb = {
  metadata: { name: 'acme-web', labels: { 'adhar.io/managed-by': 'adhar-console' } },
  spec: { parameters: { name: 'acme-web', organisation: 'acme-corp', team: 'core' } },
}

Deno.test('a Project XR of another organisation with the same name is refused, never rewritten', async () => {
  const s = stubProjects({ 'acme-web': betasWeb })
  try {
    const out = await applyXr(projectManifest({ name: 'acme-web', organisation: 'acme', team: 'core' }), 'tok')
    assertEquals([out.ok, out.status], [false, 409])
    assertEquals(s.calls.filter((c) => c.method !== 'GET').length, 0)
  } finally {
    s.restore()
  }
})

Deno.test('deleting a project never deletes another organisation\'s Project XR of that name', async () => {
  const s = stubProjects({ 'acme-web': betasWeb })
  try {
    const out = await deleteConsoleXr(projectManifest({ name: 'acme-web', organisation: 'acme', team: 'core' }), 'tok')
    assertEquals(out.ok, true)
    assertEquals(s.calls.filter((c) => c.method === 'DELETE').length, 0)
  } finally {
    s.restore()
  }
})

Deno.test('readiness is the XR\'s conditions: Ready, TenancyReady, and a refusal in Crossplane\'s words', () => {
  const cond = (...c: Array<[string, string, string?, string?]>) => ({ status: { conditions: c.map(([type, status, reason, message]) => ({ type, status, reason, message })) } })
  assertEquals(readinessOf('Project', 'p', null).state, 'missing')
  assertEquals(readinessOf('Project', 'p', cond(['Synced', 'True'], ['Ready', 'False', 'Creating'])).state, 'waiting')
  assertEquals(readinessOf('Project', 'p', cond(['Synced', 'True'], ['Ready', 'True'])).state, 'ready')
  // Ready but its team does not exist yet: not done.
  const t = readinessOf('Project', 'p', cond(['Synced', 'True'], ['Ready', 'True'], ['TenancyReady', 'False', 'TeamNotFound', 'organisation "acme" has no Team "core"']))
  assertEquals(t.state, 'waiting')
  assert(t.detail.includes('TeamNotFound'))
  const refused = readinessOf('Organisation', 'dev', cond(['Synced', 'False', 'ReconcileError', 'organisation "dev" is a reserved namespace name']))
  assertEquals(refused.state, 'failed')
  assert(refused.detail.includes('reserved namespace'))
})
