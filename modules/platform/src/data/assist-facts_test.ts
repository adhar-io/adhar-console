import { assert, assertEquals, assertStringIncludes } from 'jsr:@std/assert@^1'
import type { KubeObject, Pod } from '@adhar/api-clients/k8s'
import { exploreDeleteSummary, exploreFacts, podController, podDeleteRisk, podDeleteSummary, podFacts } from './assist-facts.ts'

/**
 * What Adhar AI is told about a pod or an object, and the line its approval
 * card shows before anything is deleted — pinned, because the card is the
 * operator's only chance to catch a wrong call.
 */

function pod(owner?: { kind: string; name: string }): Pod {
  return {
    metadata: {
      name: 'checkout-7d9c',
      namespace: 'shop',
      ownerReferences: owner ? [{ apiVersion: 'apps/v1', kind: owner.kind, name: owner.name, uid: 'u', controller: true }] : undefined,
    },
    spec: {
      nodeName: 'node-a',
      containers: [{ name: 'app', image: 'reg/checkout:1.2.3', env: [{ name: 'TOKEN', value: 'secret-value' }] }],
      initContainers: [{ name: 'migrate', image: 'reg/migrate:1' }],
    },
    status: {
      phase: 'Running',
      containerStatuses: [{ name: 'app', ready: false, restartCount: 4, state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { reason: 'Error', exitCode: 1 } } }],
      initContainerStatuses: [{ name: 'migrate', ready: true, restartCount: 0, state: { terminated: { reason: 'Completed', exitCode: 0 } } }],
      conditions: [
        { type: 'Ready', status: 'False', reason: 'ContainersNotReady', message: 'containers with unready status: [app]' },
        { type: 'PodScheduled', status: 'True' },
      ],
    },
  }
}

Deno.test('pod facts: per-container state and restarts, failing conditions only, no env values', () => {
  const f = podFacts(pod({ kind: 'ReplicaSet', name: 'checkout-7d9c' }))
  assertEquals(f.pod, 'shop/checkout-7d9c')
  assertEquals(f.owner, 'ReplicaSet/checkout-7d9c')
  assertEquals(f.restarts, 4)
  assertEquals(f.containers.map((c) => [c.name, c.state, c.lastState]), [
    ['migrate', 'terminated: Completed, exit 0', undefined],
    ['app', 'waiting: CrashLoopBackOff', 'terminated: Error, exit 1'],
  ])
  assertEquals(f.failingConditions.map((c) => c.type), ['Ready'])
  assert(!JSON.stringify(f).includes('secret-value'))
})

Deno.test('deleting an owned pod is a restart; a standalone pod is gone for good', () => {
  assertEquals(podController(pod()), undefined)
  assertEquals(podDeleteRisk(pod({ kind: 'ReplicaSet', name: 'rs' })), 'write')
  assertEquals(podDeleteRisk(pod()), 'destructive')
  assertEquals(
    podDeleteSummary(pod({ kind: 'ReplicaSet', name: 'checkout-7d9c' }), 'restart'),
    'Restart pod shop/checkout-7d9c — its ReplicaSet checkout-7d9c will start a replacement.',
  )
  assertStringIncludes(podDeleteSummary(pod(), 'delete'), 'gone for good')
  assertStringIncludes(podDeleteSummary(pod({ kind: 'Job', name: 'nightly' }), 'delete'), 'work in progress is lost')
  assertStringIncludes(podDeleteSummary(pod({ kind: 'Node', name: 'node-a' }), 'delete'), 'kubelet on node-a')
})

const SECRETS = { group: '', version: 'v1', kind: 'Secret', name: 'secrets', namespaced: true }
const NAMESPACES = { group: '', version: 'v1', kind: 'Namespace', name: 'namespaces', namespaced: false }
const CMS = { group: '', version: 'v1', kind: 'ConfigMap', name: 'configmaps', namespaced: true }

Deno.test('explore facts never carry a Secret value or annotations', () => {
  const secret = {
    metadata: {
      name: 'db',
      namespace: 'shop',
      labels: { app: 'db' },
      annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{"data":{"password":"aHVudGVyMg=="}}' },
    },
    data: { password: 'aHVudGVyMg==' },
  } as unknown as KubeObject
  const f = exploreFacts(secret, SECRETS)
  assertEquals((f as { dataKeys?: string[] }).dataKeys, ['password'])
  assertEquals(f.labels, { app: 'db' })
  assert(!JSON.stringify(f).includes('aHVudGVyMg=='))
  assertEquals(f.apiVersion, 'v1')
})

Deno.test('explore facts: printer columns and conditions newest first', () => {
  const obj = {
    metadata: { name: 'web', namespace: 'shop' },
    status: { conditions: [
      { type: 'Available', status: 'True', lastTransitionTime: '2026-12-01T00:00:00Z' },
      { type: 'Progressing', status: 'False', reason: 'Stuck', lastTransitionTime: '2026-12-02T00:00:00Z' },
    ] },
  } as unknown as KubeObject
  const f = exploreFacts(obj, { group: 'apps', version: 'v1', kind: 'Deployment', name: 'deployments', namespaced: true }, {
    columns: [{ index: 0, name: 'Ready', type: 'string', wide: false }, { index: 1, name: 'Empty', type: 'string', wide: false }],
    cells: ['1/2', ''],
  })
  assertEquals(f.apiVersion, 'apps/v1')
  assertEquals(f.summary, { Ready: '1/2' })
  assertEquals(f.conditions.map((c) => c.type), ['Progressing', 'Available'])
})

Deno.test('explore delete summary says what goes with the object', () => {
  const ns = { metadata: { name: 'shop' } } as unknown as KubeObject
  assertStringIncludes(exploreDeleteSummary(ns, NAMESPACES), 'every object in the namespace is deleted with it')
  const owned = { metadata: { name: 'cfg', namespace: 'shop', ownerReferences: [{ apiVersion: 'v1', kind: 'Foo', name: 'bar', uid: 'u', controller: true }], finalizers: ['x.io/cleanup'] } } as unknown as KubeObject
  assertEquals(
    exploreDeleteSummary(owned, CMS),
    'Delete ConfigMap shop/cfg — its Foo bar will likely re-create it — it stays Terminating until x.io/cleanup finish. This cannot be undone.',
  )
  const going = { metadata: { name: 'cfg', namespace: 'shop', deletionTimestamp: '2026-12-01T00:00:00Z' } } as unknown as KubeObject
  assertStringIncludes(exploreDeleteSummary(going, CMS), 'already terminating')
})
