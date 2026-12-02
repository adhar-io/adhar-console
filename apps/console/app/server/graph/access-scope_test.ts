import { assert, assertEquals, assertFalse } from 'jsr:@std/assert@^1.0.0'
import { GraphIndex } from './index-store.ts'
import { canSee, filterGraph, seeContext } from './access.ts'
import type { Contribution, GraphNode } from './model.ts'

// Repositories and images name another organisation's private repositories and
// releases; they were shown to anyone who could see ONE namespace (2026-11-29).

const c = (nodes: Contribution['nodes'], edges: Contribution['edges'] = []): Contribution => ({
  nodes,
  edges,
})

function cluster(): GraphIndex {
  const g = new GraphIndex()
  // acme's workload runs acme's image; globex's runs globex's.
  g.apply(
    'wl/acme',
    c(
      [
        { id: 'workload:acme-dev/api', kind: 'workload', name: 'api', namespace: 'acme-dev' },
        { id: 'image:harbor/acme/api:1', kind: 'image', name: 'harbor/acme/api' },
      ],
      [{ from: 'workload:acme-dev/api', to: 'image:harbor/acme/api:1', kind: 'uses-image' }],
    ),
  )
  g.apply(
    'wl/globex',
    c(
      [
        {
          id: 'workload:globex-prod/billing',
          kind: 'workload',
          name: 'billing',
          namespace: 'globex-prod',
        },
        { id: 'image:harbor/globex/billing:7', kind: 'image', name: 'harbor/globex/billing' },
      ],
      [{
        from: 'workload:globex-prod/billing',
        to: 'image:harbor/globex/billing:7',
        kind: 'uses-image',
      }],
    ),
  )
  // Argo CD applications live in adhar-system and deploy into tenant namespaces.
  g.apply(
    'app/acme',
    c(
      [
        {
          id: 'application:adhar-system/acme-api',
          kind: 'application',
          name: 'acme-api',
          namespace: 'adhar-system',
          props: { destination: 'acme-dev' },
        },
        { id: 'repository:acme/api', kind: 'repository', name: 'acme/api' },
      ],
      [{
        from: 'application:adhar-system/acme-api',
        to: 'repository:acme/api',
        kind: 'sources-from',
      }],
    ),
  )
  g.apply(
    'app/globex',
    c(
      [
        {
          id: 'application:adhar-system/globex-billing',
          kind: 'application',
          name: 'globex-billing',
          namespace: 'adhar-system',
          props: { destination: 'globex-prod' },
        },
        {
          id: 'repository:globex/billing-private',
          kind: 'repository',
          name: 'globex/billing-private',
        },
      ],
      [{
        from: 'application:adhar-system/globex-billing',
        to: 'repository:globex/billing-private',
        kind: 'sources-from',
      }],
    ),
  )
  g.apply('node/n1', c([{ id: 'node:n1', kind: 'node', name: 'n1' }]))
  return g
}

const node = (g: GraphIndex, id: string): GraphNode => g.get(id)!

Deno.test("graph: a member of one organisation does not see another organisation's repositories or images", () => {
  const g = cluster()
  const visible = new Set(['acme-dev'])
  const ctx = seeContext(g, false)
  assertFalse(canSee(node(g, 'repository:globex/billing-private'), visible, ctx))
  assertFalse(canSee(node(g, 'image:harbor/globex/billing:7'), visible, ctx))
  // …but sees their own, through what uses them.
  assert(canSee(node(g, 'repository:acme/api'), visible, ctx))
  assert(canSee(node(g, 'image:harbor/acme/api:1'), visible, ctx))
  // Cluster infrastructure stays visible.
  assert(canSee(node(g, 'node:n1'), visible, ctx))
})

Deno.test("graph: a search across every node lists only the viewer's repositories", () => {
  const g = cluster()
  const ctx = seeContext(g, false)
  const repos = g.allNodes().filter((n) =>
    n.kind === 'repository' && canSee(n, new Set(['acme-dev']), ctx)
  ).map((n) => n.name)
  assertEquals(repos, ['acme/api'])
  const sub = filterGraph({ nodes: g.allNodes(), edges: g.allEdges() }, new Set(['acme-dev']), ctx)
  assertFalse(
    sub.nodes.some((n) => n.name.startsWith('globex/') || n.name.startsWith('harbor/globex')),
  )
})

Deno.test('graph: someone who can list every namespace sees every repository; no context hides them', () => {
  const g = cluster()
  assert(
    canSee(
      node(g, 'repository:globex/billing-private'),
      new Set(['acme-dev', 'globex-prod']),
      seeContext(g, true),
    ),
  )
  assertFalse(canSee(node(g, 'repository:acme/api'), new Set(['acme-dev'])))
  assertFalse(canSee(node(g, 'repository:acme/api'), new Set(), seeContext(g, true)))
})
