/**
 * The catalog hook itself, rendered over a filled query cache: what the switcher
 * selects is what `useCatalog` returns. The rules are pinned in
 * catalog-ownership_test.ts; this pins that the hook applies them (2026-12-19:
 * it listed every Application on the cluster whatever was selected).
 */
import { assertEquals } from 'jsr:@std/assert@1'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { APP_CONFIG_QUERY_KEY, giteaOrgsQueryKey, setActiveTeam } from '@adhar/shell-ui'
import { type CatalogResult, useCatalog } from './catalog.ts'
import type { ProjectOwnership } from './catalog-ownership.ts'
import { k8sListKey } from './live-k8s.ts'

const application = (name: string, project: string, org: string) => ({
  metadata: { name, namespace: 'adhar-system' },
  spec: { parameters: { project, source: { repoURL: `https://gitea.example.com/${org}/${name}.git` } } },
})

function catalog(org: string, team: string, owners: ProjectOwnership[] | undefined, repos: string[]): CatalogResult {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
  qc.setQueryData(APP_CONFIG_QUERY_KEY, { giteaOrg: org, integrations: {}, tools: {} })
  if (owners) qc.setQueryData(['catalog', 'project-owners'], owners)
  qc.setQueryData(['catalog', 'registered'], [])
  // The organisations read for repositories: here the tenancy one alone.
  qc.setQueryData(giteaOrgsQueryKey(org), [org])
  qc.setQueryData(['catalog', 'live', 'gitea-repos', org, org], repos.map((n) => ({ name: n, full_name: `${org}/${n}`, html_url: `https://gitea.example.com/${org}/${n}` })))
  // The cluster answers with every organisation's.
  qc.setQueryData(['catalog', 'live', 'applications'], [application('reactapp', 'adhar', 'adhar'), application('exam', 'pariksha', 'anvita')])
  const running = [{ metadata: { name: 'reactapp', namespace: 'dev', labels: { 'adhar.io/application': 'reactapp' } } }]
  qc.setQueryData(k8sListKey({ group: 'apps', version: 'v1', resource: 'deployments', namespaced: true }), running)
  qc.setQueryData(k8sListKey({ group: 'apps', version: 'v1', resource: 'statefulsets', namespaced: true }), [])
  setActiveTeam(team)
  let out: CatalogResult | undefined
  renderToString(createElement(QueryClientProvider, { client: qc }, createElement(() => {
    out = useCatalog()
    return null
  })))
  qc.clear()
  setActiveTeam('')
  return out!
}

const ADHAR = [{ project: 'adhar', teams: ['platform'], namespaces: ['adhar', 'dev', 'test', 'prod'] }]
const ANVITA = [{ project: 'pariksha', teams: ['pariksha'], namespaces: ['pariksha', 'pariksha-dev'] }]
const names = (c: CatalogResult) => c.data.map((e) => e.metadata.name).sort()

Deno.test({
  name: 'the catalog lists the services of the selected organisation and team',
  sanitizeOps: false,
  sanitizeResources: false,
  fn() {
    assertEquals(names(catalog('adhar', 'platform', ADHAR, ['reactapp'])), ['reactapp'])
    assertEquals(names(catalog('anvita', 'pariksha', ANVITA, ['exam'])), ['exam'])
    // Another organisation's Application and its workload, with no team selected either.
    assertEquals(names(catalog('anvita', '', ANVITA, [])), ['exam'])

    const none = catalog('adhar', 'research', ADHAR, ['reactapp', 'stray'])
    assertEquals([names(none), none.isLoading, none.offline, none.otherTeams, none.unowned.map((e) => e.metadata.name)], [[], false, true, 1, ['stray']])

    // Not known yet whose services are whose: loading, not somebody else's list.
    const pending = catalog('adhar', 'platform', undefined, ['reactapp'])
    assertEquals([names(pending), pending.isLoading], [[], true])
  },
})
