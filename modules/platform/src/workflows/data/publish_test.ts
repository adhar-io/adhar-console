import { assert, assertEquals } from 'jsr:@std/assert@^1.0.0'
import type { ScopeNamespace } from './scope.ts'
import { definitionHead, getDefinitionHistory, homeFromSource, homeLooksValid, publishBlocker, publishDefinitions, readHistory, readPublishResult, suggestHomes } from './publish.ts'

/**
 * Design 0026 §6.4 (W3-C1), the client half: what the designer sends to
 * `POST /api/workflows/publish`, how it reads the answer, and which home it
 * offers first. The server half (as the user, no commit when unchanged, no CI
 * path) is pinned by apps/console/app/server/workflows/publish_test.ts.
 */

const ns: ScopeNamespace[] = [
  { namespace: 'shop-dev', role: 'environment', environment: 'dev', project: 'shop' },
  { namespace: 'pay-dev', role: 'environment', environment: 'dev', project: 'pay' },
  { namespace: 'scratch', role: 'selected' },
]

const WT = (extra = '') => `apiVersion: argoproj.io/v1alpha1\nkind: WorkflowTemplate\nmetadata:\n  name: nightly\n  namespace: pay-dev\n${extra}spec: {}\n`

Deno.test('the home it was published to before comes first, then the project owning its namespace', () => {
  const head = definitionHead(WT('  annotations:\n    adhar.io/source: acme/shop@deploy/base/workflows/nightly.yaml\n'))
  assertEquals(head, { kind: 'WorkflowTemplate', name: 'nightly', namespace: 'pay-dev', source: 'acme/shop@deploy/base/workflows/nightly.yaml' })
  assertEquals(suggestHomes(head, ns), ['app:acme/shop', 'project:pay', 'project:shop'])
  // No recorded source: the owning project first, each project once.
  assertEquals(suggestHomes(definitionHead(WT()), ns), ['project:pay', 'project:shop'])
  assertEquals(definitionHead('kind: [unclosed'), {})
})

Deno.test('a recorded source maps back to its home by path, and nothing else does', () => {
  assertEquals(homeFromSource('acme/shop@deploy/base/workflows/a.cron.yaml'), 'app:acme/shop')
  assertEquals(homeFromSource('acme/pay@automation/workflows/a.yaml'), 'project:acme/pay')
  assertEquals(homeFromSource('acme/shop@.gitea/workflows/ci.yaml'), undefined)
  assertEquals(homeFromSource('acme/..@deploy/base/workflows/a.yaml'), undefined)
  assertEquals(homeFromSource(undefined), undefined)
})

Deno.test('a home is hinted valid only in the grammar the server parses', () => {
  for (const h of ['app:acme/shop', 'project:shop', 'project:acme/shop']) assert(homeLooksValid(h), h)
  for (const h of ['', 'app:shop', 'app:acme/../x', 'app:acme/a..b', 'project:Shop', 'repo:acme/shop', 'app:acme/shop/extra']) assert(!homeLooksValid(h), h)
})

Deno.test('Publish is offered to a signed-in person with a publishable, error-free definition', () => {
  assertEquals(publishBlocker({ signedIn: true, frozen: false, errors: 0, kind: 'WorkflowTemplate' }), null)
  assertEquals(publishBlocker({ signedIn: true, frozen: false, errors: 0, kind: 'DurableWorkflow' }), null)
  assert(publishBlocker({ signedIn: false, frozen: false, errors: 0, kind: 'WorkflowTemplate' })!.includes('Sign in'))
  assert(publishBlocker({ signedIn: true, frozen: true, errors: 0, kind: 'WorkflowTemplate' }))
  assertEquals(publishBlocker({ signedIn: true, frozen: false, errors: 2, kind: 'WorkflowTemplate' }), 'Fix 2 errors first')
  // A Workflow is a run, not a definition: nothing to publish.
  assert(publishBlocker({ signedIn: true, frozen: false, errors: 0, kind: 'Workflow' }))
})

Deno.test('the answer is read defensively: unknown modes are "none", only well-formed pull requests survive', () => {
  const r = readPublishResult({ home: 'app:acme/shop', branch: 'main', mode: 'pr', files: [{ path: 'deploy/base/workflows/n.yaml', action: 'update', specHash: 'sha256:x' }, { nope: 1 }], unchanged: ['a', 3], warnings: [], pullRequest: { number: 4, url: 'http://g/4', author: 'ana' }, reused: true })
  assertEquals(r.mode, 'pr')
  assertEquals(r.files, [{ path: 'deploy/base/workflows/n.yaml', action: 'update', specHash: 'sha256:x' }])
  assertEquals(r.unchanged, ['a'])
  assertEquals(r.pullRequest, { number: 4, url: 'http://g/4', author: 'ana' })
  assert(r.reused)
  assertEquals(readPublishResult({ mode: 'apply' }).mode, 'none')
  assertEquals(readPublishResult(null).files, [])
  const h = readHistory({ home: 'app:acme/shop', path: 'p', branch: 'main', commits: [{ sha: 'abc', message: 'm', author: 'ana' }, { message: 'no sha' }], open: [{ number: 2 }, { title: 'no number' }] })
  assertEquals(h.commits, [{ sha: 'abc', message: 'm', author: 'ana' }])
  assertEquals(h.open, [{ number: 2 }])
})

Deno.test('publish and history go to the BFF routes, with the cluster', async () => {
  const seen: { method: string; url: string; body?: unknown }[] = []
  const orig = globalThis.fetch
  globalThis.fetch = ((url: string, init: RequestInit = {}) => {
    seen.push({ method: init.method ?? 'GET', url, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) })
    return Promise.resolve(Response.json(url.includes('/history') ? { commits: [], open: [] } : { mode: 'none', files: [], unchanged: ['x'], warnings: [] }))
  }) as typeof fetch
  try {
    const r = await publishDefinitions({ home: 'app:acme/shop', yaml: WT(), mode: 'pr', dryRun: true }, 'do')
    assertEquals(r.unchanged, ['x'])
    await getDefinitionHistory({ home: 'project:shop', kind: 'CronWorkflow', name: 'n', limit: 5 })
  } finally {
    globalThis.fetch = orig
  }
  assertEquals(seen[0].method, 'POST')
  assertEquals(seen[0].url, '/api/workflows/publish?cluster=do')
  assertEquals(seen[0].body, { home: 'app:acme/shop', yaml: WT(), mode: 'pr', dryRun: true })
  assertEquals(seen[1].url, '/api/workflows/history?home=project%3Ashop&kind=CronWorkflow&name=n&limit=5')
})
