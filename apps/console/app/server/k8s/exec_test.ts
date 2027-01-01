import { assertEquals } from 'jsr:@std/assert@^1'
import { apiServerWss } from './exec.ts'

Deno.test('exec opens its socket on the cluster the request names, never a different one', () => {
  const prevUrl = Deno.env.get('K8S_API_URL')
  const prevClusters = Deno.env.get('K8S_CLUSTERS')
  Deno.env.set('K8S_API_URL', 'https://local.test:6443/')
  Deno.env.set('K8S_CLUSTERS', JSON.stringify([{ name: 'edge', apiUrl: 'https://edge.test' }]))
  try {
    assertEquals(apiServerWss(undefined), 'wss://local.test:6443')
    assertEquals(apiServerWss('default'), 'wss://local.test:6443')
    assertEquals(apiServerWss('edge'), 'wss://edge.test')
    // Not configured: refused, never a silent fall back to the default cluster.
    assertEquals(apiServerWss('nope'), null)
  } finally {
    if (prevUrl === undefined) Deno.env.delete('K8S_API_URL')
    else Deno.env.set('K8S_API_URL', prevUrl)
    if (prevClusters === undefined) Deno.env.delete('K8S_CLUSTERS')
    else Deno.env.set('K8S_CLUSTERS', prevClusters)
  }
})
