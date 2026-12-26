import { assertEquals } from 'jsr:@std/assert@^1.0.0'
import { floatingTagOf, parseChallenge, parseImageRef, releaseForDigest, releaseTags } from './registry-tags.ts'

Deno.test('parseImageRef: registry, repository, Docker Hub shorthand', () => {
  assertEquals(parseImageRef('ghcr.io/adhar-io/adhar:latest'), { registry: 'ghcr.io', repository: 'adhar-io/adhar' })
  assertEquals(parseImageRef('ghcr.io/adhar-io/adhar@sha256:abc'), { registry: 'ghcr.io', repository: 'adhar-io/adhar' })
  assertEquals(parseImageRef('localhost:5000/team/app:1.0.0'), { registry: 'localhost:5000', repository: 'team/app' })
  assertEquals(parseImageRef('nginx:1.27'), { registry: 'registry-1.docker.io', repository: 'library/nginx' })
  assertEquals(parseImageRef('bitnami/redis'), { registry: 'registry-1.docker.io', repository: 'bitnami/redis' })
  assertEquals(parseImageRef('docker.io/library/redis:7'), { registry: 'registry-1.docker.io', repository: 'library/redis' })
  assertEquals(parseImageRef(undefined), undefined)
})

Deno.test('releaseTags: plain semver only, newest first (numeric, not lexical)', () => {
  assertEquals(
    releaseTags(['latest', '0.1.99', '0.1.100', '0.1.100-arm64', 'v0.2.0', 'sha256-abc.sig', '0.1.101', 'main']),
    ['v0.2.0', '0.1.101', '0.1.100', '0.1.99'],
  )
})

Deno.test('parseChallenge: bearer realm and service', () => {
  assertEquals(parseChallenge('Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:x:pull"'), {
    realm: 'https://ghcr.io/token',
    service: 'ghcr.io',
    scope: 'repository:x:pull',
  })
  assertEquals(parseChallenge('Basic realm="x"'), undefined)
  assertEquals(parseChallenge(null), undefined)
})

Deno.test('releaseForDigest: rejects refs and digests it cannot look up, without network', async () => {
  assertEquals(await releaseForDigest(undefined, 'sha256:' + 'a'.repeat(64)), {})
  assertEquals(await releaseForDigest('ghcr.io/adhar-io/adhar:latest', 'sha256:602f0c3'), {})
  assertEquals(await releaseForDigest('ghcr.io/adhar-io/adhar:latest', undefined), {})
})

Deno.test('floatingTagOf: moving tags only; an untagged ref means latest', () => {
  assertEquals(floatingTagOf('ghcr.io/adhar-io/adhar:latest'), 'latest')
  assertEquals(floatingTagOf('ghcr.io/adhar-io/adhar:main'), 'main')
  assertEquals(floatingTagOf('ghcr.io/adhar-io/adhar'), 'latest')
  assertEquals(floatingTagOf('localhost:5000/adhar'), 'latest')
  assertEquals(floatingTagOf('ghcr.io/adhar-io/adhar:0.1.100'), undefined)
  assertEquals(floatingTagOf('ghcr.io/adhar-io/adhar:v0.1.100@sha256:abc'), undefined)
})
