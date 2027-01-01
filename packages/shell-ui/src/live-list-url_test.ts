import { assertEquals } from 'jsr:@std/assert@^1'
import { k8sListUrl } from './live.ts'

// The HTTP fallback must ask the gateway for the very list the socket
// subscription watches, or the rows painted first would not be the rows the
// live list then replaces them with.

Deno.test('k8sListUrl: a grouped resource across all namespaces', () => {
  assertEquals(
    k8sListUrl({ group: 'tekton.dev', version: 'v1', resource: 'pipelineruns' }),
    '/api/k8s/apis/tekton.dev/v1/pipelineruns?limit=2000',
  )
})

Deno.test('k8sListUrl: the core group, a namespace, selectors and a named cluster', () => {
  assertEquals(
    k8sListUrl(
      { group: '', version: 'v1', resource: 'pods' },
      { namespace: 'team a', labelSelector: 'app=web', fieldSelector: 'status.phase=Running', cluster: 'edge' },
    ),
    '/api/k8s/api/v1/namespaces/team%20a/pods?limit=2000&labelSelector=app%3Dweb&fieldSelector=status.phase%3DRunning&cluster=edge',
  )
})
