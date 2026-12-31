import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { handleImportTemplate, parseGiteaFileUrl } from './templates.ts'

const BASES = ['https://gitea.example.test', 'http://gitea-http.adhar-system.svc.cluster.local:3000']

Deno.test('parseGiteaFileUrl reads the link shapes people paste', () => {
  assertEquals(parseGiteaFileUrl('https://gitea.example.test/team/templates/src/branch/main/go/template.yaml', BASES), { owner: 'team', repo: 'templates', ref: 'main', path: 'go/template.yaml' })
  assertEquals(parseGiteaFileUrl('https://gitea.example.test/team/templates/raw/tag/v2/template.yml', BASES), { owner: 'team', repo: 'templates', ref: 'v2', path: 'template.yml' })
  assertEquals(parseGiteaFileUrl('https://gitea.example.test/team/templates/blob/main/go/template.yaml', BASES), { owner: 'team', repo: 'templates', ref: 'main', path: 'go/template.yaml' })
  // A directory, or the repository itself, means the template.yaml inside it.
  assertEquals(parseGiteaFileUrl('https://gitea.example.test/team/templates/src/branch/main/go', BASES), { owner: 'team', repo: 'templates', ref: 'main', path: 'go/template.yaml' })
  assertEquals(parseGiteaFileUrl('https://gitea.example.test/team/templates.git', BASES), { owner: 'team', repo: 'templates', ref: undefined, path: 'template.yaml' })
  assertEquals(parseGiteaFileUrl('http://gitea-http.adhar-system.svc.cluster.local:3000/team/templates', BASES), { owner: 'team', repo: 'templates', ref: undefined, path: 'template.yaml' })
})

Deno.test('parseGiteaFileUrl refuses other hosts and unsafe paths', () => {
  assertEquals(parseGiteaFileUrl('https://github.com/team/templates/blob/main/template.yaml', BASES), { error: 'unsupported_host' })
  assertEquals(parseGiteaFileUrl('https://gitea.example.test.evil.test/team/templates', BASES), { error: 'unsupported_host' })
  assertEquals(parseGiteaFileUrl('https://gitea.example.test@169.254.169.254/team/templates', BASES), { error: 'unsupported_host' })
  assertEquals(parseGiteaFileUrl('file:///etc/passwd', BASES), { error: 'invalid_url' })
  assertEquals(parseGiteaFileUrl('not a url', BASES), { error: 'invalid_url' })
  assertEquals(parseGiteaFileUrl('https://gitea.example.test/team', BASES), { error: 'invalid_path' })
  assertEquals(parseGiteaFileUrl('https://gitea.example.test/team/templates/src/branch/main/%2e%2e/%2e%2e/admin', BASES), { error: 'invalid_path' })
  assertEquals(parseGiteaFileUrl('https://gitea.example.test/team/templates/issues/4', BASES), { error: 'invalid_path' })
})

const TEMPLATE = `apiVersion: scaffolder.backstage.io/v1beta3
kind: Template
metadata:
  name: go-service
  title: Go service
  description: A Go HTTP service.
  tags:
    - go
spec:
  type: service
  parameters:
    - title: Basics
      required:
        - name
      properties:
        name:
          type: string
        port:
          type: string
`

function withGitea(fn: (calls: string[]) => Promise<void>) {
  return async () => {
    const keys = ['GITEA_URL', 'GITEA_PUBLIC_URL', 'GITEA_TOKEN', 'ADHAR_DEV_CLUSTER_AUTH', 'GITEA_USERNAME', 'GITEA_PASSWORD']
    const saved = { fetch: globalThis.fetch, env: Object.fromEntries(keys.map((k) => [k, Deno.env.get(k)])) }
    Deno.env.set('GITEA_URL', 'http://gitea.test')
    Deno.env.set('GITEA_PUBLIC_URL', 'https://gitea.example.test')
    Deno.env.set('GITEA_TOKEN', 'test-token')
    Deno.env.set('ADHAR_DEV_CLUSTER_AUTH', 'true')
    Deno.env.delete('GITEA_USERNAME')
    Deno.env.delete('GITEA_PASSWORD')
    const calls: string[] = []
    globalThis.fetch = ((input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input))
      calls.push(`${url.host}${url.pathname}${url.search}`)
      if (url.pathname.endsWith('/raw/go/template.yaml')) return Promise.resolve(new Response(TEMPLATE))
      if (url.pathname.endsWith('/raw/notes/template.yaml')) return Promise.resolve(new Response('kind: Component\nmetadata:\n  name: x\n'))
      return Promise.resolve(new Response('not found', { status: 404 }))
    }) as typeof fetch
    try {
      await fn(calls)
    } finally {
      globalThis.fetch = saved.fetch
      for (const [k, v] of Object.entries(saved.env)) v === undefined ? Deno.env.delete(k) : Deno.env.set(k, v)
    }
  }
}

const ask = (url: string) => handleImportTemplate(new Request(`http://console.test/api/templates/import?url=${encodeURIComponent(url)}`))

Deno.test(
  'import reads the template.yaml from Gitea and keeps its parameters',
  withGitea(async (calls) => {
    const res = await ask('https://gitea.example.test/team/templates/src/branch/dev/go/template.yaml')
    assertEquals(res.status, 200)
    const { template } = await res.json()
    assertEquals(template.id, 'go-service')
    assertEquals(template.title, 'Go service')
    assertEquals(template.steps[0].fields.map((f: { key: string }) => f.key), ['name', 'port'])
    assertEquals(template.scaffold.templatesRepo, 'team/templates')
    assertEquals(template.scaffold.templatePath, 'go')
    assertEquals(template.repoUrl, 'https://gitea.example.test/team/templates/src/branch/dev/go')
    // One read, to the Gitea the console is wired to, never to the pasted host.
    assertEquals(calls, ['gitea.test/api/v1/repos/team/templates/raw/go/template.yaml?ref=dev'])
  }),
)

Deno.test(
  'import never fetches a link outside the platform Gitea',
  withGitea(async (calls) => {
    const res = await ask('https://169.254.169.254/latest/meta-data/template.yaml')
    assertEquals(res.status, 400)
    assertEquals((await res.json()).error, 'unsupported_host')
    assertEquals(calls, [])
  }),
)

Deno.test(
  'import says why a file is not a template',
  withGitea(async () => {
    const missing = await ask('https://gitea.example.test/team/templates/src/branch/main/nope/template.yaml')
    assertEquals([missing.status, (await missing.json()).error], [404, 'not_found'])
    const other = await ask('https://gitea.example.test/team/templates/src/branch/main/notes')
    assertEquals([other.status, (await other.json()).error], [422, 'not_a_template'])
  }),
)
