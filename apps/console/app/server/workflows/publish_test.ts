import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@1'
import { parse } from 'yaml'
import type { K8sIdentity } from '../k8s/gateway.ts'
import {
  allowedPublishPath,
  canonicalJson,
  ensureKustomizationResources,
  handleHistory,
  handlePublish,
  parseHome,
  prepareDefinition,
  type PublishDeps,
  sameDefinition,
  specHash,
} from './publish.ts'

/**
 * W3-C1 (design 0026 §6.4, §4.5): publish is a commit into the definition's
 * home — by default a pull request AUTHORED BY THE USER — with the rules of the
 * adhar repo's platform/workflows/publish.go. Re-saving unchanged makes no
 * commit (W3 acceptance 4). DurableWorkflow publishes through the same homes.
 */

/** adhar platform/workflows/durable/testdata/validate-v1.json `specHash` (shared vectors, copied verbatim). */
const VECTORS = [
  {
    spec: { contract: 1, entrypoint: 'main', templates: [{ name: 'main', suspend: { duration: '1s' } }] },
    canonical: '{"contract":1,"entrypoint":"main","templates":[{"name":"main","suspend":{"duration":"1s"}}]}',
    hash: 'sha256:e4088f17462c60257e8648069d907a1f0c7d5ec0da781c438113816fd248139d',
  },
  {
    spec: { templates: [{ name: 'é<&>', container: { args: ['b', 'a'] } }], entrypoint: 'main', contract: 1 },
    canonical: '{"contract":1,"entrypoint":"main","templates":[{"container":{"args":["b","a"]},"name":"é<&>"}]}',
    hash: 'sha256:fdc822c11c42fbe012c6980f35a43e6779d5641cb81f02ba0c434091c853d74d',
  },
]

Deno.test('the spec hash is the one the interpreter and the CLI compute (shared vectors)', async () => {
  for (const v of VECTORS) {
    assertEquals(canonicalJson(v.spec), v.canonical)
    assertEquals(await specHash(v.spec), v.hash)
  }
  assertEquals(canonicalJson('a\u2028b'), '"a\\u2028b"')
})

Deno.test('homes parse as the CLI parses them', () => {
  assertEquals(parseHome('app:acme/shop'), { ok: true, home: { kind: 'app', owner: 'acme', repo: 'shop' } })
  assertEquals(parseHome('project:payments'), { ok: true, home: { kind: 'project', owner: '', repo: 'payments', project: 'payments' } })
  assertEquals(parseHome('project:acme/payments').ok, true)
  for (const bad of ['app:shop', 'app:acme/..', 'project:Pay_ments', 'repo:acme/shop', '']) assertEquals(parseHome(bad).ok, false, bad)
})

Deno.test('publish writes only inside the home, never a CI file', () => {
  const app = { kind: 'app' as const, owner: 'acme', repo: 'shop' }
  assert(allowedPublishPath(app, 'deploy/base/workflows/nightly.yaml'))
  assert(allowedPublishPath(app, 'deploy/base/kustomization.yaml'))
  for (const p of ['deploy/base/workflows/..yaml', '.gitea/workflows/ci.yaml', 'Jenkinsfile', 'deploy/base/workflows/sub/x.yaml', 'deploy/base/workflows/../../x.yaml', '/etc/passwd', 'deploy/base/workflows/x.json', 'src/main.go']) {
    assert(!allowedPublishPath(app, p), p)
  }
  const project = { kind: 'project' as const, owner: 'acme', repo: 'payments', project: 'payments' }
  assert(allowedPublishPath(project, 'automation/workflows/x.durable.yaml'))
  assert(!allowedPublishPath(project, 'deploy/base/kustomization.yaml'))
})

const WT = {
  apiVersion: 'argoproj.io/v1alpha1',
  kind: 'WorkflowTemplate',
  metadata: {
    name: 'nightly',
    namespace: 'shop-dev',
    uid: 'u',
    resourceVersion: '7',
    labels: { 'adhar.io/workflow-draft': 'true', team: 'web' },
    annotations: { 'adhar.io/draft-expires': 'x', 'adhar.io/submitted-by': 'oidc:ana' },
  },
  spec: { entrypoint: 'main', templates: [{ name: 'main', container: { image: 'busybox' } }] },
  status: { x: 1 },
}

Deno.test('a definition is committed stripped of cluster and draft metadata, stamped with source and spec hash', async () => {
  const h = { kind: 'app' as const, owner: 'acme', repo: 'shop' }
  const d = await prepareDefinition(h, WT)
  assert(!('error' in d))
  const o = parse(d.content)
  assertEquals(d.path, 'deploy/base/workflows/nightly.yaml')
  assertEquals(o.metadata, {
    name: 'nightly',
    labels: { team: 'web' },
    annotations: { 'adhar.io/source': 'acme/shop@deploy/base/workflows/nightly.yaml', 'adhar.io/spec-hash': await specHash(WT.spec) },
  })
  assertEquals(o.status, undefined)
  assert(d.warnings.some((w) => w.includes('namespace')))
  const durable = await prepareDefinition(h, { apiVersion: 'workflows.adhar.io/v1alpha1', kind: 'DurableWorkflow', metadata: { name: 'deploy' }, spec: VECTORS[0].spec })
  assert(!('error' in durable))
  assertEquals(durable.path, 'deploy/base/workflows/deploy.durable.yaml')
  assertEquals(durable.specHash, VECTORS[0].hash)
  // refusals
  for (
    const [bad, why] of [
      [{ ...WT, kind: 'Workflow' }, 'not publishable'],
      [{ ...WT, apiVersion: 'argoproj.io/v1' }, 'apiVersion'],
      [{ ...WT, metadata: { generateName: 'x-' } }, 'generateName'],
      [{ apiVersion: 'argoproj.io/v1alpha1', kind: 'CronWorkflow', metadata: { name: 'c' }, spec: { schedules: ['* * * * *'], workflowSpec: { templates: [] } } }, 'saved template'],
      [{ apiVersion: 'argoproj.io/v1alpha1', kind: 'CronWorkflow', metadata: { name: 'c' }, spec: { schedule: '* * * * *' } }, 'removed'],
    ] as const
  ) {
    const r = await prepareDefinition(h, bad as never)
    assert('error' in r, why)
    assertStringIncludes(r.error, why)
  }
})

Deno.test('sameness is of the parsed object: comments and key order never make a commit', () => {
  assert(sameDefinition('a: 1\nb: [x, y]\n', '# note\nb:\n  - x\n  - y\na: 1\n'))
  assert(!sameDefinition('a: 1\n', 'a: 2\n'))
})

Deno.test('the kustomization gains each file once and is otherwise untouched', () => {
  const first = ensureKustomizationResources('', ['nightly.yaml'])
  assert(!('error' in first) && first.changed)
  assertEquals(parse(first.content), { apiVersion: 'kustomize.config.k8s.io/v1beta1', kind: 'Kustomization', resources: ['nightly.yaml'] })
  const again = ensureKustomizationResources('resources:\n  - nightly.yaml\n', ['nightly.yaml'])
  assert(!('error' in again) && !again.changed)
})

/* ─────────────────────────── the route, against a fake Gitea ─────────────────────────── */

const ID: K8sIdentity = { token: 't', user: { id: 'u1', name: 'Ana', email: 'ana@acme.io', username: 'ana@acme.io', groups: ['ws-team-acme.web'] } } as K8sIdentity

function fakeGitea(files: Record<string, string>) {
  const calls: Array<{ method: string; path: string; sudo: string | null; body?: Record<string, unknown> }> = []
  const branches = new Set<string>(['main'])
  const pulls: Array<{ number: number; head: { ref: string }; title: string; user: { login: string }; html_url: string; files: string[] }> = []
  const api = (path: string, init: RequestInit = {}) => {
    const method = (init.method ?? 'GET').toUpperCase()
    const sudo = new Headers(init.headers).get('sudo')
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ method, path, sudo, body })
    const u = new URL(`http://g${path}`)
    const p = u.pathname
    if (p === '/repos/acme/shop' || p === '/repos/acme/payments') return Promise.resolve(Response.json({ default_branch: 'main' }))
    let m = /^\/repos\/acme\/[^/]+\/contents\/(.+)$/.exec(p)
    if (m && method === 'GET') {
      const f = decodeURIComponent(m[1])
      return Promise.resolve(f in files ? Response.json({ type: 'file', encoding: 'base64', content: btoa(files[f]), sha: `sha-${f}` }) : new Response('{}', { status: 404 }))
    }
    if (/^\/repos\/acme\/[^/]+\/contents$/.test(p) && method === 'POST') {
      if (body.new_branch) branches.add(body.new_branch)
      else for (const f of body.files) files[f.path] = new TextDecoder().decode(Uint8Array.from(atob(f.content), (c) => c.charCodeAt(0)))
      return Promise.resolve(Response.json({ commit: { sha: 'c0ffee', html_url: 'http://g/c0ffee' } }))
    }
    m = /^\/repos\/acme\/[^/]+\/branches\/(.+)$/.exec(p)
    if (m) return Promise.resolve(branches.has(decodeURIComponent(m[1])) ? Response.json({}) : new Response('{}', { status: 404 }))
    if (/\/pulls$/.test(p) && method === 'POST') {
      const pr = { number: pulls.length + 1, head: { ref: body.head }, title: body.title, user: { login: sudo ?? 'admin' }, html_url: `http://g/pulls/${pulls.length + 1}`, files: [] as string[] }
      pulls.push(pr)
      return Promise.resolve(Response.json(pr))
    }
    if (/\/pulls$/.test(p)) return Promise.resolve(Response.json(pulls))
    m = /\/pulls\/(\d+)\/files$/.exec(p)
    if (m) return Promise.resolve(Response.json((pulls[Number(m[1]) - 1]?.files ?? []).map((filename) => ({ filename }))))
    if (/\/commits$/.test(p)) return Promise.resolve(Response.json([{ sha: 'abc', html_url: 'http://g/abc', commit: { message: 'Publish workflowtemplate nightly\n\nbody', author: { name: 'ana', date: '2026-12-10T00:00:00Z' } } }]))
    return Promise.resolve(new Response('{}', { status: 404 }))
  }
  return { api, calls, files, pulls }
}

function deps(g: ReturnType<typeof fakeGitea>, extra: Partial<PublishDeps> = {}): PublishDeps & { audits: string[] } {
  const audits: string[] = []
  return {
    audits,
    identity: () => Promise.resolve(ID),
    giteaAs: () => Promise.resolve({ ok: true, username: 'ana', fetch: (path, init = {}) => g.api(path, { ...init, headers: { ...(init.headers as Record<string, string>), Sudo: 'ana' } }) }),
    projectOrgs: () => Promise.resolve(['acme']),
    record: (_req, _id, action, target, _meta, outcome) => {
      audits.push(`${action} ${target} ${outcome}`)
      return Promise.resolve()
    },
    ...extra,
  }
}

const post = (body: unknown) => new Request('http://console.local/api/workflows/publish', { method: 'POST', body: JSON.stringify(body) })
const YAML = `apiVersion: argoproj.io/v1alpha1\nkind: WorkflowTemplate\nmetadata:\n  name: nightly\n  namespace: shop-dev\nspec:\n  entrypoint: main\n  templates:\n    - name: main\n      container: {image: busybox}\n`

Deno.test('publish opens a pull request AS THE USER; every Gitea call carries their Sudo', async () => {
  const g = fakeGitea({ 'deploy/base/kustomization.yaml': 'resources:\n  - deployment.yaml\n' })
  const d = deps(g)
  const res = await handlePublish(post({ home: 'app:acme/shop', yaml: YAML, mode: 'pr', title: 'Nightly' }), d)
  assertEquals(res.status, 200)
  const out = await res.json()
  assertEquals(out.mode, 'pr')
  assertEquals(out.pullRequest.author, 'ana')
  assertEquals(out.files.map((f: { path: string }) => f.path), ['deploy/base/workflows/nightly.yaml', 'deploy/base/workflows/kustomization.yaml', 'deploy/base/kustomization.yaml'])
  assert(g.calls.length > 0 && g.calls.every((c) => c.sudo === 'ana'), JSON.stringify(g.calls.filter((c) => c.sudo !== 'ana')))
  const commit = g.calls.find((c) => c.method === 'POST' && c.path.endsWith('/contents'))!
  assert(String(commit.body!.new_branch).startsWith('adhar/publish/nightly-'))
  assertEquals(commit.body!.branch, 'main')
  assertEquals(d.audits, ['workflow.publish acme/shop success'])
})

Deno.test('re-saving unchanged makes no commit and no pull request (W3 acceptance 4)', async () => {
  const g = fakeGitea({ 'deploy/base/kustomization.yaml': 'resources: [deployment.yaml]\n' })
  // First publish straight to main, so the files are in the base branch.
  assertEquals((await handlePublish(post({ home: 'app:acme/shop', yaml: YAML, mode: 'commit' }), deps(g))).status, 200)
  const before = g.calls.length
  const res = await handlePublish(post({ home: 'app:acme/shop', yaml: `# reformatted\n${YAML}`, mode: 'pr' }), deps(g))
  const out = await res.json()
  assertEquals(out.mode, 'none')
  assertEquals(out.unchanged, ['deploy/base/workflows/nightly.yaml'])
  assertEquals(g.calls.slice(before).filter((c) => c.method !== 'GET').length, 0, 'no write at all')
  // A person later annotates the committed file by hand:
  // the definition is the same, so publishing it again still writes nothing.
  const path = 'deploy/base/workflows/nightly.yaml'
  g.files[path] = `# owned by the shop team\n${g.files[path]}\n# end\n`
  const again = await (await handlePublish(post({ home: 'app:acme/shop', yaml: YAML, mode: 'pr' }), deps(g))).json()
  assertEquals(again.mode, 'none')
})

Deno.test('the same change published twice finds its open pull request', async () => {
  const g = fakeGitea({ 'deploy/base/kustomization.yaml': 'resources: []\n' })
  const a = await (await handlePublish(post({ home: 'app:acme/shop', yaml: YAML, mode: 'pr' }), deps(g))).json()
  const b = await (await handlePublish(post({ home: 'app:acme/shop', yaml: YAML, mode: 'pr' }), deps(g))).json()
  assertEquals(b.reused, true)
  assertEquals(b.pullRequest.number, a.pullRequest.number)
  assertEquals(g.pulls.length, 1)
})

Deno.test('a project home resolves its organisation from the Project the user can see', async () => {
  const g = fakeGitea({})
  const res = await handlePublish(post({ home: 'project:payments', yaml: YAML.replace('nightly', 'settle'), mode: 'pr' }), deps(g))
  const out = await res.json()
  assertEquals(res.status, 200, JSON.stringify(out))
  assertEquals(out.files.map((f: { path: string }) => f.path), ['automation/workflows/settle.yaml'])
  const none = await handlePublish(post({ home: 'project:payments', yaml: YAML, mode: 'pr' }), deps(g, { projectOrgs: () => Promise.resolve([]) }))
  assertEquals(none.status, 404)
  await none.body?.cancel()
})

Deno.test('no Gitea account, no publish — never the admin identity', async () => {
  const g = fakeGitea({})
  const res = await handlePublish(post({ home: 'app:acme/shop', yaml: YAML, mode: 'pr' }), deps(g, { giteaAs: () => Promise.resolve({ ok: false, detail: 'no account' }) }))
  assertEquals(res.status, 409)
  await res.body?.cancel()
  assertEquals(g.calls.length, 0)
})

Deno.test('history: the definition\'s commits and the open pull requests touching it, read as the user', async () => {
  const g = fakeGitea({ 'deploy/base/kustomization.yaml': 'resources: []\n' })
  await handlePublish(post({ home: 'app:acme/shop', yaml: YAML, mode: 'pr' }), deps(g))
  g.pulls[0].files = ['deploy/base/workflows/nightly.yaml']
  g.pulls.push({ number: 2, head: { ref: 'other' }, title: 'other', user: { login: 'bo' }, html_url: 'http://g/pulls/2', files: ['src/main.go'] })
  const res = await handleHistory(new Request('http://console.local/api/workflows/history?home=app:acme/shop&kind=WorkflowTemplate&name=nightly'), deps(g))
  const out = await res.json()
  assertEquals(out.path, 'deploy/base/workflows/nightly.yaml')
  assertEquals(out.commits[0].message, 'Publish workflowtemplate nightly')
  assertEquals(out.open.map((p: { number: number }) => p.number), [1])
  const commitsCall = g.calls.find((c) => c.path.includes('/commits?'))!
  assertStringIncludes(commitsCall.path, 'path=deploy%2Fbase%2Fworkflows%2Fnightly.yaml')
  assertEquals(commitsCall.sudo, 'ana')
})

Deno.test('the designer\'s routes reach publish and history, never the argo-server proxy', async () => {
  const { handleWorkflows } = await import('./handler.ts')
  const g = fakeGitea({ 'deploy/base/kustomization.yaml': 'resources: []\n' })
  const argo = new Proxy({}, { get: () => () => Promise.reject(new Error('argo-server must not be called')) }) as Parameters<typeof handleWorkflows>[2]
  // The exact requests modules/platform/src/workflows/data/publish.ts makes (bff('/publish'), bff('/history')).
  const p = await handleWorkflows(post({ home: 'app:acme/shop', yaml: YAML, mode: 'pr', dryRun: true }), '/publish', argo, undefined, deps(g))
  assertEquals(p.status, 200)
  assertEquals((await p.json()).mode, 'none')
  const h = await handleWorkflows(new Request('http://console.local/api/workflows/history?home=app%3Aacme%2Fshop&kind=WorkflowTemplate&name=nightly&limit=5'), '/history', argo, undefined, deps(g))
  assertEquals(h.status, 200)
  assertEquals((await h.json()).path, 'deploy/base/workflows/nightly.yaml')
})
