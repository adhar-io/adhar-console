import { assertEquals } from 'jsr:@std/assert@1'
import type { GiteaFlow } from './cross-module-signals.ts'
import { teamGiteaFlow } from './team-signals.ts'

Deno.test('the Gitea flow under a team: its repositories\' activity, and no organisation-wide counts beside it', () => {
  const flow = {
    merged: [{ repo: 'pariksha/assessment', number: 1 }, { repo: 'adhar-console', number: 2 }],
    commits: [{ repo: 'pariksha/analytics', sha: 'a' }, { repo: 'adhar-console', sha: 'b' }],
    closedUnmerged: 7,
    repos: 40,
    unreadableRepos: 1,
    windowStartMs: 0,
  } as unknown as GiteaFlow
  const t = teamGiteaFlow(flow, (r) => r.startsWith('pariksha/'))
  assertEquals(t.merged.map((p) => p.repo), ['pariksha/assessment'])
  assertEquals(t.commits.map((c) => c.repo), ['pariksha/analytics'])
  assertEquals([t.closedUnmerged, t.repos, t.unreadableRepos], [null, null, 1])
})
