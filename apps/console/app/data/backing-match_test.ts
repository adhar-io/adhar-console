import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { foldHealth, imageVersion, matchWorkloads, type Workload } from './backing-match.ts'

const w = (name: string, ready: number, desired: number): Workload => ({ name, kind: 'Deployment', ready, desired })

Deno.test('imageVersion reads tags and leaves untagged images alone', () => {
  assertEquals(imageVersion('ghcr.io/adhar-io/adhar:0.1.38'), '0.1.38')
  assertEquals(imageVersion('localhost:5000/adhar-console:v0.1.118'), 'v0.1.118')
  assertEquals(imageVersion('localhost:5000/adhar-console'), undefined)
  assertEquals(imageVersion('quay.io/argoproj/argocd:v2.13.3@sha256:abcdef0123456789'), 'v2.13.3')
  assertEquals(imageVersion(undefined), undefined)
})

Deno.test('matchWorkloads keeps plane away from crossplane', () => {
  const all = [w('plane-api', 1, 1), w('crossplane', 1, 1), w('control-plane-x', 1, 1)]
  assertEquals(matchWorkloads(all, 'plane').map((x) => x.name), ['plane-api'])
})

Deno.test('foldHealth grades operational, degraded, outage and unknown', () => {
  assertEquals(foldHealth([w('a', 2, 2)]).health, 'operational')
  assertEquals(foldHealth([w('a', 1, 2)]).health, 'degraded')
  assertEquals(foldHealth([w('a', 0, 2)]).health, 'outage')
  assertEquals(foldHealth([]).health, 'unknown')
})

Deno.test('foldHealth ignores a workload that asks for no pods, unless nothing else asks for any', () => {
  const ds = (name: string, ready: number, desired: number): Workload => ({ name, kind: 'DaemonSet', ready, desired })
  // Harbor on Civo: every pod up, plus the GKE-only mirror DaemonSet that
  // matches no node. That is operational, not Degraded · 14/14.
  const harbor = [w('harbor-core', 1, 1), w('harbor-registry', 1, 1), ds('harbor-node-registry-trust', 5, 5), ds('harbor-gke-registry-mirror', 0, 0)]
  assertEquals(foldHealth(harbor), { health: 'operational', ready: 7, desired: 7 })
  // A deliberately scaled-to-zero Deployment beside a running one.
  assertEquals(foldHealth([w('a', 2, 2), w('a-batch', 0, 0)]).health, 'operational')
  // It does not hide a real fault among the others...
  assertEquals(foldHealth([w('a', 1, 2), w('b', 0, 0)]).health, 'degraded')
  assertEquals(foldHealth([w('a', 0, 2), w('b', 0, 0)]).health, 'outage')
  // ...and a component with nothing asking for pods is not running at all.
  assertEquals(foldHealth([w('a', 0, 0), ds('b', 0, 0)]).health, 'outage')
})
