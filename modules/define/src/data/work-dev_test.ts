import { assertEquals } from 'jsr:@std/assert@1'
import { mentionsKey, repoFromUrl } from './work-dev-match.ts'

Deno.test('mentionsKey matches whole keys only', () => {
  assertEquals(mentionsKey('CON-42: fix login', 'CON-42'), true)
  assertEquals(mentionsKey('feature/con-42-login', 'CON-42'), true)
  assertEquals(mentionsKey('Fixes CON-420', 'CON-42'), false)
  assertEquals(mentionsKey('XCON-42', 'CON-42'), false)
  assertEquals(mentionsKey('(CON-42)', 'CON-42'), true)
  assertEquals(mentionsKey(undefined, 'CON-42'), false)
})

Deno.test('repoFromUrl handles https and ssh remotes', () => {
  assertEquals(repoFromUrl('https://gitea.adhar.local/Adhar/billing.git'), { owner: 'adhar', repo: 'billing' })
  assertEquals(repoFromUrl('git@gitea.local:adhar/billing.git'), { owner: 'adhar', repo: 'billing' })
  assertEquals(repoFromUrl('https://gitea.local/adhar/gitops/'), { owner: 'adhar', repo: 'gitops' })
  assertEquals(repoFromUrl(''), undefined)
})

import { buildBadge, buildsForPr, toDevBuild } from './work-dev-match.ts'

const run = (name: string, o: { repo?: string; rev?: string; ok?: 'True' | 'False' | 'Unknown'; reason?: string; done?: string; start?: string; label?: string }) =>
  toDevBuild({
    metadata: { name, namespace: 'ci', labels: o.label ? { 'tekton.dev/pipeline': o.label } : {}, creationTimestamp: '2026-12-01T00:00:00Z' },
    spec: { params: [...(o.repo ? [{ name: 'repo-url', value: o.repo }] : []), ...(o.rev ? [{ name: 'git-revision', value: o.rev }] : [])] },
    status: { conditions: o.ok ? [{ type: 'Succeeded', status: o.ok, reason: o.reason }] : [], startTime: o.start, completionTime: o.done },
  })

Deno.test('a PipelineRun is read into repo, revision and state', () => {
  const b = run('build-1', { repo: 'https://gitea.local/Adhar/Billing.git', rev: 'refs/heads/Feature/CON-42', ok: 'True', done: '2026-12-02T00:00:00Z', label: 'app-ci' })
  assertEquals([b.repo, b.revision, b.state, b.pipeline, b.at, b.namespace], ['billing', 'feature/con-42', 'succeeded', 'app-ci', '2026-12-02T00:00:00Z', 'ci'])
  assertEquals(run('a', { ok: 'False', reason: 'Cancelled' }).state, 'cancelled')
  assertEquals(run('a', { ok: 'False', reason: 'Failed' }).state, 'failed')
  assertEquals([run('a', { start: '2026-12-01T01:00:00Z' }).state, run('a', {}).state, run('a', { ok: 'Unknown' }).state], ['running', 'pending', 'running'])
  assertEquals([buildBadge('succeeded').kind, buildBadge('failed').kind, buildBadge('pending').label, buildBadge('cancelled').kind], ['healthy', 'failed', 'Queued', 'unknown'])
})

Deno.test('builds are tied to a pull request by commit, or by branch within the repo', () => {
  const head = 'a'.repeat(40)
  const merge = 'b'.repeat(40)
  const builds = [
    run('by-head', { repo: 'billing', rev: head, ok: 'True', done: '2026-12-02T00:00:00Z' }),
    run('by-short', { repo: 'billing', rev: 'bbbbbbb', ok: 'False', done: '2026-12-04T00:00:00Z' }),
    run('by-branch', { repo: 'billing', rev: 'feature/con-42', start: '2026-12-03T00:00:00Z' }),
    run('other-repo', { repo: 'web', rev: head, ok: 'True' }),
    run('other-branch-repo', { repo: 'web', rev: 'feature/con-42', ok: 'True' }),
    run('no-repo-sha', { rev: head, ok: 'True', done: '2026-12-01T00:00:00Z' }),
    run('no-repo-branch', { rev: 'feature/con-42', ok: 'True' }),
    run('unrelated', { repo: 'billing', rev: 'c'.repeat(40), ok: 'True' }),
    run('no-rev', { repo: 'billing', ok: 'True' }),
  ]
  const pr = { repo: 'Billing', number: 7, headSha: head, headRef: 'feature/CON-42', mergeSha: merge }
  assertEquals(buildsForPr(builds, pr).map((b) => b.name), ['by-short', 'by-branch', 'by-head', 'no-repo-sha'])
  assertEquals(buildsForPr(builds, { repo: 'billing', number: 7 }), [])
})
