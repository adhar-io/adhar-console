import { assertEquals } from 'jsr:@std/assert@1'
import { reposOfTeam } from './repo-team.ts'

const repos = [
  { name: 'pariksha/analytics', full_name: 'pariksha/analytics', owner: { login: 'pariksha' } },
  { name: 'pariksha/billing', full_name: 'pariksha/billing' },
  { name: 'adhar-console', full_name: 'adhar/adhar-console', owner: { login: 'adhar' } },
  { name: 'shop/cart', full_name: 'shop/cart', owner: { login: 'shop' } },
  { name: 'pariksha/web', owner: { login: 'pariksha' } },
]

Deno.test('a team sees the repositories of its projects\' own Gitea organisations only', () => {
  assertEquals(reposOfTeam(repos, { filtering: true, giteaOrgs: new Set(['pariksha']) }).map((r) => r.name), ['pariksha/analytics', 'pariksha/billing', 'pariksha/web'])
  assertEquals(reposOfTeam(repos, { filtering: true, giteaOrgs: new Set() }), [])
})

Deno.test('no team selected: every repository', () => {
  assertEquals(reposOfTeam(repos, { filtering: false, giteaOrgs: new Set() }).length, 5)
})

Deno.test('the platform organisation\'s Platform Team also sees the platform\'s own repositories', () => {
  const all = [
    ...repos,
    { name: 'adhar-kit', full_name: 'adhar/adhar-kit', owner: { login: 'adhar' } },
    { name: 'adhar-ui', full_name: 'adhar/adhar-ui', owner: { login: 'adhar' } },
    { name: 'adhar', full_name: 'adhar/adhar', owner: { login: 'adhar' }, mirror: true },
    { name: 'adhar-kit', full_name: 'shop/adhar-kit', owner: { login: 'shop' } },
  ]
  assertEquals(reposOfTeam(all, { filtering: true, giteaOrgs: new Set(), platformTeam: true }).map((r) => r.full_name), ['adhar/adhar-kit', 'adhar/adhar-ui', 'adhar/adhar'])
  assertEquals(reposOfTeam(all, { filtering: true, giteaOrgs: new Set(), platformTeam: false }), [])
})
